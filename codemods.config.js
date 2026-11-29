/**
 * Central Codemod Registry (Rails-style rule activation file)
 *
 * Inspect or toggle which refactoring codemods will run and in what order.
 *   - `npm run refactor:list`   -> inspect enabled, disabled & skipped rules
 *   - `npm run refactor`        -> preview unified diffs (dry-run, touches NO files)
 *   - `npm run refactor:write`  -> apply refactorings on disk
 */
export default {
  // Default folder(s) to scan recursively when no CLI path is passed
  target: './examples',

  // Language flavor: 'vanilla' | 'esm' | 'commonjs' | 'typescript'
  flavor: 'vanilla',

  // Project framework: 'none' | 'lit' | 'react' | 'vue' | 'svelte' | 'node'
  framework: 'none',

  // File extensions to process
  extensions: ['.js', '.mjs', '.cjs'],

  // Folders to skip during recursive traversal
  ignore: ['node_modules', 'dist', 'build', 'coverage', '.git'],

  // Codemods execute top-to-bottom in pipeline order.
  // Safe everyday optimizations are enabled by default; structural file-splitting/renaming
  // rules are `enabled: false` (opt-in) so you can enable them per project as needed.
  rules: {
    // -------------------------------------------------------------------------
    // 1. Module Format & Multi-File Architectural Organization
    // -------------------------------------------------------------------------
    'commonjs-to-esm': {
      enabled: false,
      unrollExportsObject: true,
    },
    'break-circular-imports': {
      enabled: true,
    },
    'one-class-per-file': {
      enabled: false,
    },
    'one-function-per-file': {
      enabled: false,
      keepBarrel: false,
    },
    'named-exports-over-default': {
      enabled: false,
    },
    'match-filename-to-export': {
      enabled: false,
    },

    // -------------------------------------------------------------------------
    // 2. Barrel & Subpath Import Resolution (Tree-Shaking)
    // -------------------------------------------------------------------------
    'lit-barrel-tag-imports': {
      enabled: true, // Auto-runs only when `framework: 'lit'`
      removeUnusedComponentBarrels: true,
    },
    'fix-barrel-imports': {
      enabled: true,
      includeExtension: true,
      ignoreSideEffects: false,
    },
    'subpath-library-imports': {
      enabled: true,
      packages: {
        lodash: 'lodash/{{member}}',
        'lodash-es': 'lodash-es/{{member}}',
      },
    },
    'remove-unused-barrels': {
      enabled: false,
      includeRootIndex: false,
    },
    'privatize-internal-exports': {
      enabled: false,
      entryPatterns: ['index.js', 'index.ts', 'main.js', 'main.ts'],
    },

    // -------------------------------------------------------------------------
    // 3. Class Hygiene & LitElement 2 Web Components
    // -------------------------------------------------------------------------
    'extract-stateless-helpers': {
      enabled: false,
      onlyUnderscoreMethods: true,
    },
    'encapsulate-private-members': {
      enabled: false,
    },
    'lit-extract-static-styles': {
      enabled: true, // Auto-runs only when `framework: 'lit'`
    },
    'lit-boolean-attributes': {
      enabled: true, // Auto-runs only when `framework: 'lit'`
    },

    // -------------------------------------------------------------------------
    // 4. Modern ESNext Syntax, Null-Safety, Runtime, Async & DOM Optimizations
    // -------------------------------------------------------------------------
    'dead-code-cleanup': {
      enabled: true,
      stripConsoleLog: false,
    },
    'var-to-const-let': {
      enabled: true,
    },
    'optional-chaining': {
      enabled: true,
      minChainLength: 2,
      transformCalls: true,
    },
    'nullish-coalescing': {
      enabled: true,
    },
    'logical-assignment': {
      enabled: true,
    },
    'destructuring-access': {
      enabled: true,
    },
    'object-shorthand': {
      enabled: true,
    },
    'object-array-spread': {
      enabled: true,
      assumeConcatArgsAreArrays: false,
      sliceToSpread: false,
    },
    'template-literals': {
      enabled: true,
    },
    'modern-builtins': {
      enabled: true,
    },
    'array-method-optimizations': {
      enabled: true,
    },
    'hoist-allocations': {
      enabled: true,
      minArraySetSize: 3,
    },
    'foreach-to-for-of': {
      enabled: false,
    },
    'promises-to-async-await': {
      enabled: false,
    },
    'remove-redundant-async': {
      enabled: true,
      stripAsyncWithoutAwait: false,
    },
    'parallelize-awaits': {
      enabled: true,
    },
    'guard-clauses': {
      enabled: false,
      minBodyStatements: 2,
    },
    'simplify-boolean-expressions': {
      enabled: true,
    },
    'dom-optimizations': {
      enabled: true,
      textContentOverInnerText: false,
    },

    // -------------------------------------------------------------------------
    // 5. Final Import Deduplication, Pruning & File Structure
    // -------------------------------------------------------------------------
    'dedupe-imports': {
      enabled: true,
    },
    'remove-unused-imports': {
      enabled: true,
      keepReactImport: false,
    },
    'standardize-file-structure': {
      enabled: false,
    },
  },
};
