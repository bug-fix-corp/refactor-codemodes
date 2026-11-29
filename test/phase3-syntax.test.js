import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as astToolkit from '../src/ast.js';

import nullishCoalescing from '../codemods/nullish-coalescing.js';
import logicalAssignment from '../codemods/logical-assignment.js';
import varToConstLet from '../codemods/var-to-const-let.js';
import objectShorthand from '../codemods/object-shorthand.js';
import templateLiterals from '../codemods/template-literals.js';
import objectArraySpread from '../codemods/object-array-spread.js';
import destructuringAccess from '../codemods/destructuring-access.js';
import modernBuiltins from '../codemods/modern-builtins.js';

function apply(codemod, source, options = {}, filePath = '/virtual/file.js', flavor = 'vanilla') {
  const api = astToolkit.createFileApi({ filePath, flavor, framework: 'none' });
  const mergedOptions = { ...(codemod.defaultOptions ?? {}), ...options };
  return codemod.transform({
    filePath,
    source,
    options: mergedOptions,
    api,
    project: { cache: new Map() },
  });
}

describe('Phase 3: nullish-coalescing', () => {
  it('transforms loose != null and == null ternaries into ??', () => {
    assert.equal(apply(nullishCoalescing, 'const v = x != null ? x : fallback;'), 'const v = x ?? fallback;');
    assert.equal(apply(nullishCoalescing, 'const v = x == null ? fallback : x;'), 'const v = x ?? fallback;');
    assert.equal(apply(nullishCoalescing, 'const v = null != user.name ? user.name : "anon";'), 'const v = user.name ?? "anon";');
    assert.equal(apply(nullishCoalescing, 'const v = x != undefined ? x : 0;'), 'const v = x ?? 0;');
  });

  it('transforms strict null + undefined ternary guards (both orders)', () => {
    assert.equal(
      apply(nullishCoalescing, 'const v = x !== null && x !== undefined ? x : fallback;'),
      'const v = x ?? fallback;'
    );
    assert.equal(
      apply(nullishCoalescing, 'const v = x !== undefined && x !== null ? x : fallback;'),
      'const v = x ?? fallback;'
    );
    assert.equal(
      apply(nullishCoalescing, 'const v = x === null || x === undefined ? fallback : x;'),
      'const v = x ?? fallback;'
    );
    assert.equal(
      apply(nullishCoalescing, 'const v = undefined === a.b || null === a.b ? def : a.b;'),
      'const v = a.b ?? def;'
    );
    assert.equal(
      apply(nullishCoalescing, 'const v = x !== null && x !== void 0 ? x : 42;'),
      'const v = x ?? 42;'
    );
  });

  it('collapses chained nullish ternaries cleanly', () => {
    assert.equal(
      apply(nullishCoalescing, 'const v = a != null ? a : b != null ? b : c;'),
      'const v = a ?? b ?? c;'
    );
  });

  it('preserves valid parentheses when nested inside || or && (no SyntaxError)', () => {
    const outOr = apply(nullishCoalescing, 'const v = (a != null ? a : b) || c;');
    assert.equal(outOr, 'const v = (a ?? b) || c;');
    assert.doesNotThrow(() => astToolkit.parse(outOr));

    const outAnd = apply(nullishCoalescing, 'const v = a != null ? a : b && c;');
    assert.equal(outAnd, 'const v = a ?? (b && c);');
    assert.doesNotThrow(() => astToolkit.parse(outAnd));
  });

  it('does NOT transform impure expressions, single strict !== null, or shadowed undefined', () => {
    const impure = 'const v = getItem() != null ? getItem() : fallback;';
    assert.equal(apply(nullishCoalescing, impure), impure);

    const onlyNull = 'const v = x !== null ? x : fallback;';
    assert.equal(apply(nullishCoalescing, onlyNull), onlyNull);

    const shadowed = 'function f(undefined) { return x != undefined ? x : 1; }';
    assert.equal(apply(nullishCoalescing, shadowed), shadowed);
  });
});

