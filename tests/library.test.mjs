import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); }
};

const lib = await import('../js/library.js');

const mk = (id, extra = {}) => ({ id, title: id, artist: '', source: 'x', lines: [{ text: id }], ...extra });

test('save stamps updatedAt and notifies', () => {
  let hits = 0;
  const off = lib.onChange(() => { hits++; });
  assert.ok(lib.save(mk('a')));
  assert.equal(hits, 1);
  assert.ok(lib.get('a').updatedAt > 0);
  off();
});

test('remove records a deletion and save clears it', () => {
  lib.remove('a');
  assert.ok(lib.exportState().deleted.a > 0);
  lib.save(mk('a'));
  assert.equal(lib.exportState().deleted.a, undefined);
});

test('renaming an id records the old id as deleted', () => {
  lib.save(mk('old'));
  lib.update('old', { id: 'new' });
  const st = lib.exportState();
  assert.ok(st.songs.new);
  assert.equal(st.songs.old, undefined);
  assert.ok(st.deleted.old > 0);
});

test('applyState replaces content silently', () => {
  let hits = 0;
  const off = lib.onChange(() => { hits++; });
  assert.ok(lib.applyState({ z: mk('z', { savedAt: 1, updatedAt: 1 }) }, { q: 5 }));
  assert.equal(hits, 0);
  assert.deepEqual(lib.list().map(s => s.id), ['z']);
  assert.deepEqual(lib.exportState().deleted, { q: 5 });
  off();
});

test('removing a missing song leaves no deletion record', () => {
  lib.remove('nothing-here');
  assert.equal(lib.exportState().deleted['nothing-here'], undefined);
});
