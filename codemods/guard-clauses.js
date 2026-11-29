/**
 * Codemod: guard-clauses
 *
 * Unwraps functions whose body is a single `if (test) { ... }` (without `else` and with
 * >= `minBodyStatements` statements) into an early-return guard clause `if (!test) return;`
 * followed by the unwrapped body statements.
 */

function negateCondition(node, t) {
  if (t.isUnaryExpression(node, { operator: '!', prefix: true })) {
    return node.argument;
  }

  if (t.isBinaryExpression(node)) {
    const invertedMap = {
      '===': '!==',
      '!==': '===',
      '==': '!=',
      '!=': '==',
    };
    const invertedOp = invertedMap[node.operator];
    if (invertedOp) {
      return t.binaryExpression(invertedOp, node.left, node.right);
    }
  }

  return t.unaryExpression('!', node, true);
}

function collectTopLevelLexicalNames(statements, t) {
  const names = new Set();
  for (const stmt of statements) {
    if (
      (t.isVariableDeclaration(stmt) && stmt.kind !== 'var') ||
      t.isFunctionDeclaration(stmt) ||
      t.isClassDeclaration(stmt)
    ) {
      for (const name of Object.keys(t.getBindingIdentifiers(stmt))) {
        names.add(name);
      }
    }
  }
  return names;
}

export default {
  name: 'guard-clauses',
  description:
    'Converts single outer `if (cond) { ... }` function bodies into early `if (!cond) return;` guard clauses',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    minBodyStatements: 2,
  },

  transform({ source, options = {}, api }) {
    if (!source.includes('if')) return source;

    const minBodyStatements = options.minBodyStatements ?? 2;
    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      Function(path) {
        const fnNode = path.node;
        if (fnNode.generator) return;

        // Derived class constructors cannot `return;` before `super()`
        if (t.isClassMethod(fnNode) && fnNode.kind === 'constructor') return;

        if (!t.isBlockStatement(fnNode.body) || fnNode.body.body.length !== 1) return;

        const ifStmt = fnNode.body.body[0];
        if (!t.isIfStatement(ifStmt) || ifStmt.alternate !== null) return;
        if (!t.isBlockStatement(ifStmt.consequent)) return;

        const innerStatements = ifStmt.consequent.body;
        if (innerStatements.length < minBodyStatements) return;

        // Avoid unwrapping if an inner lexical binding shadows a function parameter
        const paramNames = new Set();
        for (const param of fnNode.params) {
          for (const name of Object.keys(t.getBindingIdentifiers(param))) {
            paramNames.add(name);
          }
        }
        const innerLexicalNames = collectTopLevelLexicalNames(innerStatements, t);
        for (const name of innerLexicalNames) {
          if (paramNames.has(name)) return;
        }

        const guardIf = parse('if (x) return;').program.body[0];
        guardIf.test = negateCondition(ifStmt.test, t);
        guardIf.comments = ifStmt.comments;

        fnNode.body.body = [guardIf, ...innerStatements];
        mutated = true;
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