describe('Phase 3: logical-assignment', () => {
  it('transforms ||, &&, and ?? self-assignments on identifiers and repeatable members', () => {
    assert.equal(apply(logicalAssignment, 'a = a || b;'), 'a ||= b;');
    assert.equal(apply(logicalAssignment, 'a = a && b;'), 'a &&= b;');
    assert.equal(apply(logicalAssignment, 'a = a ?? b;'), 'a ??= b;');
    assert.equal(apply(logicalAssignment, 'this.cfg.port = this.cfg.port ?? 8080;'), 'this.cfg.port ??= 8080;');
    assert.equal(apply(logicalAssignment, 'a = a || b || c;'), 'a ||= b || c;');
  });

  it('does NOT transform if (!a) a = b, non-repeatable members, or mismatched targets', () => {
    const ifStmt = 'if (!a) a = b;';
    assert.equal(apply(logicalAssignment, ifStmt), ifStmt);

    const impureMember = 'obj[nextIdx()] = obj[nextIdx()] || 1;';
    assert.equal(apply(logicalAssignment, impureMember), impureMember);

    const mismatched = 'a = b || a;';
    assert.equal(apply(logicalAssignment, mismatched), mismatched);

    const mixedOps = 'a = (a && b) || c;';
    assert.equal(apply(logicalAssignment, mixedOps), mixedOps);
  });
});

describe('Phase 3: var-to-const-let', () => {
  it('upgrades constant initialized vars to const and reassigned/uninitialized vars to let', () => {
    assert.equal(apply(varToConstLet, 'var x = 1;\nconsole.log(x);'), 'const x = 1;\nconsole.log(x);');
    assert.equal(apply(varToConstLet, 'var x = 1;\nx = 2;'), 'let x = 1;\nx = 2;');
    assert.equal(apply(varToConstLet, 'var x;\nx = 2;'), 'let x;\nx = 2;');
    assert.equal(apply(varToConstLet, 'var a = 1, b = 2;\nb++;'), 'let a = 1, b = 2;\nb++;');
  });

  it('handles for, for..of, and for..in loops accurately', () => {
    assert.equal(
      apply(varToConstLet, 'for (var i = 0; i < 3; i++) { console.log(i); }'),
      'for (let i = 0; i < 3; i++) { console.log(i); }'
    );
    assert.equal(
      apply(varToConstLet, 'for (var item of items) { console.log(item); }'),
      'for (const item of items) { console.log(item); }'
    );
    assert.equal(
      apply(varToConstLet, 'for (var k in obj) { k = k.trim(); }'),
      'for (let k in obj) { k = k.trim(); }'
    );
  });

  it('allows deferred recursive function self-reference in const initializer', () => {
    const src = 'var fact = (n) => (n <= 1 ? 1 : n * fact(n - 1));';
    assert.equal(apply(varToConstLet, src), 'const fact = (n) => (n <= 1 ? 1 : n * fact(n - 1));');
  });

  it('does NOT upgrade var when block-hoisted outside its lexical block', () => {
    const leakedIf = 'function f(cond) {\n  if (cond) {\n    var x = 1;\n  }\n  return x;\n}';
    assert.equal(apply(varToConstLet, leakedIf), leakedIf);

    const leakedFor = 'function f() {\n  for (var i = 0; i < 5; i++) {}\n  return i;\n}';
    assert.equal(apply(varToConstLet, leakedFor), leakedFor);
  });

  it('does NOT upgrade var when redeclared, hoisted before declaration, or synchronous TDZ', () => {
    const redeclared = 'var x = 1;\nvar x = 2;';
    assert.equal(apply(varToConstLet, redeclared), redeclared);

    const paramRedecl = 'function f(x) { var x = 1; return x; }';
    assert.equal(apply(varToConstLet, paramRedecl), paramRedecl);

    const usedBefore = 'console.log(x);\nvar x = 1;';
    assert.equal(apply(varToConstLet, usedBefore), usedBefore);

    const selfInit = 'var x = x || 1;';
    assert.equal(apply(varToConstLet, selfInit), selfInit);

    const iifeSelf = 'var x = (() => x)();';
    assert.equal(apply(varToConstLet, iifeSelf), iifeSelf);

    const crossDeclaratorTdz = 'var a = b, b = 1;';
    assert.equal(apply(varToConstLet, crossDeclaratorTdz), crossDeclaratorTdz);

    const bareIfBody = 'if (ok) var x = 1;';
    assert.equal(apply(varToConstLet, bareIfBody), bareIfBody);

    const switchCaseVar = 'switch (k) { case 1: var x = 1; break; }';
    assert.equal(apply(varToConstLet, switchCaseVar), switchCaseVar);
  });
});

