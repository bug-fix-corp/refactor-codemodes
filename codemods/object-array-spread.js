/**
 * Codemod: object-array-spread
 *
 * Transforms legacy object/array cloning and merging idioms into spread syntax:
 *   Object.assign({}, a, b)        -> { ...a, ...b }
 *   Object.assign({ k: 1 }, obj)   -> { k: 1, ...obj }
 *   [].concat([1, 2], [3])         -> [1, 2, 3]
 *   [].concat(a, b)                -> [...a, ...b] (when options.assumeConcatArgsAreArrays === true)
 *   arr.slice() / arr.slice(0)     -> [...arr]     (when options.sliceToSpread === true)
 *   Array.apply(null, args)        -> [...args]
 */

function hasProtoOrSetter(objExpr, t, checkSetters = false) {
  return objExpr.properties.some((prop) => {
    if (checkSetters && t.isObjectMethod(prop) && prop.kind === 'set') {
      return true;
    }
    if (t.isObjectProperty(prop) && !prop.computed) {
      if (t.isIdentifier(prop.key, { name: '__proto__' })) return true;
      if (t.isStringLiteral(prop.key, { value: '__proto__' })) return true;
    }
    return false;
  });
}

function hasSparseHole(arrExpr) {
  return arrExpr.elements.some((el) => el === null);
}

function isArrayFromCall(node, scope, t) {
  if (!t.isCallExpression(node) || node.optional) return false;
  const { callee } = node;
  return (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    !callee.optional &&
    t.isIdentifier(callee.object, { name: 'Array' }) &&
    !scope.getBinding('Array') &&
    t.isIdentifier(callee.property, { name: 'from' }) &&
    node.arguments.length >= 1
  );
}

function isArrayConstructorCall(node, scope, t) {
  if (!t.isCallExpression(node) && !t.isNewExpression(node)) return false;
  return t.isIdentifier(node.callee, { name: 'Array' }) && !scope.getBinding('Array');
}

function isNullOrUndefined(node, scope, t) {
  if (t.isNullLiteral(node)) return true;
  if (t.isIdentifier(node, { name: 'undefined' }) && !scope.getBinding('undefined')) {
    return true;
  }
  if (t.isUnaryExpression(node, { operator: 'void' })) return true;
  return false;
}

