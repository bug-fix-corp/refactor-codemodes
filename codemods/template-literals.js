/**
 * Codemod: template-literals
 *
 * Transforms string concatenation chains (`+`) into template literals when
 * string context is guaranteed from the left and at least one interpolated
 * dynamic expression is present:
 *   'Hello, ' + user.name + '!'  -> `Hello, ${user.name}!`
 */

function isStringOrTemplate(node, t) {
  return t.isStringLiteral(node) || t.isTemplateLiteral(node);
}

/**
 * Flatten left-associative `+` chains along unparenthesized left children.
 * Right-hand nested `+` expressions (e.g. `'Total: ' + (a + b)`) were parenthesized
 * in source and MUST remain intact as a single interpolated expression `${a + b}`.
 */
function flattenLeftPlus(node, t, out = []) {
  if (
    t.isBinaryExpression(node, { operator: '+' }) &&
    !node.left.extra?.parenthesized
  ) {
    flattenLeftPlus(node.left, t, out);
    out.push(node.right);
  } else if (t.isBinaryExpression(node, { operator: '+' })) {
    out.push(node.left);
    out.push(node.right);
  } else {
    out.push(node);
  }
  return out;
}

function escapeForTemplateRaw(cooked) {
  let raw = '';
  for (let i = 0; i < cooked.length; i++) {
    const ch = cooked[i];
    if (ch === '\\') {
      raw += '\\\\';
    } else if (ch === '`') {
      raw += '\\`';
    } else if (ch === '$' && cooked[i + 1] === '{') {
      raw += '\\${';
      i++;
    } else if (ch === '\n') {
      raw += '\\n';
    } else if (ch === '\r') {
      raw += '\\r';
    } else if (ch === '\t') {
      raw += '\\t';
    } else if (ch === '\0') {
      const next = cooked[i + 1];
      raw += next >= '0' && next <= '9' ? '\\x00' : '\\0';
    } else if (ch === '\u2028') {
      raw += '\\u2028';
    } else if (ch === '\u2029') {
      raw += '\\u2029';
    } else {
      raw += ch;
    }
  }
  return raw;
}

function hasTrailingUnescapedDollar(raw) {
  if (!raw.endsWith('$')) return false;
  let backslashes = 0;
  for (let i = raw.length - 2; i >= 0 && raw[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

function joinRawChunks(rawA, rawB) {
  if (!rawA) return rawB;
  if (!rawB) return rawA;
  if (hasTrailingUnescapedDollar(rawA) && rawB.startsWith('{')) {
    return `${rawA.slice(0, -1)}\\$${rawB}`;
  }
  if (rawA.endsWith('\\0') && !rawA.endsWith('\\\\0') && /^[0-9]/.test(rawB)) {
    return `${rawA.slice(0, -2)}\\x00${rawB}`;
  }
  return rawA + rawB;
}

function cloneCleanExpr(node, t) {
  const cloned = t.cloneNode(node, true);
  if (cloned.extra) {
    delete cloned.extra.parenthesized;
    delete cloned.extra.parenStart;
  }
  return cloned;
}

export default {
  name: 'template-literals',
  description:
    "Transforms string concatenation chains ('Hello, ' + name + '!') into template literals (`Hello, ${name}!`)",
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('+')) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      BinaryExpression: {
        exit(path) {
          if (path.node.operator !== '+') return;

          // If this node is the unparenthesized left child of a parent `+`, let the root `+` handle the whole chain
          if (
            !path.node.extra?.parenthesized &&
            path.parentPath.isBinaryExpression({ operator: '+' }) &&
            path.parentPath.node.left === path.node
          ) {
            return;
          }

          const operands = flattenLeftPlus(path.node, t);
          if (operands.length < 2) return;

          // CRITICAL: Ensure the very first `+` evaluation step (`operands[0] + operands[1]`)
          // is guaranteed string concatenation! Otherwise `1 + 2 + 'px'` ('3px') would turn
          // into `${1}${2}px` ('12px')!
          if (!isStringOrTemplate(operands[0], t) && !isStringOrTemplate(operands[1], t)) {
            return;
          }

          // Do not convert pure static `'a' + 'b'` with zero dynamic expressions
          if (operands.every((op) => t.isStringLiteral(op))) {
            return;
          }

          // Skip if any operand is a SpreadElement/PrivateName (e.g. invalid/non-expr)
          if (operands.some((op) => !t.isExpression(op))) {
            return;
          }

          const quasis = []; // Array<{ raw, cooked }>
          const expressions = [];
          let currentRaw = '';
          let currentCooked = '';

          for (const op of operands) {
            if (t.isStringLiteral(op)) {
              const partRaw = escapeForTemplateRaw(op.value);
              currentRaw = joinRawChunks(currentRaw, partRaw);
              currentCooked += op.value;
            } else if (
              t.isTemplateLiteral(op) &&
              op.quasis.every((q) => typeof q.value.cooked === 'string')
            ) {
              const firstQuasi = op.quasis[0];
              currentRaw = joinRawChunks(currentRaw, firstQuasi.value.raw);
              currentCooked += firstQuasi.value.cooked;

              for (let i = 0; i < op.expressions.length; i++) {
                quasis.push({ raw: currentRaw, cooked: currentCooked });
                expressions.push(cloneCleanExpr(op.expressions[i], t));
                const nextQuasi = op.quasis[i + 1];
                currentRaw = nextQuasi.value.raw;
                currentCooked = nextQuasi.value.cooked;
              }
            } else {
              quasis.push({ raw: currentRaw, cooked: currentCooked });
              expressions.push(cloneCleanExpr(op, t));
              currentRaw = '';
              currentCooked = '';
            }
          }

          quasis.push({ raw: currentRaw, cooked: currentCooked });

          // Ensure there is at least one interpolated expression
          if (expressions.length === 0) return;

          const templateElements = quasis.map((q, idx) =>
            t.templateElement({ raw: q.raw, cooked: q.cooked }, idx === quasis.length - 1)
          );

          const tpl = t.templateLiteral(templateElements, expressions);

          if (path.node.extra?.parenthesized && path.parentPath?.node?.original) {
            path.parentPath.node.original = null;
          }

          path.replaceWith(tpl);
          mutated = true;
        },
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