describe('Phase 3: object-shorthand', () => {
  it('converts matching identifier properties and regular/async/generator function expressions', () => {
    assert.equal(apply(objectShorthand, 'const o = { a: a, b: b };'), 'const o = { a, b };');

    const methodOut = apply(
      objectShorthand,
      'const o = { run: function(x) { return x + 1; }, gen: async function*(y) { yield y; } };'
    );
    assert.ok(methodOut.includes('run(x) { return x + 1; }'));
    assert.ok(methodOut.includes('async *gen(y) { yield y; }'));
    assert.doesNotThrow(() => astToolkit.parse(methodOut));
  });

  it('does NOT convert arrow functions, self-referencing named functions, or __proto__', () => {
    const arrow = 'const o = { fn: () => this.x };';
    assert.equal(apply(objectShorthand, arrow), arrow);

    const selfRef = 'const o = { f: function inner(n) { return n > 0 ? inner(n - 1) : 0; } };';
    assert.equal(apply(objectShorthand, selfRef), selfRef);

    const protoProp = 'const o = { __proto__: __proto__ };';
    assert.equal(apply(objectShorthand, protoProp), protoProp);

    const newTargetFn = 'const o = { Ctor: function() { return new.target; } };';
    assert.equal(apply(objectShorthand, newTargetFn), newTargetFn);
  });
});

describe('Phase 3: template-literals', () => {
  it('transforms string concatenation chains into template literals', () => {
    assert.equal(
      apply(templateLiterals, "const msg = 'Hello, ' + user.name + '!';"),
      'const msg = `Hello, ${user.name}!`;'
    );
    assert.equal(
      apply(templateLiterals, "const css = width + 'px';"),
      'const css = `${width}px`;'
    );
    assert.equal(
      apply(templateLiterals, "const msg = 'Total: ' + (a + b);"),
      'const msg = `Total: ${a + b}`;'
    );
  });

  it('properly escapes backticks, backslashes, and ${ sequences', () => {
    const input = "const s = 'path: C:\\\\dir\\\\ `cmd` ${' + val + '}';";
    const output = apply(templateLiterals, input);
    assert.equal(output, 'const s = `path: C:\\\\dir\\\\ \\`cmd\\` \\${${val}}`;');

    // Verify runtime equivalence!
    const evalOrig = new Function('val', `${input} return s;`)('OK');
    const evalNew = new Function('val', `${output} return s;`)('OK');
    assert.equal(evalNew, evalOrig);
  });

  it('escapes cross-chunk $ + { boundary safely', () => {
    const input = "const s = '$' + '{tricky}' + x;";
    const output = apply(templateLiterals, input);
    const evalOrig = new Function('x', `${input} return s;`)('!');
    const evalNew = new Function('x', `${output} return s;`)('!');
    assert.equal(evalNew, evalOrig);
  });

  it('does NOT corrupt numeric addition before string (1 + 2 + "px") or pure string literals', () => {
    const numericPrefix = "const w = 1 + 2 + 'px';";
    assert.equal(apply(templateLiterals, numericPrefix), numericPrefix);

    const unknownPrefix = "const w = a + b + 'px';";
    assert.equal(apply(templateLiterals, unknownPrefix), unknownPrefix);

    const staticOnly = "const s = 'hello ' + 'world';";
    assert.equal(apply(templateLiterals, staticOnly), staticOnly);
  });
});

