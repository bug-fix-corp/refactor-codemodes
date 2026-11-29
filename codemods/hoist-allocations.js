/**
 * Codemod: hoist-allocations
 *
 * Hoists repeated static allocations out of functions and loops to module top scope:
 *   1. `[lit1, lit2, lit3, ...].includes(expr)` inside functions -> hoisted `new Set([...])` + `.has(expr)`
 *   2. `new RegExp('pattern', 'flags')` (without stateful `g` or `y` flags) inside functions/loops -> hoisted `RegExp`
 */

function isPurePrimitiveLiteral(node, t) {
  if (!node) return false;
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node)) {
    return true;
  }
  if (
    t.isUnaryExpression(node, { operator: '-', prefix: true }) &&
    t.isNumericLiteral(node.argument)
  ) {
    return true;
  }
  return false;
}

function toScreamingSnake(raw) {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function extractSetHint(argNode, t) {
  if (t.isIdentifier(argNode)) {
    const formatted = toScreamingSnake(argNode.name);
    if (formatted && /^[A-Z]/.test(formatted)) {
      return `ALLOWED_${formatted}_SET`;
    }
  }
  if (
    (t.isMemberExpression(argNode) || t.isOptionalMemberExpression(argNode)) &&
    !argNode.computed &&
    t.isIdentifier(argNode.property)
  ) {
    const formatted = toScreamingSnake(argNode.property.name);
    if (formatted && /^[A-Z]/.test(formatted)) {
      return `ALLOWED_${formatted}_SET`;
    }
  }
  return null;
}

function generateUniqueName(preferredBase, numberedPrefix, unavailableNames, counterRef) {
  if (preferredBase) {
    if (!unavailableNames.has(preferredBase)) {
      unavailableNames.add(preferredBase);
      return preferredBase;
    }
    let suffix = 2;
    while (unavailableNames.has(`${preferredBase}_${suffix}`)) {
      suffix++;
    }
    const chosen = `${preferredBase}_${suffix}`;
    unavailableNames.add(chosen);
    return chosen;
  }

  let idx = counterRef.value;
  while (unavailableNames.has(`${numberedPrefix}_${idx}`)) {
    idx++;
  }
  counterRef.value = idx + 1;
  const chosen = `${numberedPrefix}_${idx}`;
  unavailableNames.add(chosen);
  return chosen;
}

export default {
  name: 'hoist-allocations',
  description:
    'Hoists static literal array .includes() lookups (as Sets) and stateless new RegExp() allocations to module scope',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    minArraySetSize: 3,
  },

  transform({ source, options = {}, api }) {
    if (!source.includes('.includes') && !source.includes('RegExp')) {
      return source;
    }

    const minArraySetSize = options.minArraySetSize ?? 3;
    const { parse, print, traverse, t } = api;
    const ast = parse(source);

    const unavailableNames = new Set();
    let programPath = null;

    // Collect every identifier in the file so hoisted names never collide or get shadowed
    traverse(ast, {
      Program(path) {
        programPath = path;
        for (const name of Object.keys(path.scope.bindings)) {
          unavailableNames.add(name);
        }
      },
      Identifier(path) {
        unavailableNames.add(path.node.name);
      },
    });

    if (!programPath) return source;

    const hoistedStatements = [];
    const setCounter = { value: 1 };
    const regexCounter = { value: 1 };
    let mutated = false;

    traverse(ast, {
      CallExpression(path) {
        if (!path.getFunctionParent()) return;

        const { node } = path;
        if (node.optional || node.arguments.length !== 1) return;
        const arg = node.arguments[0];
        if (t.isSpreadElement(arg)) return;

        if (
          !t.isMemberExpression(node.callee) ||
          node.callee.computed ||
          node.callee.optional ||
          !t.isIdentifier(node.callee.property, { name: 'includes' })
        ) {
          return;
        }

        const arrExpr = node.callee.object;
        if (!t.isArrayExpression(arrExpr)) return;
        if (arrExpr.elements.length < minArraySetSize) return;
        if (!arrExpr.elements.every((el) => isPurePrimitiveLiteral(el, t))) return;

        const hintBase = extractSetHint(arg, t);
        const setName = generateUniqueName(hintBase, '_STATIC_SET', unavailableNames, setCounter);

        const setDecl = t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(setName),
            t.newExpression(t.identifier('Set'), [arrExpr])
          ),
        ]);
        hoistedStatements.push(setDecl);

        path.replaceWith(
          t.callExpression(t.memberExpression(t.identifier(setName), t.identifier('has')), [arg])
        );
        mutated = true;
      },

      NewExpression(path) {
        const insideFnOrLoop = Boolean(
          path.getFunctionParent() || path.findParent((p) => p.isLoop())
        );
        if (!insideFnOrLoop) return;

        const { node } = path;
        if (!t.isIdentifier(node.callee, { name: 'RegExp' })) return;
        if (path.scope.getBinding('RegExp')) return;

        if (node.arguments.length < 1 || node.arguments.length > 2) return;
        const [patternArg, flagsArg] = node.arguments;
        if (!t.isStringLiteral(patternArg)) return;
        if (flagsArg && !t.isStringLiteral(flagsArg)) return;

        const flags = flagsArg ? flagsArg.value : '';
        // Stateful /g and /y regexes mutate .lastIndex and MUST NOT be shared across calls
        if (flags.includes('g') || flags.includes('y')) return;

        // Avoid hoisting invalid regex syntax that might intentionally be inside try/catch
        try {
          new RegExp(patternArg.value, flags);
        } catch {
          return;
        }

        const regexName = generateUniqueName(null, '_REGEX', unavailableNames, regexCounter);
        const newArgs = [...node.arguments];

        const regexDecl = t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(regexName),
            t.newExpression(t.identifier('RegExp'), newArgs)
          ),
        ]);
        hoistedStatements.push(regexDecl);

        path.replaceWith(t.identifier(regexName));
        mutated = true;
      },
    });

    if (!mutated || hoistedStatements.length === 0) {
      return source;
    }

    const body = programPath.node.body;
    let insertIndex = 0;
    for (let i = 0; i < body.length; i++) {
      if (t.isImportDeclaration(body[i])) {
        insertIndex = i + 1;
      }
    }

    // Preserve file-leading header comments if inserting at index 0
    if (insertIndex === 0 && body.length > 0 && Array.isArray(body[0].comments)) {
      const leading = body[0].comments.filter((c) => c.leading);
      if (leading.length > 0) {
        hoistedStatements[0].comments = leading;
        body[0].comments = body[0].comments.filter((c) => !c.leading);
      }
    }

    body.splice(insertIndex, 0, ...hoistedStatements);

    return print(ast, {}, source);
  },
};
