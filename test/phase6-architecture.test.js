import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as astToolkit from '../src/ast.js';
import { loadAvailableCodemods, runCodemods } from '../src/runner.js';

import extractStatelessHelpers from '../codemods/extract-stateless-helpers.js';
import encapsulatePrivateMembers from '../codemods/encapsulate-private-members.js';
import namedExportsOverDefault from '../codemods/named-exports-over-default.js';
import oneClassPerFile from '../codemods/one-class-per-file.js';
import oneFunctionPerFile from '../codemods/one-function-per-file.js';
import breakCircularImports from '../codemods/break-circular-imports.js';
import matchFilenameToExport from '../codemods/match-filename-to-export.js';
import standardizeFileStructure from '../codemods/standardize-file-structure.js';

const CODEMODS_DIR = path.resolve(import.meta.dirname, '../codemods');

async function withTempProjectAsync(filesObj, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linter-phase6-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'tmp-phase6-proj', type: 'module' }, null, 2),
      'utf8'
    );
    for (const [relPath, content] of Object.entries(filesObj)) {
      const fullPath = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runSingleTransform(codemod, source, options = {}, filePath = '/proj/src/sample.js') {
  const api = astToolkit.createFileApi({ filePath, flavor: 'esm', framework: 'none' });
  return codemod.transform({
    filePath,
    source,
    options: { ...(codemod.defaultOptions ?? {}), ...options },
    api,
    project: null,
  });
}

// ---------------------------------------------------------------------------
// 1. extract-stateless-helpers
// ---------------------------------------------------------------------------
describe('extract-stateless-helpers', () => {
  it('hoists stateless underscore methods above the class and rewrites this._helper(...) calls', () => {
    const input = [
      'export class InvoiceFormatter {',
      '  constructor(currency) {',
      '    this.currency = currency;',
      '  }',
      '',
      '  _padAmount(n) {',
      '    return Number(n).toFixed(2);',
      '  }',
      '',
      '  format(amount) {',
      '    return `${this.currency}${this._padAmount(amount)}`;',
      '  }',
      '}',
      '',
    ].join('\n');

    const output = runSingleTransform(extractStatelessHelpers, input);
    assert.match(output, /function padAmount\(n\)\s*\{\s*return Number\(n\)\.toFixed\(2\);\s*\}/);
    assert.match(output, /this\.currency\}\$\{padAmount\(amount\)\}/);
    assert.ok(!output.includes('_padAmount'));
    assert.ok(output.indexOf('function padAmount') < output.indexOf('export class InvoiceFormatter'));
  });

  it('avoids top-level and local variable name collisions when choosing hoisted name', () => {
    const input = [
      'const trim = (s) => s;',
      'const _trim = trim;',
      '',
      'class Parser {',
      '  _trim(raw) {',
      '    return raw.replace(/^\\s+|\\s+$/g, "");',
      '  }',
      '',
      '  run(input) {',
      '    return this._trim(input);',
      '  }',
      '}',
      '',
    ].join('\n');

    const output = runSingleTransform(extractStatelessHelpers, input);
    assert.match(output, /function trimHelper\(raw\)/);
    assert.match(output, /return trimHelper\(input\);/);
  });

  it('supports onlyUnderscoreMethods: false while keeping lifecycle and uncalled public methods intact', () => {
    const input = [
      'class Widget {',
      '  render() {',
      '    return "<div>" + this.escapeHtml("hi") + "</div>";',
      '  }',
      '',
      '  escapeHtml(str) {',
      '    return str.replace(/</g, "&lt;");',
      '  }',
      '',
      '  publicApiVersion() {',
      '    return "1.0.0";',
      '  }',
      '}',
      '',
    ].join('\n');

    const output = runSingleTransform(extractStatelessHelpers, input, {
      onlyUnderscoreMethods: false,
    });
    assert.match(output, /function escapeHtml\(str\)/);
    assert.match(output, /escapeHtml\("hi"\)/);
    assert.match(output, /render\(\)/);
    assert.match(output, /publicApiVersion\(\)/);
  });

  it('does NOT extract methods referencing this/super, passed unbound, or overridden by same-file subclasses', () => {
    const input = [
      'class Base {',
      '  _usesThis(x) {',
      '    return x + this.offset;',
      '  }',
      '  _passedUnbound(x) {',
      '    return x * 2;',
      '  }',
      '  _overridden() {',
      '    return 1;',
      '  }',
      '  compute(items) {',
      '    return items.map(this._passedUnbound).length + this._overridden();',
      '  }',
      '}',
      '',
      'class Child extends Base {',
      '  _overridden() {',
      '    return 2;',
      '  }',
      '}',
      '',
    ].join('\n');

    assert.equal(runSingleTransform(extractStatelessHelpers, input), input);
  });
});

