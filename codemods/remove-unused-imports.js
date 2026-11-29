/**
 * Codemod: remove-unused-imports
 *
 * Removes unused ES module import specifiers and declarations using Babel scope bindings
 * plus explicit TypeScript type-annotation / `typeof` checks and JSX pragma handling.
 * Never removes standalone side-effect-only imports (`import './styles.css'`).
 */

function getRootIdentifierName(node, t) {
  if (!node) return null;
  if (t.isIdentifier(node)) return node.name;
  if (t.isTSQualifiedName(node)) return getRootIdentifierName(node.left, t);
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return getRootIdentifierName(node.object, t);
  }
  return null;
}

function isShadowedByTypeParam(path, name, t) {
  let cur = path;
  while (cur) {
    const node = cur.node;
    if (node?.typeParameters && t.isTSTypeParameterDeclaration(node.typeParameters)) {
      for (const param of node.typeParameters.params) {
        if (t.isTSTypeParameter(param) && param.name === name) {
          return true;
        }
      }
    }
    cur = cur.parentPath;
  }
  return false;
}

export default {
  name: 'remove-unused-imports',
  description: 'Remove unused ES module import specifiers and declarations',
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    keepReactImport: false,
    keepEmptySideEffectImport: false,
  },

  transform({ filePath, source, options = {}, api }) {
    if (!source.includes('import')) return source;

    const { parse, print, traverse, t } = api;
    const keepReactImport = Boolean(options.keepReactImport ?? false);
    const keepEmptySideEffectImport = Boolean(options.keepEmptySideEffectImport ?? false);

    const ast = parse(source, { filePath });

    let programScope = null;
    let hasJsx = false;
    const explicitTypeOrExportRefs = new Set();

    traverse(ast, {
      Program(path) {
        programScope = path.scope;
      },
      JSXElement() {
        hasJsx = true;
      },
      JSXFragment() {
        hasJsx = true;
      },
      TSTypeReference(path) {
        const rootName = getRootIdentifierName(path.node.typeName, t);
        if (rootName && !isShadowedByTypeParam(path, rootName, t)) {
          explicitTypeOrExportRefs.add(rootName);
        }
      },
      TSQualifiedName(path) {
        const rootName = getRootIdentifierName(path.node, t);
        if (rootName && !isShadowedByTypeParam(path, rootName, t)) {
          explicitTypeOrExportRefs.add(rootName);
        }
      },
      TSTypeQuery(path) {
        const rootName = getRootIdentifierName(path.node.exprName, t);
        if (rootName) {
          explicitTypeOrExportRefs.add(rootName);
        }
      },
      TSInterfaceHeritage(path) {
        const rootName = getRootIdentifierName(path.node.expression, t);
        if (rootName && !isShadowedByTypeParam(path, rootName, t)) {
          explicitTypeOrExportRefs.add(rootName);
        }
      },
      TSClassImplements(path) {
        const rootName = getRootIdentifierName(path.node.expression, t);
        if (rootName && !isShadowedByTypeParam(path, rootName, t)) {
          explicitTypeOrExportRefs.add(rootName);
        }
      },
      ExportNamedDeclaration(path) {
        if (!path.node.source) {
          for (const spec of path.node.specifiers ?? []) {
            if (t.isExportSpecifier(spec) && t.isIdentifier(spec.local)) {
              explicitTypeOrExportRefs.add(spec.local.name);
            }
          }
        }
      },
      ExportDefaultDeclaration(path) {
        if (t.isIdentifier(path.node.declaration)) {
          explicitTypeOrExportRefs.add(path.node.declaration.name);
        }
      },
      TSExportAssignment(path) {
        const rootName = getRootIdentifierName(path.node.expression, t);
        if (rootName) explicitTypeOrExportRefs.add(rootName);
      },
    });

    if (!programScope) return source;

    function isLocalImportUsed(localName) {
      if (hasJsx && keepReactImport && localName === 'React') {
        return true;
      }
      if (explicitTypeOrExportRefs.has(localName)) {
        return true;
      }
      const binding = programScope.getBinding(localName);
      if (!binding) return false;
      return Boolean(binding.referenced || binding.constantViolations.length > 0);
    }

    const body = ast.program.body;
    const indicesToRemove = [];
    let mutated = false;

    for (let idx = 0; idx < body.length; idx++) {
      const stmt = body[idx];
      if (!t.isImportDeclaration(stmt)) continue;

      // Never remove standalone side-effect-only imports (`import './styles.css'`)
      if (stmt.specifiers.length === 0) continue;

      const keptSpecifiers = stmt.specifiers.filter((spec) => isLocalImportUsed(spec.local.name));

      if (keptSpecifiers.length === stmt.specifiers.length) {
        continue;
      }

      mutated = true;

      if (keptSpecifiers.length > 0) {
        stmt.specifiers = keptSpecifiers;
      } else if (
        keepEmptySideEffectImport &&
        stmt.importKind !== 'type' &&
        stmt.importKind !== 'typeof'
      ) {
        stmt.specifiers = [];
      } else {
        indicesToRemove.push(idx);
      }
    }

    if (!mutated) return source;

    for (let i = indicesToRemove.length - 1; i >= 0; i--) {
      const removeIdx = indicesToRemove[i];
      const removedStmt = body[removeIdx];
      const leadingComments = (removedStmt.comments ?? []).filter((c) => c.leading);
      body.splice(removeIdx, 1);
      if (leadingComments.length > 0 && body[removeIdx]) {
        body[removeIdx].comments = [...leadingComments, ...(body[removeIdx].comments ?? [])];
      } else if (leadingComments.length > 0 && body.length === 0) {
        ast.program.comments = [...leadingComments, ...(ast.program.comments ?? [])];
      }
    }

    return print(ast, {}, source);
  },
};
