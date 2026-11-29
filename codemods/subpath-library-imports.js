/**
 * Codemod: subpath-library-imports
 *
 * Rewrites named barrel imports from configured libraries (such as `lodash` or `lodash-es`)
 * into direct subpath imports for optimal bundle tree-shaking.
 */

const DEFAULT_PACKAGES = {
  lodash: 'lodash/{{member}}',
  'lodash-es': 'lodash-es/{{member}}',
};

function normalizePackageRule(rule) {
  if (typeof rule === 'string') {
    return { pattern: rule, importStyle: 'default' };
  }
  if (rule && typeof rule === 'object' && typeof rule.pattern === 'string') {
    return {
      pattern: rule.pattern,
      importStyle: rule.importStyle === 'named' ? 'named' : 'default',
    };
  }
  return null;
}

export default {
  name: 'subpath-library-imports',
  description: 'Rewrite named barrel imports from configured libraries into direct subpath imports',
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    packages: DEFAULT_PACKAGES,
  },

  transform({ filePath, source, options = {}, api }) {
    if (!source.includes('import')) return source;

    const packages = options.packages ?? DEFAULT_PACKAGES;
    const configuredNames = Object.keys(packages);
    if (configuredNames.length === 0) return source;
    if (!configuredNames.some((pkgName) => source.includes(pkgName))) {
      return source;
    }

    const { parse, print, t } = api;
    const ast = parse(source, { filePath });
    const body = ast.program.body;
    let mutated = false;

    for (let idx = 0; idx < body.length; idx++) {
      const stmt = body[idx];
      if (!t.isImportDeclaration(stmt)) continue;
      if (stmt.importKind === 'type' || stmt.importKind === 'typeof') continue;

      const rawRule = packages[stmt.source.value];
      if (!rawRule) continue;
      const rule = normalizePackageRule(rawRule);
      if (!rule) continue;

      const rewriteSpecs = [];
      const keptSpecs = [];

      for (const spec of stmt.specifiers) {
        if (
          t.isImportSpecifier(spec) &&
          spec.importKind !== 'type' &&
          spec.importKind !== 'typeof'
        ) {
          const importedName = t.isIdentifier(spec.imported)
            ? spec.imported.name
            : spec.imported.value;
          if (importedName === 'default') {
            keptSpecs.push(spec);
          } else {
            rewriteSpecs.push({ importedName, localName: spec.local.name });
          }
        } else {
          keptSpecs.push(spec);
        }
      }

      if (rewriteSpecs.length === 0) continue;

      const generatedImports = rewriteSpecs.map(({ importedName, localName }) => {
        const targetSubpath = rule.pattern.replaceAll('{{member}}', importedName);
        const localIdent = t.identifier(localName);
        const specifiers =
          rule.importStyle === 'named'
            ? [t.importSpecifier(localIdent, t.identifier(importedName))]
            : [t.importDefaultSpecifier(localIdent)];
        return t.importDeclaration(specifiers, t.stringLiteral(targetSubpath));
      });

      mutated = true;

      if (keptSpecs.length > 0) {
        stmt.specifiers = keptSpecs;
        body.splice(idx + 1, 0, ...generatedImports);
        idx += generatedImports.length;
      } else {
        // Reuse the original ImportDeclaration node for the first subpath import to preserve comments & spacing
        stmt.specifiers = generatedImports[0].specifiers;
        stmt.source = generatedImports[0].source;
        if (generatedImports.length > 1) {
          body.splice(idx + 1, 0, ...generatedImports.slice(1));
          idx += generatedImports.length - 1;
        }
      }
    }

    return mutated ? print(ast, {}, source) : source;
  },
};
