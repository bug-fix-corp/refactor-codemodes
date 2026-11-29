# refactor-codemodes

A declarative, Rails-inspired AST codemod runner for refactoring and architecturally organizing Vanilla JavaScript, LitElement 2, React, Node, and TypeScript codebases (powered by `recast` + `@babel/parser` to preserve comments, indentation, and quote style).

## Quick Start (Any Project)

```bash
# 1. Install in your project (or run directly via npx)
npm install --save-dev refactor-codemodes

# 2. Interactive wizard: creates `codemods.config.js` in your project root
npx refactor-codemodes init

# 3. Check active, disabled & profile-skipped rules
npx refactor-codemodes --list

# 4. Preview refactorings (including multi-file splits/moves) as a unified diff
npx refactor-codemodes

# 5. Apply refactorings on disk
npx refactor-codemodes --write
```

Additional CLI flags:

```bash
# Run only specific rule(s) without editing codemods.config.js
npx refactor-codemodes --only one-class-per-file,fix-barrel-imports

# Override flavor / framework on the fly (e.g. LitElement 2 project)
npx refactor-codemodes --flavor vanilla --framework lit

# Enable SHA-256 content caching (.codemod-cache.json) for single-file runs
npx refactor-codemodes --cache
```

## Error Isolation & Failure Log (`codemod-errors.log`)

If any file has broken syntax or triggers an unexpected AST error during refactoring, `refactor-codemodes` isolates the failure (leaving that file untouched while completing all valid files), writes full stack traces to `codemod-errors.log` in the project root, and exits with status code `1`.

## All 37 Built-in Codemods

Rules are activated and ordered top-to-bottom in `codemods.config.js`. Safe everyday optimizations are enabled by default; structural file-splitting/renaming rules are included as `enabled: false` (opt-in).

### 1. Multi-File Architecture & Code Organization
- **`break-circular-imports`** — Detects `A ↔ B` relative import cycles and extracts shared leaf symbols into `*.shared.js`
- **`one-class-per-file`** *(opt-in)* — Splits multi-class files into `<ClassName>.js`, moving private helpers & updating project imports
- **`one-function-per-file`** *(opt-in)* — Splits multi-function utility buckets into `<fnName>.js` modules & updates project imports
- **`named-exports-over-default`** *(opt-in)* — Converts named `export default class/function` to named exports across the project
- **`match-filename-to-export`** *(opt-in)* — Renames single-export files to match their exported class/function & updates imports
- **`extract-stateless-helpers`** *(opt-in)* — Hoists class `_helper()` methods that never use `this`/`super` to pure module functions
- **`encapsulate-private-members`** *(opt-in)* — Upgrades internal `this._prop` / `_method()` into ES `#private` members
- **`standardize-file-structure`** *(opt-in)* — Orders external imports, relative imports, constants, exports, and hoisted helpers
- **`commonjs-to-esm`** *(opt-in)* — Converts safe top-level `require()` / `module.exports` / `exports.*` to ESM `import` / `export`

### 2. Imports, Barrels & Bundle Tree-Shaking
- **`fix-barrel-imports`** — Recursively traces barrel re-exports (`index.js` / `index.ts`, `export *`) to direct source modules
- **`subpath-library-imports`** — Rewrites barrel package imports (`lodash`, `lodash-es`) to direct subpath imports
- **`dedupe-imports`** — Merges duplicate `import` declarations from the same module
- **`remove-unused-imports`** — Removes unused ES module specifiers and declarations (TypeScript & side-effect safe)
- **`remove-unused-barrels`** *(opt-in)* — Deletes pure re-export barrel `index.*` files once zero files import them
- **`privatize-internal-exports`** *(opt-in)* — Strips `export` from symbols never imported outside their own file

### 3. LitElement 2 / Web Components (`framework: 'lit'`)
- **`lit-barrel-tag-imports`** — Indexes `@customElement` & `customElements.define`, scans `html\`...\`` templates for `<my-tag>`, and replaces component barrel imports with exact direct element imports
- **`lit-extract-static-styles`** — Extracts static `<style>...</style>` from `render()` `html\`...\`` into `static get styles()` (`css\`...\``)
- **`lit-boolean-attributes`** — Rewrites `disabled="${x}"` → `?disabled="${x}"` on HTML boolean attributes inside `html\`...\``

### 4. Modern ESNext Syntax & Null-Safety
- **`optional-chaining`** — `a && a.b && a.b.c` → `a?.b?.c`
- **`nullish-coalescing`** — `x !== null && x !== undefined ? x : y` / `x != null ? x : y` → `x ?? y`
- **`logical-assignment`** — `a = a || b` → `a ||= b` (`&&=`, `??=`)
- **`var-to-const-let`** — Scope- and hoisting-safe `var` → `const` / `let`
- **`destructuring-access`** — Collapses consecutive `const a = obj.a; const b = obj.b;` → `const { a, b } = obj;`
- **`object-shorthand`** — `{ a: a, fn: function() {} }` → `{ a, fn() {} }`
- **`object-array-spread`** — `Object.assign({}, a, b)` → `{ ...a, ...b }`, `[].concat([1], [2])` → `[1, 2]`
- **`template-literals`** — String `+` chains → `` `...` ``
- **`modern-builtins`** — `arr[arr.length - 1]` → `arr.at(-1)`, `hasOwnProperty.call` → `Object.hasOwn`, `Math.pow` → `**`

### 5. Runtime, Loop, Async, Control-Flow & Browser DOM
- **`array-method-optimizations`** — `filter(fn)[0]` → `find(fn)`, `filter(fn).length > 0` → `some(fn)`, `map(fn).flat()` → `flatMap(fn)`, `indexOf` → `includes`
- **`hoist-allocations`** — Hoists static `[...].includes(x)` inside functions to module-top `Set` & stateless `new RegExp(...)` to module scope
- **`foreach-to-for-of`** *(opt-in)* — Converts statement-level `arr.forEach(...)` into `for (const item of arr)`
- **`remove-redundant-async`** — Unwraps `return await x` outside `try/catch` (and optional `stripAsyncWithoutAwait`)
- **`parallelize-awaits`** — Combines independent sequential `await` declarations into `await Promise.all([...])`
- **`promises-to-async-await`** *(opt-in)* — Refactors `.then().catch()` return chains into `async` / `await`
- **`guard-clauses`** *(opt-in)* — Inverts single outer `if (cond) { ... }` function bodies into early `if (!cond) return;` guards
- **`simplify-boolean-expressions`** — Simplifies `cond ? true : false` and `if (cond) return true; return false;`
- **`dead-code-cleanup`** — Strips `debugger;`, unreachable statements after `return`/`throw`, and `if (false)` branches
- **`dom-optimizations`** — `el.parentNode.removeChild(el)` → `el.remove()`, `#id` `querySelector` → `getElementById`, and `{ passive: true }` scroll/touch listeners

## Publishing Updates (GitHub Actions)

Repository: https://github.com/bug-fix-corp/refactor-codemodes

```bash
npm version patch   # or `minor` / `major`
git push origin main --follow-tags
```
