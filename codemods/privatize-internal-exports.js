import path from 'node:path';

/**
 * Codemod: privatize-internal-exports
 *
 * Scans the project graph to find which exported bindings are imported or re-exported
 * by at least one other file, then strips the `export` keyword from internal declarations
 * (`export function`, `export class`, single-declarator `export const/let/var`) in non-entry files.
 */

const DEFAULT_ENTRY_PATTERNS = ['index.js', 'index.ts', 'main.js', 'main.ts'];
const RESOLVABLE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
const CACHE_KEY = 'privatize-internal-exports:usage';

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

function getImportedOrExportedName(node, t) {
  if (t.isIdentifier(node)) return node.name;
  if (t.isStringLiteral(node)) return node.value;
  return null;
}

function patternMatchesFile(absFile, rootDir, pattern) {
  if (!pattern || typeof pattern !== 'string') return false;
  const base = path.basename(absFile);
  const relPosix = path.relative(rootDir, absFile).split(path.sep).join('/');
  const cleanPattern = pattern.replace(/^\.\//, '').split(path.sep).join('/');

  if (cleanPattern.includes('*')) {
    const escaped = cleanPattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    const re = new RegExp(`^${escaped}$`);
    return re.test(base) || re.test(relPosix);
  }

  if (base === cleanPattern) return true;
  if (relPosix === cleanPattern || relPosix.endsWith(`/${cleanPattern}`)) return true;
  return false;
}

function isEntryFile(absFile, rootDir, entryPatterns) {
  return entryPatterns.some((pattern) => patternMatchesFile(absFile, rootDir, pattern));
}

function buildExternalUsageIndex(api, project) {
  const { parse, traverse, t } = api;
  const namedUsedByFile = new Map(); // absTarget -> Set<exportedName>
  const wildcardUsedFiles = new Set(); // absTarget targeted by `export *`, `import * as ns`, dynamic `import()`

  function markNamedUsed(targetAbs, exportedName) {
    if (!targetAbs || !exportedName) return;
    if (!namedUsedByFile.has(targetAbs)) {
      namedUsedByFile.set(targetAbs, new Set());
    }
    namedUsedByFile.get(targetAbs).add(exportedName);
  }

  for (const rawFile of project.allFiles ?? []) {
    const fromAbs = path.resolve(rawFile);
    const content = project.readFile(fromAbs);
    if (typeof content !== 'string') continue;

    let ast;
    try {
      ast = parse(content, { filePath: fromAbs });
    } catch {
      continue;
    }

    traverse(ast, {
      ImportDeclaration(p) {
        const targetAbs = resolveRelativeImport(fromAbs, p.node.source.value, project);
        if (!targetAbs || targetAbs === fromAbs) return;

        for (const spec of p.node.specifiers) {
          if (t.isImportNamespaceSpecifier(spec)) {
            wildcardUsedFiles.add(targetAbs);
          } else if (t.isImportDefaultSpecifier(spec)) {
            markNamedUsed(targetAbs, 'default');
          } else if (t.isImportSpecifier(spec)) {
            const importedName = getImportedOrExportedName(spec.imported, t);
            markNamedUsed(targetAbs, importedName);
          }
        }
      },

      ExportNamedDeclaration(p) {
        if (!p.node.source) return;
        const targetAbs = resolveRelativeImport(fromAbs, p.node.source.value, project);
        if (!targetAbs || targetAbs === fromAbs) return;

        for (const spec of p.node.specifiers ?? []) {
          if (t.isExportNamespaceSpecifier(spec)) {
            wildcardUsedFiles.add(targetAbs);
          } else if (t.isExportDefaultSpecifier && t.isExportDefaultSpecifier(spec)) {
            markNamedUsed(targetAbs, 'default');
          } else if (t.isExportSpecifier(spec)) {
            const localName = getImportedOrExportedName(spec.local, t);
            markNamedUsed(targetAbs, localName);
          }
        }
      },

      ExportAllDeclaration(p) {
        const targetAbs = resolveRelativeImport(fromAbs, p.node.source.value, project);
        if (targetAbs && targetAbs !== fromAbs) {
          wildcardUsedFiles.add(targetAbs);
        }
      },

      ImportExpression(p) {
        const src = p.node.source;
        let spec = null;
        if (t.isStringLiteral(src)) {
          spec = src.value;
        } else if (t.isTemplateLiteral(src) && src.expressions.length === 0) {
          spec = src.quasis[0]?.value?.cooked ?? null;
        }
        if (spec) {
          const targetAbs = resolveRelativeImport(fromAbs, spec, project);
          if (targetAbs && targetAbs !== fromAbs) {
            wildcardUsedFiles.add(targetAbs);
          }
        }
      },

      CallExpression(p) {
        const { callee, arguments: args } = p.node;
        if (args.length === 0) return;
        const first = args[0];
        let spec = null;
        if (t.isStringLiteral(first)) {
          spec = first.value;
        } else if (t.isTemplateLiteral(first) && first.expressions.length === 0) {
          spec = first.quasis[0]?.value?.cooked ?? null;
        }
        if (!spec) return;

        if (t.isImport(callee) || t.isIdentifier(callee, { name: 'require' })) {
          const targetAbs = resolveRelativeImport(fromAbs, spec, project);
          if (targetAbs && targetAbs !== fromAbs) {
            wildcardUsedFiles.add(targetAbs);
          }
        }
      },

      TSImportType(p) {
        const arg = p.node.argument;
        let spec = null;
        if (t.isStringLiteral(arg)) spec = arg.value;
        else if (t.isTSLiteralType && t.isTSLiteralType(arg) && t.isStringLiteral(arg.literal)) {
          spec = arg.literal.value;
        }
        if (spec) {
          const targetAbs = resolveRelativeImport(fromAbs, spec, project);
          if (targetAbs && targetAbs !== fromAbs) {
            wildcardUsedFiles.add(targetAbs);
          }
        }
      },
    });
  }

  return { namedUsedByFile, wildcardUsedFiles };
}

function getExportedDeclarationName(decl, t) {
  if (!decl) return null;
  if ((t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) && t.isIdentifier(decl.id)) {
    return decl.id.name;
  }
  if (
    t.isVariableDeclaration(decl) &&
    decl.declarations.length === 1 &&
    t.isIdentifier(decl.declarations[0].id)
  ) {
    return decl.declarations[0].id.name;
  }
  return null;
}

export default {
  name: 'privatize-internal-exports',
  description: 'Strip export keyword from declarations never imported outside their module',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    entryPatterns: DEFAULT_ENTRY_PATTERNS,
  },

  setup({ api, project }) {
    if (!project) return;
    const index = buildExternalUsageIndex(api, project);
    project.cache?.set(CACHE_KEY, index);
  },

  transform({ filePath, source, options = {}, api, project }) {
    if (!project || !source.includes('export')) return source;

    const absFile = path.resolve(filePath);
    const rootDir = path.resolve(project.rootDir ?? process.cwd());
    const entryPatterns = options.entryPatterns ?? DEFAULT_ENTRY_PATTERNS;
    const onlyIfUsedLocally = Boolean(options.onlyIfUsedLocally ?? false);

    if (isEntryFile(absFile, rootDir, entryPatterns)) {
      return source;
    }

    let usageIndex = project.cache?.get(CACHE_KEY);
    if (!usageIndex) {
      usageIndex = buildExternalUsageIndex(api, project);
      project.cache?.set(CACHE_KEY, usageIndex);
    }

    if (usageIndex.wildcardUsedFiles.has(absFile)) {
      return source;
    }

    const externallyUsedNames = usageIndex.namedUsedByFile.get(absFile) ?? new Set();
    const { parse, print, traverse, t } = api;
    const ast = parse(source, { filePath });

    let programScope = null;
    if (onlyIfUsedLocally) {
      traverse(ast, {
        Program(p) {
          programScope = p.scope;
          p.stop();
        },
      });
    }

    const body = ast.program.body;
    let mutated = false;

    for (let idx = 0; idx < body.length; idx++) {
      const stmt = body[idx];
      if (!t.isExportNamedDeclaration(stmt)) continue;
      if (stmt.source || !stmt.declaration) continue;
      if (stmt.specifiers && stmt.specifiers.length > 0) continue;

      const exportedName = getExportedDeclarationName(stmt.declaration, t);
      if (!exportedName) continue;
      if (externallyUsedNames.has(exportedName)) continue;

      if (onlyIfUsedLocally) {
        const binding = programScope?.getBinding(exportedName);
        if (!binding || !binding.referenced) continue;
      }

      const unwrapped = stmt.declaration;
      if (stmt.comments && stmt.comments.length > 0) {
        unwrapped.comments = [...stmt.comments, ...(unwrapped.comments ?? [])];
      }
      body[idx] = unwrapped;
      mutated = true;
    }

    return mutated ? print(ast, {}, source) : source;
  },
};
