/**
 * Codemod: array-method-optimizations
 *
 * Optimizes chained array method patterns into direct, allocation-free equivalents:
 *   - arr.filter(fn)[0]               -> arr.find(fn)
 *   - arr.filter(fn).length > 0       -> arr.some(fn)
 *   - arr.filter(fn).length !== 0     -> arr.some(fn)
 *   - arr.filter(fn).length >= 1      -> arr.some(fn)
 *   - arr.filter(fn).length === 0     -> !arr.some(fn)
 *   - arr.map(fn).flat()              -> arr.flatMap(fn)
 *   - x.indexOf(item) !== -1 / > -1 / >= 0 -> x.includes(item)
 *   - x.indexOf(item) === -1 / < 0    -> !x.includes(item)
 */

function getStaticNumber(node, t) {
  if (t.isNumericLiteral(node)) {
    return node.value;
  }
  if (
    t.isUnaryExpression(node, { prefix: true }) &&
    (node.operator === '-' || node.operator === '+') &&
    t.isNumericLiteral(node.argument)
  ) {
    return node.operator === '-' ? -node.argument.value : node.argument.value;
  }
  return null;
}

function isMethodCall(node, methodName, minArgs, maxArgs, t) {
  if (!t.isCallExpression(node) || node.optional) return false;
  if (!t.isMemberExpression(node.callee) || node.callee.computed || node.callee.optional) {
    return false;
  }
  if (!t.isIdentifier(node.callee.property, { name: methodName })) return false;
  const argCount = node.arguments.length;
  if (argCount < minArgs || argCount > maxArgs) return false;
  return node.arguments.every((arg) => !t.isSpreadElement(arg));
}

function isMutationTarget(path) {
  const parentPath = path.parentPath;
  if (!parentPath) return false;
  const parent = parentPath.node;

  if (parentPath.isAssignmentExpression() && parent.left === path.node) return true;
  if (parentPath.isUpdateExpression() && parent.argument === path.node) return true;
  if (parentPath.isUnaryExpression({ operator: 'delete' }) && parent.argument === path.node) {
    return true;
  }
  if (
    (parentPath.isForInStatement() || parentPath.isForOfStatement()) &&
    parent.left === path.node
  ) {
    return true;
  }
  if (
    parentPath.isArrayPattern() ||
    parentPath.isRestElement() ||
    (parentPath.isAssignmentPattern() && parent.left === path.node) ||
    (parentPath.isObjectProperty() &&
      parent.value === path.node &&
      parentPath.parentPath?.isObjectPattern())
  ) {
    return true;
  }
  return false;
}

function flipOperator(operator) {
  switch (operator) {
    case '<':
      return '>';
    case '<=':
      return '>=';
    case '>':
      return '<';
    case '>=':
      return '<=';
    default:
      return operator;
  }
}

export default {
  name: 'array-method-optimizations',
  description:
    'Replaces filter()[0], filter().length, map().flat(), and indexOf() comparisons with find(), some(), flatMap(), and includes()',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (
      !source.includes('.filter') &&
      !source.includes('.flat') &&
      !source.includes('.indexOf')
    ) {
      return source;
    }

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      MemberExpression: {
        exit(path) {
          const { node } = path;
          if (!node.computed || node.optional) return;
          if (!t.isNumericLiteral(node.property, { value: 0 })) return;
          if (isMutationTarget(path)) return;

          if (!isMethodCall(node.object, 'filter', 1, 2, t)) return;

          const filterCall = node.object;
          const receiver = filterCall.callee.object;
          const args = [...filterCall.arguments];

          path.replaceWith(
            t.callExpression(t.memberExpression(receiver, t.identifier('find')), args)
          );
          mutated = true;
        },
      },

      CallExpression: {
        exit(path) {
          const { node } = path;
          if (!isMethodCall(node, 'flat', 0, 1, t)) return;
          if (node.arguments.length === 1 && !t.isNumericLiteral(node.arguments[0], { value: 1 })) {
            return;
          }

          const mapCall = node.callee.object;
          if (!isMethodCall(mapCall, 'map', 1, 2, t)) return;

          const receiver = mapCall.callee.object;
          const args = [...mapCall.arguments];

          path.replaceWith(
            t.callExpression(t.memberExpression(receiver, t.identifier('flatMap')), args)
          );
          mutated = true;
        },
      },

      BinaryExpression: {
        exit(path) {
          const { node } = path;

          // Normalize `expr OP number` (allowing `number OP expr` by flipping operator)
          let exprSide = null;
          let numVal = getStaticNumber(node.right, t);
          let op = node.operator;

          if (numVal !== null) {
            exprSide = node.left;
          } else {
            const leftNum = getStaticNumber(node.left, t);
            if (leftNum !== null) {
              exprSide = node.right;
              numVal = leftNum;
              op = flipOperator(node.operator);
            }
          }

          if (!exprSide || numVal === null) return;

          // 1. arr.filter(fn).length comparisons -> arr.some(fn) / !arr.some(fn)
          if (
            t.isMemberExpression(exprSide) &&
            !exprSide.computed &&
            !exprSide.optional &&
            t.isIdentifier(exprSide.property, { name: 'length' }) &&
            isMethodCall(exprSide.object, 'filter', 1, 2, t)
          ) {
            const filterCall = exprSide.object;
            const isSomeTrue =
              (op === '>' && numVal === 0) ||
              (op === '!==' && numVal === 0) ||
              (op === '>=' && numVal === 1);
            const isSomeFalse = (op === '===' && numVal === 0) || (op === '<' && numVal === 1);

            if (isSomeTrue || isSomeFalse) {
              const receiver = filterCall.callee.object;
              const args = [...filterCall.arguments];
              const someCall = t.callExpression(
                t.memberExpression(receiver, t.identifier('some')),
                args
              );

              path.replaceWith(isSomeTrue ? someCall : t.unaryExpression('!', someCall, true));
              mutated = true;
              return;
            }
          }

          // 2. x.indexOf(item) comparisons -> x.includes(item) / !x.includes(item)
          if (isMethodCall(exprSide, 'indexOf', 1, 1, t)) {
            const isIncludesTrue =
              (op === '!==' && numVal === -1) ||
              (op === '>' && numVal === -1) ||
              (op === '>=' && numVal === 0);
            const isIncludesFalse =
              (op === '===' && numVal === -1) || (op === '<' && numVal === 0);

            if (isIncludesTrue || isIncludesFalse) {
              const receiver = exprSide.callee.object;
              const arg = exprSide.arguments[0];
              const includesCall = t.callExpression(
                t.memberExpression(receiver, t.identifier('includes')),
                [arg]
              );

              path.replaceWith(
                isIncludesTrue ? includesCall : t.unaryExpression('!', includesCall, true)
              );
              mutated = true;
            }
          }
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
