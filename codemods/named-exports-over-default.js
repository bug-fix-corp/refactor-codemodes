function getExportedSpecName(node, t) {
  return t.isIdentifier(node) ? node.name : node.value;
}

function collectExistingNamedExports(ast, t) {
  const names = new Set();

  for (const stmt of ast.program.body) {
    if (!t.isExportNamedDeclaration(stmt)) continue;

    if (stmt.declaration) {
      const decl = stmt.declaration;
      if (
        (t.isFunctionDeclaration(decl) ||
          t.isClassDeclaration(decl) ||
          t.isTSInterfaceDeclaration(decl) ||
          t.isTSTypeAliasDeclaration(decl) ||
          t.isTSEnumDeclaration(decl)) &&
        decl.id
      ) {
        names.add(decl.id.name);
      } else if (t.isVariableDeclaration(decl)) {
        const ids = t.getBindingIdentifiers(decl);
        for (const idName of Object.keys(ids)) {
          names.add(idName);
        }
      }
    }

    for (const spec of stmt.specifiers ?? []) {
      if (t.isExportSpecifier(spec) || t.isExportNamespaceSpecifier(spec)) {
        names.add(getExportedSpecName(spec.exported, t));
      } else if (t.isExportDefaultSpecifier(spec)) {
        names.add(spec.exported.name);
      }
    }
  }

  return names;
}

