/**
 * Codemod: destructuring-access
 *
 * Collapses 2+ consecutive single-declarator `const`/`let` member-access declarations
 * on the same repeatable base object within a `BlockStatement` or `Program`:
 *   const a = obj.a;
 *   const b = obj.b;
 *   -> const { a, b } = obj;
 *
 *   const localA = obj.a;
 *   const localB = obj.b;
 *   -> const { a: localA, b: localB } = obj;
 */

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

function extractCandidateStatement(stmt, t, isRepeatableExpression) {
  if (!t.isVariableDeclaration(stmt)) return null;
  if (stmt.kind !== 'const' && stmt.kind !== 'let') return null;
  if (stmt.declare) return null;
  if (stmt.declarations.length !== 1) return null;

  const decl = stmt.declarations[0];
  if (!t.isIdentifier(decl.id) || decl.id.typeAnnotation || decl.id.optional) {
    return null;
  }

  const init = decl.init;
  if (!t.isMemberExpression(init) || init.computed || init.optional) {
    return null;
  }
  if (!t.isIdentifier(init.property)) {
    return null;
  }
  if (containsOptionalAccess(init.object, t)) {
    return null;
  }
  if (!isRepeatableExpression(init.object)) {
    return null;
  }

  return {
    kind: stmt.kind,
    baseObject: init.object,
    propName: init.property.name,
    localName: decl.id.name,
    stmt,
  };
}

function referencesAnyIdentifier(expr, nameSet, t) {
  if (!expr || nameSet.size === 0) return false;
  if (t.isIdentifier(expr)) {
    return nameSet.has(expr.name);
  }
  if (t.isMemberExpression(expr)) {
    if (referencesAnyIdentifier(expr.object, nameSet, t)) return true;
    if (expr.computed && referencesAnyIdentifier(expr.property, nameSet, t)) return true;
    return false;
  }
  return false;
}

function collectNodeComments(node) {
  if (!node) return [];
  if (Array.isArray(node.comments) && node.comments.length > 0) {
    return node.comments;
  }
  const out = [];
  if (Array.isArray(node.leadingComments)) out.push(...node.leadingComments);
  if (Array.isArray(node.trailingComments)) out.push(...node.trailingComments);
  return out;
}

function collapseBodyStatements(body, t, isRepeatableExpression) {
  let changed = false;
  const nextBody = [];
  let i = 0;

  while (i < body.length) {
    const first = extractCandidateStatement(body[i], t, isRepeatableExpression);
    if (!first) {
      nextBody.push(body[i]);
      i++;
      continue;
    }

    const group = [first];
    const localNames = new Set([first.localName]);

    // Ensure `first.localName` does not appear in `first.baseObject`
    if (referencesAnyIdentifier(first.baseObject, localNames, t)) {
      nextBody.push(body[i]);
      i++;
      continue;
    }

    let j = i + 1;
    while (j < body.length) {
      const cand = extractCandidateStatement(body[j], t, isRepeatableExpression);
      if (!cand) break;
      if (cand.kind !== first.kind) break;
      if (!t.isNodesEquivalent(cand.baseObject, first.baseObject)) break;
      if (localNames.has(cand.localName)) break;

      const nextNames = new Set(localNames);
      nextNames.add(cand.localName);
      if (referencesAnyIdentifier(first.baseObject, nextNames, t)) break;

      group.push(cand);
      localNames.add(cand.localName);
      j++;
    }

    if (group.length < 2) {
      nextBody.push(body[i]);
      i++;
      continue;
    }

    const patternProps = group.map((item, idx) => {
      const prop = t.objectProperty(
        t.identifier(item.propName),
        t.identifier(item.localName),
        false,
        item.propName === item.localName
      );
      // Preserve any comments attached to intermediate merged statements (`idx > 0`) so no comments are lost
      if (idx > 0) {
        const stmtComments = collectNodeComments(item.stmt);
        if (stmtComments.length > 0) {
          prop.comments = stmtComments.map((c) => ({ ...c }));
        }
      }
      return prop;
    });

    const mergedDecl = t.variableDeclaration(first.kind, [
      t.variableDeclarator(
        t.objectPattern(patternProps),
        t.cloneNode(first.baseObject, true)
      ),
    ]);

    const firstComments = collectNodeComments(first.stmt);
    if (firstComments.length > 0) {
      mergedDecl.comments = firstComments.map((c) => ({ ...c }));
    }

    nextBody.push(mergedDecl);
    changed = true;
    i = j;
  }

  return { changed, nextBody };
}

export default {
  name: 'destructuring-access',
  description:
    'Collapses consecutive const/let property reads on the same object into a single object destructuring declaration',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('.') || (!/\bconst\b/.test(source) && !/\blet\b/.test(source))) {
      return source;
    }

    const { parse, print, traverse, t, isRepeatableExpression } = api;
    const ast = parse(source);
    let mutated = false;

    function visitContainer(path) {
      const { changed, nextBody } = collapseBodyStatements(
        path.node.body,
        t,
        isRepeatableExpression
      );
      if (changed) {
        path.node.body = nextBody;
        mutated = true;
      }
    }

    traverse(ast, {
      Program(path) {
        visitContainer(path);
      },
      BlockStatement(path) {
        visitContainer(path);
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
