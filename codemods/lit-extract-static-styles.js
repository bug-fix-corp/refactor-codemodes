/**
 * Codemod: lit-extract-static-styles
 *
 * Extracts static `<style>...</style>` blocks from `render()` `html\`...\`` templates
 * in `LitElement` classes into `static get styles()` using `css\`...\`` so LitElement 2+
 * can share styles via `adoptedStyleSheets` instead of cloning `<style>` per instance.
 *
 * Safety:
 *   - Skips `<style>` blocks containing dynamic `${...}` expressions (e.g. `${this.color}`).
 *   - Merges into existing `static get styles()` (as `[existingStyles, css\`...\`]`) when present.
 *   - Ensures `css` is imported from `'lit-element'` or `'lit'` matching the file's Lit import.
 */

const OPEN_STYLE_RE = /<style(?:\s+type\s*=\s*(?:"text\/css"|'text\/css'))?\s*>/gi;
const CLOSE_STYLE_RE = /<\/style\s*>/gi;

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
    // Fallback normalize CRLF
  }
  return raw.replace(/\r\n?/g, '\n');
}

/**
 * Build HTML comment ranges `[start, end)` within a raw string so commented-out `<style>`
 * blocks (`<!-- <style>...</style> -->`) are ignored.
 */
function getHtmlCommentRanges(raw) {
  const ranges = [];
  const commentRe = /<!--[\s\S]*?-->/g;
  let m;
  while ((m = commentRe.exec(raw)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function isInsideRanges(index, ranges) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/**
 * Inspect a `TemplateLiteral` (`html\`...\``) for static `<style>...</style>` blocks.
 * If ANY `<style>` block spans across a `${...}` expression, returns `{ skipAll: true }`
 * so per-instance dynamic styles (or cascade order with dynamic styles) are never broken.
 */
function extractStaticStylesFromTemplateLiteral(templateLiteral, t, parse) {
  const quasis = templateLiteral.quasis;
  let inDynamicStyle = false;
  const removalsByQuasi = new Map(); // quasiIndex -> Array<{ openStart, closeEnd, cssText }>
  const extractedCssList = [];

  for (let i = 0; i < quasis.length; i++) {
    const raw = quasis[i].value.raw;
    const commentRanges = getHtmlCommentRanges(raw);
    let searchFrom = 0;

    if (inDynamicStyle) {
      // A `<style>` opened in an earlier quasi had `${...}` inside it — bail out safely!
      return { extractedCssList: [], updatedTemplateLiteral: null };
    }

    while (searchFrom < raw.length) {
      OPEN_STYLE_RE.lastIndex = searchFrom;
      const openMatch = OPEN_STYLE_RE.exec(raw);
      if (!openMatch) break;

      if (isInsideRanges(openMatch.index, commentRanges)) {
        searchFrom = openMatch.index + openMatch[0].length;
        continue;
      }

      const openStart = openMatch.index;
      const openEnd = openStart + openMatch[0].length;

      CLOSE_STYLE_RE.lastIndex = openEnd;
      const closeMatch = CLOSE_STYLE_RE.exec(raw);

      if (!closeMatch) {
        // Unclosed `<style>` in this quasi: either `${...}` follows inside `<style>` or malformed HTML
        inDynamicStyle = !quasis[i].tail;
        return { extractedCssList: [], updatedTemplateLiteral: null };
      }

      const closeStart = closeMatch.index;
      const closeEnd = closeStart + closeMatch[0].length;
      const cssText = raw.slice(openEnd, closeStart);

      extractedCssList.push(cssText);
      if (!removalsByQuasi.has(i)) {
        removalsByQuasi.set(i, []);
      }
      removalsByQuasi.get(i).push({ openStart, closeEnd });
      searchFrom = closeEnd;
    }
  }

  if (extractedCssList.length === 0) {
    return { extractedCssList: [], updatedTemplateLiteral: null };
  }

  const newQuasis = quasis.map((q, idx) => {
    const removals = removalsByQuasi.get(idx);
    if (!removals || removals.length === 0) {
      return q;
    }

    let updatedRaw = q.value.raw;
    // Apply removals from right to left so indices remain valid
    for (let r = removals.length - 1; r >= 0; r--) {
      const { openStart, closeEnd } = removals[r];
      let cutStart = openStart;
      let cutEnd = closeEnd;

      const prevNewline = updatedRaw.lastIndexOf('\n', openStart - 1);
      const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
      const leadingOnLine = updatedRaw.slice(lineStart, openStart);
      const isOwnLineStart = /^[ \t]*$/.test(leadingOnLine);

      const afterSlice = updatedRaw.slice(closeEnd);
      const trailingLineMatch = afterSlice.match(/^[ \t]*\r?\n/);

      if (isOwnLineStart && trailingLineMatch) {
        // `<style>...</style>` occupied full line(s); remove its line(s) cleanly
        cutStart = lineStart;
        cutEnd = closeEnd + trailingLineMatch[0].length;
      } else if (isOwnLineStart && lineStart > 0 && /^[ \t]*$/.test(afterSlice) && q.tail) {
        // `<style>...</style>` was the final line before closing backtick
        const crlfAdjust = prevNewline > 0 && updatedRaw[prevNewline - 1] === '\r' ? 1 : 0;
        cutStart = prevNewline - crlfAdjust;
        cutEnd = closeEnd;
      } else if (openStart === 0) {
        // Inline at very start of template: strip trailing horizontal spaces if followed by markup
        const inlineSpace = afterSlice.match(/^[ \t]+(?=<)/);
        if (inlineSpace) {
          cutEnd = closeEnd + inlineSpace[0].length;
        }
      }

      updatedRaw = updatedRaw.slice(0, cutStart) + updatedRaw.slice(cutEnd);
    }

    const cooked = cookTemplateRaw(updatedRaw, parse);
    return t.templateElement({ raw: updatedRaw, cooked }, q.tail);
  });

  return {
    extractedCssList,
    updatedTemplateLiteral: t.templateLiteral(newQuasis, templateLiteral.expressions),
  };
}

function formatCssTemplateContent(cssChunks, source, classNode) {
  const combined = cssChunks.join('\n');
  const isMultiline = combined.includes('\n');

  if (!isMultiline) {
    return combined.trim();
  }

  // Detect class indentation from original source
  let classIndent = '';
  if (classNode.loc) {
    const lines = source.split(/\r?\n/);
    const startLine = lines[classNode.loc.start.line - 1] ?? '';
    const m = startLine.match(/^([ \t]*)/);
    if (m) classIndent = m[1];
  }
  const unit = classIndent.includes('\t') ? '\t' : '  ';
  const closeIndent = classIndent + unit + unit;
  const ruleIndent = closeIndent + unit;

  const lines = combined.split(/\r?\n/);
  while (lines.length > 0 && lines[0].trim() === '') {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }

  if (lines.length === 0) return '';

  let minIndent = Infinity;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const m = line.match(/^[ \t]*/);
    minIndent = Math.min(minIndent, m[0].length);
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;

  const reindented = lines.map((line) => {
    if (line.trim() === '') return '';
    return ruleIndent + line.slice(minIndent);
  });

  return `\n${reindented.join('\n')}\n${closeIndent}`;
}

/**
 * Find top-level returned `html\`...\`` TaggedTemplateExpressions directly inside `render()`
 * without descending into nested functions/callbacks.
 */
function findRenderReturnedHtmlTemplates(renderMethod, t) {
  const results = [];
  let hasConditionalReturn = false;

  function visitStatements(stmts, inBranch = false) {
    for (const stmt of stmts) {
      if (t.isReturnStatement(stmt) && stmt.argument) {
        if (inBranch) hasConditionalReturn = true;
        if (t.isTaggedTemplateExpression(stmt.argument) && isHtmlTag(stmt.argument.tag, t)) {
          results.push(stmt.argument);
        } else if (t.isConditionalExpression(stmt.argument)) {
          hasConditionalReturn = true;
        }
      } else if (t.isBlockStatement(stmt)) {
        visitStatements(stmt.body, inBranch);
      } else if (t.isIfStatement(stmt)) {
        visitStatements(
          t.isBlockStatement(stmt.consequent) ? stmt.consequent.body : [stmt.consequent],
          true
        );
        if (stmt.alternate) {
          visitStatements(
            t.isBlockStatement(stmt.alternate) ? stmt.alternate.body : [stmt.alternate],
            true
          );
        }
      }
    }
  }

  if (renderMethod.body && t.isBlockStatement(renderMethod.body)) {
    visitStatements(renderMethod.body.body, false);
  }

  return { templates: results, hasConditionalReturn };
}

function mergeIntoClassStyles(classNode, cssTaggedExpr, t) {
  const members = classNode.body.body;

  // 1. Check for existing `static get styles()`
  const existingStylesGetter = members.find(
    (m) =>
      t.isClassMethod(m) &&
      m.static &&
      m.kind === 'get' &&
      !m.computed &&
      t.isIdentifier(m.key, { name: 'styles' })
  );

  if (existingStylesGetter && t.isBlockStatement(existingStylesGetter.body)) {
    const retStmt = existingStylesGetter.body.body.find((s) => t.isReturnStatement(s));
    if (retStmt && retStmt.argument) {
      if (t.isArrayExpression(retStmt.argument)) {
        retStmt.argument = t.arrayExpression([...retStmt.argument.elements, cssTaggedExpr]);
      } else {
        retStmt.argument = t.arrayExpression([retStmt.argument, cssTaggedExpr]);
      }
      return true;
    }
  }

  // 2. Check for existing `static styles = ...` ClassProperty
  const existingStylesProp = members.find(
    (m) =>
      t.isClassProperty(m) &&
      m.static &&
      !m.computed &&
      t.isIdentifier(m.key, { name: 'styles' }) &&
      m.value != null
  );

  if (existingStylesProp) {
    if (t.isArrayExpression(existingStylesProp.value)) {
      existingStylesProp.value = t.arrayExpression([
        ...existingStylesProp.value.elements,
        cssTaggedExpr,
      ]);
    } else {
      existingStylesProp.value = t.arrayExpression([existingStylesProp.value, cssTaggedExpr]);
    }
    return true;
  }

  // 3. Create new `static get styles()` placed right after `static get properties()` or at top of class
  const newGetter = t.classMethod(
    'get',
    t.identifier('styles'),
    [],
    t.blockStatement([t.returnStatement(cssTaggedExpr)]),
    false,
    true
  );

  const propsIndex = members.findIndex(
    (m) =>
      m.static &&
      !m.computed &&
      ((t.isClassMethod(m) && m.kind === 'get' && t.isIdentifier(m.key, { name: 'properties' })) ||
        (t.isClassProperty(m) && t.isIdentifier(m.key, { name: 'properties' })))
  );

  const insertIndex = propsIndex !== -1 ? propsIndex + 1 : 0;
  members.splice(insertIndex, 0, newGetter);
  return true;
}

function ensureCssImport(ast, t) {
  const body = ast.program.body;
  let litImportDecl = null;
  let htmlFallbackDecl = null;
  let preferredPackage = null;

  for (const stmt of body) {
    if (!t.isImportDeclaration(stmt) || stmt.importKind === 'type') continue;
    const pkg = stmt.source.value;

    // Check if `css` is already imported in this declaration
    for (const spec of stmt.specifiers) {
      if (t.isImportSpecifier(spec)) {
        const importedName = t.isIdentifier(spec.imported)
          ? spec.imported.name
          : spec.imported.value;
        if (
          importedName === 'css' &&
          (pkg === 'lit-element' || pkg === 'lit' || pkg.startsWith('lit/') || pkg.startsWith('@lit/'))
        ) {
          return spec.local.name;
        }
        if (spec.local.name === 'css') {
          return 'css';
        }
      }
    }

    const isCoreLitPkg =
      pkg === 'lit-element' || pkg === 'lit' || pkg === '@polymer/lit-element';
    if (isCoreLitPkg) {
      if (!preferredPackage) preferredPackage = pkg;
      const hasNamespace = stmt.specifiers.some((s) => t.isImportNamespaceSpecifier(s));
      if (!hasNamespace) {
        const importsLitElement = stmt.specifiers.some(
          (s) =>
            t.isImportSpecifier(s) &&
            (t.isIdentifier(s.imported) ? s.imported.name : s.imported.value) === 'LitElement'
        );
        if (importsLitElement || !litImportDecl) {
          litImportDecl = stmt;
          preferredPackage = pkg;
        }
      }
    } else if (pkg === 'lit-html' || pkg.startsWith('lit/')) {
      if (!htmlFallbackDecl) {
        htmlFallbackDecl = stmt;
      }
      if (!preferredPackage) {
        preferredPackage = pkg === 'lit-html' ? 'lit-element' : 'lit';
      }
    }
  }

  if (litImportDecl) {
    litImportDecl.specifiers.push(t.importSpecifier(t.identifier('css'), t.identifier('css')));
    return 'css';
  }

  const targetPkg = preferredPackage ?? 'lit-element';
  const newImport = t.importDeclaration(
    [t.importSpecifier(t.identifier('css'), t.identifier('css'))],
    t.stringLiteral(targetPkg)
  );

  if (htmlFallbackDecl) {
    const idx = body.indexOf(htmlFallbackDecl);
    body.splice(idx + 1, 0, newImport);
  } else {
    body.unshift(newImport);
  }
  return 'css';
}

export default {
  name: 'lit-extract-static-styles',
  description:
    'Extracts static <style> blocks from LitElement render() html templates into static get styles()',
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['lit'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!source.includes('html') || !/<style[\s>]/i.test(source)) {
      return source;
    }

    const { parse, print, traverse, t } = api;
    const ast = parse(source);

    // Collect local names for `LitElement` (supports aliased `import { LitElement as Base }`)
    const litElementLocals = new Set(['LitElement']);
    let existingCssIdentifier = null;

    for (const stmt of ast.program.body) {
      if (!t.isImportDeclaration(stmt) || stmt.importKind === 'type') continue;
      const pkg = stmt.source.value;
      if (pkg === 'lit-element' || pkg === 'lit' || pkg === '@polymer/lit-element') {
        for (const spec of stmt.specifiers) {
          if (!t.isImportSpecifier(spec)) continue;
          const imp = t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
          if (imp === 'LitElement') {
            litElementLocals.add(spec.local.name);
          } else if (imp === 'css') {
            existingCssIdentifier = spec.local.name;
          }
        }
      }
    }

    let mutated = false;
    const pendingExtractions = [];

    function checkClass(classNode) {
      const superClass = classNode.superClass;
      if (!superClass) return;

      const isLitSubclass =
        (t.isIdentifier(superClass) && litElementLocals.has(superClass.name)) ||
        (t.isMemberExpression(superClass) &&
          !superClass.computed &&
          t.isIdentifier(superClass.property, { name: 'LitElement' }));

      if (!isLitSubclass) return;

      const renderMethod = classNode.body.body.find(
        (m) =>
          t.isClassMethod(m) &&
          !m.static &&
          m.kind === 'method' &&
          !m.computed &&
          t.isIdentifier(m.key, { name: 'render' })
      );
      if (!renderMethod) return;

      const { templates, hasConditionalReturn } = findRenderReturnedHtmlTemplates(renderMethod, t);
      if (templates.length !== 1 || hasConditionalReturn) {
        return;
      }

      const htmlTagged = templates[0];
      const { extractedCssList, updatedTemplateLiteral } = extractStaticStylesFromTemplateLiteral(
        htmlTagged.quasi,
        t,
        parse
      );

      if (extractedCssList.length === 0 || !updatedTemplateLiteral) {
        return;
      }

      pendingExtractions.push({
        classNode,
        htmlTagged,
        extractedCssList,
        updatedTemplateLiteral,
      });
    }

    traverse(ast, {
      ClassDeclaration(p) {
        checkClass(p.node);
      },
      ClassExpression(p) {
        checkClass(p.node);
      },
    });

    if (pendingExtractions.length === 0) return source;

    const cssLocalName = existingCssIdentifier ?? ensureCssImport(ast, t);

    for (const { classNode, htmlTagged, extractedCssList, updatedTemplateLiteral } of pendingExtractions) {
      const cssRaw = formatCssTemplateContent(extractedCssList, source, classNode);
      const cssCooked = cookTemplateRaw(cssRaw, parse);
      const cssTaggedExpr = t.taggedTemplateExpression(
        t.identifier(cssLocalName),
        t.templateLiteral([t.templateElement({ raw: cssRaw, cooked: cssCooked }, true)], [])
      );

      htmlTagged.quasi = updatedTemplateLiteral;
      mergeIntoClassStyles(classNode, cssTaggedExpr, t);
      mutated = true;
    }

    return mutated ? print(ast, {}, source) : source;
  },
};
