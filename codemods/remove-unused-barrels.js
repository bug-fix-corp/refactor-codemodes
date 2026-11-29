import path from 'node:path';

/**
 * Codemod: remove-unused-barrels
 *
 * Deletes pure barrel files (`index.*` or pure re-export modules with zero local declarations
 * and zero side effects) that are not imported or re-exported by any remaining project file.
 * Iterates to a fixpoint so nested unused barrel chains are cleaned up completely.
 */

const RESOLVABLE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
const INDEX_BASENAME_RE = /^index\.[cm]?[jt]sx?$/i;

function resolveRelativeImport(fromFile, rawSpecifier, project) {
  if (!rawSpecifier || typeof rawSpecifier !== 'string') return null;

  let specifier = rawSpecifier;
  if (specifier === '.') specifier = './index';
  else if (specifier === '..') specifier = '../index';

  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return null;
  }

  if (typeof project.resolveImport === 'function') {
    const resolved = project.resolveImport(fromFile, specifier);
    if (resolved) return path.resolve(resolved);
  }

  const baseAbs = path.resolve(path.dirname(fromFile), specifier);
  if (project.fileExists(baseAbs)) return baseAbs;
  for (const ext of RESOLVABLE_EXTENSIONS) {
    if (project.fileExists(baseAbs + ext)) return baseAbs + ext;
  }
  for (const ext of RESOLVABLE_EXTENSIONS) {
    const idx = path.join(baseAbs, `index${ext}`);
    if (project.fileExists(idx)) return idx;
  }
  return null;
}

function analyzeFileForBarrels(absFile, source, api, project) {
  const { parse, traverse, t } = api;
  let ast;
  try {
    ast = parse(source, { filePath: absFile });
  } catch {
    return { isPureBarrel: false, resolvedDeps: new Set() };
  }

  const resolvedDeps = new Set();
  function recordSpecifier(spec) {
    const target = resolveRelativeImport(absFile, spec, project);
    if (target) resolvedDeps.add(target);
  }

  traverse(ast, {
    ImportDeclaration(p) {
      recordSpecifier(p.node.source.value);
    },
    ExportNamedDeclaration(p) {
      if (p.node.source) recordSpecifier(p.node.source.value);
    },
    ExportAllDeclaration(p) {
      recordSpecifier(p.node.source.value);
    },
    ImportExpression(p) {
      const src = p.node.source;
      if (t.isStringLiteral(src)) {
        recordSpecifier(src.value);
      } else if (t.isTemplateLiteral(src) && src.expressions.length === 0) {
        const cooked = src.quasis[0]?.value?.cooked ?? null;
        if (cooked) recordSpecifier(cooked);
      }
    },
    CallExpression(p) {
      const { callee, arguments: args } = p.node;
      if (args.length === 0) return;
      const firstArg = args[0];
      let spec = null;
      if (t.isStringLiteral(firstArg)) {
        spec = firstArg.value;
      } else if (t.isTemplateLiteral(firstArg) && firstArg.expressions.length === 0) {
        spec = firstArg.quasis[0]?.value?.cooked ?? null;
      }
      if (!spec) return;

      if (t.isImport(callee) || t.isIdentifier(callee, { name: 'require' })) {
        recordSpecifier(spec);
      }
    },
    TSImportType(p) {
      const arg = p.node.argument;
      if (t.isStringLiteral(arg)) {
        recordSpecifier(arg.value);
      } else if (t.isTSLiteralType && t.isTSLiteralType(arg) && t.isStringLiteral(arg.literal)) {
        recordSpecifier(arg.literal.value);
      }
    },
  });

  // Determine whether this module is a pure re-export barrel (zero local declarations, zero side effects)
  const importedLocals = new Set();
  let isPureBarrel = true;
  let hasReExport = false;

  for (const stmt of ast.program.body) {
    if (t.isEmptyStatement(stmt)) continue;

    if (t.isImportDeclaration(stmt)) {
      // Side-effect-only import (`import './polyfill'`) has side effects -> not a pure barrel
      if (stmt.specifiers.length === 0) {
        isPureBarrel = false;
        break;
      }
      for (const spec of stmt.specifiers) {
        importedLocals.add(spec.local.name);
      }
      continue;
    }

    if (t.isExportAllDeclaration(stmt)) {
      hasReExport = true;
      continue;
    }

    if (t.isExportNamedDeclaration(stmt)) {
      if (stmt.declaration) {
        isPureBarrel = false;
        break;
      }
      if (stmt.source) {
        hasReExport = true;
        continue;
      }
      if (stmt.specifiers && stmt.specifiers.length > 0) {
        const allFromImports = stmt.specifiers.every(
          (s) => t.isExportSpecifier(s) && t.isIdentifier(s.local) && importedLocals.has(s.local.name)
        );
        if (allFromImports) {
          hasReExport = true;
          continue;
        }
      }
      isPureBarrel = false;
      break;
    }

    if (t.isExportDefaultDeclaration(stmt)) {
      if (t.isIdentifier(stmt.declaration) && importedLocals.has(stmt.declaration.name)) {
        hasReExport = true;
        continue;
      }
      isPureBarrel = false;
      break;
    }

    // Any local declaration or executable statement disqualifies pure barrel status
    isPureBarrel = false;
    break;
  }

  return {
    isPureBarrel: isPureBarrel && hasReExport,
    resolvedDeps,
  };
}

