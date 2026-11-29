import path from 'node:path';
import * as recast from 'recast';
import * as babelParser from '@babel/parser';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';

export const traverse = _traverse.default ?? _traverse;
export { t, recast };

const BASE_PARSER_PLUGINS = [
  'importAttributes',
  'dynamicImport',
  'classProperties',
  'classPrivateProperties',
  'classPrivateMethods',
  'optionalChaining',
  'nullishCoalescingOperator',
  'topLevelAwait',
  'exportDefaultFrom',
  'exportNamespaceFrom',
  'decorators-legacy',
];

/**
 * Build the Babel parser plugin list appropriate for a file extension and JS flavor.
 */
export function resolveParserPlugins({ filePath = '', flavor = 'vanilla' } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const isTSFile = ext === '.ts' || ext === '.mts' || ext === '.cts';
  const isTSXFile = ext === '.tsx';

  if (isTSFile) {
    // Pure `.ts` files must NOT enable `jsx` so `<T>(x: T) => x` generics parse cleanly
    return ['typescript', ...BASE_PARSER_PLUGINS];
  }

  if (isTSXFile || flavor === 'typescript') {
    return ['typescript', 'jsx', ...BASE_PARSER_PLUGINS];
  }

  return ['jsx', ...BASE_PARSER_PLUGINS];
}

/**
 * Parse JavaScript / TypeScript source into a Recast-wrapped Babel AST
 * that preserves formatting and comments.
 *
 * @param {string} source
 * @param {object} [parserOptions]
 */
export function parse(source, parserOptions = {}) {
  const { filePath, flavor, plugins, ...restBabelOpts } = parserOptions;
  const resolvedPlugins = plugins ?? resolveParserPlugins({ filePath, flavor });

  return recast.parse(source, {
    parser: {
      parse(code) {
        return babelParser.parse(code, {
          sourceType: 'unambiguous',
          allowReturnOutsideFunction: true,
          tokens: true,
          plugins: resolvedPlugins,
          ...restBabelOpts,
        });
      },
    },
  });
}

/**
 * Create a file-scoped AST API wrapper whose `parse()` defaults to the target file's
 * extension and configured `{ flavor, framework }`.
 */
export function createFileApi({ filePath, flavor, framework } = {}) {
  return {
    traverse,
    t,
    recast,
    detectQuoteStyle,
    print,
    isRepeatableExpression,
    env: { flavor, framework },
    parse(source, overrides = {}) {
      return parse(source, { filePath, flavor, ...overrides });
    },
  };
}

/**
 * Infer predominant string quote style ('single' | 'double') from source code.
 * @param {string} source
 * @returns {'single' | 'double'}
 */
export function detectQuoteStyle(source) {
  let single = 0;
  let double = 0;
  const importQuoteRegex = /\bfrom\s+(['"])/g;
  let match;
  while ((match = importQuoteRegex.exec(source)) !== null) {
    if (match[1] === "'") single++;
    else double++;
  }
  if (single === 0 && double === 0) {
    single = (source.match(/'/g) || []).length;
    double = (source.match(/"/g) || []).length;
  }
  return double > single ? 'double' : 'single';
}

/**
 * Print a modified AST back to formatted source code via Recast.
 * @param {import('@babel/types').Node} ast
 * @param {object} [options]
 * @param {string} [originalSource]
 * @returns {string}
 */
export function print(ast, options = {}, originalSource = '') {
  const quote = options.quote ?? (originalSource ? detectQuoteStyle(originalSource) : 'single');
  return recast.print(ast, { quote, ...options }).code;
}

/**
 * Check whether an expression is free of side-effects so repeated occurrences
 * (e.g. `a.b && a.b.c`) can safely be collapsed into a single evaluation (`a.b?.c`).
 * @param {import('@babel/types').Node | null | undefined} node
 * @returns {boolean}
 */
export function isRepeatableExpression(node) {
  if (!node) return false;
  if (t.isIdentifier(node) || t.isThisExpression(node) || t.isSuper(node)) {
    return true;
  }
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node)
  ) {
    return true;
  }
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const objectSafe = isRepeatableExpression(node.object);
    const propertySafe = node.computed
      ? isRepeatableExpression(node.property)
      : t.isIdentifier(node.property) || t.isPrivateName(node.property);
    return objectSafe && propertySafe;
  }
  return false;
}
