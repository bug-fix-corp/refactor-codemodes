/**
 * Codemod: object-shorthand
 *
 * Transforms ES5 object literal properties and function expressions into ES6 shorthand:
 *   { a: a }                  -> { a }
 *   { fn: function(x) {} }    -> { fn(x) {} }
 *   { fn: async function*() } -> { async *fn() }
 */

function hasIllegalMethodConstructs(fnPath, t) {
  const fnNode = fnPath.node;

  // 1. Named function expression whose own name is referenced inside its body
  if (fnNode.id) {
    const ownBinding = fnPath.scope.getOwnBinding(fnNode.id.name);
    if (ownBinding && (ownBinding.referenced || ownBinding.constantViolations.length > 0)) {
      return true;
    }
  }

  // 2. Check for `super`, `new.target`, or `eval` inside THIS function (ignoring nested functions/classes)
  let unsafe = false;
  fnPath.get('body').traverse({
    Function(innerPath) {
      // Arrow functions share `super` and `new.target` with enclosing function, so DO traverse arrows;
      // skip non-arrow nested functions since they establish their own `this` / `new.target` / `super`!
      if (!innerPath.isArrowFunctionExpression()) {
        innerPath.skip();
      }
    },
    Class(innerPath) {
      innerPath.skip();
    },
    Super(superPath) {
      unsafe = true;
      superPath.stop();
    },
    MetaProperty(metaPath) {
      if (
        t.isIdentifier(metaPath.node.meta, { name: 'new' }) &&
        t.isIdentifier(metaPath.node.property, { name: 'target' })
      ) {
        unsafe = true;
        metaPath.stop();
      }
    },
    CallExpression(callPath) {
      // If `eval` is present and the function had a name, `eval` might reference `fnNode.id`
      if (fnNode.id && t.isIdentifier(callPath.node.callee, { name: 'eval' })) {
        unsafe = true;
        callPath.stop();
      }
    },
  });

  return unsafe;
}

function isProtoKey(propNode, t) {
  if (propNode.computed) return false;
  if (t.isIdentifier(propNode.key, { name: '__proto__' })) return true;
  if (t.isStringLiteral(propNode.key, { value: '__proto__' })) return true;
  return false;
}

export default {
  name: 'object-shorthand',
  description:
    'Transforms { a: a } into { a } and { fn: function() {} } into concise { fn() {} } methods',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes(':')) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      ObjectProperty(path) {
        const { node } = path;

        // 1. Identifier property shorthand: `{ a: a }` -> `{ a }` (also handles patterns)
        if (
          !node.computed &&
          !node.shorthand &&
          !isProtoKey(node, t) &&
          t.isIdentifier(node.key) &&
          t.isIdentifier(node.value) &&
          node.key.name === node.value.name
        ) {
          node.shorthand = true;
          mutated = true;
          return;
        }

        // 2. Method shorthand: `{ fn: function(...) { ... } }` -> `{ fn(...) { ... } }`
        // Only valid inside ObjectExpression (never inside destructuring ObjectPattern)
        // Never convert ArrowFunctionExpression (`this` / `arguments` semantics differ!)
        if (
          path.parentPath.isObjectExpression() &&
          t.isFunctionExpression(node.value) &&
          !isProtoKey(node, t)
        ) {
          const validKey =
            node.computed ||
            t.isIdentifier(node.key) ||
            t.isStringLiteral(node.key) ||
            t.isNumericLiteral(node.key) ||
            t.isBigIntLiteral(node.key);
          if (!validKey) return;

          const fnPath = path.get('value');
          if (hasIllegalMethodConstructs(fnPath, t)) return;

          const fn = node.value;
          const methodNode = t.objectMethod(
            'method',
            node.key,
            fn.params,
            fn.body,
            Boolean(node.computed),
            Boolean(fn.generator),
            Boolean(fn.async)
          );

          if (fn.typeParameters) {
            methodNode.typeParameters = t.cloneNode(fn.typeParameters, true);
          }
          if (fn.returnType) {
            methodNode.returnType = t.cloneNode(fn.returnType, true);
          }
          if (node.decorators) {
            methodNode.decorators = node.decorators.map((d) => t.cloneNode(d, true));
          }
          if (node.comments) {
            methodNode.comments = node.comments;
          }
          if (node.leadingComments) {
            methodNode.leadingComments = node.leadingComments;
          }
          if (node.trailingComments) {
            methodNode.trailingComments = node.trailingComments;
          }

          path.replaceWith(methodNode);
          mutated = true;
        }
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
