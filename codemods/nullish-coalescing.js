/**
 * Codemod: nullish-coalescing
 *
 * Transforms nullish ternary guards into nullish coalescing (`??`) expressions
 * when the guarded expression is repeatable (side-effect free):
 *   x !== null && x !== undefined ? x : fallback  -> x ?? fallback
 *   x === null || x === undefined ? fallback : x  -> x ?? fallback
 *   x != null ? x : fallback                      -> x ?? fallback
 *   x == null ? fallback : x                      -> x ?? fallback
 */

function isUndefinedExpr(node, scope, t, isRepeatableExpression) {
  if (t.isIdentifier(node, { name: 'undefined' })) {
    return !scope.getBinding('undefined');
  }
  if (t.isUnaryExpression(node, { operator: 'void' })) {
    return isRepeatableExpression(node.argument);
  }
  return false;
}

function extractStrictComparison(node, expectedOp, scope, t, isRepeatableExpression) {
  if (!t.isBinaryExpression(node, { operator: expectedOp })) return null;
  const { left, right } = node;

  if (t.isNullLiteral(right)) return { kind: 'null', expr: left };
  if (t.isNullLiteral(left)) return { kind: 'null', expr: right };
  if (isUndefinedExpr(right, scope, t, isRepeatableExpression)) {
    return { kind: 'undefined', expr: left };
  }
  if (isUndefinedExpr(left, scope, t, isRepeatableExpression)) {
    return { kind: 'undefined', expr: right };
  }
  return null;
}

function matchNullishGuard(test, scope, t, isRepeatableExpression) {
  // 1. Loose equality: `x != null`, `x == null`, `x != undefined`, `x == undefined`
  if (t.isBinaryExpression(test) && (test.operator === '!=' || test.operator === '==')) {
    const { left, right, operator } = test;
    const rightNullish =
      t.isNullLiteral(right) || isUndefinedExpr(right, scope, t, isRepeatableExpression);
    const leftNullish =
      t.isNullLiteral(left) || isUndefinedExpr(left, scope, t, isRepeatableExpression);

    if (rightNullish && !leftNullish) {
      return { expr: left, isNonNullishTest: operator === '!=' };
    }
    if (leftNullish && !rightNullish) {
      return { expr: right, isNonNullishTest: operator === '!=' };
    }
    return null;
  }

  // 2. Strict non-nullish: `x !== null && x !== undefined` (either order)
  if (t.isLogicalExpression(test, { operator: '&&' })) {
    const leftCmp = extractStrictComparison(test.left, '!==', scope, t, isRepeatableExpression);
    const rightCmp = extractStrictComparison(test.right, '!==', scope, t, isRepeatableExpression);
    if (
      leftCmp &&
      rightCmp &&
      leftCmp.kind !== rightCmp.kind &&
      t.isNodesEquivalent(leftCmp.expr, rightCmp.expr)
    ) {
      return { expr: leftCmp.expr, isNonNullishTest: true };
    }
    return null;
  }

  // 3. Strict nullish: `x === null || x === undefined` (either order)
  if (t.isLogicalExpression(test, { operator: '||' })) {
    const leftCmp = extractStrictComparison(test.left, '===', scope, t, isRepeatableExpression);
    const rightCmp = extractStrictComparison(test.right, '===', scope, t, isRepeatableExpression);
    if (
      leftCmp &&
      rightCmp &&
      leftCmp.kind !== rightCmp.kind &&
      t.isNodesEquivalent(leftCmp.expr, rightCmp.expr)
    ) {
      return { expr: leftCmp.expr, isNonNullishTest: false };
    }
    return null;
  }

  return null;
}

function cloneWithoutOuterParens(node, t) {
  const cloned = t.cloneNode(node, true);
  if (cloned.extra) {
    delete cloned.extra.parenthesized;
    delete cloned.extra.parenStart;
  }
  return cloned;
}

function flattenNullishCoalescing(node, t, out = []) {
  if (t.isLogicalExpression(node, { operator: '??' })) {
    flattenNullishCoalescing(node.left, t, out);
    flattenNullishCoalescing(node.right, t, out);
  } else {
    out.push(node);
  }
  return out;
}

export default {
  name: 'nullish-coalescing',
  description:
    'Transforms nullish ternary guards (x != null ? x : y, x !== null && x !== undefined ? x : y) into x ?? y',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('?')) return source;

    const { parse, print, traverse, t, isRepeatableExpression } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      ConditionalExpression: {
        exit(path) {
          const { test, consequent, alternate } = path.node;
          const match = matchNullishGuard(test, path.scope, t, isRepeatableExpression);
          if (!match) return;

          const valueBranch = match.isNonNullishTest ? consequent : alternate;
          const fallbackBranch = match.isNonNullishTest ? alternate : consequent;

          if (!isRepeatableExpression(match.expr)) return;
          if (!t.isNodesEquivalent(match.expr, valueBranch)) return;

          const left = cloneWithoutOuterParens(valueBranch, t);
          const right = cloneWithoutOuterParens(fallbackBranch, t);

          const operands = [left, ...flattenNullishCoalescing(right, t)];
          let replacement = operands[0];
          for (let i = 1; i < operands.length; i++) {
            replacement = t.logicalExpression('??', replacement, operands[i]);
          }

          if (path.node.extra?.parenthesized && path.parentPath?.node?.original) {
            path.parentPath.node.original = null;
          }

          path.replaceWith(replacement);
          mutated = true;
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
