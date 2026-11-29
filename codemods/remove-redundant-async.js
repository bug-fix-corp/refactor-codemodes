/**
 * Codemod: remove-redundant-async
 *
 * 1. Removes redundant `await` in `return await expr;` inside `async` functions when NOT enclosed in a `TryStatement`.
 * 2. When `options.stripAsyncWithoutAwait === true`, strips `async` from functions containing zero `await`,
 *    zero `for await`, zero `throw`, and no explicit Promise expectation by callers or return type annotations.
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

function isEnclosedInTryWithinSameFunction(path, fnPath) {
  let curr = path.parentPath;
  while (curr && curr !== fnPath) {
    if (curr.isTryStatement()) return true;
    curr = curr.parentPath;
  }
  return false;
}

function analyzeOwnAsyncFeatures(fnNode, t) {
  let hasAwait = false;
  let hasForAwait = false;
  let hasThrow = false;

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node !== fnNode && isFunctionNode(node, t)) return;

    if (t.isAwaitExpression(node)) {
      hasAwait = true;
      return;
    }
    if (t.isForOfStatement(node) && node.await) {
      hasForAwait = true;
      return;
    }
    if (t.isThrowStatement(node)) {
      hasThrow = true;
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

  walk(fnNode.body);
  return { hasAwait, hasForAwait, hasThrow };
}

function hasPromiseReturnTypeAnnotation(fnNode, t) {
  const returnType = fnNode.returnType;
  if (!returnType) return false;

  let found = false;
  function walk(node) {
    if (!node || typeof node !== 'object' || found) return;
    if (t.isIdentifier(node, { name: 'Promise' }) || t.isIdentifier(node, { name: 'PromiseLike' })) {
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
  walk(returnType);
  return found;
}

function callersExpectPromise(fnPath, t) {
  let bindingName = null;
  let scopeForBinding = null;

  if (fnPath.isFunctionDeclaration() && fnPath.node.id) {
    bindingName = fnPath.node.id.name;
    scopeForBinding = fnPath.parentPath.scope;
  } else if (
    (fnPath.isFunctionExpression() || fnPath.isArrowFunctionExpression()) &&
    fnPath.parentPath.isVariableDeclarator() &&
    t.isIdentifier(fnPath.parentPath.node.id)
  ) {
    bindingName = fnPath.parentPath.node.id.name;
    scopeForBinding = fnPath.parentPath.scope;
  }

  if (!bindingName || !scopeForBinding) return false;
  const binding = scopeForBinding.getBinding(bindingName);
  if (!binding) return false;

  for (const refPath of binding.referencePaths) {
    const callPath = refPath.parentPath;
    if (!callPath || (!callPath.isCallExpression() && !callPath.isOptionalCallExpression())) {
      continue;
    }
    if (callPath.node.callee !== refPath.node) continue;

    // Check `fn().then(...)` / `fn().catch(...)` / `fn().finally(...)`
    const memberPath = callPath.parentPath;
    if (
      memberPath &&
      (memberPath.isMemberExpression() || memberPath.isOptionalMemberExpression()) &&
      memberPath.node.object === callPath.node &&
      !memberPath.node.computed &&
      t.isIdentifier(memberPath.node.property) &&
      ['then', 'catch', 'finally'].includes(memberPath.node.property.name)
    ) {
      return true;
    }

    // Check `Promise.all([fn()])` / `Promise.race([fn()])` / `Promise.allSettled([fn()])`
    const maybeArrayPath = callPath.parentPath;
    if (maybeArrayPath?.isArrayExpression()) {
      const outerCall = maybeArrayPath.parentPath;
      if (
        outerCall?.isCallExpression() &&
        t.isMemberExpression(outerCall.node.callee) &&
        t.isIdentifier(outerCall.node.callee.object, { name: 'Promise' })
      ) {
        return true;
      }
    }
  }

  return false;
}

export default {
  name: 'remove-redundant-async',
  description:
    'Unwraps redundant `return await expr` outside try/catch blocks and optionally strips unused `async` modifiers',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    stripAsyncWithoutAwait: false,
  },

  transform({ source, options = {}, api }) {
    if (!source.includes('async')) return source;

    const stripAsyncWithoutAwait = options.stripAsyncWithoutAwait === true;
    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;
    const functionsThatOriginallyHadAwait = new WeakSet();

    // First record functions that originally used `await` so unwrapping `return await`
    // does not subsequently drop `async` on a function meant to return a Promise.
    if (stripAsyncWithoutAwait) {
      traverse(ast, {
        Function(path) {
          if (!path.node.async || path.node.generator) return;
          const { hasAwait, hasForAwait } = analyzeOwnAsyncFeatures(path.node, t);
          if (hasAwait || hasForAwait) {
            functionsThatOriginallyHadAwait.add(path.node);
          }
        },
      });
    }

    traverse(ast, {
      ReturnStatement(path) {
        const { node } = path;
        if (!t.isAwaitExpression(node.argument)) return;

        const fnPath = path.getFunctionParent();
        if (!fnPath || !fnPath.node.async || fnPath.node.generator) return;

        // Inside `try { return await x(); } catch / finally`, `await` is required!
        if (isEnclosedInTryWithinSameFunction(path, fnPath)) return;

        node.argument = node.argument.argument;
        mutated = true;
      },

      Function: {
        exit(path) {
          if (!stripAsyncWithoutAwait) return;
          const { node } = path;
          if (!node.async || node.generator) return;
          if (functionsThatOriginallyHadAwait.has(node)) return;
          if (hasPromiseReturnTypeAnnotation(node, t)) return;

          const { hasAwait, hasForAwait, hasThrow } = analyzeOwnAsyncFeatures(node, t);
          if (hasAwait || hasForAwait || hasThrow) return;
          if (callersExpectPromise(path, t)) return;

          node.async = false;
          mutated = true;
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
