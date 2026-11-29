/**
 * Codemod: modern-builtins
 *
 * Upgrades legacy index/property/math idioms to modern ES2022/ES2016 built-ins:
 *   1. arr[arr.length - k]                         -> arr.at(-k)
 *   2. Object.prototype.hasOwnProperty.call(o, k)  -> Object.hasOwn(o, k)
 *      ({}).hasOwnProperty.call(o, k)              -> Object.hasOwn(o, k)
 *   3. Math.pow(base, exp)                         -> base ** exp
 */

function isLValueOrReceiverPosition(path) {
  const parent = path.parentPath;
  if (!parent) return false;
  const { node } = path;

  // Assignment / update / delete / loop target
  if (parent.isAssignmentExpression({ left: node })) return true;
  if (parent.isUpdateExpression({ argument: node })) return true;
  if (parent.isUnaryExpression({ operator: 'delete', argument: node })) return true;
  if (parent.isForInStatement({ left: node }) || parent.isForOfStatement({ left: node })) {
    return true;
  }

  // Destructuring assignment pattern target (`[arr[arr.length - 1]] = x`, `({ a: arr[arr.length - 1] } = x)`)
  if (
    parent.isArrayPattern() ||
    parent.isRestElement() ||
    parent.isAssignmentPattern({ left: node }) ||
    (parent.isObjectProperty({ value: node }) && parent.parentPath?.isObjectPattern())
  ) {
    return true;
  }

  // Method call or tagged template receiver (`arr[arr.length - 1]()` changes `this` from `arr` to `undefined`!)
  if (
    parent.isCallExpression({ callee: node }) ||
    parent.isOptionalCallExpression({ callee: node }) ||
    parent.isTaggedTemplateExpression({ tag: node })
  ) {
    return true;
  }

  return false;
}

function containsOptionalAccess(node, t) {
  if (!node) return false;
  if (t.isOptionalMemberExpression(node) || t.isOptionalCallExpression(node)) {
    return true;
  }
  if (t.isMemberExpression(node)) {
    if (node.optional) return true;
    return (
      containsOptionalAccess(node.object, t) ||
      (node.computed && containsOptionalAccess(node.property, t))
    );
  }
  return false;
}

function isHasOwnPropertyCallReceiver(node, scope, t) {
  if (!t.isMemberExpression(node) || node.computed || node.optional) return false;
  if (!t.isIdentifier(node.property, { name: 'hasOwnProperty' })) return false;

  const base = node.object;
  // `({}).hasOwnProperty`
  if (t.isObjectExpression(base) && base.properties.length === 0) {
    return true;
  }

  // `Object.prototype.hasOwnProperty`
  if (
    t.isMemberExpression(base) &&
    !base.computed &&
    !base.optional &&
    t.isIdentifier(base.object, { name: 'Object' }) &&
    !scope.getBinding('Object') &&
    t.isIdentifier(base.property, { name: 'prototype' })
  ) {
    return true;
  }

  return false;
}

function cloneClean(node, t) {
  const cloned = t.cloneNode(node, true);
  if (cloned.extra) {
    delete cloned.extra.parenthesized;
    delete cloned.extra.parenStart;
  }
  return cloned;
}

export default {
  name: 'modern-builtins',
  description:
    'Transforms arr[arr.length - k] into arr.at(-k), hasOwnProperty.call into Object.hasOwn, and Math.pow into **',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (
      !source.includes('.length') &&
      !source.includes('hasOwnProperty') &&
      !source.includes('Math.pow')
    ) {
      return source;
    }

    const { parse, print, traverse, t, isRepeatableExpression } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      MemberExpression: {
        exit(path) {
          const { node } = path;
          if (!node.computed || node.optional) return;
          if (t.isSuper(node.object)) return;
          if (containsOptionalAccess(node.object, t)) return;
          if (!isRepeatableExpression(node.object)) return;
          if (isLValueOrReceiverPosition(path)) return;

          const idx = node.property;
          if (!t.isBinaryExpression(idx, { operator: '-' })) return;

          const { left, right } = idx;
          if (
            !t.isMemberExpression(left) ||
            left.computed ||
            left.optional ||
            !t.isIdentifier(left.property, { name: 'length' }) ||
            !t.isNodesEquivalent(left.object, node.object)
          ) {
            return;
          }

          if (
            !t.isNumericLiteral(right) ||
            !Number.isInteger(right.value) ||
            right.value <= 0
          ) {
            return;
          }

          const replacement = t.callExpression(
            t.memberExpression(t.cloneNode(node.object, true), t.identifier('at'), false),
            [t.unaryExpression('-', t.numericLiteral(right.value), true)]
          );

          if (node.extra?.parenthesized && path.parentPath?.node?.original) {
            path.parentPath.node.original = null;
          }

          path.replaceWith(replacement);
          mutated = true;
        },
      },

      CallExpression: {
        exit(path) {
          const { node, scope } = path;
          if (node.optional) return;
          const { callee, arguments: args } = node;
          if (!t.isMemberExpression(callee) || callee.computed || callee.optional) return;

          // 2. `Object.prototype.hasOwnProperty.call(obj, key)` / `({}).hasOwnProperty.call(obj, key)` -> `Object.hasOwn(obj, key)`
          if (
            t.isIdentifier(callee.property, { name: 'call' }) &&
            args.length === 2 &&
            !args.some((a) => t.isSpreadElement(a) || !t.isExpression(a)) &&
            !scope.getBinding('Object') &&
            isHasOwnPropertyCallReceiver(callee.object, scope, t)
          ) {
            const replacement = t.callExpression(
              t.memberExpression(t.identifier('Object'), t.identifier('hasOwn'), false),
              [t.cloneNode(args[0], true), t.cloneNode(args[1], true)]
            );

            if (node.extra?.parenthesized && path.parentPath?.node?.original) {
              path.parentPath.node.original = null;
            }

            path.replaceWith(replacement);
            mutated = true;
            return;
          }

          // 3. `Math.pow(base, exp)` -> `base ** exp`
          if (
            t.isIdentifier(callee.object, { name: 'Math' }) &&
            !scope.getBinding('Math') &&
            t.isIdentifier(callee.property, { name: 'pow' }) &&
            args.length === 2 &&
            !args.some((a) => t.isSpreadElement(a) || !t.isExpression(a))
          ) {
            const base = cloneClean(args[0], t);
            const exp = cloneClean(args[1], t);

            const replacement = t.binaryExpression('**', base, exp);

            if (node.extra?.parenthesized && path.parentPath?.node?.original) {
              path.parentPath.node.original = null;
            }

            path.replaceWith(replacement);
            mutated = true;
          }
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
