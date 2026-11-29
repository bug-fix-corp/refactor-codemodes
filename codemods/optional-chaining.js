/**
 * Codemod: optional-chaining
 *
 * Transforms chained logical-AND (`&&`) guard expressions into optional chaining (`?.`).
 *
 * Examples:
 *   a && a.b && a.b.c                    -> a?.b?.c
 *   items && items[0] && items[0].title  -> items?.[0]?.title
 *   obj && obj.fn && obj.fn(arg)         -> obj?.fn?.(arg)
 *   ready && user && user.profile.name   -> ready && user?.profile.name
 */

/**
 * Compare two AST expressions for structural equivalence while ignoring whether
 * intermediate member accesses were already optional (`a?.b` vs `a.b`).
 */
function isSameChainBase(nodeA, nodeB, t) {
  if (!nodeA || !nodeB) return false;

  const isMemberA = t.isMemberExpression(nodeA) || t.isOptionalMemberExpression(nodeA);
  const isMemberB = t.isMemberExpression(nodeB) || t.isOptionalMemberExpression(nodeB);

  if (isMemberA && isMemberB) {
    if (Boolean(nodeA.computed) !== Boolean(nodeB.computed)) return false;
    if (!isSameChainBase(nodeA.object, nodeB.object, t)) return false;
    return nodeA.computed
      ? isSameChainBase(nodeA.property, nodeB.property, t)
      : t.isNodesEquivalent(nodeA.property, nodeB.property);
  }

  return t.isNodesEquivalent(nodeA, nodeB);
}

/**
 * Flatten left/right nested `&&` LogicalExpressions into an ordered list of operands.
 */
function flattenLogicalAnd(node, t, out = []) {
  if (t.isLogicalExpression(node, { operator: '&&' })) {
    flattenLogicalAnd(node.left, t, out);
    flattenLogicalAnd(node.right, t, out);
  } else {
    out.push(node);
  }
  return out;
}

/**
 * Rebuild a left-associative `&&` LogicalExpression from a list of operands.
 */
function rebuildLogicalAnd(operands, t) {
  let acc = operands[0];
  for (let i = 1; i < operands.length; i++) {
    acc = t.logicalExpression('&&', acc, operands[i]);
  }
  return acc;
}

/**
 * Attempt to decompose `candidate` as `base` followed by 1+ member/call steps.
 * Returns an array of steps ordered from innermost (closest to `base`) to outermost,
 * or `null` if `candidate` does not extend `base`.
 */
function extractExtensionSteps(base, candidate, t, allowCalls) {
  const stepsReversed = [];
  let curr = candidate;

  while (curr) {
    if (stepsReversed.length > 0 && isSameChainBase(curr, base, t)) {
      return stepsReversed.reverse();
    }

    if (t.isMemberExpression(curr) || t.isOptionalMemberExpression(curr)) {
      stepsReversed.push({
        kind: 'member',
        property: curr.property,
        computed: Boolean(curr.computed),
        optional: Boolean(curr.optional),
      });
      curr = curr.object;
    } else if (allowCalls && (t.isCallExpression(curr) || t.isOptionalCallExpression(curr))) {
      stepsReversed.push({
        kind: 'call',
        arguments: curr.arguments,
        optional: Boolean(curr.optional),
      });
      curr = curr.callee;
    } else {
      break;
    }
  }

  return null;
}

/**
 * Apply extracted steps onto `builtExpr`, making the first step optional (`?.`).
 */
function applyOptionalSteps(builtExpr, steps, t) {
  let acc = t.cloneNode(builtExpr, true);

  steps.forEach((step, index) => {
    const isOptional = index === 0 ? true : step.optional;
    if (step.kind === 'member') {
      acc = t.optionalMemberExpression(
        acc,
        t.cloneNode(step.property, true),
        step.computed,
        isOptional
      );
    } else {
      acc = t.optionalCallExpression(
        acc,
        step.arguments.map((arg) => t.cloneNode(arg, true)),
        isOptional
      );
    }
  });

  return acc;
}

export default {
  name: 'optional-chaining',
  description:
    'Transforms chained && guard expressions (e.g. a && a.b && a.b.c) into optional chaining (a?.b?.c)',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    minChainLength: 2,
    transformCalls: true,
  },

  transform({ source, options = {}, api }) {
    if (!source.includes('&&')) return source;

    const { parse, print, traverse, t, isRepeatableExpression } = api;
    const allowCalls = options.transformCalls !== false;
    const minChainLength = options.minChainLength ?? 2;

    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      LogicalExpression: {
        exit(path) {
          if (path.node.operator !== '&&') return;
          // Process only the root of a contiguous `&&` tree
          if (path.parentPath.isLogicalExpression({ operator: '&&' })) return;

          // Optional chains are invalid directly as `new (a?.b)()` or `(a?.b)\`tpl\``
          if (
            path.parentPath.isNewExpression({ callee: path.node }) ||
            path.parentPath.isTaggedTemplateExpression({ tag: path.node })
          ) {
            return;
          }

          const operands = flattenLogicalAnd(path.node, t);
          if (operands.length < minChainLength) return;

          const collapsed = [];
          let i = 0;
          let localChanged = false;

          while (i < operands.length) {
            let currentBuilt = operands[i];
            let currentBase = operands[i];
            let chainCount = 1;
            let j = i + 1;

            while (j < operands.length && isRepeatableExpression(currentBase)) {
              const steps = extractExtensionSteps(currentBase, operands[j], t, allowCalls);
              if (!steps) break;

              currentBuilt = applyOptionalSteps(currentBuilt, steps, t);
              currentBase = operands[j];
              chainCount++;
              j++;
            }

            if (chainCount >= minChainLength) {
              collapsed.push(currentBuilt);
              localChanged = true;
              i = j;
            } else {
              // If minChainLength > 2 and we matched fewer hops than required, keep original operands
              for (let k = i; k < j; k++) {
                collapsed.push(operands[k]);
              }
              i = j;
            }
          }

          if (localChanged) {
            path.replaceWith(rebuildLogicalAnd(collapsed, t));
            mutated = true;
          }
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
