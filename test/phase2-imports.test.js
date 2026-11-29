import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as astToolkit from '../src/ast.js';
import { runCodemods } from '../src/runner.js';

import dedupeImports from '../codemods/dedupe-imports.js';
import removeUnusedImports from '../codemods/remove-unused-imports.js';
import removeUnusedBarrels from '../codemods/remove-unused-barrels.js';
import privatizeInternalExports from '../codemods/privatize-internal-exports.js';
import subpathLibraryImports from '../codemods/subpath-library-imports.js';
import commonjsToEsm from '../codemods/commonjs-to-esm.js';

const CODEMODS_DIR = path.resolve(import.meta.dirname, '../codemods');

function runSingleFile(codemod, source, { filePath = '/proj/src/sample.js', options = {} } = {}) {
  const api = astToolkit.createFileApi({
    filePath,
    flavor: filePath.endsWith('.ts') || filePath.endsWith('.tsx') ? 'typescript' : 'vanilla',
    framework: filePath.endsWith('.jsx') || filePath.endsWith('.tsx') ? 'react' : 'none',
  });
  return codemod.transform({
    filePath,
    source,
    options,
    api,
  });
}

function createVirtualProject(filesObj, rootDir = '/proj') {
  const filesMap = new Map();
  const deletedSet = new Set();
  for (const [relPath, content] of Object.entries(filesObj)) {
    filesMap.set(path.resolve(rootDir, relPath), content);
  }

  return {
    rootDir: path.resolve(rootDir),
    cache: new Map(),
    deletedSet,
    get allFiles() {
      return Array.from(filesMap.keys()).sort();
    },
    fileExists(absPath) {
      return filesMap.has(path.resolve(absPath));
    },
    readFile(absPath) {
      return filesMap.get(path.resolve(absPath)) ?? null;
    },
    writeFile(absPath, content) {
      const resolved = path.resolve(absPath);
      deletedSet.delete(resolved);
      filesMap.set(resolved, content);
    },
    deleteFile(absPath) {
      const resolved = path.resolve(absPath);
      filesMap.delete(resolved);
      deletedSet.add(resolved);
    },
  };
}

// ============================================================================
// 1. dedupe-imports
// ============================================================================
describe('dedupe-imports codemod', () => {
  it('merges default, named, aliased, and redundant side-effect imports while preserving comments', () => {
    const input = [
      '// File header comment',
      "import './setup.js';",
      "import Client from './client.js';",
      "import { get, post as sendPost } from './client.js';",
      "import { get, del } from './client.js';",
      "import './client.js';",
      '',
      'Client(get, sendPost, del);',
      '',
    ].join('\n');

    const output = runSingleFile(dedupeImports, input);
    assert.equal(
      output,
      [
        '// File header comment',
        "import './setup.js';",
        "import Client, { get, post as sendPost, del } from './client.js';",
        '',
        'Client(get, sendPost, del);',
        '',
      ].join('\n')
    );
  });

  it('keeps `import * as ns` separate from `{ named }` per ESM grammar rules', () => {
    const alreadyMinimal = [
      "import * as utils from './utils.js';",
      "import { format } from './utils.js';",
      '',
      'utils.log(format());',
      '',
    ].join('\n');

    // Nothing can be legally combined -> must return exact original source
    assert.equal(runSingleFile(dedupeImports, alreadyMinimal), alreadyMinimal);

    // When multiple named imports exist alongside `* as ns`, merges the named ones only
    const withExtraNamed = [
      "import * as utils from './utils.js';",
      "import DefaultUtil from './utils.js';",
      "import { format } from './utils.js';",
      "import { parse } from './utils.js';",
      '',
    ].join('\n');

    assert.equal(
      runSingleFile(dedupeImports, withExtraNamed),
      [
        "import * as utils from './utils.js';",
        "import DefaultUtil, { format, parse } from './utils.js';",
        '',
      ].join('\n')
    );
  });

  it('preserves standalone side-effect import when other import from same module is `import type`', () => {
    const tsInput = [
      "import './register.js';",
      "import type { Config } from './register.js';",
      "import type { Options } from './register.js';",
      'export type Combined = Config & Options;',
      '',
    ].join('\n');

    const output = runSingleFile(dedupeImports, tsInput, { filePath: '/proj/src/types.ts' });
    assert.equal(
      output,
      [
        "import './register.js';",
        "import type { Config, Options } from './register.js';",
        'export type Combined = Config & Options;',
        '',
      ].join('\n')
    );
  });
});