export default {
  name: 'object-array-spread',
  description:
    'Transforms Object.assign({ ... }, a), [].concat(...), Array.apply(null, args), and optional arr.slice() into spread syntax',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    assumeConcatArgsAreArrays: false,
    sliceToSpread: false,
  },

  transform({ source, options = {}, api }) {
    if (
      !source.includes('assign') &&
      !source.includes('concat') &&
      !source.includes('apply') &&
      !(options.sliceToSpread && source.includes('slice'))
    ) {
      return source;
    }

    const { parse, print, traverse, t } = api;
    const assumeConcatArgsAreArrays = Boolean(options.assumeConcatArgsAreArrays);
    const sliceToSpread = Boolean(options.sliceToSpread);

    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      CallExpression: {
        exit(path) {
          const { node, scope } = path;
          if (node.optional) return;
          const { callee, arguments: args } = node;
          if (!t.isMemberExpression(callee) || callee.computed || callee.optional) return;

          const propName = t.isIdentifier(callee.property) ? callee.property.name : null;
          if (!propName) return;

          // 1. `Object.assign({ ... }, a, b)` -> `{ ...existing, ...a, ...b }`
          if (
            propName === 'assign' &&
            t.isIdentifier(callee.object, { name: 'Object' }) &&
            !scope.getBinding('Object') &&
            args.length >= 1 &&
            t.isObjectExpression(args[0])
          ) {
            // Never transform if any arg is a SpreadElement (`Object.assign({}, ...list)`)
            if (args.some((arg) => t.isSpreadElement(arg) || !t.isExpression(arg))) return;
            // First arg must not define setters (`Object.assign` triggers setters; spread defines own props)
            if (hasProtoOrSetter(args[0], t, true)) return;
            // Subsequent inline object literals must not have `__proto__` (different semantics in literal vs assign)
            for (let i = 1; i < args.length; i++) {
              if (t.isObjectExpression(args[i]) && hasProtoOrSetter(args[i], t, false)) {
                return;
              }
            }

            const properties = [];
            for (let i = 0; i < args.length; i++) {
              const arg = args[i];
              if (t.isObjectExpression(arg)) {
                for (const p of arg.properties) {
                  properties.push(t.cloneNode(p, true));
                }
              } else {
                properties.push(t.spreadElement(t.cloneNode(arg, true)));
              }
            }

            if (node.extra?.parenthesized && path.parentPath?.node?.original) {
              path.parentPath.node.original = null;
            }
            path.replaceWith(t.objectExpression(properties));
            mutated = true;
            return;
          }

          // 2. `[].concat(...)` or `[1, 2].concat(...)` -> `[...]`
          if (propName === 'concat' && t.isArrayExpression(callee.object)) {
            if (hasSparseHole(callee.object)) return;

            const elements = callee.object.elements.map((el) => t.cloneNode(el, true));

            for (const arg of args) {
              // `[].concat(...items)` flattens 1 level if items is array-of-arrays; NOT equivalent to `[...items]`!
              if (t.isSpreadElement(arg) || !t.isExpression(arg)) return;

              if (t.isArrayExpression(arg)) {
                if (hasSparseHole(arg)) return;
                for (const el of arg.elements) {
                  elements.push(t.cloneNode(el, true));
                }
              } else if (isArrayFromCall(arg, scope, t)) {
                elements.push(t.spreadElement(t.cloneNode(arg, true)));
              } else if (
                assumeConcatArgsAreArrays &&
                !t.isLiteral(arg) &&
                !t.isObjectExpression(arg) &&
                !t.isArrowFunctionExpression(arg) &&
                !t.isFunctionExpression(arg)
              ) {
                elements.push(t.spreadElement(t.cloneNode(arg, true)));
              } else {
                // Unknown scalar vs array argument (`[].concat(x)` could be `x = 1` -> `[1]` vs TypeError)
                return;
              }
            }

            if (node.extra?.parenthesized && path.parentPath?.node?.original) {
              path.parentPath.node.original = null;
            }
            path.replaceWith(t.arrayExpression(elements));
            mutated = true;
            return;
          }

          // 3. `Array.apply(null, args)` / `Array.prototype.slice.call(args)`? Spec: `Array.apply(null, args)` -> `[...args]`
          if (
            propName === 'apply' &&
            t.isIdentifier(callee.object, { name: 'Array' }) &&
            !scope.getBinding('Array') &&
            args.length === 2 &&
            isNullOrUndefined(args[0], scope, t) &&
            t.isExpression(args[1]) &&
            !t.isObjectExpression(args[1]) &&
            !t.isArrayExpression(args[1]) &&
            !isArrayConstructorCall(args[1], scope, t)
          ) {
            if (node.extra?.parenthesized && path.parentPath?.node?.original) {
              path.parentPath.node.original = null;
            }
            path.replaceWith(t.arrayExpression([t.spreadElement(t.cloneNode(args[1], true))]));
            mutated = true;
            return;
          }

          // 4. `arr.slice()` / `arr.slice(0)` -> `[...arr]` when `options.sliceToSpread === true`
          if (
            sliceToSpread &&
            propName === 'slice' &&
            !t.isSuper(callee.object) &&
            !t.isStringLiteral(callee.object) &&
            !t.isTemplateLiteral(callee.object) &&
            (args.length === 0 ||
              (args.length === 1 && t.isNumericLiteral(args[0], { value: 0 })))
          ) {
            if (node.extra?.parenthesized && path.parentPath?.node?.original) {
              path.parentPath.node.original = null;
            }
            path.replaceWith(
              t.arrayExpression([t.spreadElement(t.cloneNode(callee.object, true))])
            );
            mutated = true;
          }
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