function deduplicateImportSpecifiers(specifiers, t) {
  const seen = new Set();
  const out = [];
  for (const spec of specifiers) {
    if (t.isImportSpecifier(spec)) {
      const impName = getExportedSpecName(spec.imported, t);
      const key = `named:${impName}:${spec.local.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(spec);
  }
  return out;
}

export default {
  name: 'named-exports-over-default',
  description:
    'Converts named default class/function exports to named exports and updates all imports and re-exports across the project',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {},

  setup({ api, project }) {
    const { parse, print, traverse, t } = api;
    const allFiles = project.allFiles;
    const parsedCache = new Map(); // filePath -> { source, ast }
    const blockedTargets = new Set();

    function getParsed(filePath) {
      if (parsedCache.has(filePath)) return parsedCache.get(filePath);
      const source = project.readFile(filePath);
      if (source == null) return null;
      try {
        const ast = parse(source, { filePath });
        const entry = { source, ast };
        parsedCache.set(filePath, entry);
        return entry;
      } catch {
        return null;
      }
    }

    // Detect dynamic `import('./Foo.js')` or `ns.default` usage so we never break runtime `.default` access
    for (const filePath of allFiles) {
      const source = project.readFile(filePath);
      if (!source || (!source.includes('import') && !source.includes('default'))) continue;
      const parsed = getParsed(filePath);
      if (!parsed) continue;

      const namespaceTargets = new Map(); // localNs -> targetAbs
      for (const stmt of parsed.ast.program.body) {
        if (!t.isImportDeclaration(stmt)) continue;
        for (const spec of stmt.specifiers) {
          if (t.isImportNamespaceSpecifier(spec)) {
            const resolved = project.resolveImport(filePath, stmt.source.value);
            if (resolved) namespaceTargets.set(spec.local.name, resolved);
          }
        }
      }

      if (source.includes('import(') || namespaceTargets.size > 0) {
        traverse(parsed.ast, {
          ImportExpression(p) {
            if (t.isStringLiteral(p.node.source)) {
              const resolved = project.resolveImport(filePath, p.node.source.value);
              if (resolved) blockedTargets.add(resolved);
            }
          },
          CallExpression(p) {
            if (t.isImport(p.node.callee) && t.isStringLiteral(p.node.arguments[0])) {
              const resolved = project.resolveImport(filePath, p.node.arguments[0].value);
              if (resolved) blockedTargets.add(resolved);
            }
          },
          MemberExpression(p) {
            if (!t.isIdentifier(p.node.object)) return;
            const target = namespaceTargets.get(p.node.object.name);
            if (!target) return;
            const isDefaultProp =
              (!p.node.computed && t.isIdentifier(p.node.property, { name: 'default' })) ||
              (p.node.computed && t.isStringLiteral(p.node.property, { value: 'default' }));
            if (isDefaultProp) {
              blockedTargets.add(target);
            }
          },
        });
      }
    }

    // Pass 1: discover modules with `export default class Foo` or `export default function foo`
    const convertedByPath = new Map(); // absPath -> exportedName

    for (const filePath of allFiles) {
      if (blockedTargets.has(filePath)) continue;
      const source = project.readFile(filePath);
      if (!source || !source.includes('default')) continue;
      const parsed = getParsed(filePath);
      if (!parsed) continue;

      for (const stmt of parsed.ast.program.body) {
        if (!t.isExportDefaultDeclaration(stmt)) continue;
        const decl = stmt.declaration;
        if (
          (t.isClassDeclaration(decl) || t.isFunctionDeclaration(decl)) &&
          decl.id &&
          t.isIdentifier(decl.id)
        ) {
          const exportedName = decl.id.name;
          const existingNamed = collectExistingNamedExports(parsed.ast, t);
          if (!existingNamed.has(exportedName)) {
            convertedByPath.set(filePath, exportedName);
          }
        }
      }
    }

    if (convertedByPath.size === 0) return;

    // Pass 2: rewrite exporting modules and all importing/re-exporting modules
    for (const filePath of allFiles) {
      const isConvertedModule = convertedByPath.has(filePath);
      const source = project.readFile(filePath);
      if (!source) continue;
      if (!isConvertedModule && !source.includes('import') && !source.includes('export')) {
        continue;
      }

      const parsed = getParsed(filePath);
      if (!parsed) continue;
      const { ast } = parsed;
      let mutated = false;

      const body = ast.program.body;
      for (let i = 0; i < body.length; i++) {
        const stmt = body[i];

        if (isConvertedModule && t.isExportDefaultDeclaration(stmt)) {
          const decl = stmt.declaration;
          if (
            (t.isClassDeclaration(decl) || t.isFunctionDeclaration(decl)) &&
            decl.id &&
            t.isIdentifier(decl.id)
          ) {
            const nextExport = t.exportNamedDeclaration(decl, []);
            if (stmt.comments) nextExport.comments = stmt.comments;
            body[i] = nextExport;
            mutated = true;
            continue;
          }
        }

        if (t.isImportDeclaration(stmt) && stmt.specifiers.length > 0) {
          const targetAbs = project.resolveImport(filePath, stmt.source.value);
          const exportedName = targetAbs ? convertedByPath.get(targetAbs) : null;
          if (!exportedName) continue;

          let specsChanged = false;
          const nextSpecs = stmt.specifiers.map((spec) => {
            if (t.isImportDefaultSpecifier(spec)) {
              specsChanged = true;
              return t.importSpecifier(
                t.identifier(spec.local.name),
                t.identifier(exportedName)
              );
            }
            if (t.isImportSpecifier(spec)) {
              const impName = getExportedSpecName(spec.imported, t);
              if (impName === 'default') {
                specsChanged = true;
                return t.importSpecifier(
                  t.identifier(spec.local.name),
                  t.identifier(exportedName)
                );
              }
            }
            return spec;
          });

          if (specsChanged) {
            stmt.specifiers = deduplicateImportSpecifiers(nextSpecs, t);
            mutated = true;
          }
          continue;
        }

        if (t.isExportNamedDeclaration(stmt) && stmt.source && stmt.specifiers.length > 0) {
          const targetAbs = project.resolveImport(filePath, stmt.source.value);
          const exportedName = targetAbs ? convertedByPath.get(targetAbs) : null;
          if (!exportedName) continue;

          let specsChanged = false;
          const nextSpecs = stmt.specifiers.map((spec) => {
            if (t.isExportSpecifier(spec)) {
              const localName = getExportedSpecName(spec.local, t);
              if (localName === 'default') {
                specsChanged = true;
                const exportedNode = t.isIdentifier(spec.exported)
                  ? t.identifier(spec.exported.name)
                  : t.stringLiteral(spec.exported.value);
                return t.exportSpecifier(t.identifier(exportedName), exportedNode);
              }
            } else if (t.isExportDefaultSpecifier(spec)) {
              specsChanged = true;
              return t.exportSpecifier(
                t.identifier(exportedName),
                t.identifier(spec.exported.name)
              );
            }
            return spec;
          });

          if (specsChanged) {
            stmt.specifiers = nextSpecs;
            mutated = true;
          }
        }
      }

      if (mutated) {
        project.writeFile(filePath, print(ast, {}, source));
      }
    }
  },

  transform({ source }) {
    return source;
  },
};
