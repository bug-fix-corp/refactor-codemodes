/**
 * Codemod: lit-boolean-attributes
 *
 * Rewrites standard HTML boolean attributes dynamically bound without Lit's `?` prefix
 * inside `html\`...\`` templates (e.g. `disabled="${this.isDisabled}"` -> `?disabled="${this.isDisabled}"`).
 *
 * Without `?`, Lit sets string attributes like `disabled="false"`, which HTML still treats
 * as truthy/present!
 *
 * Safety:
 *   - Requires leading whitespace before the attribute name inside an open HTML start tag
 *     (never touches `?disabled`, `.disabled`, `@open`, `aria-disabled`, `data-disabled`,
 *     plain text content, or HTML comments).
 *   - Requires the `${expr}` interpolation to be the sole value of the attribute
 *     (`disabled="${expr}"`, `disabled='${expr}'`, or unquoted `disabled=${expr}`).
 */

const DEFAULT_BOOLEAN_ATTRIBUTES = [
  'allowfullscreen',
  'autofocus',
  'autoplay',
  'checked',
  'controls',
  'disabled',
  'formnovalidate',
  'hidden',
  'inert',
  'loop',
  'multiple',
  'muted',
  'novalidate',
  'open',
  'playsinline',
  'readonly',
  'required',
  'reversed',
  'selected',
];

const TRAILING_ATTR_RE = /(\s)([a-zA-Z]+)=(["']?)$/;

function isHtmlTag(tag, t) {
  if (t.isIdentifier(tag)) return tag.name === 'html';
  if (t.isMemberExpression(tag) && !tag.computed && t.isIdentifier(tag.property)) {
    return tag.property.name === 'html';
  }
  return false;
}

function cookTemplateRaw(raw, parse) {
  if (!raw.includes('\\') && !raw.includes('\r')) {
    return raw;
  }
  try {
    const tmpAst = parse(`_tag\`${raw}\``);
    const q = tmpAst.program.body[0]?.expression?.quasi?.quasis?.[0];
    if (q) return q.value.cooked;
  } catch {
    // Fallback CRLF normalization
  }
  return raw.replace(/\r\n?/g, '\n');
}

/**
 * Track HTML open-tag / attribute-quote / comment lexer state across template quasis.
 */
function advanceHtmlState(state, text) {
  let { inTag, quote, inComment } = state;

  for (let i = 0; i < text.length; i++) {
    if (inComment) {
      if (text[i] === '-' && text[i + 1] === '-' && text[i + 2] === '>') {
        inComment = false;
        i += 2;
      }
      continue;
    }

    const ch = text[i];
    if (!inTag) {
      if (ch === '<') {
        if (text.slice(i, i + 4) === '<!--') {
          inComment = true;
          i += 3;
        } else if (/[a-zA-Z]/.test(text[i + 1] ?? '')) {
          inTag = true;
          quote = null;
        }
      }
    } else if (quote) {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      inTag = false;
    }
  }

  return { inTag, quote, inComment };
}

export default {
  name: 'lit-boolean-attributes',
  description:
    'Prefixes dynamically bound HTML boolean attributes in Lit html templates with ? (e.g. ?disabled="${...}")',
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['lit'],
  defaultOptions: {
    attributes: DEFAULT_BOOLEAN_ATTRIBUTES,
  },

  transform({ source, options = {}, api }) {
    if (!source.includes('html') || !source.includes('${')) {
      return source;
    }

    const attrList = Array.isArray(options.attributes)
      ? options.attributes
      : DEFAULT_BOOLEAN_ATTRIBUTES;
    const extraList = Array.isArray(options.extraAttributes) ? options.extraAttributes : [];
    const booleanAttrSet = new Set(
      [...attrList, ...extraList].map((a) => String(a).toLowerCase())
    );

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      TaggedTemplateExpression(p) {
        if (!isHtmlTag(p.node.tag, t)) return;

        const templateLit = p.node.quasi;
        const quasis = templateLit.quasis;
        if (quasis.length < 2) return;

        let htmlState = { inTag: false, quote: null, inComment: false };
        let localMutated = false;
        const updatedRaws = quasis.map((q) => q.value.raw);

        for (let i = 0; i < quasis.length - 1; i++) {
          const raw = updatedRaws[i];
          const match = TRAILING_ATTR_RE.exec(raw);

          if (!match) {
            htmlState = advanceHtmlState(htmlState, raw);
            continue;
          }

          const [fullMatch, leadingWs, attrName, openQuote] = match;
          const matchIndex = match.index;
          const beforeMatch = raw.slice(0, matchIndex);
          const stateAtAttr = advanceHtmlState(htmlState, beforeMatch);

          // Advance full quasi state for subsequent iterations
          htmlState = advanceHtmlState(stateAtAttr, fullMatch);

          if (
            !stateAtAttr.inTag ||
            stateAtAttr.quote !== null ||
            stateAtAttr.inComment ||
            !booleanAttrSet.has(attrName.toLowerCase())
          ) {
            continue;
          }

          const nextRaw = updatedRaws[i + 1];
          const validClosing =
            openQuote === '"'
              ? nextRaw.startsWith('"')
              : openQuote === "'"
                ? nextRaw.startsWith("'")
                : /^[\s>/]/.test(nextRaw);

          if (!validClosing) {
            continue;
          }

          updatedRaws[i] = `${beforeMatch}${leadingWs}?${attrName}=${openQuote}`;
          localMutated = true;
        }

        if (localMutated) {
          const newQuasis = quasis.map((q, idx) => {
            if (updatedRaws[idx] === q.value.raw) return q;
            const newRaw = updatedRaws[idx];
            const cooked = cookTemplateRaw(newRaw, parse);
            return t.templateElement({ raw: newRaw, cooked }, q.tail);
          });
          p.node.quasi = t.templateLiteral(newQuasis, templateLit.expressions);
          mutated = true;
        }
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
