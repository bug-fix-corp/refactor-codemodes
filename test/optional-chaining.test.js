import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as astToolkit from '../src/ast.js';
import optionalChaining from '../codemods/optional-chaining.js';

function apply(source, options = {}) {
  return optionalChaining.transform({
    filePath: '/virtual/file.js',
    source,
    options,
    api: astToolkit,
  });
}

describe('optional-chaining codemod', () => {
  it('transforms a && a.b && a.b.c into a?.b?.c', () => {
    const input = 'const val = a && a.b && a.b.c;';
    assert.equal(apply(input), 'const val = a?.b?.c;');
  });

  it('transforms deep member bases and multi-property leaps accurately', () => {
    const input = 'const city = this.user && this.user.address && this.user.address.location.city;';
    assert.equal(apply(input), 'const city = this.user?.address?.location.city;');
  });

  it('transforms computed array/bracket accesses', () => {
    const input = 'const title = items && items[0] && items[0][key] && items[0][key].title;';
    assert.equal(apply(input), 'const title = items?.[0]?.[key]?.title;');
  });

  it('transforms guarded method and callback invocations', () => {
    assert.equal(
      apply('const res = api && api.client && api.client.send(payload);'),
      'const res = api?.client?.send(payload);'
    );
    assert.equal(
      apply('const res = obj && obj.onReady && obj.onReady(1, 2);'),
      'const res = obj?.onReady?.(1, 2);'
    );
    assert.equal(apply('cb && cb(data);'), 'cb?.(data);');
  });

  it('preserves surrounding unrelated && conditions in the same expression', () => {
    const input = 'if (isReady && user && user.profile && user.profile.isAdmin && checkPerm()) {}';
    assert.equal(
      apply(input),
      'if (isReady && user?.profile?.isAdmin && checkPerm()) {}'
    );
  });

  it('respects minChainLength option', () => {
    const input = 'const x = a && a.b; const y = m && m.n && m.n.o;';
    assert.equal(
      apply(input, { minChainLength: 3 }),
      'const x = a && a.b; const y = m?.n?.o;'
    );
  });

  it('does NOT collapse impure/side-effectful calls', () => {
    const input = 'const id = fetchUser() && fetchUser().id;';
    assert.equal(apply(input), input);
  });

  it('does NOT produce invalid JS syntax inside `new (...)()`', () => {
    const input = 'const inst = new (ns && ns.Widget)();';
    assert.equal(apply(input), input);
  });

  it('does NOT falsely rewrite !== comparisons where undefined semantics differ', () => {
    const input = 'const ok = a && a.b !== 3;';
    assert.equal(apply(input), input);
  });
});
