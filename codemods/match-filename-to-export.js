import path from 'node:path';

const RESOLVABLE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];

function hasExplicitExtension(specifier) {
  return RESOLVABLE_EXTENSIONS.some((ext) => specifier.endsWith(ext));
}

function shouldSkipFile(filePath) {
  const base = path.basename(filePath);
  if (/\.d\.[cm]?ts$/i.test(base)) return true;
  const ext = path.extname(base);
  const stem = base.slice(0, -ext.length);
  if (!stem) return true;
  if (/^(index|main|app)$/i.test(stem)) return true;
  if (/\.(config|test|spec|shared)$/i.test(stem)) return true;
  return false;
}

function hasCustomElementRegistration(ast, source, traverse, t) {
  if (!source.includes('customElements') && !source.includes('customElement')) {
    return false;
  }

  let found = false;

  function isCustomElementsObj(node) {
    if (t.isIdentifier(node, { name: 'customElements' })) return true;
    if (
      t.isMemberExpression(node) &&
      !node.computed &&
      t.isIdentifier(node.property, { name: 'customElements' })
    ) {
      return true;
    }
    return false;
  }

  traverse(ast, {
    CallExpression(p) {
      const callee = p.node.callee;
      if (
        (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: 'define' }) &&
        isCustomElementsObj(callee.object)
      ) {
        found = true;
        p.stop();
      }
    },
    Decorator(p) {
      const expr = p.node.expression;
      if (
        t.isIdentifier(expr, { name: 'customElement' }) ||
        (t.isCallExpression(expr) && t.isIdentifier(expr.callee, { name: 'customElement' }))
      ) {
        found = true;
        p.stop();
      }
    },
  });

  return found;
}

function detectSingleExportedSymbol(ast, t) {
  const localClassOrFn = new Set();

  for (const stmt of ast.program.body) {
    if ((t.isClassDeclaration(stmt) || t.isFunctionDeclaration(stmt)) && stmt.id) {
      localClassOrFn.add(stmt.id.name);
    }
  }

  let exportCount = 0;
  let candidateName = null;

  for (const stmt of ast.program.body) {
    if (t.isExportAllDeclaration(stmt)) {
      return null;
    }

    if (t.isExportDefaultDeclaration(stmt)) {
      exportCount++;
      const decl = stmt.declaration;
      if ((t.isClassDeclaration(decl) || t.isFunctionDeclaration(decl)) && decl.id) {
        candidateName = decl.id.name;
      } else if (t.isIdentifier(decl) && localClassOrFn.has(decl.name)) {
        candidateName = decl.name;
      } else {
        return null;
      }
      continue;
    }

    if (t.isExportNamedDeclaration(stmt)) {
      if (stmt.source) return null;

      if (stmt.declaration) {
        const decl = stmt.declaration;
        if ((t.isClassDeclaration(decl) || t.isFunctionDeclaration(decl)) && decl.id) {
          exportCount++;
          candidateName = decl.id.name;
        } else if (t.isVariableDeclaration(decl)) {
          exportCount += Object.keys(t.getBindingIdentifiers(decl)).length;
        } else {
          exportCount++;
        }
      }

      for (const spec of stmt.specifiers ?? []) {
        exportCount++;
        if (stmt.exportKind === 'type') continue;
        if (t.isExportSpecifier(spec)) {
          const localName = t.isIdentifier(spec.local) ? spec.local.name : spec.local.value;
          const exportedName = t.isIdentifier(spec.exported)
            ? spec.exported.name
            : spec.exported.value;
          if (localClassOrFn.has(localName)) {
            candidateName = exportedName === 'default' ? localName : exportedName;
          }
        }
      }
    }
  }

  if (exportCount !== 1 || !candidateName || !t.isValidIdentifier(candidateName)) {
    return null;
  }

  return candidateName;
}

