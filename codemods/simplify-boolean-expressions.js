/**
 * Codemod: simplify-boolean-expressions
 *
 * Simplifies redundant boolean ternaries and boolean return branches:
 *   1. `cond ? true : false` -> `Boolean(cond)` (or `cond` when already boolean)
 *   2. `cond ? false : true` -> `!cond`
 *   3. `if (cond) { return true; } else { return false; }` and
 *      `if (cond) return true;\nreturn false;` -> `return Boolean(cond);` / `return cond;`
 */

const BOOLEAN_BINARY_OPERATORS = new Set([
  '===',
  '!==',
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'in',
  'instanceof',
]);

function isGuaranteedBoolean(node, t, scope) {
  if (!node) return false;
  if (t.isBooleanLiteral(node)) return true;

  if (t.isUnaryExpression(node) && (node.operator === '!' || node.operator === 'delete')) {
    return true;
  }

  if (t.isBinaryExpression(node) && BOOLEAN_BINARY_OPERATORS.has(node.operator)) {
    return true;
  }

  if (t.isLogicalExpression(node) && (node.operator === '&&' || node.operator === '||')) {
    return (
      isGuaranteedBoolean(node.left, t, scope) && isGuaranteedBoolean(node.right, t, scope)
    );
  }

  if (t.isConditionalExpression(node)) {
    return (
      isGuaranteedBoolean(node.consequent, t, scope) &&
      isGuaranteedBoolean(node.alternate, t, scope)
    );
  }

  if (
    t.isCallExpression(node) &&
    !node.optional &&
    t.isIdentifier(node.callee, { name: 'Boolean' }) &&
    node.arguments.length === 1 &&
    !t.isSpreadElement(node.arguments[0]) &&
    (!scope || !scope.getBinding('Boolean'))
  ) {
    return true;
  }

  return false;
}

function buildPositiveBooleanExpr(cond, t, scope) {
  if (isGuaranteedBoolean(cond, t, scope)) {
    return cond;
  }
  if (!scope || !scope.getBinding('Boolean')) {
    return t.callExpression(t.identifier('Boolean'), [cond]);
  }
  return t.unaryExpression('!', t.unaryExpression('!', cond, true), true);
}

function buildNegativeBooleanExpr(cond, t) {
  return t.unaryExpression('!', cond, true);
}

function extractReturnedBooleanLiteral(stmt, t) {
  if (!stmt) return null;
  if (t.isReturnStatement(stmt) && t.isBooleanLiteral(stmt.argument)) {
    return stmt.argument.value;
  }
  if (
    t.isBlockStatement(stmt) &&
    stmt.body.length === 1 &&
    t.isReturnStatement(stmt.body[0]) &&
    t.isBooleanLiteral(stmt.body[0].argument)
  ) {
    return stmt.body[0].argument.value;
  }
  return null;
}

export default {
  name: 'simplify-boolean-expressions',
  description:
    'Simplifies `cond ? true : false`, `cond ? false : true`, and `if (cond) return true; return false;` patterns',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('true') && !source.includes('false')) {
      return source;
    }

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      ConditionalExpression: {
        exit(path) {
          const { node } = path;
          if (!t.isBooleanLiteral(node.consequent) || !t.isBooleanLiteral(node.alternate)) {
            return;
          }

          const cons = node.consequent.value;
          const alt = node.alternate.value;

          if (cons === true && alt === false) {
            path.replaceWith(buildPositiveBooleanExpr(node.test, t, path.scope));
            mutated = true;
          } else if (cons === false && alt === true) {
            path.replaceWith(buildNegativeBooleanExpr(node.test, t));
            mutated = true;
          }
        },
      },

      IfStatement: {
        exit(path) {
          const { node } = path;
          if (!node.alternate) return;

          const consBool = extractReturnedBooleanLiteral(node.consequent, t);
          const altBool = extractReturnedBooleanLiteral(node.alternate, t);
          if (consBool === null || altBool === null || consBool === altBool) return;

          const retArg = consBool
            ? buildPositiveBooleanExpr(node.test, t, path.scope)
            : buildNegativeBooleanExpr(node.test, t);

          const retStmt = t.returnStatement(retArg);
          retStmt.comments = node.comments;
          path.replaceWith(retStmt);
          mutated = true;
        },
      },

      BlockStatement: {
        exit(path) {
          const body = path.node.body;
          if (body.length < 2) return;

          let blockChanged = false;
          const newBody = [];
          let i = 0;

          while (i < body.length) {
            const curr = body[i];
            const next = body[i + 1];

            if (next && t.isIfStatement(curr) && !curr.alternate) {
              const consBool = extractReturnedBooleanLiteral(curr.consequent, t);
              const nextBool = extractReturnedBooleanLiteral(next, t);

              if (
                consBool !== null &&
                nextBool !== null &&
                t.isReturnStatement(next) &&
                consBool !== nextBool
              ) {
                const retArg = consBool
                  ? buildPositiveBooleanExpr(curr.test, t, path.scope)
                  : buildNegativeBooleanExpr(curr.test, t);

                const retStmt = t.returnStatement(retArg);
                retStmt.comments = curr.comments;
                newBody.push(retStmt);
                blockChanged = true;
                i += 2;
                continue;
              }
            }

            newBody.push(curr);
            i++;
          }

          if (blockChanged) {
            path.node.body = newBody;
            mutated = true;
          }
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
