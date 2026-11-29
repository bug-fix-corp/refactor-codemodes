# refactor-codemodes

A declarative, Rails-inspired AST codemod runner for refactoring JavaScript and TypeScript codebases (powered by `recast` + `@babel/parser` to preserve comments, indentation, and quote style).

## Quick Start (Any Project)

```bash
# 1. Install in your project (or run directly via npx)
npm install --save-dev refactor-codemodes

# 2. Interactive wizard: creates `codemods.config.js` in your project root
npx refactor-codemodes init

# 3. Check active rules for your configured flavor & framework
npx refactor-codemodes --list

# 4. Preview refactorings as a unified diff (dry-run, touches NO files)
npx refactor-codemodes

# 5. Apply refactorings on disk
npx refactor-codemodes --write
```

Non-interactive initialization is also supported:

```bash
npx refactor-codemodes init --yes --target ./src --flavor vanilla --framework none
```

## Central Activation File (`codemods.config.js`)

Running `npx refactor-codemodes init` generates `codemods.config.js` in your project root (`export default` for ESM packages, `module.exports` for CommonJS packages) so you can inspect and toggle rules in one place:

```js
export default {
  target: './src',

  // 'vanilla' | 'esm' | 'commonjs' | 'typescript'
  flavor: 'vanilla',

  // 'none' | 'react' | 'vue' | 'svelte' | 'node'
  framework: 'none',

  extensions: ['.js', '.mjs', '.cjs'],
  ignore: ['node_modules', 'dist', 'build', 'coverage', '.git'],

  rules: {
    'fix-barrel-imports': {
      enabled: true,
      includeExtension: true,
      ignoreSideEffects: false,
    },
    'optional-chaining': {
      enabled: true,
      minChainLength: 2,
      transformCalls: true,
    },
  },
};
```

## Built-in Codemods

1. **`fix-barrel-imports`** (`codemods/fix-barrel-imports.js`)
   Recursively resolves barrel re-exports (`index.js` / `index.ts`, `export * from`, `export { default as X } from`, and `import + export` barrels) down to the defining source modules with cycle protection and top-level side-effect safety.
2. **`optional-chaining`** (`codemods/optional-chaining.js`)
   Transforms chained `&&` guards (`a && a.b && a.b.c` → `a?.b?.c`, `items && items[0] && items[0].title` → `items?.[0]?.title`, `obj && obj.fn && obj.fn()` → `obj?.fn?.()`) while skipping impure calls.

## Publishing & Updating on npm (GitHub Actions)

Repository: https://github.com/bug-fix-corp/refactor-codemodes

1. **One-time setup on GitHub / npm**:
   - Create an **Automation / Granular Access Token** on [npmjs.com](https://www.npmjs.com/) and add it as `NPM_TOKEN` under **Settings → Secrets and variables → Actions** in `bug-fix-corp/refactor-codemodes` *(or configure npm Trusted Publishing for `.github/workflows/publish.yml`)*.
2. **Release a new version**:
   ```bash
   npm version patch   # or `minor` / `major` (updates package.json & creates git tag vX.Y.Z)
   git push origin main --follow-tags
   ```
   Pushing any `v*.*.*` tag (or publishing a GitHub Release) triggers `.github/workflows/publish.yml`, which runs the full test suite and publishes to npm with provenance.