export default {
  name: 'match-filename-to-export',
  description:
    'Renames single-export class and function modules to match their exported symbol name and updates relative imports',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {},

  setup({ api, project }) {
    const { parse, print, traverse, t } = api;
    const allFiles = [...project.allFiles];
    const allFilesExact = new Set(allFiles);
    const parsedByPath = new Map();

    function getParsed(fp) {
      if (parsedByPath.has(fp)) return parsedByPath.get(fp);
      const source = project.readFile(fp);
      if (source == null) return null;
      try {
        const entry = { source, ast: parse(source, { filePath: fp }) };
        parsedByPath.set(fp, entry);
        return entry;
      } catch {
        return null;
      }
    }

    const renameMap = new Map(); // oldAbsPath -> newAbsPath
    const claimedTargetsLower = new Set();

    // Pass 1: identify eligible single-export renames
    for (const filePath of allFiles) {
      if (shouldSkipFile(filePath)) continue;

      const parsed = getParsed(filePath);
      if (!parsed) continue;
      if (!parsed.source.includes('export')) continue;

      if (hasCustomElementRegistration(parsed.ast, parsed.source, traverse, t)) {
        continue;
      }

      const expectedSymbol = detectSingleExportedSymbol(parsed.ast, t);
      if (!expectedSymbol) continue;

      const ext = path.extname(filePath);
      const expectedBase = `${expectedSymbol}${ext}`;
      if (path.basename(filePath) === expectedBase) continue;

      const newPath = path.join(path.dirname(filePath), expectedBase);
      const newLower = newPath.toLowerCase();

      if (claimedTargetsLower.has(newLower)) continue;

      const isCaseOnlyRename = newLower === filePath.toLowerCase();
      if (isCaseOnlyRename) {
        if (allFilesExact.has(newPath) && newPath !== filePath) continue;
      } else if (project.fileExists(newPath)) {
        continue;
      }

      renameMap.set(filePath, newPath);
      claimedTargetsLower.add(newLower);
    }

    if (renameMap.size === 0) return;

    // Pass 2 (before moving files so `project.resolveImport` resolves old paths accurately):
    // compute updated ASTs for all files importing/re-exporting renamed targets
    const updatedContentByOldPath = new Map();

    for (const filePath of allFiles) {
      const source = project.readFile(filePath);
      if (!source || (!source.includes('import') && !source.includes('export'))) continue;

      const parsed = getParsed(filePath);
      if (!parsed) continue;

      const effectiveFromPath = renameMap.get(filePath) ?? filePath;
      let mutated = false;

      for (const stmt of parsed.ast.program.body) {
        if (
          t.isImportDeclaration(stmt) ||
          (t.isExportNamedDeclaration(stmt) && stmt.source) ||
          t.isExportAllDeclaration(stmt)
        ) {
          const specStr = stmt.source.value;
          const resolved = project.resolveImport(filePath, specStr);
          if (resolved && renameMap.has(resolved)) {
            const newTarget = renameMap.get(resolved);
            const useExt = hasExplicitExtension(specStr);
            const nextSpec = project.toImportPath(effectiveFromPath, newTarget, useExt);
            if (nextSpec !== specStr) {
              stmt.source = t.stringLiteral(nextSpec);
              mutated = true;
            }
          }
        }
      }

      if (source.includes('import(')) {
        traverse(parsed.ast, {
          ImportExpression(p) {
            if (t.isStringLiteral(p.node.source)) {
              const specStr = p.node.source.value;
              const resolved = project.resolveImport(filePath, specStr);
              if (resolved && renameMap.has(resolved)) {
                const newTarget = renameMap.get(resolved);
                const useExt = hasExplicitExtension(specStr);
                const nextSpec = project.toImportPath(effectiveFromPath, newTarget, useExt);
                if (nextSpec !== specStr) {
                  p.node.source = t.stringLiteral(nextSpec);
                  mutated = true;
                }
              }
            }
          },
          CallExpression(p) {
            if (t.isImport(p.node.callee) && t.isStringLiteral(p.node.arguments[0])) {
              const specStr = p.node.arguments[0].value;
              const resolved = project.resolveImport(filePath, specStr);
              if (resolved && renameMap.has(resolved)) {
                const newTarget = renameMap.get(resolved);
                const useExt = hasExplicitExtension(specStr);
                const nextSpec = project.toImportPath(effectiveFromPath, newTarget, useExt);
                if (nextSpec !== specStr) {
                  p.node.arguments[0] = t.stringLiteral(nextSpec);
                  mutated = true;
                }
              }
            }
          },
        });
      }

      if (mutated) {
        updatedContentByOldPath.set(filePath, print(parsed.ast, {}, source));
      }
    }

    // Pass 3: execute file moves and importer updates
    for (const [oldPath, newPath] of renameMap.entries()) {
      const nextContent = updatedContentByOldPath.get(oldPath) ?? project.readFile(oldPath);
      project.moveFile(oldPath, newPath, nextContent);
    }

    for (const [filePath, nextContent] of updatedContentByOldPath.entries()) {
      if (!renameMap.has(filePath)) {
        project.writeFile(filePath, nextContent);
      }
    }
  },

  transform({ source }) {
    return source;
  },
};
