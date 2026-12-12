import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k)
};
const library = await import('../js/library.js');

const rec = tr => ({ id: 'a', source: 'x', title: 'T', artist: '', lines: [{ text: 'a' }, { text: 'b' }], tr, trLock: 'en' });

test('re-importing the same lyrics keeps a locked translation', () => {
  library.saveMany([rec({ en: ['1', '2'] })]);
  library.saveMany([{ ...rec({}), trLock: undefined }]);
  const got = library.get('a');
  assert.deepEqual(got.tr.en, ['1', '2']);
  assert.equal(got.trLock, 'en');
});

test('changed lyrics replace the record', () => {
  library.saveMany([{ ...rec({}), trLock: undefined, lines: [{ text: 'z' }] }]);
  assert.deepEqual(library.get('a').tr, {});
});
