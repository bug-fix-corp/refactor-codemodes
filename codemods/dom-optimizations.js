/**
 * Codemod: dom-optimizations
 *
 * Modernizes and optimizes browser DOM operations:
 *   1. `el.parentNode.removeChild(el)` / `el.parentElement.removeChild(el)` -> `el.remove()`
 *   2. `document.querySelector('#valid-id')` -> `document.getElementById('valid-id')`
 *   3. `target.addEventListener('scroll' | 'wheel' | 'touchstart' | 'touchmove', fn)`
 *      -> adds `{ passive: true }` when `fn` is inline and never calls `.preventDefault()`
 *   4. Optional (`textContentOverInnerText: true`): `el.innerText = val` -> `el.textContent = val`
 */

const SIMPLE_ID_SELECTOR_RE = /^#[A-Za-z_][A-Za-z0-9_-]*$/;
const PASSIVE_SCROLL_EVENTS = new Set(['scroll', 'wheel', 'touchstart', 'touchmove']);

function callsPreventDefault(fnBody, t) {
  let found = false;

  function walk(node) {
    if (!node || typeof node !== 'object' || found) return;

    if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
      const callee = node.callee;
      if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
        if (
          (!callee.computed && t.isIdentifier(callee.property, { name: 'preventDefault' })) ||
          (callee.computed && t.isStringLiteral(callee.property, { value: 'preventDefault' }))
        ) {
          found = true;
          return;
        }
      }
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

function isReturnValueConsumed(path) {
  let curr = path;
  while (curr.parentPath) {
    const parentPath = curr.parentPath;
    if (parentPath.isExpressionStatement()) return false;
    if (
      parentPath.isSequenceExpression() &&
      parentPath.node.expressions[parentPath.node.expressions.length - 1] !== curr.node
    ) {
      return false;
    }
    if (parentPath.isLogicalExpression() || parentPath.isConditionalExpression()) {
      curr = parentPath;
      continue;
    }
    return true;
  }
  return false;
}

export default {
  name: 'dom-optimizations',
  description:
    'Rewrites legacy removeChild(), simple ID querySelector(), passive scroll/touch listeners, and optional innerText assignments',
  flavors: ['*'],
  frameworks: ['none', 'lit', 'vue', 'svelte'],
  defaultOptions: {
    textContentOverInnerText: false,
  },

  transform({ source, options = {}, api }) {
    const textContentOverInnerText = options.textContentOverInnerText === true;
    if (
      !source.includes('removeChild') &&
      !source.includes('querySelector') &&
      !source.includes('addEventListener') &&
      !(textContentOverInnerText && source.includes('innerText'))
    ) {
      return source;
    }

    const { parse, print, traverse, t, isRepeatableExpression } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      CallExpression: {
        exit(path) {
          const { node } = path;
          if (node.optional) return;
          if (
            !t.isMemberExpression(node.callee) ||
            node.callee.computed ||
            node.callee.optional ||
            !t.isIdentifier(node.callee.property)
          ) {
            return;
          }

          const methodName = node.callee.property.name;

          // 1. el.parentNode.removeChild(el) / el.parentElement.removeChild(el) -> el.remove()
          if (methodName === 'removeChild' && node.arguments.length === 1) {
            const arg = node.arguments[0];
            const parentObj = node.callee.object;
            if (
              !t.isSpreadElement(arg) &&
              t.isMemberExpression(parentObj) &&
              !parentObj.computed &&
              !parentObj.optional &&
              t.isIdentifier(parentObj.property) &&
              (parentObj.property.name === 'parentNode' ||
                parentObj.property.name === 'parentElement')
            ) {
              const elExpr = parentObj.object;
              if (
                isRepeatableExpression(elExpr) &&
                t.isNodesEquivalent(elExpr, arg) &&
                !isReturnValueConsumed(path)
              ) {
                path.replaceWith(
                  t.callExpression(t.memberExpression(elExpr, t.identifier('remove')), [])
                );
                mutated = true;
                return;
              }
            }
          }

          // 2. document.querySelector('#valid-id') -> document.getElementById('valid-id')
          if (
            methodName === 'querySelector' &&
            node.arguments.length === 1 &&
            t.isIdentifier(node.callee.object, { name: 'document' }) &&
            !path.scope.getBinding('document')
          ) {
            const selArg = node.arguments[0];
            if (t.isStringLiteral(selArg) && SIMPLE_ID_SELECTOR_RE.test(selArg.value)) {
              node.callee.property = t.identifier('getElementById');
              node.arguments[0] = t.stringLiteral(selArg.value.slice(1));
              mutated = true;
              return;
            }
          }

          // 3. target.addEventListener('scroll' | 'wheel' | 'touchstart' | 'touchmove', inlineFn)
          if (methodName === 'addEventListener' && node.arguments.length === 2) {
            const [eventArg, handlerArg] = node.arguments;
            if (
              t.isStringLiteral(eventArg) &&
              PASSIVE_SCROLL_EVENTS.has(eventArg.value) &&
              (t.isArrowFunctionExpression(handlerArg) || t.isFunctionExpression(handlerArg)) &&
              !callsPreventDefault(handlerArg.body, t)
            ) {
              node.arguments.push(
                t.objectExpression([
                  t.objectProperty(t.identifier('passive'), t.booleanLiteral(true)),
                ])
              );
              mutated = true;
            }
          }
        },
      },

      AssignmentExpression(path) {
        if (!textContentOverInnerText) return;
        const { node } = path;
        if (node.operator !== '=') return;
        if (
          t.isMemberExpression(node.left) &&
          !node.left.computed &&
          t.isIdentifier(node.left.property, { name: 'innerText' })
        ) {
          node.left.property = t.identifier('textContent');
          mutated = true;
        }
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