// ---------------------------------------------------------------------------
// 2. encapsulate-private-members
// ---------------------------------------------------------------------------
describe('encapsulate-private-members', () => {
  it('converts truly internal _fields and _methods to #private syntax while skipping externally accessed ones', async () => {
    await withTempProjectAsync(
      {
        'src/Counter.js': [
          'export class Counter {',
          '  _count = 0;',
          '  _exposedTag = "v1";',
          '  __dunder = true;',
          '',
          '  _bump(step) {',
          '    this._count += step;',
          '    return this?._count;',
          '  }',
          '',
          '  increment() {',
          '    return this._bump(1);',
          '  }',
          '}',
          '',
        ].join('\n'),
        'src/inspector.js': [
          "import { Counter } from './Counter.js';",
          'const c = new Counter();',
          'console.log(c._exposedTag);',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['encapsulate-private-members'],
          write: true,
        });

        assert.equal(res.changedCount, 1);
        const updated = fs.readFileSync(path.join(tmpDir, 'src/Counter.js'), 'utf8');
        assert.match(updated, /#count = 0;/);
        assert.match(updated, /#bump\(step\)/);
        assert.match(updated, /this\.#count \+= step;/);
        assert.match(updated, /return this\?\.#count;/);
        assert.match(updated, /return this\.#bump\(1\);/);
        // Externally accessed & dunder remain untouched
        assert.match(updated, /_exposedTag = "v1";/);
        assert.match(updated, /__dunder = true;/);

        // Verify Node 24 executes the generated private fields/methods cleanly
        const mod = await import(pathToFileURL(path.join(tmpDir, 'src/Counter.js')).href);
        const inst = new mod.Counter();
        assert.equal(inst.increment(), 1);
        assert.equal(inst._exposedTag, 'v1');
        assert.equal(inst._count, undefined);
      }
    );
  });

  it('skips classes extended by subclasses in the project and TypeScript public/protected members', async () => {
    await withTempProjectAsync(
      {
        'src/Base.ts': [
          'export class Base {',
          '  _shared = 10;',
          '}',
          'export class Sub extends Base {',
          '  public _pubField = 1;',
          '  protected _protField = 2;',
          '  _subSecret = 3;',
          '  read() {',
          '    return this._shared + this._subSecret;',
          '  }',
          '}',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'typescript',
          only: ['encapsulate-private-members'],
          write: true,
        });

        const out = fs.readFileSync(path.join(tmpDir, 'src/Base.ts'), 'utf8');
        // Base._shared must stay `_shared` because Sub extends Base
        assert.match(out, /_shared = 10;/);
        assert.match(out, /public _pubField = 1;/);
        assert.match(out, /protected _protField = 2;/);
        // Sub._subSecret has no subclasses and is private to Sub -> becomes `#subSecret`!
        assert.match(out, /#subSecret = 3;/);
        assert.match(out, /this\._shared \+ this\.#subSecret/);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 3. named-exports-over-default
// ---------------------------------------------------------------------------
describe('named-exports-over-default', () => {
  it('converts named default class/function exports and updates default, aliased, and barrel re-exports', async () => {
    await withTempProjectAsync(
      {
        'src/Logger.js': 'export default class Logger {\n  info(m) { return m; }\n}\n',
        'src/parseUrl.js': 'export default function parseUrl(u) {\n  return u.trim();\n}\n',
        'src/anon.js': 'export default function () {\n  return 42;\n}\n',
        'src/barrel.js': "export { default as AppLogger } from './Logger.js';\n",
        'src/app.js': [
          "import Logger from './Logger.js';",
          "import parseAlias from './parseUrl.js';",
          "import anon from './anon.js';",
          'export function run() {',
          '  return new Logger().info(parseAlias(" hi ")) + anon();',
          '}',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['named-exports-over-default'],
          write: true,
        });

        assert.equal(
          fs.readFileSync(path.join(tmpDir, 'src/Logger.js'), 'utf8'),
          'export class Logger {\n  info(m) { return m; }\n}\n'
        );
        assert.equal(
          fs.readFileSync(path.join(tmpDir, 'src/parseUrl.js'), 'utf8'),
          'export function parseUrl(u) {\n  return u.trim();\n}\n'
        );
        assert.equal(
          fs.readFileSync(path.join(tmpDir, 'src/anon.js'), 'utf8'),
          'export default function () {\n  return 42;\n}\n'
        );
        assert.equal(
          fs.readFileSync(path.join(tmpDir, 'src/barrel.js'), 'utf8'),
          "export { Logger as AppLogger } from './Logger.js';\n"
        );
        assert.equal(
          fs.readFileSync(path.join(tmpDir, 'src/app.js'), 'utf8'),
          [
            "import { Logger } from './Logger.js';",
            "import { parseUrl as parseAlias } from './parseUrl.js';",
            "import anon from './anon.js';",
            'export function run() {',
            '  return new Logger().info(parseAlias(" hi ")) + anon();',
            '}',
            '',
          ].join('\n')
        );

        const appMod = await import(pathToFileURL(path.join(tmpDir, 'src/app.js')).href);
        assert.equal(appMod.run(), 'hi42');
      }
    );
  });

  it('skips modules that already export a colliding named symbol or are dynamically imported', async () => {
    await withTempProjectAsync(
      {
        'src/Collision.js': 'const existing = 1;\nexport { existing as Collision };\nexport default function Collision() {}\n',
        'src/LazyModal.js': 'export default class LazyModal {}\n',
        'src/loader.js': "export const load = () => import('./LazyModal.js');\n",
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['named-exports-over-default'],
          write: false,
        });
        assert.equal(res.changedCount, 0);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 4. one-class-per-file
// ---------------------------------------------------------------------------
describe('one-class-per-file', () => {
  it('splits secondary exported classes with needed imports and exclusive helpers into dedicated files', async () => {
    await withTempProjectAsync(
      {
        'src/tag.js': 'export function makeTag(t) { return `[${t}]`; }\n',
        'src/User.js': [
          "import { makeTag } from './tag.js';",
          '',
          'function formatRole(role) {',
          '  return makeTag(role.toUpperCase());',
          '}',
          '',
          'export class User {',
          '  constructor(name) {',
          '    this.name = name;',
          '  }',
          '}',
          '',
          'export class AdminUser extends User {',
          '  badge() {',
          '    return `${formatRole("admin")} ${this.name}`;',
          '  }',
          '}',
          '',
        ].join('\n'),
        'src/main.js': [
          "import { User, AdminUser as Admin } from './User.js';",
          'export function demo() {',
          '  return [new User("Ada").name, new Admin("Grace").badge()];',
          '}',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['one-class-per-file'],
          write: true,
        });

        const adminPath = path.join(tmpDir, 'src/AdminUser.js');
        assert.ok(fs.existsSync(adminPath), 'AdminUser.js should be created');

        const userSrc = fs.readFileSync(path.join(tmpDir, 'src/User.js'), 'utf8');
        const adminSrc = fs.readFileSync(adminPath, 'utf8');
        const mainSrc = fs.readFileSync(path.join(tmpDir, 'src/main.js'), 'utf8');

        // User.js no longer needs `makeTag` or `formatRole` or `AdminUser`
        assert.ok(!userSrc.includes('AdminUser'));
        assert.ok(!userSrc.includes('makeTag'));
        assert.ok(userSrc.includes('export class User'));

        // AdminUser.js gets `makeTag`, `User`, `formatRole`, and `export class AdminUser`
        assert.match(adminSrc, /import \{ makeTag \} from ['"]\.\/tag\.js['"]/);
        assert.match(adminSrc, /import \{ User \} from ['"]\.\/User\.js['"]/);
        assert.match(adminSrc, /function formatRole\(role\)/);
        assert.match(adminSrc, /export class AdminUser extends User/);

        // main.js imports AdminUser from ./AdminUser.js
        assert.match(mainSrc, /import \{ User \} from ['"]\.\/User\.js['"]/);
        assert.match(mainSrc, /import \{ AdminUser as Admin \} from ['"]\.\/AdminUser\.js['"]/);

        const mainMod = await import(pathToFileURL(path.join(tmpDir, 'src/main.js')).href);
        assert.deepEqual(mainMod.demo(), ['Ada', '[ADMIN] Grace']);
      }
    );
  });

  it('does NOT split unexported internal helper classes or classes coupled to mutable let state', async () => {
    await withTempProjectAsync(
      {
        'src/Tree.js': [
          'class TreeNode { constructor(v) { this.v = v; } }',
          'export class Tree { root = new TreeNode(1); }',
          '',
        ].join('\n'),
        'src/Stateful.js': [
          'let seq = 0;',
          'export class First { id = ++seq; }',
          'export class Second { id = ++seq; }',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['one-class-per-file'],
          write: false,
        });
        assert.equal(res.changedCount, 0);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 5. one-function-per-file
// ---------------------------------------------------------------------------
describe('one-function-per-file', () => {
  it('splits pure utility bucket files, wires sibling function imports, updates consumers, and deletes emptied bucket', async () => {
    await withTempProjectAsync(
      {
        'src/utils.js': [
          'export function add(a, b) {',
          '  return a + b;',
          '}',
          '',
          'export function sumThree(a, b, c) {',
          '  return add(add(a, b), c);',
          '}',
          '',
        ].join('\n'),
        'src/calc.js': [
          "import { add, sumThree } from './utils.js';",
          'export const result = () => add(1, 2) + sumThree(3, 4, 5);',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['one-function-per-file'],
          write: true,
        });

        assert.ok(!fs.existsSync(path.join(tmpDir, 'src/utils.js')), 'emptied utils.js deleted');
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/add.js')), 'add.js created');
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/sumThree.js')), 'sumThree.js created');

        const deletedEntry = res.results.find((r) => r.relativePath === 'src/utils.js');
        assert.equal(deletedEntry?.status, 'deleted');

        const sumThreeSrc = fs.readFileSync(path.join(tmpDir, 'src/sumThree.js'), 'utf8');
        assert.match(sumThreeSrc, /import \{ add \} from ['"]\.\/add\.js['"]/);

        const calcSrc = fs.readFileSync(path.join(tmpDir, 'src/calc.js'), 'utf8');
        assert.match(calcSrc, /import \{ add \} from ['"]\.\/add\.js['"]/);
        assert.match(calcSrc, /import \{ sumThree \} from ['"]\.\/sumThree\.js['"]/);

        const calcMod = await import(pathToFileURL(path.join(tmpDir, 'src/calc.js')).href);
        assert.equal(calcMod.result(), 15);
      }
    );
  });

  it('turns original file into re-export barrel when keepBarrel: true, and skips impure files', async () => {
    await withTempProjectAsync(
      {
        'src/math.js': 'export function sq(x) { return x * x; }\nexport function cube(x) { return x * x * x; }\n',
        'src/impure.js': 'let count = 0;\nexport function f1() { return ++count; }\nexport function f2() { return count; }\n',
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          config: {
            rules: {
              'one-function-per-file': { enabled: true, keepBarrel: true },
            },
          },
          write: true,
        });

        assert.ok(fs.existsSync(path.join(tmpDir, 'src/sq.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/cube.js')));
        const mathBarrel = fs.readFileSync(path.join(tmpDir, 'src/math.js'), 'utf8');
        assert.match(mathBarrel, /export \{ sq \} from ['"]\.\/sq\.js['"]/);
        assert.match(mathBarrel, /export \{ cube \} from ['"]\.\/cube\.js['"]/);

        // Impure file untouched
        assert.ok(!fs.existsSync(path.join(tmpDir, 'src/f1.js')));
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 6. break-circular-imports
// ---------------------------------------------------------------------------
describe('break-circular-imports', () => {
  it('breaks 2-file A <-> B cycles by extracting leaf functions/consts into <aStem>-<bStem>.shared.js', async () => {
    await withTempProjectAsync(
      {
        'src/order.js': [
          "import { calculateTax } from './tax.js';",
          '',
          'export const TAX_RATE = 0.1;',
          '',
          'export function roundCents(value) {',
          '  return Math.round(value * 100) / 100;',
          '}',
          '',
          'export function computeOrderTotal(subtotal) {',
          '  return roundCents(subtotal + calculateTax(subtotal));',
          '}',
          '',
        ].join('\n'),
        'src/tax.js': [
          "import { TAX_RATE, roundCents } from './order.js';",
          '',
          'export function calculateTax(amount) {',
          '  return roundCents(amount * TAX_RATE);',
          '}',
          '',
        ].join('\n'),
        'src/checkout.js': [
          "import { computeOrderTotal, roundCents } from './order.js';",
          'export const checkout = (n) => roundCents(computeOrderTotal(n));',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['break-circular-imports'],
          write: true,
        });

        const sharedPath = path.join(tmpDir, 'src/order-tax.shared.js');
        assert.ok(fs.existsSync(sharedPath), 'order-tax.shared.js should be created');

        const sharedSrc = fs.readFileSync(sharedPath, 'utf8');
        const orderSrc = fs.readFileSync(path.join(tmpDir, 'src/order.js'), 'utf8');
        const taxSrc = fs.readFileSync(path.join(tmpDir, 'src/tax.js'), 'utf8');
        const checkoutSrc = fs.readFileSync(path.join(tmpDir, 'src/checkout.js'), 'utf8');

        assert.match(sharedSrc, /export const TAX_RATE = 0\.1;/);
        assert.match(sharedSrc, /export function roundCents\(value\)/);
        assert.ok(!sharedSrc.includes('./tax.js') && !sharedSrc.includes('./order.js'));

        // `tax.js` no longer imports `order.js`!
        assert.ok(!taxSrc.includes('./order.js'));
        assert.match(taxSrc, /from ['"]\.\/order-tax\.shared\.js['"]/);

        // `order.js` imports `roundCents` from `order-tax.shared.js`
        assert.match(orderSrc, /import \{ roundCents \} from ['"]\.\/order-tax\.shared\.js['"]/);

        // External consumer `checkout.js` gets `roundCents` from `order-tax.shared.js`
        assert.match(checkoutSrc, /import \{ computeOrderTotal \} from ['"]\.\/order\.js['"]/);
        assert.match(checkoutSrc, /import \{ roundCents \} from ['"]\.\/order-tax\.shared\.js['"]/);

        const checkoutMod = await import(pathToFileURL(path.join(tmpDir, 'src/checkout.js')).href);
        assert.equal(checkoutMod.checkout(50), 55);
      }
    );
  });

  it('safely skips non-leaf mutual recursion cycles where both sides call each other', async () => {
    await withTempProjectAsync(
      {
        'src/even.js': [
          "import { isOdd } from './odd.js';",
          'export function isEven(n) { return n === 0 ? true : isOdd(n - 1); }',
          '',
        ].join('\n'),
        'src/odd.js': [
          "import { isEven } from './even.js';",
          'export function isOdd(n) { return n === 0 ? false : isEven(n - 1); }',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['break-circular-imports'],
          write: false,
        });
        assert.equal(res.changedCount, 0);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 7. match-filename-to-export
// ---------------------------------------------------------------------------
describe('match-filename-to-export', () => {
  it('renames single-export class and function modules and updates relative imports across files', async () => {
    await withTempProjectAsync(
      {
        'src/user-profile.js': 'export class UserProfile {\n  greet() { return "hi"; }\n}\n',
        'src/slug-helper.js': 'export default function slugify(s) {\n  return s.toLowerCase();\n}\n',
        'src/my-element.js': [
          'export class MyElement {}',
          "customElements.define('my-element', MyElement);",
          '',
        ].join('\n'),
        'src/index.js': [
          "import { UserProfile } from './user-profile.js';",
          "import slugify from './slug-helper.js';",
          "import { MyElement } from './my-element.js';",
          'export { UserProfile, slugify, MyElement };',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['match-filename-to-export'],
          write: true,
        });

        assert.ok(!fs.existsSync(path.join(tmpDir, 'src/user-profile.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/UserProfile.js')));

        assert.ok(!fs.existsSync(path.join(tmpDir, 'src/slug-helper.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/slugify.js')));

        // Custom element & index.js must NOT be renamed
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/my-element.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/index.js')));

        const indexSrc = fs.readFileSync(path.join(tmpDir, 'src/index.js'), 'utf8');
        assert.match(indexSrc, /from ['"]\.\/UserProfile\.js['"]/);
        assert.match(indexSrc, /from ['"]\.\/slugify\.js['"]/);
        assert.match(indexSrc, /from ['"]\.\/my-element\.js['"]/);
      }
    );
  });

  it('skips main/app/test/config/shared files, multi-export files, and colliding filenames', async () => {
    await withTempProjectAsync(
      {
        'src/main.js': 'export function bootstrap() {}\n',
        'src/widget.test.js': 'export function testHelper() {}\n',
        'src/a-b.shared.js': 'export function sharedLeaf() {}\n',
        'src/multi.js': 'export function one() {}\nexport function two() {}\n',
        'src/Foo.js': 'export class Foo {}\n',
        'src/other-foo.js': 'export class Foo {}\n',
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          only: ['match-filename-to-export'],
          write: false,
        });
        assert.equal(res.changedCount, 0);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 8. standardize-file-structure
// ---------------------------------------------------------------------------
describe('standardize-file-structure', () => {
  it('orders external imports, relative imports, consts, exports, and hoisted private functions', () => {
    const input = [
      '// @ts-check',
      "import { z } from './z.js';",
      "import path from 'node:path';",
      'function format(v) {',
      '  return `${PREFIX}:${v}`;',
      '}',
      "import { a } from './a.js';",
      "import fs from 'node:fs';",
      'export function run(x) {',
      '  return format(x) + z + a + typeof fs + typeof path;',
      '}',
      "const PREFIX = 'app';",
      'const MULTIPLIER = 2;',
      'export const VERSION = MULTIPLIER;',
      '',
    ].join('\n');

    const output = runSingleTransform(standardizeFileStructure, input);

    const idxPragma = output.indexOf('// @ts-check');
    const idxFs = output.indexOf("import fs from 'node:fs'");
    const idxPath = output.indexOf("import path from 'node:path'");
    const idxRelA = output.indexOf("import { a } from './a.js'");
    const idxRelZ = output.indexOf("import { z } from './z.js'");
    const idxPrefix = output.indexOf("const PREFIX = 'app'");
    const idxMult = output.indexOf('const MULTIPLIER = 2');
    const idxRun = output.indexOf('export function run(x)');
    const idxVersion = output.indexOf('export const VERSION = MULTIPLIER');
    const idxFormat = output.indexOf('function format(v)');

    assert.ok(idxPragma === 0, 'file pragma stays at line 1');
    assert.ok(idxFs < idxPath, 'external imports sorted alphabetically');
    assert.ok(idxPath < idxRelA, 'external imports precede relative imports');
    assert.ok(idxRelA < idxRelZ, 'relative imports sorted alphabetically');
    assert.ok(idxRelZ < idxPrefix, 'imports precede non-exported consts');
    assert.ok(idxPrefix < idxMult, 'non-exported const relative order preserved');
    assert.ok(idxMult < idxRun, 'consts precede exports');
    assert.ok(idxRun < idxVersion, 'exports relative order preserved');
    assert.ok(idxVersion < idxFormat, 'private helper functions moved to bottom');
  });

  it('bails out on side-effect imports, top-level calls, impure consts, or TDZ dependencies', () => {
    const sideEffectImport = "import './polyfill.js';\nimport fs from 'node:fs';\nexport const X = 1;\n";
    assert.equal(runSingleTransform(standardizeFileStructure, sideEffectImport), sideEffectImport);

    const topLevelCall = "function helper() {}\ninitApp();\nexport const X = 1;\n";
    assert.equal(runSingleTransform(standardizeFileStructure, topLevelCall), topLevelCall);

    const impureConst = "function helper() {}\nconst cfg = loadConfig();\nexport const X = cfg;\n";
    assert.equal(runSingleTransform(standardizeFileStructure, impureConst), impureConst);

    const tdzHazard = "export const BASE = 10;\nconst DERIVED = BASE * 2;\nexport function get() { return DERIVED; }\n";
    assert.equal(runSingleTransform(standardizeFileStructure, tdzHazard), tdzHazard);
  });
});

// ---------------------------------------------------------------------------
// 9. Multi-rule Phase 6 pipeline integration test
// ---------------------------------------------------------------------------
describe('Phase 6 end-to-end architectural pipeline', () => {
  it('cleanly chains default-to-named, class split, filename match, private encapsulation, helper hoisting, and file structure', async () => {
    await withTempProjectAsync(
      {
        'src/store-entities.js': [
          'export default class Cart {',
          '  _items = [];',
          '',
          '  _roundPrice(n) {',
          '    return Math.round(n * 100) / 100;',
          '  }',
          '',
          '  add(price) {',
          '    this._items.push(this._roundPrice(price));',
          '  }',
          '',
          '  total() {',
          '    return this._roundPrice(this._items.reduce((s, x) => s + x, 0));',
          '  }',
          '}',
          '',
          'export class Coupon {',
          '  _percent = 10;',
          '  apply(amount) {',
          '    return amount * (1 - this._percent / 100);',
          '  }',
          '}',
          '',
        ].join('\n'),
        'src/index.js': [
          "import MyCart, { Coupon } from './store-entities.js';",
          'export function checkout() {',
          '  const cart = new MyCart();',
          '  cart.add(10.554);',
          '  cart.add(9.446);',
          '  return new Coupon().apply(cart.total());',
          '}',
          '',
        ].join('\n'),
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'esm',
          config: {
            rules: [
              'named-exports-over-default',
              'one-class-per-file',
              'match-filename-to-export',
              'extract-stateless-helpers',
              'encapsulate-private-members',
              'standardize-file-structure',
            ],
          },
          write: true,
        });

        // `store-entities.js` became `Cart.js` and `Coupon.js`!
        assert.ok(!fs.existsSync(path.join(tmpDir, 'src/store-entities.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/Cart.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/Coupon.js')));

        const cartSrc = fs.readFileSync(path.join(tmpDir, 'src/Cart.js'), 'utf8');
        assert.match(cartSrc, /#items = \[\];/);
        assert.match(cartSrc, /function roundPrice\(n\)/);
        // `standardize-file-structure` moved hoisted `roundPrice` below `export class Cart`
        assert.ok(cartSrc.indexOf('export class Cart') < cartSrc.indexOf('function roundPrice(n)'));

        const entryMod = await import(pathToFileURL(path.join(tmpDir, 'src/index.js')).href);
        assert.equal(entryMod.checkout(), 18);
      }
    );
  });

  it('registers all 8 Phase 6 codemods cleanly in loadAvailableCodemods and supports dry-run virtual FS', async () => {
    const registry = await loadAvailableCodemods(CODEMODS_DIR);
    const phase6Names = [
      'extract-stateless-helpers',
      'encapsulate-private-members',
      'named-exports-over-default',
      'one-class-per-file',
      'one-function-per-file',
      'break-circular-imports',
      'match-filename-to-export',
      'standardize-file-structure',
    ];

    for (const name of phase6Names) {
      const mod = registry.get(name);
      assert.ok(mod, `Expected codemod "${name}" to be discoverable`);
      assert.equal(mod.name, name);
      assert.equal(typeof mod.description, 'string');
      assert.ok(mod.description.length > 10);
    }

    // Verify dry-run (`write: false`) computes created/deleted/modified diffs without touching disk
    await withTempProjectAsync(
      {
        'src/button.ts': 'export class Button {\n  label = "ok";\n}\n',
        'src/view.ts': "import { Button } from './button';\nexport const btn = new Button();\n",
      },
      async (tmpDir) => {
        const res = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'typescript',
          only: ['match-filename-to-export'],
          write: false,
        });

        // Disk untouched in dry-run
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/button.ts')));
        assert.ok(!fs.existsSync(path.join(tmpDir, 'src/Button.ts')));

        const statuses = Object.fromEntries(
          res.results.map((r) => [r.relativePath, r.status])
        );
        assert.equal(statuses['src/button.ts'], 'deleted');
        assert.equal(statuses['src/Button.ts'], 'created');
        assert.equal(statuses['src/view.ts'], 'modified');

        const viewAfter = res.results.find((r) => r.relativePath === 'src/view.ts').after;
        assert.match(viewAfter, /import \{ Button \} from ['"]\.\/Button['"]/);
      }
    );
  });

  it('handles chained stateless helpers, getter/setter private pairs, @customElement decorator, and basename-matching utility functions', async () => {
    // Chained `_outer` -> `this._inner` hoisting + async helper
    const chainedSrc = [
      'class Transformer {',
      '  _inner(s) { return s.trim(); }',
      '  async _outer(s) { return this._inner(s).toUpperCase(); }',
      '  async run(v) { return await this._outer(v); }',
      '}',
      '',
    ].join('\n');
    const chainedOut = runSingleTransform(extractStatelessHelpers, chainedSrc);
    assert.match(chainedOut, /function inner\(s\)/);
    assert.match(chainedOut, /async function outer\(s\)/);
    assert.match(chainedOut, /return inner\(s\)\.toUpperCase\(\);/);
    assert.match(chainedOut, /return await outer\(v\);/);

    // Getter/setter `#value` encapsulation & skipping destructured `const { _destructured } = this`
    const getSetSrc = [
      'class Box {',
      '  _raw = 1;',
      '  _destructured = 2;',
      '  get _val() { return this._raw; }',
      '  set _val(v) { this._raw = v; }',
      '  read() {',
      '    const { _destructured } = this;',
      '    this._val = 5;',
      '    return this._val + _destructured;',
      '  }',
      '}',
      '',
    ].join('\n');
    const getSetOut = runSingleTransform(encapsulatePrivateMembers, getSetSrc);
    assert.match(getSetOut, /#raw = 1;/);
    assert.match(getSetOut, /get #val\(\)/);
    assert.match(getSetOut, /set #val\(v\)/);
    assert.match(getSetOut, /_destructured = 2;/);

    // `@customElement` decorator skipped by match-filename-to-export & basename kept by one-function-per-file
    await withTempProjectAsync(
      {
        'src/x-badge.ts': "@customElement('x-badge')\nexport class XBadge {}\n",
        'src/clamp.js': 'export function clamp(n) { return n; }\nexport function lerp(a, b) { return clamp(a + b); }\n',
      },
      async (tmpDir) => {
        await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          target: './src',
          flavor: 'typescript',
          only: ['match-filename-to-export', 'one-function-per-file'],
          write: true,
        });

        assert.ok(fs.existsSync(path.join(tmpDir, 'src/x-badge.ts')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/clamp.js')));
        assert.ok(fs.existsSync(path.join(tmpDir, 'src/lerp.js')));
      }
    );
  });
});
