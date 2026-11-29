/**
 * Central Codemod Registry (Rails-style rule activation file)
 *
 * Inspect or toggle which refactoring codemods will run and in what order.
 * Run `npm run refactor:list` to inspect active rules, `npm run refactor` to preview
 * diffs (dry-run), and `npm run refactor:write` to apply changes on disk.
 */
export default {
  // Default folder(s) to scan recursively when no CLI path is passed
  target: './examples',

  // Language flavor: 'vanilla' | 'esm' | 'commonjs' | 'typescript'
  flavor: 'vanilla',

  // Project framework: 'none' | 'react' | 'vue' | 'svelte' | 'node'
  framework: 'none',

  // File extensions to process
  extensions: ['.js', '.mjs', '.cjs'],

  // Folders to skip during recursive traversal
  ignore: ['node_modules', 'dist', 'build', 'coverage', '.git'],

  // Codemods execute top-to-bottom in the order listed below.
  // Set `enabled: false` (or `false`) to disable a rule without deleting it.
  rules: {
    'fix-barrel-imports': {
      enabled: true,
      includeExtension: true, // Keep `.js` extension on resolved direct imports
      ignoreSideEffects: false, // Do not bypass files with top-level side effects
    },

    'optional-chaining': {
      enabled: true,
      minChainLength: 2, // Minimum `&&` hops (2 => `a && a.b`, 3 => `a && a.b && a.b.c`)
      transformCalls: true, // Also transform `obj && obj.fn && obj.fn()` -> `obj?.fn?.()`
    },
  },
};