describe('Phase 3: object-array-spread', () => {
  it('transforms Object.assign({ ... }, ...) into object spread', () => {
    const out1 = apply(objectArraySpread, 'const merged = Object.assign({}, a, b);');
    assert.doesNotThrow(() => astToolkit.parse(out1));
    assert.deepEqual(
      new Function('a', 'b', `${out1} return merged;`)({ x: 1 }, { y: 2 }),
      { x: 1, y: 2 }
    );

    const out2 = apply(objectArraySpread, 'const merged = Object.assign({ k: 1 }, obj, { z: 3 });');
    assert.deepEqual(
      new Function('obj', `${out2} return merged;`)({ k: 9, m: 2 }),
      { k: 9, m: 2, z: 3 }
    );
  });

  it('does NOT transform Object.assign(target, src) when target is not an object literal', () => {
    const mutating = 'Object.assign(target, source);';
    assert.equal(apply(objectArraySpread, mutating), mutating);

    const spreadArgs = 'const o = Object.assign({}, ...items);';
    assert.equal(apply(objectArraySpread, spreadArgs), spreadArgs);
  });

  it('transforms [].concat with array literals / Array.from and respects options', () => {
    const out1 = apply(objectArraySpread, 'const arr = [].concat([1, 2], [3, 4]);');
    assert.equal(out1, 'const arr = [1, 2, 3, 4];');

    const out2 = apply(objectArraySpread, 'const arr = [0].concat(Array.from(set));');
    assert.equal(out2, 'const arr = [0, ...Array.from(set)];');

    // Default: unknown identifier args are NOT spread (`[].concat(1)` !== `[...1]`)
    const ambiguous = 'const arr = [].concat(a, b);';
    assert.equal(apply(objectArraySpread, ambiguous), ambiguous);
    assert.equal(
      apply(objectArraySpread, ambiguous, { assumeConcatArgsAreArrays: true }),
      'const arr = [...a, ...b];'
    );

    // Default: sliceToSpread is false
    const sliceCode = 'const copy = arr.slice(); const copy0 = arr.slice(0);';
    assert.equal(apply(objectArraySpread, sliceCode), sliceCode);
    assert.equal(
      apply(objectArraySpread, sliceCode, { sliceToSpread: true }),
      'const copy = [...arr]; const copy0 = [...arr];'
    );

    // Array.apply(null, args) -> [...args]
    assert.equal(
      apply(objectArraySpread, 'const list = Array.apply(null, arguments);'),
      'const list = [...arguments];'
    );
    // Do NOT transform Array.apply(null, { length: 5 })
    const denseTrick = 'const zeros = Array.apply(null, { length: 5 });';
    assert.equal(apply(objectArraySpread, denseTrick), denseTrick);
  });
});

