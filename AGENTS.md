# AI Codemod Authoring Guide (`AGENTS.md`)

When asked to create or update a codemod in this repository, follow these conventions so every rule plugs cleanly into the runner and central registry.

## Architecture Overview

- **`codemods.config.js`** — Single Rails-style registry controlling which codemods are active, their execution order, and per-rule options.
- **`codemods/<rule-name>.js`** — Individual codemod modules (ES modules). Files starting with `_` (such as `codemods/_template.js`) are ignored by discovery.
- **`src/ast.js`** — Shared Recast + `@babel/parser` + `@babel/traverse` + `@babel/types` helpers that preserve comments, indentation, and quote style.
- **`src/runner.js`** — Discovers target JS files recursively, maintains an in-memory virtual file overlay across the pipeline, computes unified diffs in dry-run mode, and writes files only when `--write` is passed.

## Codemod Contract

Every codemod in `codemods/<rule-name>.js` must default-export an object with:

```js
export default {
  name: 'my-rule-name',
  description: 'Concise description shown in `npm run refactor:list`',

  // Optional profile constraints ('*' = all; flavors: 'vanilla' | 'esm' | 'commonjs' | 'typescript'; frameworks: 'none' | 'lit' | 'react' | 'vue' | 'svelte' | 'node')
  flavors: ['*'],
  frameworks: ['*'],
  crossFile: false, // Set `true` if rule inspects or mutates multiple files via `project`
  defaultOptions: {},

  // Optional lifecycle hooks called once per pipeline stage (`project` supports createFile, writeFile, moveFile, deleteFile, resolveImport, toImportPath)
  setup({ options, api, project }) {},
  teardown({ options, api, project }) {},

  // Transform a single file; return modified string or original `source`
  transform({ filePath, source, options = {}, api, project }) {
    const { parse, print, traverse, t, isRepeatableExpression, env } = api;
    // Fast bailout check before parsing AST when possible
    const ast = parse(source);
    let mutated = false;

    traverse(ast, {
      // AST visitors
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
```

## Safety & Quality Checklist for AI-Generated Codemods

1. **Preserve formatting & comments**: Always parse with `api.parse(source)` and serialize with `api.print(ast, {}, source)`. Never return `print(ast)` when `mutated === false`.
2. **Side-effect awareness**: Use `api.isRepeatableExpression(node)` before collapsing duplicate expressions (never collapse `getItem() && getItem().id` into a single call).
3. **Cross-file inspection**: Use `project.readFile(absPath)` and `project.fileExists(absPath)` rather than `fs` directly so dry-run pipelines and chained codemods stay consistent, and cache expensive analyses inside `project.cache`.
4. **Register & test**:
   - Add the new rule to `codemods.config.js` (set `enabled: true` or as requested by the user).
   - Add thorough unit tests (including edge cases and negative cases that must *not* transform) in `test/<rule-name>.test.js` using `node:test` and `node:assert/strict`.
   - Verify with `npm test` and `npm run refactor:list`.
