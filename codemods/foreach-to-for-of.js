/**
 * Codemod: foreach-to-for-of
 *
 * Converts statement-level `arr.forEach((item) => { ... })` / `arr.forEach(function(item) { ... })`
 * (single parameter, no `thisArg`, non-optional chain) into `for (const item of arr) { ... }`
 * (using `let` when `item` is reassigned, and converting bare `return;` into `continue;`).
 */

function hasOptionalChain(node, t) {
  let curr = node;
  while (curr) {
    if (t.isOptionalMemberExpression(curr) || t.isOptionalCallExpression(curr)) {
      return true;
    }
    if (t.isMemberExpression(curr)) {
      curr = curr.object;
    } else if (t.isCallExpression(curr)) {
      curr = curr.callee;
    } else {
      break;
    }
  }
  return false;
}

function isFunctionBoundary(node, t) {
  return (
    t.isFunctionDeclaration(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  );
}

function isNonArrowFunctionBoundary(node, t) {
  return (
    t.isFunctionDeclaration(node) ||
    t.isFunctionExpression(node) ||
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  );
}

/**
 * Check whether a plain `function(item)` callback references `this`, `arguments`,
 * `super`, or `new.target` in its own dynamic context (including inside nested arrows).
 */
function referencesDynamicContext(fnBody, t) {
  let found = false;

  function walk(node) {
    if (!node || typeof node !== 'object' || found) return;
    if (isNonArrowFunctionBoundary(node, t)) return;

    if (t.isThisExpression(node) || t.isSuper(node) || t.isMetaProperty(node)) {
      found = true;
      return;
    }
    if (t.isIdentifier(node, { name: 'arguments' })) {
      found = true;
      return;
    }

    for (const key of t.VISITOR_KEYS[node.type] || []) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) walk(item);
      } else if (child && typeof child.type === 'string') {
        walk(child);
      }
    }
  }

  walk(fnBody);
  return found;
}

/**
 * Inspect top-level control flow inside callback body (stopping at nested functions):
 * - Reject if `return expr;` (with argument) exists
 * - Reject if `return;` appears inside a nested loop (where `continue;` would target the inner loop!)
 * - Collect bare `ReturnStatement` nodes to turn into `ContinueStatement`
 */
function inspectControlFlow(blockNode, t) {
  const bareReturns = [];
  let invalid = false;

  function walk(node, loopDepth) {
    if (!node || typeof node !== 'object' || invalid) return;
    if (isFunctionBoundary(node, t)) return;

    if (t.isReturnStatement(node)) {
      if (node.argument !== null || loopDepth > 0) {
        invalid = true;
      } else {
        bareReturns.push(node);
      }
      return;
    }

    const nextLoopDepth = t.isLoop(node) ? loopDepth + 1 : loopDepth;

    for (const key of t.VISITOR_KEYS[node.type] || []) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) walk(item, nextLoopDepth);
      } else if (child && typeof child.type === 'string') {
        walk(child, nextLoopDepth);
      }
    }
  }

  walk(blockNode, 0);
  return { valid: !invalid, bareReturns };
}

function isAnyBindingMutated(callbackPath, bindingNames) {
  for (const name of bindingNames) {
    const binding = callbackPath.scope.getBinding(name);
    if (binding && !binding.constant) {
      return true;
    }
  }
  return false;
}

