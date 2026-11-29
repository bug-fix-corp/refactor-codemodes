const FILE_PRAGMA_COMMENT_RE = /(@ts-check|@ts-nocheck|@flow|@jsx|@license|@preserve|eslint-disable)/i;

function isRelativeImport(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function isPureStaticExpression(node, t) {
  if (!node) return true;
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node) ||
    t.isRegExpLiteral(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isIdentifier(node)
  ) {
    return true;
  }

  if (t.isUnaryExpression(node) && node.operator !== 'delete') {
    return isPureStaticExpression(node.argument, t);
  }

  if (t.isBinaryExpression(node) || t.isLogicalExpression(node)) {
    return isPureStaticExpression(node.left, t) && isPureStaticExpression(node.right, t);
  }

  if (t.isConditionalExpression(node)) {
    return (
      isPureStaticExpression(node.test, t) &&
      isPureStaticExpression(node.consequent, t) &&
      isPureStaticExpression(node.alternate, t)
    );
  }

  if (t.isTemplateLiteral(node)) {
    return node.expressions.every((expr) => isPureStaticExpression(expr, t));
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const objSafe = isPureStaticExpression(node.object, t);
    const propSafe = node.computed
      ? isPureStaticExpression(node.property, t)
      : t.isIdentifier(node.property) || t.isPrivateName(node.property);
    return objSafe && propSafe;
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every((el) => {
      if (!el) return true;
      if (t.isSpreadElement(el)) return isPureStaticExpression(el.argument, t);
      return isPureStaticExpression(el, t);
    });
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((prop) => {
      if (t.isSpreadElement(prop)) return isPureStaticExpression(prop.argument, t);
      if (t.isObjectProperty(prop)) {
        const keyOk = !prop.computed || isPureStaticExpression(prop.key, t);
        return keyOk && isPureStaticExpression(prop.value, t);
      }
      if (t.isObjectMethod(prop) && prop.kind === 'method') {
        return !prop.computed || isPureStaticExpression(prop.key, t);
      }
      return false;
    });
  }

  if (t.isTSAsExpression(node) || t.isTSTypeAssertion(node) || t.isTSSatisfiesExpression(node)) {
    return isPureStaticExpression(node.expression, t);
  }

  return false;
}

function isSafeClassDefinition(clsNode, t) {
  if (clsNode.decorators && clsNode.decorators.length > 0) return false;
  if (clsNode.superClass && !isPureStaticExpression(clsNode.superClass, t)) return false;

  for (const item of clsNode.body.body) {
    if (t.isStaticBlock(item)) return false;
    if (item.decorators && item.decorators.length > 0) return false;
    if (item.computed && !isPureStaticExpression(item.key, t)) return false;
    if (
      (t.isClassProperty(item) || t.isClassPrivateProperty(item)) &&
      item.static &&
      !isPureStaticExpression(item.value, t)
    ) {
      return false;
    }
  }

  return true;
}

function isSafeConstDeclaration(varDecl, t) {
  if (varDecl.kind !== 'const') return false;
  return varDecl.declarations.every((d) => isPureStaticExpression(d.init, t));
}

function collectSynchronousIdentifiers(node, t, outSet = new Set()) {
  if (!node || typeof node !== 'object') return outSet;

  // Function bodies do not execute synchronously during top-level declaration evaluation
  if (
    t.isArrowFunctionExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isFunctionDeclaration(node) ||
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  ) {
    return outSet;
  }

  if (t.isIdentifier(node)) {
    outSet.add(node.name);
    return outSet;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    collectSynchronousIdentifiers(node.object, t, outSet);
    if (node.computed) {
      collectSynchronousIdentifiers(node.property, t, outSet);
    }
    return outSet;
  }

  if (t.isObjectProperty(node)) {
    if (node.computed) collectSynchronousIdentifiers(node.key, t, outSet);
    collectSynchronousIdentifiers(node.value, t, outSet);
    return outSet;
  }

  const keys = t.VISITOR_KEYS[node.type] ?? [];
  for (const key of keys) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        collectSynchronousIdentifiers(item, t, outSet);
      }
    } else if (child && typeof child === 'object') {
      collectSynchronousIdentifiers(child, t, outSet);
    }
  }

  return outSet;
}