function isProtectedBarrel(absPath, project, options) {
  const rootDir = path.resolve(project.rootDir ?? process.cwd());
  const includeRootIndex = Boolean(options.includeRootIndex ?? false);
  const entryBarrels = options.entryBarrels ?? [];

  if (
    !includeRootIndex &&
    path.dirname(absPath) === rootDir &&
    INDEX_BASENAME_RE.test(path.basename(absPath))
  ) {
    return true;
  }

  const relPosix = path.relative(rootDir, absPath).split(path.sep).join('/');
  for (const entry of entryBarrels) {
    if (!entry) continue;
    if (path.resolve(rootDir, entry) === absPath) return true;
    const normalized = entry.replace(/^\.\//, '').split(path.sep).join('/');
    if (relPosix === normalized || path.basename(absPath) === normalized) {
      return true;
    }
  }

  return false;
}

export default {
  name: 'remove-unused-barrels',
  description: 'Remove unused barrel files (pure re-export modules) across the project',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    entryBarrels: [],
    includeRootIndex: false,
  },

  teardown({ options = {}, api, project }) {
    if (!project || typeof project.deleteFile !== 'function') return;

    const analysisByFile = new Map();
    for (const filePath of project.allFiles) {
      const absFile = path.resolve(filePath);
      const content = project.readFile(absFile);
      if (typeof content !== 'string') continue;
      analysisByFile.set(absFile, analyzeFileForBarrels(absFile, content, api, project));
    }

    // Iterate to a fixpoint so nested barrels become eligible once parent barrels are deleted
    while (true) {
      const remainingFiles = project.allFiles.map((f) => path.resolve(f));
      const importedTargets = new Set();

      for (const file of remainingFiles) {
        const info = analysisByFile.get(file);
        if (!info) continue;
        for (const dep of info.resolvedDeps) {
          if (dep !== file) {
            importedTargets.add(dep);
          }
        }
      }

      const toDelete = [];
      for (const file of remainingFiles) {
        const info = analysisByFile.get(file);
        if (!info || !info.isPureBarrel) continue;
        if (isProtectedBarrel(file, project, options)) continue;
        if (!importedTargets.has(file)) {
          toDelete.push(file);
        }
      }

      if (toDelete.length === 0) break;

      for (const barrelPath of toDelete) {
        project.deleteFile(barrelPath);
        analysisByFile.delete(barrelPath);
      }
    }
  },
};
