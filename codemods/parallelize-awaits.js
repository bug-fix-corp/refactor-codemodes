/**
 * Codemod: parallelize-awaits
 *
 * Detects 2+ consecutive `const x = await expr;` declarations inside a `BlockStatement`
 * where later expressions do not depend on earlier awaited bindings or mutate shared local
 * variables, collapsing them into `const [a, b] = await Promise.all([exprA, exprB]);`.
 */

function isCandidateAwaitConst(stmt, t) {
  if (!t.isVariableDeclaration(stmt, { kind: 'const' })) return false;
  if (stmt.declarations.length !== 1) return false;
  const decl = stmt.declarations[0];
  if (!t.isIdentifier(decl.id)) return false;
  // Skip TypeScript typed identifiers (`const a: Foo = await ...`) since `[a: Foo, b: Bar]` is invalid
  if (decl.id.typeAnnotation) return false;
  if (!t.isAwaitExpression(decl.init) || !decl.init.argument) return false;
  if (t.isSpreadElement(decl.init.argument)) return false;
  return true;
}

/**
 * Inspect an awaited expression to collect referenced identifier names and detect any
 * local mutations (`=`, `++`, `--`, `delete`) or `yield`.
 */
function inspectAwaitedExpression(expr, t) {
  const referenced = new Set();
  let hasMutationOrUnsafe = false;

  function walk(node, parent, grandparent) {
    if (!node || typeof node !== 'object' || hasMutationOrUnsafe) return;

    if (
      t.isAssignmentExpression(node) ||
      t.isUpdateExpression(node) ||
      t.isUnaryExpression(node, { operator: 'delete' }) ||
      t.isYieldExpression(node)
    ) {
      hasMutationOrUnsafe = true;
      return;
    }

    if (t.isIdentifier(node)) {
      if (!parent || t.isReferenced(node, parent, grandparent)) {
        referenced.add(node.name);
      }
      return;
    }

    for (const key of t.VISITOR_KEYS[node.type] || []) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) walk(item, node, parent);
      } else if (child && typeof child.type === 'string') {
        walk(child, node, parent);
      }
    }
  }

  walk(expr, null, null);
  return { referenced, safe: !hasMutationOrUnsafe };
}

export default {
  name: 'parallelize-awaits',
  description:
    'Collapses independent consecutive `const x = await ...` statements into `await Promise.all([...])`',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('await')) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      BlockStatement(path) {
        if (path.scope.getBinding('Promise')) return;

        const body = path.node.body;
        if (body.length < 2) return;

        const newBody = [];
        let i = 0;
        let blockChanged = false;

        while (i < body.length) {
          if (!isCandidateAwaitConst(body[i], t)) {
            newBody.push(body[i]);
            i++;
            continue;
          }

          const firstInfo = inspectAwaitedExpression(body[i].declarations[0].init.argument, t);
          if (!firstInfo.safe) {
            newBody.push(body[i]);
            i++;
            continue;
          }

          const group = [body[i]];
          const groupNames = new Set([body[i].declarations[0].id.name]);
          let j = i + 1;

          while (j < body.length && isCandidateAwaitConst(body[j], t)) {
            const decl = body[j].declarations[0];
            const varName = decl.id.name;
            if (groupNames.has(varName)) break;

            const info = inspectAwaitedExpression(decl.init.argument, t);
            if (!info.safe) break;

            let dependsOnGroup = false;
            for (const priorName of groupNames) {
              if (info.referenced.has(priorName)) {
                dependsOnGroup = true;
                break;
              }
            }
            if (dependsOnGroup) break;

            group.push(body[j]);
            groupNames.add(varName);
            j++;
          }

          if (group.length >= 2) {
            const patternIds = group.map((stmt) => stmt.declarations[0].id);
            const promiseExprs = group.map((stmt) => stmt.declarations[0].init.argument);

            const combinedDecl = t.variableDeclaration('const', [
              t.variableDeclarator(
                t.arrayPattern(patternIds),
                t.awaitExpression(
                  t.callExpression(
                    t.memberExpression(t.identifier('Promise'), t.identifier('all')),
                    [t.arrayExpression(promiseExprs)]
                  )
                )
              ),
            ]);
            combinedDecl.comments = group[0].comments;

            newBody.push(combinedDecl);
            blockChanged = true;
            i = j;
          } else {
            newBody.push(body[i]);
            i++;
          }
        }

        if (blockChanged) {
          path.node.body = newBody;
          mutated = true;
        }
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