function referencesIdentifier(node, targetName, t) {
  let found = false;

  function walk(curr) {
    if (!curr || typeof curr !== 'object' || found) return;
    if (t.isIdentifier(curr, { name: targetName })) {
      found = true;
      return;
    }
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

export default {
  name: 'foreach-to-for-of',
  description:
    'Transforms statement-level single-arg arr.forEach(item => { ... }) calls into for (const item of arr) loops',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('.forEach')) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      ExpressionStatement: {
        exit(path) {
          const callExpr = path.node.expression;
          if (!t.isCallExpression(callExpr) || callExpr.optional) return;
          if (hasOptionalChain(callExpr.callee, t)) return;

          if (
            !t.isMemberExpression(callExpr.callee) ||
            callExpr.callee.computed ||
            callExpr.callee.optional ||
            !t.isIdentifier(callExpr.callee.property, { name: 'forEach' })
          ) {
            return;
          }

          // Must have 1 argument only (no `thisArg` 2nd arg)
          if (callExpr.arguments.length !== 1) return;

          const iterable = callExpr.callee.object;
          // Sparse array literals skip holes in forEach but iterate undefined in for-of
          if (t.isArrayExpression(iterable) && iterable.elements.some((el) => el === null)) {
            return;
          }

          const callbackPath = path.get('expression.arguments.0');
          const callback = callbackPath.node;
          if (!t.isArrowFunctionExpression(callback) && !t.isFunctionExpression(callback)) {
            return;
          }

          // Skip async/generator callbacks
          if (callback.async || callback.generator) return;

          // Must have exactly 1 parameter, and cannot be RestElement or AssignmentPattern (`const x = 1 of arr` is invalid syntax)
          if (callback.params.length !== 1) return;
          const param = callback.params[0];
          if (
            !t.isIdentifier(param) &&
            !t.isObjectPattern(param) &&
            !t.isArrayPattern(param)
          ) {
            return;
          }

          // Named FunctionExpression referenced recursively cannot be unwrapped
          if (
            t.isFunctionExpression(callback) &&
            callback.id &&
            referencesIdentifier(callback.body, callback.id.name, t)
          ) {
            return;
          }

          // Plain `function(item)` must not reference `this`, `arguments`, `super`, or `new.target`
          if (t.isFunctionExpression(callback) && referencesDynamicContext(callback.body, t)) {
            return;
          }

          const bindingIds = Object.keys(t.getBindingIdentifiers(param));
          const declKind = isAnyBindingMutated(callbackPath, bindingIds) ? 'let' : 'const';

          // Build loop body block (supporting both block-bodied callbacks and concise expression arrows)
          let loopBody;
          if (t.isBlockStatement(callback.body)) {
            loopBody = callback.body;
          } else {
            loopBody = t.blockStatement([t.expressionStatement(callback.body)]);
          }

          const { valid, bareReturns } = inspectControlFlow(loopBody, t);
          if (!valid) return;

          // Replace bare `return;` statements with `continue;` inside the body
          if (bareReturns.length > 0) {
            function makeSingleLineIfContinue(ifNode) {
              const tpl = parse('while (1) { if (x) continue; }').program.body[0].body.body[0];
              tpl.test = ifNode.test;
              tpl.comments = ifNode.comments;
              return tpl;
            }

            function isSingleLineBareIfReturn(stmt) {
              return (
                t.isIfStatement(stmt) &&
                !stmt.alternate &&
                t.isReturnStatement(stmt.consequent) &&
                stmt.consequent.argument === null &&
                stmt.loc &&
                stmt.consequent.loc &&
                stmt.loc.start.line === stmt.consequent.loc.end.line
              );
            }

            function replaceReturns(node) {
              if (!node || typeof node !== 'object') return;
              if (isFunctionBoundary(node, t)) return;

              for (const key of t.VISITOR_KEYS[node.type] || []) {
                const child = node[key];
                if (Array.isArray(child)) {
                  for (let i = 0; i < child.length; i++) {
                    if (isSingleLineBareIfReturn(child[i])) {
                      child[i] = makeSingleLineIfContinue(child[i]);
                    } else if (t.isReturnStatement(child[i]) && child[i].argument === null) {
                      const cont = t.continueStatement();
                      cont.comments = child[i].comments;
                      child[i] = cont;
                    } else {
                      replaceReturns(child[i]);
                    }
                  }
                } else if (child && typeof child.type === 'string') {
                  if (isSingleLineBareIfReturn(child)) {
                    node[key] = makeSingleLineIfContinue(child);
                  } else if (t.isReturnStatement(child) && child.argument === null) {
                    const cont = t.continueStatement();
                    cont.comments = child.comments;
                    node[key] = cont;
                  } else {
                    replaceReturns(child);
                  }
                }
              }
            }

            replaceReturns(loopBody);
          }

          const forOfStmt = t.forOfStatement(
            t.variableDeclaration(declKind, [t.variableDeclarator(param)]),
            iterable,
            loopBody
          );
          forOfStmt.comments = path.node.comments;

          path.replaceWith(forOfStmt);
          mutated = true;
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