describe('Phase 3: destructuring-access', () => {
  it('collapses 2+ consecutive const/let property reads on the same repeatable object', () => {
    const input = [
      '// Keep header comment',
      'const a = obj.a;',
      'const b = obj.b;',
      'const c = obj.c;',
    ].join('\n');
    assert.equal(
      apply(destructuringAccess, input),
      ['// Keep header comment', 'const {', '  a,', '  b,', '  c', '} = obj;'].join('\n')
    );
  });

  it('supports renamed local bindings and deep repeatable member bases', () => {
    const input = [
      'let localA = this.props.user.a;',
      'let localB = this.props.user.b;',
    ].join('\n');
    assert.equal(
      apply(destructuringAccess, input),
      'let {\n  a: localA,\n  b: localB\n} = this.props.user;'
    );
  });

  it('does NOT collapse single reads, impure objects, chained dependencies, or mixed const/let', () => {
    const single = 'const a = obj.a;\nconst b = other.b;';
    assert.equal(apply(destructuringAccess, single), single);

    const chained = 'const a = obj.a;\nconst b = a.b;';
    assert.equal(apply(destructuringAccess, chained), chained);

    const impure = 'const a = getObj().a;\nconst b = getObj().b;';
    assert.equal(apply(destructuringAccess, impure), impure);

    const mixedKind = 'const a = obj.a;\nlet b = obj.b;';
    assert.equal(apply(destructuringAccess, mixedKind), mixedKind);

    const tsAnnotated = 'const a: string = obj.a;\nconst b: number = obj.b;';
    assert.equal(apply(destructuringAccess, tsAnnotated, {}, '/virtual/file.ts', 'typescript'), tsAnnotated);
  });
});

describe('Phase 3: modern-builtins', () => {
  it('transforms arr[arr.length - k] into arr.at(-k)', () => {
    assert.equal(apply(modernBuiltins, 'const last = arr[arr.length - 1];'), 'const last = arr.at(-1);');
    assert.equal(
      apply(modernBuiltins, 'const prev = this.items[this.items.length - 2];'),
      'const prev = this.items.at(-2);'
    );
  });

  it('does NOT transform arr[arr.length - 1] in assignment, update, delete, destructuring, or call-callee positions', () => {
    const assign = 'arr[arr.length - 1] = 5;';
    assert.equal(apply(modernBuiltins, assign), assign);

    const update = 'arr[arr.length - 1]++;';
    assert.equal(apply(modernBuiltins, update), update);

    const del = 'delete arr[arr.length - 1];';
    assert.equal(apply(modernBuiltins, del), del);

    const pattern = '[arr[arr.length - 1]] = [10];';
    assert.equal(apply(modernBuiltins, pattern), pattern);

    const methodCall = 'arr[arr.length - 1]();';
    assert.equal(apply(modernBuiltins, methodCall), methodCall);

    const impure = 'getItems()[getItems().length - 1];';
    assert.equal(apply(modernBuiltins, impure), impure);
  });

  it('transforms Object.prototype.hasOwnProperty.call and ({}).hasOwnProperty.call into Object.hasOwn', () => {
    assert.equal(
      apply(modernBuiltins, 'const ok = Object.prototype.hasOwnProperty.call(obj, key);'),
      'const ok = Object.hasOwn(obj, key);'
    );
    assert.equal(
      apply(modernBuiltins, 'const ok = ({}).hasOwnProperty.call(obj, "id");'),
      'const ok = Object.hasOwn(obj, "id");'
    );
  });

  it('transforms Math.pow(base, exp) into base ** exp with valid unary/await parenthesization', () => {
    assert.equal(apply(modernBuiltins, 'const area = Math.pow(r, 2);'), 'const area = r ** 2;');

    const unaryBase = apply(modernBuiltins, 'const v = Math.pow(-x, 2);');
    assert.equal(unaryBase, 'const v = (-x) ** 2;');
    assert.doesNotThrow(() => astToolkit.parse(unaryBase));

    const parenthesizedUnaryBase = apply(modernBuiltins, 'const v = Math.pow((-x), 2);');
    assert.equal(parenthesizedUnaryBase, 'const v = (-x) ** 2;');

    const outerUnary = apply(modernBuiltins, 'const v = -Math.pow(x, 2);');
    assert.equal(outerUnary, 'const v = -(x ** 2);');
    assert.doesNotThrow(() => astToolkit.parse(outerUnary));

    const awaitBase = apply(modernBuiltins, 'async function f() { return Math.pow(await x, 2); }');
    assert.equal(awaitBase, 'async function f() { return (await x) ** 2; }');
    assert.doesNotThrow(() => astToolkit.parse(awaitBase));

    const shadowedMath = 'function calc(Math) { return Math.pow(2, 3); }';
    assert.equal(apply(modernBuiltins, shadowedMath), shadowedMath);

    const shadowedObject = 'function check(Object, o, k) { return Object.prototype.hasOwnProperty.call(o, k); }';
    assert.equal(apply(modernBuiltins, shadowedObject), shadowedObject);
  });
});

