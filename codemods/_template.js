/**
 * Template for creating a new codemod.
 * Files prefixed with `_` are ignored by the codemod runner.
 *
 * Steps to add a new rule:
 *   1. Create `codemods/<rule-name>.js` exporting `{ name, description, flavors, frameworks, defaultOptions, transform }`.
 *   2. Register `<rule-name>` in `codemods.config.js` under `rules`.
 *   3. Add unit tests in `test/<rule-name>.test.js` and run `npm test`.
 */
export default {
  name: 'example-rule',
  description: 'One-line summary of what this codemod refactors',

  // Restrict to specific language flavors or '*' for all ('vanilla' | 'esm' | 'commonjs' | 'typescript')
  flavors: ['*'],

  // Restrict to specific frameworks or '*' for all ('none' | 'react' | 'vue' | 'svelte' | 'node')
  frameworks: ['*'],

  // Default options written into `codemods.config.js` by `refactor-codemodes init`
  defaultOptions: {},

  /**
   * @param {object} ctx
   * @param {string} ctx.filePath  - Absolute path of the file being transformed
   * @param {string} ctx.source    - Current source text of the file
   * @param {object} ctx.options   - Rule options configured in `codemods.config.js`
   * @param {object} ctx.api       - `{ parse, print, traverse, t, recast, isRepeatableExpression, env }`
   * @param {object} ctx.project   - `{ rootDir, env, allFiles, fileExists, readFile, cache }`
   * @returns {string} Updated source code (or unchanged `source` if nothing matched)
   */
  transform({ source, options = {}, api }) {
    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      // Add Babel AST visitors here
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
