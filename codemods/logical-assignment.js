/**
 * Codemod: logical-assignment
 *
 * Transforms logical self-assignment expressions into ES2021 logical assignment operators:
 *   a = a || b  -> a ||= b
 *   a = a && b  -> a &&= b
 *   a = a ?? b  -> a ??= b
 */

const LOGICAL_ASSIGN_OPS = new Map([
  ['||', '||='],
  ['&&', '&&='],
  ['??', '??='],
]);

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

function isValidLogicalAssignTarget(node, t, isRepeatableExpression) {
  if (t.isIdentifier(node)) return true;
  if (t.isMemberExpression(node) && !containsOptionalAccess(node, t)) {
    return isRepeatableExpression(node);
  }
  return false;
}

function flattenSameLogicalOp(node, operator, t, out = []) {
  if (t.isLogicalExpression(node, { operator })) {
    flattenSameLogicalOp(node.left, operator, t, out);
    flattenSameLogicalOp(node.right, operator, t, out);
  } else {
    out.push(node);
  }
  return out;
}

export default {
  name: 'logical-assignment',
  description: 'Transforms a = a || b, a = a && b, and a = a ?? b into ||= , &&= , and ??=',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (
      !source.includes('=') ||
      (!source.includes('||') && !source.includes('&&') && !source.includes('??'))
    ) {
      return source;
    }

    const { parse, print, traverse, t, isRepeatableExpression } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      AssignmentExpression: {
        exit(path) {
          const { node } = path;
          if (node.operator !== '=') return;
          if (!t.isLogicalExpression(node.right)) return;

          const assignOp = LOGICAL_ASSIGN_OPS.get(node.right.operator);
          if (!assignOp) return;

          if (!isValidLogicalAssignTarget(node.left, t, isRepeatableExpression)) return;

          const operands = flattenSameLogicalOp(node.right, node.right.operator, t);
          if (operands.length < 2) return;
          if (!t.isNodesEquivalent(node.left, operands[0])) return;

          let rhs = t.cloneNode(operands[1], true);
          for (let i = 2; i < operands.length; i++) {
            rhs = t.logicalExpression(node.right.operator, rhs, t.cloneNode(operands[i], true));
          }
          if (rhs.extra) {
            delete rhs.extra.parenthesized;
            delete rhs.extra.parenStart;
          }

          const replacement = t.assignmentExpression(
            assignOp,
            t.cloneNode(node.left, true),
            rhs
          );

          if (node.extra?.parenthesized && path.parentPath?.node?.original) {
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