// ============================================================================
// 2. remove-unused-imports
// ============================================================================
describe('remove-unused-imports codemod', () => {
  it('removes unused specifiers and completely unused declarations while keeping side-effect imports', () => {
    const input = [
      '// Top banner',
      "import { completelyUnused } from './dead.js';",
      "import './styles.css';",
      "import DefaultApi, { usedFn, unusedFn } from './api.js';",
      '',
      'export const result = usedFn();',
      '',
    ].join('\n');

    const output = runSingleFile(removeUnusedImports, input);
    assert.equal(
      output,
      [
        '// Top banner',
        "import './styles.css';",
        "import { usedFn } from './api.js';",
        '',
        'export const result = usedFn();',
        '',
      ].join('\n')
    );
  });

  it('handles JSX React imports according to options.keepReactImport (default false)', () => {
    const jsxSource = [
      "import React, { useState } from 'react';",
      "import { Card, UnusedBadge } from './ui.jsx';",
      '',
      'export function Widget() {',
      '  const [n] = useState(0);',
      '  return <Card count={n} />;',
      '}',
      '',
    ].join('\n');

    // Default (React 17+ automatic JSX runtime): removes unused `React`
    assert.equal(
      runSingleFile(removeUnusedImports, jsxSource, { filePath: '/proj/src/Widget.jsx' }),
      [
        "import { useState } from 'react';",
        "import { Card } from './ui.jsx';",
        '',
        'export function Widget() {',
        '  const [n] = useState(0);',
        '  return <Card count={n} />;',
        '}',
        '',
      ].join('\n')
    );

    // Classic JSX runtime (`keepReactImport: true`): keeps `React`
    assert.equal(
      runSingleFile(removeUnusedImports, jsxSource, {
        filePath: '/proj/src/Widget.jsx',
        options: { keepReactImport: true },
      }),
      [
        "import React, { useState } from 'react';",
        "import { Card } from './ui.jsx';",
        '',
        'export function Widget() {',
        '  const [n] = useState(0);',
        '  return <Card count={n} />;',
        '}',
        '',
      ].join('\n')
    );
  });

  it('preserves TypeScript type references (`TSTypeReference`, `TSQualifiedName`, `TSTypeQuery`)', () => {
    const tsSource = [
      "import { User, NamespaceModels, runtimeConfig, UnusedHelper } from './models.ts';",
      "import type { UsedType, UnusedType } from './contracts.ts';",
      '',
      'export interface Admin extends UsedType {',
      '  user: User;',
      '  role: NamespaceModels.Role;',
      '  cfg: typeof runtimeConfig.defaults;',
      '}',
      '',
    ].join('\n');

    const output = runSingleFile(removeUnusedImports, tsSource, { filePath: '/proj/src/admin.ts' });
    assert.equal(
      output,
      [
        "import { User, NamespaceModels, runtimeConfig } from './models.ts';",
        "import type { UsedType } from './contracts.ts';",
        '',
        'export interface Admin extends UsedType {',
        '  user: User;',
        '  role: NamespaceModels.Role;',
        '  cfg: typeof runtimeConfig.defaults;',
        '}',
        '',
      ].join('\n')
    );
  });

  it('supports `keepEmptySideEffectImport: true` when all specifiers are unused', () => {
    const input = "import { unused } from './setup-env.js';\nconsole.log('ready');\n";
    assert.equal(
      runSingleFile(removeUnusedImports, input, {
        options: { keepEmptySideEffectImport: true },
      }),
      "import './setup-env.js';\nconsole.log('ready');\n"
    );
  });
});