describe('Phase 3: contract, pipeline chaining & idempotence', () => {
  const allCodemods = [
    nullishCoalescing,
    logicalAssignment,
    varToConstLet,
    objectShorthand,
    templateLiterals,
    objectArraySpread,
    destructuringAccess,
    modernBuiltins,
  ];

  it('exports complete codemod contract metadata on all 8 Phase 3 rules', () => {
    const expectedNames = [
      'nullish-coalescing',
      'logical-assignment',
      'var-to-const-let',
      'object-shorthand',
      'template-literals',
      'object-array-spread',
      'destructuring-access',
      'modern-builtins',
    ];
    assert.deepEqual(
      allCodemods.map((c) => c.name),
      expectedNames
    );
    for (const mod of allCodemods) {
      assert.equal(typeof mod.description, 'string');
      assert.ok(mod.description.length > 10);
      assert.deepEqual(mod.flavors, ['*']);
      assert.deepEqual(mod.frameworks, ['*']);
      assert.equal(typeof mod.transform, 'function');
    }
  });

  it('chains all 8 Phase 3 codemods cleanly and is idempotent on second pass', () => {
    const pipelineOrder = [
      varToConstLet,
      destructuringAccess,
      nullishCoalescing,
      logicalAssignment,
      objectShorthand,
      templateLiterals,
      objectArraySpread,
      modernBuiltins,
    ];

    const runPipeline = (src) => {
      let curr = src;
      for (const mod of pipelineOrder) {
        curr = apply(mod, curr);
      }
      return curr;
    };

    const legacySource = [
      'function summarize(user, items, opts) {',
      '  var firstName = user.firstName;',
      '  var lastName = user.lastName;',
      '  var label = firstName !== null && firstName !== undefined ? firstName : "Guest";',
      '  opts.retries = opts.retries ?? 3;',
      "  var greeting = 'Welcome, ' + label + ' ' + lastName + '!';",
      '  var lastItem = items[items.length - 1];',
      '  var hasTag = Object.prototype.hasOwnProperty.call(user, "tag");',
      '  var score = Math.pow(items.length, 2);',
      '  return Object.assign({ greeting: greeting, lastItem: lastItem, hasTag: hasTag, score: score }, { format: function() { return greeting; } });',
      '}',
    ].join('\n');

    const pass1 = runPipeline(legacySource);
    const pass2 = runPipeline(pass1);

    // Idempotent: second full pass produces zero diffs
    assert.equal(pass2, pass1);

    // Verify runtime equivalence between original and modernized function!
    const fnOrig = new Function(`return (${legacySource});`)();
    const fnModern = new Function(`return (${pass1});`)();

    const sampleOpts1 = {};
    const sampleOpts2 = {};
    const resOrig = fnOrig({ firstName: null, lastName: 'Ada', tag: true }, ['x', 'y', 'z'], sampleOpts1);
    const resModern = fnModern({ firstName: null, lastName: 'Ada', tag: true }, ['x', 'y', 'z'], sampleOpts2);

    assert.equal(resModern.greeting, resOrig.greeting);
    assert.equal(resModern.lastItem, resOrig.lastItem);
    assert.equal(resModern.hasTag, resOrig.hasTag);
    assert.equal(resModern.score, resOrig.score);
    assert.equal(resModern.format(), resOrig.format());
    assert.equal(sampleOpts2.retries, 3);
  });
});
