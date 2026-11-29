/**
 * Codemod: dead-code-cleanup
 *
 * Cleans up dead and debug-only statements safely:
 *   1. Removes `debugger;` statements.
 *   2. Removes unreachable statements in a `BlockStatement` following `return`, `throw`,
 *      `break`, or `continue` (preserving hoisted `FunctionDeclaration` and `var` declarations!).
 *   3. Simplifies constant `if (false) { ... }` and `if (true) { ... }` branches.
 *   4. When `options.stripConsoleLog === true`, removes standalone `console.log(...)` and `console.debug(...)`.
 */

function isFunctionNode(node, t) {
  return (
    t.isFunctionDeclaration(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  );
}

/**
 * Check whether a statement or subtree contains hoisted `var` or `FunctionDeclaration`
 * bindings within the current function scope (stopping at nested function boundaries).
 */
function containsHoistedDeclaration(node, t) {
  let found = false;

  function walk(curr) {
    if (!curr || typeof curr !== 'object' || found) return;

    if (t.isVariableDeclaration(curr, { kind: 'var' }) || t.isFunctionDeclaration(curr)) {
      found = true;
      return;
    }

    if (curr !== node && isFunctionNode(curr, t)) return;

    for (const key of t.VISITOR_KEYS[curr.type] || []) {
      const child = curr[key];
      if (Array.isArray(child)) {
        for (const item of child) walk(item);
      } else if (child && typeof child.type === 'string') {
        walk(child);
      }
    }
  }

  walk(node);
  return found;
}

function isTerminatingStatement(stmt, t) {
  return (
    t.isReturnStatement(stmt) ||
    t.isThrowStatement(stmt) ||
    t.isBreakStatement(stmt) ||
    t.isContinueStatement(stmt)
  );
}

function canUnwrapBlockIntoParent(blockNode, ifPath, t) {
  if (!ifPath.inList) return false;
  const parentScope = ifPath.scope;

  for (const stmt of blockNode.body) {
    if (
      (t.isVariableDeclaration(stmt) && stmt.kind !== 'var') ||
      t.isFunctionDeclaration(stmt) ||
      t.isClassDeclaration(stmt)
    ) {
      for (const name of Object.keys(t.getBindingIdentifiers(stmt))) {
        if (parentScope.hasOwnBinding(name)) {
          return false;
        }
      }
    }
  }
  return true;
}

function removeStatementSafely(path, t) {
  if (path.inList) {
    path.remove();
  } else {
    path.replaceWith(t.emptyStatement());
  }
}

export default {
  name: 'dead-code-cleanup',
  description:
    'Removes debugger statements, unreachable code after return/throw/break/continue, constant if(true)/if(false), and optional console.log/debug',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    stripConsoleLog: false,
  },

  transform({ source, options = {}, api }) {
    const stripConsoleLog = options.stripConsoleLog === true;
    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      DebuggerStatement(path) {
        removeStatementSafely(path, t);
        mutated = true;
      },

      ExpressionStatement(path) {
        if (!stripConsoleLog) return;

        const expr = path.node.expression;
        if (!t.isCallExpression(expr) || expr.optional) return;
        if (
          !t.isMemberExpression(expr.callee) ||
          expr.callee.computed ||
          expr.callee.optional ||
          !t.isIdentifier(expr.callee.object, { name: 'console' }) ||
          !t.isIdentifier(expr.callee.property)
        ) {
          return;
        }

        const method = expr.callee.property.name;
        if (method !== 'log' && method !== 'debug') return;
        if (path.scope.getBinding('console')) return;

        removeStatementSafely(path, t);
        mutated = true;
      },

      IfStatement: {
        exit(path) {
          const { node } = path;
          if (!t.isBooleanLiteral(node.test)) return;

          if (node.test.value === false) {
            // Do not discard dead branch if it declares hoisted `var` or `function`
            if (containsHoistedDeclaration(node.consequent, t)) return;

            if (!node.alternate) {
              if (path.inList) {
                path.remove();
              } else {
                path.replaceWith(t.blockStatement([]));
              }
              mutated = true;
              return;
            }

            if (t.isBlockStatement(node.alternate) && canUnwrapBlockIntoParent(node.alternate, path, t)) {
              path.replaceWithMultiple(node.alternate.body);
            } else {
              path.replaceWith(node.alternate);
            }
            mutated = true;
            return;
          }

          if (node.test.value === true) {
            if (node.alternate && containsHoistedDeclaration(node.alternate, t)) return;

            if (
              t.isBlockStatement(node.consequent) &&
              canUnwrapBlockIntoParent(node.consequent, path, t)
            ) {
              if (node.comments && node.consequent.body.length > 0) {
                node.consequent.body[0].comments = [
                  ...node.comments,
                  ...(node.consequent.body[0].comments || []),
                ];
              }
              path.replaceWithMultiple(node.consequent.body);
            } else {
              path.replaceWith(node.consequent);
            }
            mutated = true;
          }
        },
      },

      BlockStatement: {
        exit(path) {
          const body = path.node.body;
          if (body.length < 2) return;

          let terminated = false;
          let blockChanged = false;
          const nextBody = [];

          for (const stmt of body) {
            if (!terminated) {
              nextBody.push(stmt);
              if (isTerminatingStatement(stmt, t)) {
                terminated = true;
              }
              continue;
            }

            // Preserve hoisted `FunctionDeclaration` and `var` declarations for JS hoisting safety
            if (
              t.isFunctionDeclaration(stmt) ||
              t.isVariableDeclaration(stmt, { kind: 'var' }) ||
              containsHoistedDeclaration(stmt, t)
            ) {
              nextBody.push(stmt);
            } else {
              blockChanged = true;
            }
          }

          if (blockChanged) {
            path.node.body = nextBody;
            mutated = true;
          }
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