export default {
  name: 'standardize-file-structure',
  description:
    'Orders statements in pure declarative modules into external imports, relative imports, constants, exports, and hoisted private helpers',
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    const { parse, print, t } = api;
    const ast = parse(source);
    const body = ast.program.body;

    if (body.length <= 1) return source;

    const externalImports = [];
    const relativeImports = [];
    const nonExportedConsts = [];
    const exportedDecls = [];
    const privateHelperFns = [];

    const nonHoistedExportBindings = new Set();

    for (const stmt of body) {
      // 1 & 2: Imports (bail out on side-effect-only `import './polyfill.js'`)
      if (t.isImportDeclaration(stmt)) {
        if (stmt.specifiers.length === 0) {
          return source;
        }
        if (isRelativeImport(stmt.source.value)) {
          relativeImports.push(stmt);
        } else {
          externalImports.push(stmt);
        }
        continue;
      }

      // 3: Non-exported `const` declarations (and pure TypeScript type/interface declarations)
      if (t.isVariableDeclaration(stmt)) {
        if (!isSafeConstDeclaration(stmt, t)) {
          return source;
        }
        nonExportedConsts.push(stmt);
        continue;
      }

      if (t.isTSInterfaceDeclaration(stmt) || t.isTSTypeAliasDeclaration(stmt)) {
        nonExportedConsts.push(stmt);
        continue;
      }

      // 4: Exported declarations
      if (t.isExportAllDeclaration(stmt)) {
        exportedDecls.push(stmt);
        continue;
      }

      if (t.isExportNamedDeclaration(stmt)) {
        if (stmt.declaration) {
          const decl = stmt.declaration;
          if (t.isFunctionDeclaration(decl)) {
            // Safe (and hoisted)
          } else if (t.isClassDeclaration(decl)) {
            if (!isSafeClassDefinition(decl, t)) return source;
            if (decl.id) nonHoistedExportBindings.add(decl.id.name);
          } else if (t.isVariableDeclaration(decl)) {
            if (!isSafeConstDeclaration(decl, t)) return source;
            for (const name of Object.keys(t.getBindingIdentifiers(decl))) {
              nonHoistedExportBindings.add(name);
            }
          } else if (t.isTSInterfaceDeclaration(decl) || t.isTSTypeAliasDeclaration(decl)) {
            // Safe type-only export
          } else {
            return source;
          }
        }
        exportedDecls.push(stmt);
        continue;
      }

      if (t.isExportDefaultDeclaration(stmt)) {
        const decl = stmt.declaration;
        if (t.isFunctionDeclaration(decl)) {
          // Safe
        } else if (t.isClassDeclaration(decl)) {
          if (!isSafeClassDefinition(decl, t)) return source;
          if (decl.id) nonHoistedExportBindings.add(decl.id.name);
        } else if (!isPureStaticExpression(decl, t)) {
          return source;
        }
        exportedDecls.push(stmt);
        continue;
      }

      // 5: Private helper FunctionDeclarations (hoisted in JS)
      if (t.isFunctionDeclaration(stmt)) {
        privateHelperFns.push(stmt);
        continue;
      }

      // Any other top-level construct (`ExpressionStatement`, `let`, non-exported `class`, etc.) -> bail out!
      return source;
    }

    // TDZ safety: ensure no non-exported `const` initializer synchronously reads a `const`/`class` declared in `exportedDecls`
    if (nonExportedConsts.length > 0 && nonHoistedExportBindings.size > 0) {
      for (const stmt of nonExportedConsts) {
        if (!t.isVariableDeclaration(stmt)) continue;
        for (const decl of stmt.declarations) {
          const syncRefs = collectSynchronousIdentifiers(decl.init, t);
          for (const ref of syncRefs) {
            if (nonHoistedExportBindings.has(ref)) {
              return source;
            }
          }
        }
      }
    }

    const compareImportSource = (a, b) => {
      const sa = a.source.value;
      const sb = b.source.value;
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    };

    externalImports.sort(compareImportSource);
    relativeImports.sort(compareImportSource);

    const orderedBody = [
      ...externalImports,
      ...relativeImports,
      ...nonExportedConsts,
      ...exportedDecls,
      ...privateHelperFns,
    ];

    const unchanged =
      orderedBody.length === body.length &&
      orderedBody.every((node, idx) => node === body[idx]);

    if (unchanged) {
      return source;
    }

    // Keep file-level pragma comments (e.g. `// @ts-check`, `/* eslint-disable */`) attached to the first statement
    const oldFirst = body[0];
    const newFirst = orderedBody[0];
    if (oldFirst !== newFirst && Array.isArray(oldFirst.comments) && oldFirst.comments.length > 0) {
      const pragmaComments = [];
      const remainingComments = [];
      for (const c of oldFirst.comments) {
        if (c.leading && FILE_PRAGMA_COMMENT_RE.test(c.value)) {
          pragmaComments.push(c);
        } else {
          remainingComments.push(c);
        }
      }
      if (pragmaComments.length > 0) {
        oldFirst.comments = remainingComments;
        newFirst.comments = [...pragmaComments, ...(newFirst.comments ?? [])];
      }
    }

    ast.program.body = orderedBody;
    return print(ast, {}, source);
  },
};
