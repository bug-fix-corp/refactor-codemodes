import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as astToolkit from '../src/ast.js';
import { isCodemodCompatible } from '../src/profiles.js';

import arrayMethodOptimizations from '../codemods/array-method-optimizations.js';
import hoistAllocations from '../codemods/hoist-allocations.js';
import foreachToForOf from '../codemods/foreach-to-for-of.js';
import removeRedundantAsync from '../codemods/remove-redundant-async.js';
import parallelizeAwaits from '../codemods/parallelize-awaits.js';
import promisesToAsyncAwait from '../codemods/promises-to-async-await.js';
import guardClauses from '../codemods/guard-clauses.js';
import simplifyBooleanExpressions from '../codemods/simplify-boolean-expressions.js';
import deadCodeCleanup from '../codemods/dead-code-cleanup.js';
import domOptimizations from '../codemods/dom-optimizations.js';

function apply(codemod, source, options = {}, filePath = '/virtual/file.js') {
  const api = astToolkit.createFileApi({
    filePath,
    flavor: filePath.endsWith('.ts') ? 'typescript' : 'vanilla',
    framework: 'none',
  });
  return codemod.transform({
    filePath,
    source,
    options,
    api,
  });
}

describe('Phase 4: Runtime, Loop, Async, Control-Flow & Browser DOM Codemods', () => {
  it('exports valid Codemod Contract metadata on all 10 Phase 4 codemods', () => {
    const allCodemods = [
      [arrayMethodOptimizations, 'array-method-optimizations'],
      [hoistAllocations, 'hoist-allocations'],
      [foreachToForOf, 'foreach-to-for-of'],
      [removeRedundantAsync, 'remove-redundant-async'],
      [parallelizeAwaits, 'parallelize-awaits'],
      [promisesToAsyncAwait, 'promises-to-async-await'],
      [guardClauses, 'guard-clauses'],
      [simplifyBooleanExpressions, 'simplify-boolean-expressions'],
      [deadCodeCleanup, 'dead-code-cleanup'],
      [domOptimizations, 'dom-optimizations'],
    ];

    for (const [mod, expectedName] of allCodemods) {
      assert.equal(mod.name, expectedName);
      assert.equal(typeof mod.description, 'string');
      assert.ok(mod.description.length > 10);
      assert.ok(Array.isArray(mod.flavors));
      assert.ok(Array.isArray(mod.frameworks));
      assert.equal(typeof mod.defaultOptions, 'object');
      assert.equal(typeof mod.transform, 'function');

      // No-op input must return exact untouched source string
      const untouched = '// header comment\nconst untouched = 123;\n';
      assert.equal(apply(mod, untouched), untouched);
    }
  });

  describe('1. array-method-optimizations', () => {
    it('transforms arr.filter(fn)[0] into arr.find(fn)', () => {
      assert.equal(
        apply(arrayMethodOptimizations, 'const first = users.filter((u) => u.active)[0];'),
        'const first = users.find((u) => u.active);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const item = list.filter(pred, ctx)[0];'),
        'const item = list.find(pred, ctx);'
      );
    });

    it('does NOT transform arr.filter(fn)[0] when mutated or non-zero index', () => {
      const assignTarget = 'users.filter((u) => u.active)[0] = replacement;';
      assert.equal(apply(arrayMethodOptimizations, assignTarget), assignTarget);

      const secondIdx = 'const second = users.filter((u) => u.active)[1];';
      assert.equal(apply(arrayMethodOptimizations, secondIdx), secondIdx);
    });

    it('transforms arr.filter(fn).length comparisons into arr.some(fn) / !arr.some(fn)', () => {
      assert.equal(
        apply(arrayMethodOptimizations, 'const hasActive = users.filter(isActive).length > 0;'),
        'const hasActive = users.some(isActive);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const hasAny = users.filter(isActive).length !== 0;'),
        'const hasAny = users.some(isActive);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const atLeastOne = users.filter(isActive).length >= 1;'),
        'const atLeastOne = users.some(isActive);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const isEmpty = users.filter(isActive).length === 0;'),
        'const isEmpty = !users.some(isActive);'
      );
    });

    it('transforms arr.map(fn).flat() and .flat(1) into arr.flatMap(fn)', () => {
      assert.equal(
        apply(arrayMethodOptimizations, 'const tags = posts.map((p) => p.tags).flat();'),
        'const tags = posts.flatMap((p) => p.tags);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const tags = posts.map((p) => p.tags).flat(1);'),
        'const tags = posts.flatMap((p) => p.tags);'
      );

      // Deep flat(2) must NOT become flatMap
      const deepFlat = 'const deep = posts.map((p) => p.matrix).flat(2);';
      assert.equal(apply(arrayMethodOptimizations, deepFlat), deepFlat);
    });

    it('transforms indexOf comparisons into includes / !includes', () => {
      assert.equal(
        apply(arrayMethodOptimizations, 'const a = items.indexOf(x) !== -1;'),
        'const a = items.includes(x);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const b = items.indexOf(x) > -1;'),
        'const b = items.includes(x);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const c = items.indexOf(x) >= 0;'),
        'const c = items.includes(x);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const d = items.indexOf(x) === -1;'),
        'const d = !items.includes(x);'
      );
      assert.equal(
        apply(arrayMethodOptimizations, 'const e = items.indexOf(x) < 0;'),
        'const e = !items.includes(x);'
      );

      // Must NOT rewrite 2-arg indexOf(x, fromIndex) or `> 0`
      const twoArg = 'const ok = items.indexOf(x, 2) !== -1;';
      assert.equal(apply(arrayMethodOptimizations, twoArg), twoArg);
      const afterFirst = 'const afterFirst = items.indexOf(x) > 0;';
      assert.equal(apply(arrayMethodOptimizations, afterFirst), afterFirst);
    });
  });

  describe('2. hoist-allocations', () => {
    it('hoists static literal array .includes() inside functions into module-level Set after imports', () => {
      const input = [
        "import { check } from './auth.js';",
        '',
        'function canEdit(role) {',
        "  return ['admin', 'editor', 'owner'].includes(role);",
        '}',
      ].join('\n');

      const out = apply(hoistAllocations, input);
      assert.match(out, /import \{ check \} from '\.\/auth\.js';\s*const ALLOWED_ROLE_SET = new Set\(\['admin', 'editor', 'owner'\]\);/);
      assert.match(out, /return ALLOWED_ROLE_SET\.has\(role\);/);
    });

    it('avoids naming collisions with existing module bindings and respects minArraySetSize', () => {
      const input = [
        "const ALLOWED_ROLE_SET = 'taken';",
        'function check(role) {',
        "  if (['a', 'b'].includes(role)) return false;",
        "  return ['admin', 'editor', 'owner'].includes(role);",
        '}',
      ].join('\n');

      const out = apply(hoistAllocations, input);
      assert.ok(out.includes('const ALLOWED_ROLE_SET_2 = new Set('));
      assert.ok(out.includes('ALLOWED_ROLE_SET_2.has(role)'));
      // 2-element array stays untouched under default minArraySetSize: 3
      assert.ok(out.includes("['a', 'b'].includes(role)"));
    });

    it('hoists stateless new RegExp() out of functions and loops, but NEVER stateful /g or /y regexes', () => {
      const input = [
        'function validate(str) {',
        "  return new RegExp('^[a-z0-9]+$', 'i').test(str);",
        '}',
        'function tokenize(str) {',
        "  return new RegExp('\\\\w+', 'g').exec(str);",
        "  return new RegExp('\\\\d+', 'y').exec(str);",
        '}',
      ].join('\n');

      const out = apply(hoistAllocations, input);
      assert.ok(out.includes("const _REGEX_1 = new RegExp('^[a-z0-9]+$', 'i');"));
      assert.ok(out.includes('return _REGEX_1.test(str);'));
      // Stateful /g and /y regexes MUST remain inline!
      assert.ok(out.includes("new RegExp('\\\\w+', 'g').exec(str)"));
      assert.ok(out.includes("new RegExp('\\\\d+', 'y').exec(str)"));
    });
  });

  describe('3. foreach-to-for-of', () => {
    it('transforms statement-level forEach into for-of with const/let and converts bare return to continue', () => {
      const input = [
        'items.forEach((item) => {',
        '  if (!item.enabled) return;',
        '  process(item);',
        '});',
      ].join('\n');

      const expected = [
        'for (const item of items) {',
        '  if (!item.enabled) continue;',
        '  process(item);',
        '}',
      ].join('\n');

      assert.equal(apply(foreachToForOf, input), expected);
    });

    it('uses `let` when callback parameter is reassigned', () => {
      const input = [
        'names.forEach(function(name) {',
        '  name = name.trim();',
        '  save(name);',
        '});',
      ].join('\n');

      const out = apply(foreachToForOf, input);
      assert.ok(out.startsWith('for (let name of names) {'));
    });

    it('skips multi-arg callbacks, thisArg, optional chains, value returns, nested-loop returns, and `this` in function()', () => {
      const cases = [
        'items.forEach((item, index) => { log(item, index); });',
        'items.forEach((item) => { this.push(item); }, ctx);',
        'items?.forEach((item) => { log(item); });',
        'user?.items.forEach((item) => { log(item); });',
        'items.forEach((item) => { if (item) return 42; });',
        'items.forEach(async (item) => { await save(item); });',
        'items.forEach(function(item) { this.handle(item); });',
        'items.forEach(function(item) { log(arguments.length, item); });',
        'items.forEach((item) => { for (const sub of item.subs) { if (sub.bad) return; } finish(item); });',
      ];

      for (const src of cases) {
        assert.equal(apply(foreachToForOf, src), src);
      }
    });
  });

  describe('4. remove-redundant-async', () => {
    it('removes `await` from `return await expr` outside try/catch but preserves it inside TryStatement', () => {
      const outsideTry = [
        'async function loadUser(id) {',
        '  return await fetchUser(id);',
        '}',
      ].join('\n');
      assert.equal(
        apply(removeRedundantAsync, outsideTry),
        ['async function loadUser(id) {', '  return fetchUser(id);', '}'].join('\n')
      );

      const insideTry = [
        'async function safeLoad(id) {',
        '  try {',
        '    return await fetchUser(id);',
        '  } catch (err) {',
        '    return null;',
        '  }',
        '}',
      ].join('\n');
      assert.equal(apply(removeRedundantAsync, insideTry), insideTry);
    });

    it('strips `async` only when stripAsyncWithoutAwait: true and safe to do so', () => {
      const syncFn = 'async function compute(x) {\n  return x * 2;\n}';
      assert.equal(apply(removeRedundantAsync, syncFn), syncFn);
      assert.equal(
        apply(removeRedundantAsync, syncFn, { stripAsyncWithoutAwait: true }),
        'function compute(x) {\n  return x * 2;\n}'
      );

      // Must NOT strip async when function throws (changes rejection into synchronous throw!)
      const throwingFn = 'async function fail() {\n  throw new Error("boom");\n}';
      assert.equal(
        apply(removeRedundantAsync, throwingFn, { stripAsyncWithoutAwait: true }),
        throwingFn
      );

      // Must NOT strip async when callers chain .then()
      const withCallerThen = [
        'async function getNum() {',
        '  return 7;',
        '}',
        'getNum().then(console.log);',
      ].join('\n');
      assert.equal(
        apply(removeRedundantAsync, withCallerThen, { stripAsyncWithoutAwait: true }),
        withCallerThen
      );

      // Must NOT strip async when TS return type explicitly expects Promise
      const tsPromiseFn = 'async function getNum(): Promise<number> {\n  return 7;\n}';
      assert.equal(
        apply(removeRedundantAsync, tsPromiseFn, { stripAsyncWithoutAwait: true }, '/virtual/file.ts'),
        tsPromiseFn
      );
    });
  });

  describe('5. parallelize-awaits', () => {
    it('collapses independent consecutive const awaits into Promise.all while keeping dependent ones sequential', () => {
      const input = [
        'async function loadDashboard(userId) {',
        '  const user = await fetchUser(userId);',
        '  const settings = await fetchSettings(userId);',
        '  const posts = await fetchPosts(user.id);',
        '  return { user, settings, posts };',
        '}',
      ].join('\n');

      const expected = [
        'async function loadDashboard(userId) {',
        '  const [user, settings] = await Promise.all([fetchUser(userId), fetchSettings(userId)]);',
        '  const posts = await fetchPosts(user.id);',
        '  return { user, settings, posts };',
        '}',
      ].join('\n');

      assert.equal(apply(parallelizeAwaits, input), expected);
    });

    it('does NOT parallelize awaits that depend on prior variables or mutate local state', () => {
      const dependent = [
        'async function load() {',
        '  const a = await getA();',
        '  const b = await getB(a);',
        '}',
      ].join('\n');
      assert.equal(apply(parallelizeAwaits, dependent), dependent);

      const mutating = [
        'async function paged(cursor) {',
        '  const first = await fetchPage(cursor++);',
        '  const second = await fetchPage(cursor++);',
        '}',
      ].join('\n');
      assert.equal(apply(parallelizeAwaits, mutating), mutating);
    });
  });

  describe('6. promises-to-async-await', () => {
    it('transforms single-return .then() and .then().catch() functions into async/await', () => {
      const simpleThen = [
        'function getProfile(id) {',
        '  return fetchUser(id).then((user) => {',
        '    return formatProfile(user);',
        '  });',
        '}',
      ].join('\n');

      assert.equal(
        apply(promisesToAsyncAwait, simpleThen),
        [
          'async function getProfile(id) {',
          '  const user = await fetchUser(id);',
          '  return formatProfile(user);',
          '}',
        ].join('\n')
      );

      const withCatch = [
        'function loadSafe(id) {',
        '  return fetchUser(id)',
        '    .then((user) => {',
        '      return user.name;',
        '    })',
        '    .catch((err) => {',
        '      logError(err);',
        '      return "guest";',
        '    });',
        '}',
      ].join('\n');

      const outWithCatch = apply(promisesToAsyncAwait, withCatch);
      assert.ok(outWithCatch.startsWith('async function loadSafe(id) {'));
      assert.ok(outWithCatch.includes('try {'));
      assert.ok(outWithCatch.includes('const user = await fetchUser(id);'));
      assert.ok(outWithCatch.includes('} catch (err) {'));
    });

    it('skips 2-arg .then(onFulfilled, onRejected) and complex nested .then() chains', () => {
      const twoBranchThen = [
        'function load(id) {',
        '  return fetchUser(id).then((u) => u.name, (err) => "fallback");',
        '}',
      ].join('\n');
      assert.equal(apply(promisesToAsyncAwait, twoBranchThen), twoBranchThen);

      const nestedThen = [
        'function loadNested(id) {',
        '  return fetchUser(id).then((u) => fetchOrg(u.orgId).then((org) => org.title));',
        '}',
      ].join('\n');
      assert.equal(apply(promisesToAsyncAwait, nestedThen), nestedThen);
    });
  });

  describe('7. guard-clauses', () => {
    it('unwraps single outer IfStatement into an early-return guard clause with clean negation', () => {
      const input = [
        'function processOrder(order) {',
        '  if (order.isPaid) {',
        '    ship(order);',
        '    notify(order);',
        '  }',
        '}',
      ].join('\n');

      const expected = [
        'function processOrder(order) {',
        '  if (!order.isPaid) return;',
        '  ship(order);',
        '  notify(order);',
        '}',
      ].join('\n');

      assert.equal(apply(guardClauses, input), expected);
    });

    it('properly negates ===, !==, and !x conditions', () => {
      const eqInput = [
        'const handle = (status) => {',
        '  if (status === "ready") {',
        '    start();',
        '    log("started");',
        '  }',
        '};',
      ].join('\n');
      assert.ok(apply(guardClauses, eqInput).includes('if (status !== "ready") return;'));

      const bangInput = [
        'function init(disabled) {',
        '  if (!disabled) {',
        '    boot();',
        '    listen();',
        '  }',
        '}',
      ].join('\n');
      assert.ok(apply(guardClauses, bangInput).includes('if (disabled) return;'));

      const neqInput = [
        'function sync(a, b) {',
        '  if (a !== b) {',
        '    update(a, b);',
        '    flush();',
        '  }',
        '}',
      ].join('\n');
      assert.ok(apply(guardClauses, neqInput).includes('if (a === b) return;'));

      // NaN-safe negation for `<` / `>` comparisons: `!(x > 0)` instead of `x <= 0`
      const gtInput = [
        'function charge(amount) {',
        '  if (amount > 0) {',
        '    debit(amount);',
        '    receipt(amount);',
        '  }',
        '}',
      ].join('\n');
      assert.ok(apply(guardClauses, gtInput).includes('if (!(amount > 0)) return;'));
    });

    it('skips if-else, constructors, and bodies shorter than minBodyStatements', () => {
      const withElse = [
        'function f(ok) {',
        '  if (ok) {',
        '    a();',
        '    b();',
        '  } else {',
        '    c();',
        '  }',
        '}',
      ].join('\n');
      assert.equal(apply(guardClauses, withElse), withElse);

      const singleStmt = 'function f(ok) {\n  if (ok) {\n    a();\n  }\n}';
      assert.equal(apply(guardClauses, singleStmt), singleStmt);

      const inCtor = [
        'class Widget extends Base {',
        '  constructor(cfg) {',
        '    if (cfg) {',
        '      super(cfg);',
        '      this.ready = true;',
        '    }',
        '  }',
        '}',
      ].join('\n');
      assert.equal(apply(guardClauses, inCtor), inCtor);
    });
  });

  describe('8. simplify-boolean-expressions', () => {
    it('simplifies boolean ternaries into Boolean(cond), cond, or !cond', () => {
      assert.equal(
        apply(simplifyBooleanExpressions, 'const a = value ? true : false;'),
        'const a = Boolean(value);'
      );
      assert.equal(
        apply(simplifyBooleanExpressions, 'const b = count > 0 ? true : false;'),
        'const b = count > 0;'
      );
      assert.equal(
        apply(simplifyBooleanExpressions, 'const c = isReady ? false : true;'),
        'const c = !isReady;'
      );
    });

    it('simplifies if/else and sequential if-return boolean branches', () => {
      const ifElse = [
        'function isAdult(age) {',
        '  if (age >= 18) {',
        '    return true;',
        '  } else {',
        '    return false;',
        '  }',
        '}',
      ].join('\n');
      assert.equal(
        apply(simplifyBooleanExpressions, ifElse),
        ['function isAdult(age) {', '  return age >= 18;', '}'].join('\n')
      );

      const sequential = [
        'function hasToken(req) {',
        '  if (req.token) return true;',
        '  return false;',
        '}',
      ].join('\n');
      assert.equal(
        apply(simplifyBooleanExpressions, sequential),
        ['function hasToken(req) {', '  return Boolean(req.token);', '}'].join('\n')
      );
    });
  });

  describe('9. dead-code-cleanup', () => {
    it('removes debugger and unreachable code while preserving hoisted var and function declarations', () => {
      const input = [
        'function run() {',
        '  debugger;',
        '  return helper();',
        '  deadCall();',
        '  const deadConst = 1;',
        '  var hoistedVar = 2;',
        '  function helper() {',
        '    return hoistedVar;',
        '  }',
        '}',
      ].join('\n');

      const out = apply(deadCodeCleanup, input);
      assert.ok(!out.includes('debugger'));
      assert.ok(!out.includes('deadCall()'));
      assert.ok(!out.includes('deadConst'));
      assert.ok(out.includes('var hoistedVar = 2;'));
      assert.ok(out.includes('function helper()'));
    });

    it('simplifies if (false) and if (true) safely without breaking var hoisting', () => {
      const input = [
        'function demo() {',
        '  if (false) {',
        '    neverRuns();',
        '  }',
        '  if (true) {',
        '    alwaysRuns();',
        '  }',
        '}',
      ].join('\n');
      assert.equal(
        apply(deadCodeCleanup, input),
        ['function demo() {', '  alwaysRuns();', '}'].join('\n')
      );

      // Must keep if (false) when inner var declaration is hoisted to function scope
      const withHoistedVar = [
        'function tricky() {',
        '  if (false) {',
        '    var x = 1;',
        '  }',
        '  return x;',
        '}',
      ].join('\n');
      assert.equal(apply(deadCodeCleanup, withHoistedVar), withHoistedVar);
    });

    it('strips console.log and console.debug only when stripConsoleLog: true, keeping warn/error', () => {
      const input = [
        'console.log("debug info");',
        'console.debug("trace");',
        'console.warn("careful");',
        'console.error("fatal");',
      ].join('\n');

      assert.equal(apply(deadCodeCleanup, input), input);
      assert.equal(
        apply(deadCodeCleanup, input, { stripConsoleLog: true }),
        ['console.warn("careful");', 'console.error("fatal");'].join('\n')
      );
    });
  });

  describe('10. dom-optimizations', () => {
    it('restricts framework compatibility to browser DOM targets (none, lit, vue, svelte)', () => {
      assert.equal(isCodemodCompatible(domOptimizations, { framework: 'none' }).compatible, true);
      assert.equal(isCodemodCompatible(domOptimizations, { framework: 'lit' }).compatible, true);
      assert.equal(isCodemodCompatible(domOptimizations, { framework: 'vue' }).compatible, true);
      assert.equal(isCodemodCompatible(domOptimizations, { framework: 'svelte' }).compatible, true);
      assert.equal(isCodemodCompatible(domOptimizations, { framework: 'react' }).compatible, false);
      assert.equal(isCodemodCompatible(domOptimizations, { framework: 'node' }).compatible, false);
    });

    it('rewrites repeatable el.parentNode.removeChild(el) / parentElement.removeChild(el) to el.remove()', () => {
      assert.equal(
        apply(domOptimizations, 'el.parentNode.removeChild(el);'),
        'el.remove();'
      );
      assert.equal(
        apply(domOptimizations, 'this.badge.parentElement.removeChild(this.badge);'),
        'this.badge.remove();'
      );

      // Impure or mismatched or return-value-consumed expressions MUST NOT transform
      const impure = 'getNode().parentNode.removeChild(getNode());';
      assert.equal(apply(domOptimizations, impure), impure);

      const mismatched = 'parent.parentNode.removeChild(other);';
      assert.equal(apply(domOptimizations, mismatched), mismatched);

      const consumed = 'const detached = el.parentNode.removeChild(el);';
      assert.equal(apply(domOptimizations, consumed), consumed);
    });

    it('rewrites simple ID document.querySelector("#id") into document.getElementById("id")', () => {
      assert.equal(
        apply(domOptimizations, "const btn = document.querySelector('#submit-btn_1');"),
        "const btn = document.getElementById('submit-btn_1');"
      );

      // Complex selectors or non-document receivers MUST NOT transform
      const complexCases = [
        "const a = document.querySelector('#app .item');",
        "const b = document.querySelector('#app:focus');",
        "const c = document.querySelector('#123bad');",
        "const d = document.querySelector('.card');",
        "const e = shadowRoot.querySelector('#submit-btn');",
      ];
      for (const src of complexCases) {
        assert.equal(apply(domOptimizations, src), src);
      }
    });

    it('adds { passive: true } to inline scroll/wheel/touch listeners without preventDefault()', () => {
      const scrollOut = apply(
        domOptimizations,
        "window.addEventListener('scroll', (e) => { updatePos(e); });"
      );
      assert.match(
        scrollOut,
        /^window\.addEventListener\('scroll', \(e\) => \{ updatePos\(e\); \}, \{\s*passive: true,?\s*\}\);$/
      );

      const transformed = apply(
        domOptimizations,
        "window.addEventListener('touchstart', function (e) { trackTouch(e); });"
      );
      assert.match(transformed, /passive:\s*true/);

      // Must NOT add passive: true when preventDefault() is called, handler is external ref, or event is click
      const withPreventDefault =
        "el.addEventListener('wheel', (e) => { e.preventDefault(); zoom(e); });";
      assert.equal(apply(domOptimizations, withPreventDefault), withPreventDefault);

      const externalRef = "el.addEventListener('scroll', onScroll);";
      assert.equal(apply(domOptimizations, externalRef), externalRef);

      const clickEvent = "el.addEventListener('click', () => { openModal(); });";
      assert.equal(apply(domOptimizations, clickEvent), clickEvent);
    });

    it('rewrites el.innerText = val to el.textContent = val only when textContentOverInnerText: true', () => {
      const src = "label.innerText = 'Saved';";
      assert.equal(apply(domOptimizations, src), src);
      assert.equal(
        apply(domOptimizations, src, { textContentOverInnerText: true }),
        "label.textContent = 'Saved';"
      );
    });
  });
});
