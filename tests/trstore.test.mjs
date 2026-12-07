import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k)
};

const store = await import('../js/trstore.js');

test('put and get by song text and slot', () => {
  const lines = ['a', 'b'];
  assert.equal(store.get(lines, 'en'), null);
  store.put(lines, 'en|ai|poetic', ['x', 'y']);
  assert.deepEqual(store.get(lines, 'en|ai|poetic'), ['x', 'y']);
  assert.equal(store.get(lines, 'en'), null);
  assert.equal(store.get(['a', 'c'], 'en|ai|poetic'), null);
});

test('rejects wrong length and caps entries', () => {
  assert.equal(store.put(['a'], 'en', ['x', 'y']), false);
  for (let i = 0; i < 80; i++) store.put(['line' + i], 'en', ['t' + i]);
  assert.ok(store.all().length <= 60);
  assert.deepEqual(store.get(['line79'], 'en'), ['t79']);
});

test('merge adds only missing entries', () => {
  const entries = store.all();
  assert.equal(store.merge(entries), 0);
  assert.equal(store.merge([{ id: 'zz.1', slot: 'en', out: ['q'] }]), 1);
});
