/**
 * Codemod: promises-to-async-await
 *
 * Transforms functions whose body is a single `return promiseExpr.then((val) => { ... })`
 * (with optional `.catch((err) => { ... })`, 1-arg arrow callbacks without nested `.then` chains)
 * into an `async` function using `const val = await promiseExpr;` (and `try/catch` if `.catch` is present).
 */

function isMethodCallWithName(node, name, t) {
  return (
    t.isCallExpression(node) &&
    !node.optional &&
    t.isMemberExpression(node.callee) &&
    !node.callee.computed &&
    !node.callee.optional &&
    t.isIdentifier(node.callee.property, { name })
  );
}

function isSupportedParam(param, t) {
  return (
    t.isIdentifier(param) ||
    t.isObjectPattern(param) ||
    t.isArrayPattern(param) ||
    t.isAssignmentPattern(param)
  );
}

function containsNestedPromiseChain(node, t) {
  let found = false;

  function walk(curr) {
    if (!curr || typeof curr !== 'object' || found) return;
    if (
      (t.isCallExpression(curr) || t.isOptionalCallExpression(curr)) &&
      (t.isMemberExpression(curr.callee) || t.isOptionalMemberExpression(curr.callee)) &&
      !curr.callee.computed &&
      t.isIdentifier(curr.callee.property) &&
      ['then', 'catch', 'finally'].includes(curr.callee.property.name)
    ) {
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

function collectIdentifiers(node, t) {
  const names = new Set();

  function walk(curr) {
    if (!curr || typeof curr !== 'object') return;
    if (t.isIdentifier(curr)) {
      names.add(curr.name);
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
  return names;
}

function extractSimpleReturnedExpr(arrowFn, t) {
  if (!t.isBlockStatement(arrowFn.body)) {
    return arrowFn.body;
  }
  if (arrowFn.body.body.length === 1 && t.isReturnStatement(arrowFn.body.body[0])) {
    return arrowFn.body.body[0].argument ?? t.identifier('undefined');
  }
  return null;
}

function callbackBodyToStatements(arrowFn, t) {
  if (t.isBlockStatement(arrowFn.body)) {
    return [...arrowFn.body.body];
  }
  return [t.returnStatement(arrowFn.body)];
}

function isPromiseCallbackArgument(fnPath, t) {
  const parent = fnPath.parentPath;
  if (!parent || (!parent.isCallExpression() && !parent.isOptionalCallExpression())) {
    return false;
  }
  if (!parent.node.arguments.includes(fnPath.node)) return false;
  const callee = parent.node.callee;
  return (
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    !callee.computed &&
    t.isIdentifier(callee.property) &&
    ['then', 'catch', 'finally'].includes(callee.property.name)
  );
}

function isEligibleTargetFunction(fnPath, t) {
  const fnNode = fnPath.node;
  if (fnNode.generator) return false;
  if (isPromiseCallbackArgument(fnPath, t)) return false;
  if (
    (t.isObjectMethod(fnNode) || t.isClassMethod(fnNode) || t.isClassPrivateMethod(fnNode)) &&
    fnNode.kind !== 'method'
  ) {
    return false;
  }
  return true;
}

export default {
  name: 'promises-to-async-await',
  description:
    'Refactors single-return `.then()` / `.catch()` Promise chains into `async` / `await` functions',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('.then')) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      Function: {
        exit(path) {
          const fnNode = path.node;
          if (!isEligibleTargetFunction(path, t)) return;

          // Extract single returned expression from block body or concise arrow body
          let retExpr = null;
          let returnComments = null;

          if (t.isBlockStatement(fnNode.body)) {
            if (fnNode.body.body.length !== 1) return;
            const onlyStmt = fnNode.body.body[0];
            if (!t.isReturnStatement(onlyStmt) || !onlyStmt.argument) return;
            retExpr = onlyStmt.argument;
            returnComments = onlyStmt.comments;
          } else if (t.isArrowFunctionExpression(fnNode)) {
            retExpr = fnNode.body;
          } else {
            return;
          }

          // Unwrap optional trailing `.catch((err) => ...)`
          let catchCallback = null;
          let chainTail = retExpr;

          if (isMethodCallWithName(chainTail, 'catch', t)) {
            if (chainTail.arguments.length !== 1) return;
            const candidateCatch = chainTail.arguments[0];
            if (
              !t.isArrowFunctionExpression(candidateCatch) ||
              candidateCatch.generator ||
              candidateCatch.async ||
              candidateCatch.params.length > 1
            ) {
              return;
            }
            if (
              candidateCatch.params.length === 1 &&
              (t.isAssignmentPattern(candidateCatch.params[0]) ||
                !isSupportedParam(candidateCatch.params[0], t))
            ) {
              return;
            }
            if (containsNestedPromiseChain(candidateCatch.body, t)) return;

            catchCallback = candidateCatch;
            chainTail = chainTail.callee.object;
          }

          // Collect 1-arg `.then(cb)` chain steps
          const thenCallbacks = [];
          let curr = chainTail;
          while (isMethodCallWithName(curr, 'then', t)) {
            // Abort on `.then(onFulfilled, onRejected)` 2-argument form!
            if (curr.arguments.length !== 1) return;
            const cb = curr.arguments[0];
            if (
              !t.isArrowFunctionExpression(cb) ||
              cb.generator ||
              cb.async ||
              cb.params.length > 1
            ) {
              return;
            }
            if (cb.params.length === 1 && !isSupportedParam(cb.params[0], t)) {
              return;
            }
            if (containsNestedPromiseChain(cb.body, t)) return;

            thenCallbacks.unshift(cb);
            curr = curr.callee.object;
          }

          if (thenCallbacks.length === 0) return;

          // Ensure base expression does not contain unparsed `.then`/`.catch`/`.finally`
          const basePromiseExpr = curr;
          if (containsNestedPromiseChain(basePromiseExpr, t)) return;

          // Intermediate `.then` callbacks (if >1 chained `.then`s) must be simple single-expression steps
          for (let i = 0; i < thenCallbacks.length - 1; i++) {
            if (!extractSimpleReturnedExpr(thenCallbacks[i], t)) {
              return;
            }
          }

          // Track declared bindings to prevent shadowing/TDZ collisions with outer params
          const takenBindings = new Set();
          for (const param of fnNode.params) {
            for (const name of Object.keys(t.getBindingIdentifiers(param))) {
              takenBindings.add(name);
            }
          }

          const awaitStatements = [];
          let currentAwaitedExpr = basePromiseExpr;

          for (let i = 0; i < thenCallbacks.length; i++) {
            const cb = thenCallbacks[i];
            const isLast = i === thenCallbacks.length - 1;

            if (cb.params.length === 1) {
              const cbParam = cb.params[0];
              const paramBindingNames = Object.keys(t.getBindingIdentifiers(cbParam));
              const exprIds = collectIdentifiers(currentAwaitedExpr, t);

              for (const bName of paramBindingNames) {
                if (takenBindings.has(bName) || exprIds.has(bName)) {
                  return;
                }
              }
              for (const bName of paramBindingNames) {
                takenBindings.add(bName);
              }

              // Handle default parameter `(val = def) => ...` vs plain `val => ...`
              if (t.isAssignmentPattern(cbParam)) {
                return;
              }

              awaitStatements.push(
                t.variableDeclaration('const', [
                  t.variableDeclarator(cbParam, t.awaitExpression(currentAwaitedExpr)),
                ])
              );
            } else {
              awaitStatements.push(t.expressionStatement(t.awaitExpression(currentAwaitedExpr)));
            }

            if (isLast) {
              const tailStmts = callbackBodyToStatements(cb, t);
              // Check top-level lexical bindings in callback body against takenBindings
              for (const stmt of tailStmts) {
                if (
                  t.isVariableDeclaration(stmt) ||
                  t.isFunctionDeclaration(stmt) ||
                  t.isClassDeclaration(stmt)
                ) {
                  for (const name of Object.keys(t.getBindingIdentifiers(stmt))) {
                    if (takenBindings.has(name)) return;
                    takenBindings.add(name);
                  }
                }
              }
              awaitStatements.push(...tailStmts);
            } else {
              currentAwaitedExpr = extractSimpleReturnedExpr(cb, t);
            }
          }

          let finalBodyStatements;
          if (catchCallback) {
            const catchParam =
              catchCallback.params.length === 1 ? catchCallback.params[0] : null;
            const catchStmts = callbackBodyToStatements(catchCallback, t);
            const tryStmt = t.tryStatement(
              t.blockStatement(awaitStatements),
              t.catchClause(catchParam, t.blockStatement(catchStmts))
            );
            tryStmt.comments = returnComments;
            finalBodyStatements = [tryStmt];
          } else {
            if (returnComments && awaitStatements.length > 0) {
              awaitStatements[0].comments = [
                ...(returnComments || []),
                ...(awaitStatements[0].comments || []),
              ];
            }
            finalBodyStatements = awaitStatements;
          }

          fnNode.async = true;
          fnNode.body = t.blockStatement(finalBodyStatements);
          mutated = true;
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