// ============================================================================
// 3. remove-unused-barrels
// ============================================================================
describe('remove-unused-barrels codemod', () => {
  it('deletes nested unused barrels iteratively to fixpoint while keeping active/root/side-effect barrels', () => {
    const project = createVirtualProject({
      // Root index barrel -> skipped by default
      'index.js': "export { app } from './src/app.js';\n",
      // Entry barrel protected via options.entryBarrels
      'src/public/index.js': "export { Button } from '../ui/buttons/Button.js';\n",
      // Nested unused barrel chain: src/ui/index.js -> src/ui/buttons/index.js
      'src/ui/index.js': "export * from './buttons/index.js';\n",
      'src/ui/buttons/index.js': "export { Button } from './Button.js';\n",
      'src/ui/buttons/Button.js': 'export function Button() {}\n',
      // Pure non-index re-export file that is unused -> also deleted
      'src/ui/legacy-reexports.js': "export { Button as LegacyBtn } from './buttons/Button.js';\n",
      // Barrel that IS imported dynamically -> must be kept
      'src/lazy/index.js': "export { Heavy } from './Heavy.js';\n",
      'src/lazy/Heavy.js': 'export const Heavy = 1;\n',
      // Module with local declaration -> NOT a pure barrel, must be kept
      'src/mixed/index.js': "export const VERSION = '1.0';\nexport { Button } from '../ui/buttons/Button.js';\n",
      // Module with side effects -> NOT a pure barrel, must be kept
      'src/side/index.js': "initGlobalState();\nexport { Button } from '../ui/buttons/Button.js';\n",
      // Consumer importing Button directly + dynamic import of ./lazy
      'src/app.js': [
        "import { Button } from './ui/buttons/Button.js';",
        "export const app = () => import('./lazy');",
        'Button();',
      ].join('\n'),
    });

    removeUnusedBarrels.teardown({
      options: { entryBarrels: ['src/public/index.js'] },
      api: astToolkit,
      project,
    });

    const deletedRel = Array.from(project.deletedSet)
      .map((p) => path.relative('/proj', p))
      .sort();

    assert.deepEqual(deletedRel, [
      'src/ui/buttons/index.js',
      'src/ui/index.js',
      'src/ui/legacy-reexports.js',
    ]);
    assert.equal(project.fileExists('/proj/index.js'), true);
    assert.equal(project.fileExists('/proj/src/public/index.js'), true);
    assert.equal(project.fileExists('/proj/src/lazy/index.js'), true);
    assert.equal(project.fileExists('/proj/src/mixed/index.js'), true);
    assert.equal(project.fileExists('/proj/src/side/index.js'), true);
  });

  it('chains cleanly after fix-barrel-imports inside runCodemods virtual FS pipeline', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2-barrels-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src/widgets'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'src/widgets/Chart.js'),
        'export function Chart() { return "chart"; }\n'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src/widgets/index.js'),
        "export { Chart } from './Chart.js';\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src/page.js'),
        "import { Chart } from './widgets';\nexport const view = Chart();\n"
      );

      const summary = await runCodemods({
        config: {
          target: './src',
          rules: {
            'fix-barrel-imports': { enabled: true },
            'remove-unused-barrels': { enabled: true },
          },
        },
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: true,
        color: false,
      });

      assert.equal(summary.changedCount, 2);
      assert.equal(fs.existsSync(path.join(tmpDir, 'src/widgets/index.js')), false);
      assert.equal(
        fs.readFileSync(path.join(tmpDir, 'src/page.js'), 'utf8'),
        "import { Chart } from './widgets/Chart.js';\nexport const view = Chart();\n"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 4. privatize-internal-exports
// ============================================================================
describe('privatize-internal-exports codemod', () => {
  it('strips `export` from internal helpers while preserving externally imported exports, entry files, and namespace targets', () => {
    const files = {
      'src/index.js': [
        "import { publicFn } from './service.js';",
        "import * as allMath from './math.js';",
        'export function unusedInEntry() {}',
        'export { publicFn, allMath };',
      ].join('\n'),
      'src/service.js': [
        '/** Internal formatter */',
        'export function formatKey(k) {',
        '  return k.trim();',
        '}',
        '',
        'export const INTERNAL_PREFIX = "svc:";',
        'export class InternalStore {}',
        'export function publicFn(name) {',
        '  return INTERNAL_PREFIX + formatKey(name) + new InternalStore();',
        '}',
        '',
      ].join('\n'),
      'src/math.js': [
        'export function add(a, b) { return a + b; }',
        'export function internalSub(a, b) { return a - b; }',
        '',
      ].join('\n'),
    };

    const project = createVirtualProject(files);
    privatizeInternalExports.setup({ options: {}, api: astToolkit, project });

    // 1. Entry file (`index.js`) is skipped
    const indexAbs = '/proj/src/index.js';
    assert.equal(
      privatizeInternalExports.transform({
        filePath: indexAbs,
        source: project.readFile(indexAbs),
        options: {},
        api: astToolkit,
        project,
      }),
      files['src/index.js']
    );

    // 2. Namespace-imported file (`math.js`) is skipped
    const mathAbs = '/proj/src/math.js';
    assert.equal(
      privatizeInternalExports.transform({
        filePath: mathAbs,
        source: project.readFile(mathAbs),
        options: {},
        api: astToolkit,
        project,
      }),
      files['src/math.js']
    );

    // 3. `service.js` privatizes `formatKey`, `INTERNAL_PREFIX`, and `InternalStore`, keeping `publicFn` & JSDoc
    const serviceAbs = '/proj/src/service.js';
    const updatedService = privatizeInternalExports.transform({
      filePath: serviceAbs,
      source: project.readFile(serviceAbs),
      options: {},
      api: astToolkit,
      project,
    });

    assert.equal(
      updatedService,
      [
        '/** Internal formatter */',
        'function formatKey(k) {',
        '  return k.trim();',
        '}',
        '',
        'const INTERNAL_PREFIX = "svc:";',
        'class InternalStore {}',
        'export function publicFn(name) {',
        '  return INTERNAL_PREFIX + formatKey(name) + new InternalStore();',
        '}',
        '',
      ].join('\n')
    );
  });
});

// ============================================================================
// 5. subpath-library-imports
// ============================================================================
describe('subpath-library-imports codemod', () => {
  it('rewrites lodash and lodash-es named imports into default subpath imports', () => {
    const input = [
      '// Utility imports',
      "import { debounce, throttle as thr } from 'lodash';",
      "import { cloneDeep } from 'lodash-es';",
      "import _ from 'lodash';",
      '',
      'export const fn = debounce(thr(cloneDeep));',
      '',
    ].join('\n');

    const output = runSingleFile(subpathLibraryImports, input);
    assert.equal(
      output,
      [
        '// Utility imports',
        "import debounce from 'lodash/debounce';",
        "import thr from 'lodash/throttle';",
        "import cloneDeep from 'lodash-es/cloneDeep';",
        "import _ from 'lodash';",
        '',
        'export const fn = debounce(thr(cloneDeep));',
        '',
      ].join('\n')
    );
  });

  it('supports custom package object configs with `importStyle: "named"` and mixed default+named imports', () => {
    const input = "import Toolkit, { map, filter as keep } from 'my-ui';\n";
    const output = runSingleFile(subpathLibraryImports, input, {
      options: {
        packages: {
          'my-ui': { pattern: 'my-ui/es/{{member}}.js', importStyle: 'named' },
        },
      },
    });

    assert.equal(
      output,
      [
        "import Toolkit from 'my-ui';",
        "import { map } from 'my-ui/es/map.js';",
        "import { filter as keep } from 'my-ui/es/filter.js';",
        '',
      ].join('\n')
    );
  });
});

// ============================================================================
// 6. commonjs-to-esm
// ============================================================================
describe('commonjs-to-esm codemod', () => {
  it('converts top-level require(), destructured require(), side-effect require(), and unrolls module.exports object', () => {
    const input = [
      "'use strict';",
      "const path = require('node:path');",
      "const { readFile, writeFile: saveFile } = require('node:fs/promises');",
      "const join = require('node:path').join;",
      "require('./init-metrics.js');",
      '',
      'function loadConfig(dir) {',
      '  return join(path.resolve(dir), "cfg.json");',
      '}',
      '',
      'module.exports = {',
      '  loadConfig,',
      '  read: readFile,',
      '  saveFile,',
      '  VERSION: 2,',
      '};',
      '',
    ].join('\n');

    const output = runSingleFile(commonjsToEsm, input);
    assert.equal(
      output,
      [
        "import path from 'node:path';",
        "import { readFile, writeFile as saveFile } from 'node:fs/promises';",
        "import { join } from 'node:path';",
        "import './init-metrics.js';",
        '',
        'function loadConfig(dir) {',
        '  return join(path.resolve(dir), "cfg.json");',
        '}',
        '',
        'export { loadConfig, readFile as read, saveFile };',
        'export const VERSION = 2;',
        '',
      ].join('\n')
    );
  });

  it('converts `exports.foo = val` and `exports.bar = bar`, and converts `module.exports = expr` to `export default`', () => {
    const namedCjs = [
      'function compute(x) { return x * 2; }',
      'exports.compute = compute;',
      "exports.TAG = 'v1';",
      '',
    ].join('\n');

    assert.equal(
      runSingleFile(commonjsToEsm, namedCjs),
      [
        'function compute(x) { return x * 2; }',
        'export { compute };',
        "export const TAG = 'v1';",
        '',
      ].join('\n')
    );

    const defaultCjs = "const base = require('./base');\nmodule.exports = class Service extends base {};\n";
    assert.equal(
      runSingleFile(commonjsToEsm, defaultCjs),
      "import base from './base';\nexport default class Service extends base {}\n"
    );

    // `unrollExportsObject: false` keeps `export default { ... }`
    const keepObjCjs = 'const a = 1;\nmodule.exports = { a };\n';
    assert.equal(
      runSingleFile(commonjsToEsm, keepObjCjs, { options: { unrollExportsObject: false } }),
      'const a = 1;\nexport default { a };\n'
    );
  });

  it('skips files with conditional/nested require(), conditional module.exports, or reassigned require bindings', () => {
    const conditionalRequire = [
      'function lazyLoad(flag) {',
      "  return flag ? require('./a') : require('./b');",
      '}',
      'module.exports = lazyLoad;',
      '',
    ].join('\n');
    assert.equal(runSingleFile(commonjsToEsm, conditionalRequire), conditionalRequire);

    const conditionalExports = [
      "const prod = require('./prod');",
      'if (process.env.NODE_ENV === "production") {',
      '  module.exports = prod;',
      '} else {',
      '  module.exports = {};',
      '}',
      '',
    ].join('\n');
    assert.equal(runSingleFile(commonjsToEsm, conditionalExports), conditionalExports);

    const reassignedRequire = [
      "let handler = require('./default-handler');",
      'handler = wrap(handler);',
      'module.exports = handler;',
      '',
    ].join('\n');
    assert.equal(runSingleFile(commonjsToEsm, reassignedRequire), reassignedRequire);

    const requireResolve = [
      "const pkgPath = require.resolve('./pkg.json');",
      'module.exports = pkgPath;',
      '',
    ].join('\n');
    assert.equal(runSingleFile(commonjsToEsm, requireResolve), requireResolve);
  });

  it('keeps `export default` when object uses spread or `this`-referencing methods, and unrolls pure methods', () => {
    const withThisMethod = [
      'module.exports = {',
      '  count: 1,',
      '  getCount() {',
      '    return this.count;',
      '  },',
      '};',
      '',
    ].join('\n');

    assert.equal(
      runSingleFile(commonjsToEsm, withThisMethod),
      [
        'export default {',
        '  count: 1,',
        '  getCount() {',
        '    return this.count;',
        '  },',
        '};',
        '',
      ].join('\n')
    );

    const pureMethodObj = [
      'module.exports = {',
      '  double(n) {',
      '    return n * 2;',
      '  },',
      '};',
      '',
    ].join('\n');

    assert.equal(
      runSingleFile(commonjsToEsm, pureMethodObj),
      ['export function double(n) {', '  return n * 2;', '}', ''].join('\n')
    );
  });
});

// ============================================================================
// 7. End-to-end Phase 2 Pipeline Integration
// ============================================================================
describe('Phase 2 full import & dead-code pipeline', () => {
  it('chains subpath-library-imports, fix-barrel-imports, dedupe-imports, remove-unused-imports, remove-unused-barrels, and privatize-internal-exports', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2-pipeline-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src/domain'), { recursive: true });

      fs.writeFileSync(
        path.join(tmpDir, 'src/domain/user.js'),
        [
          'export function normalizeEmail(raw) {',
          '  return raw.trim().toLowerCase();',
          '}',
          '',
          'export function createUser(email) {',
          '  return { email: normalizeEmail(email) };',
          '}',
          '',
          'export function formatUser(u) {',
          '  return u.email;',
          '}',
          '',
        ].join('\n')
      );

      fs.writeFileSync(
        path.join(tmpDir, 'src/domain/index.js'),
        "export { createUser, formatUser } from './user.js';\n"
      );

      fs.writeFileSync(
        path.join(tmpDir, 'src/main.js'),
        [
          "import { debounce, noop } from 'lodash';",
          "import { createUser } from './domain/user.js';",
          "import { formatUser } from './domain';",
          "import { unusedHelper } from './dead.js';",
          '',
          'export const run = debounce((e) => formatUser(createUser(e)), 50);',
          '',
        ].join('\n')
      );

      fs.writeFileSync(
        path.join(tmpDir, 'src/dead.js'),
        'export function unusedHelper() {}\n'
      );

      const summary = await runCodemods({
        config: {
          target: './src',
          rules: {
            'subpath-library-imports': { enabled: true },
            'fix-barrel-imports': { enabled: true },
            'dedupe-imports': { enabled: true },
            'remove-unused-imports': { enabled: true },
            'remove-unused-barrels': { enabled: true },
            'privatize-internal-exports': { enabled: true },
          },
        },
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: true,
        color: false,
      });

      assert.ok(summary.changedCount >= 3);
      // Barrel was orphaned and deleted
      assert.equal(fs.existsSync(path.join(tmpDir, 'src/domain/index.js')), false);

      // `main.js` has deduplicated direct imports + tree-shaken lodash + unused `noop`/`unusedHelper` stripped
      assert.equal(
        fs.readFileSync(path.join(tmpDir, 'src/main.js'), 'utf8'),
        [
          "import debounce from 'lodash/debounce';",
          "import { createUser, formatUser } from './domain/user.js';",
          '',
          'export const run = debounce((e) => formatUser(createUser(e)), 50);',
          '',
        ].join('\n')
      );

      // `user.js` privatized `normalizeEmail` while keeping `createUser` and `formatUser` exported
      assert.equal(
        fs.readFileSync(path.join(tmpDir, 'src/domain/user.js'), 'utf8'),
        [
          'function normalizeEmail(raw) {',
          '  return raw.trim().toLowerCase();',
          '}',
          '',
          'export function createUser(email) {',
          '  return { email: normalizeEmail(email) };',
          '}',
          '',
          'export function formatUser(u) {',
          '  return u.email;',
          '}',
          '',
        ].join('\n')
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
