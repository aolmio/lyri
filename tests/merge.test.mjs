import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, normalize, mergeStates, signature, stamp } from '../js/merge.js';

const NOW = 1_800_000_000_000;
const T = n => NOW - 100_000 + n;

function song(id, updatedAt, extra = {}) {
  return { id, title: id, artist: '', source: 'x', lines: [{ text: id }], savedAt: updatedAt, updatedAt, ...extra };
}

function state(songs = [], deleted = {}, settings = { at: 0, data: {} }) {
  const out = emptyState();
  songs.forEach(s => { out.songs[s.id] = s; });
  out.deleted = deleted;
  out.settings = settings;
  return out;
}

test('merge unions songs from both sides', () => {
  const m = mergeStates(state([song('a', 1)]), state([song('b', 2)]), NOW);
  assert.deepEqual(Object.keys(m.songs).sort(), ['a', 'b']);
});

test('merge keeps the newest copy of a song', () => {
  const m = mergeStates(state([song('a', 5, { title: 'new' })]), state([song('a', 3, { title: 'old' })]), NOW);
  assert.equal(m.songs.a.title, 'new');
  const r = mergeStates(state([song('a', 3, { title: 'old' })]), state([song('a', 5, { title: 'new' })]), NOW);
  assert.equal(r.songs.a.title, 'new');
});

test('merge falls back to savedAt when updatedAt is missing', () => {
  assert.equal(stamp({ savedAt: 7 }), 7);
  assert.equal(stamp({ savedAt: 7, updatedAt: 9 }), 9);
  assert.equal(stamp(null), 0);
});

test('a newer deletion removes the song everywhere', () => {
  const m = mergeStates(state([song('a', T(5))]), state([], { a: T(9) }), NOW);
  assert.deepEqual(m.songs, {});
  assert.equal(m.deleted.a, T(9));
});

test('a song saved again after its deletion comes back', () => {
  const m = mergeStates(state([song('a', T(10))]), state([], { a: T(9) }), NOW);
  assert.ok(m.songs.a);
  assert.equal(m.deleted.a, undefined);
});

test('old deletion records are pruned', () => {
  const old = NOW - 181 * 24 * 3600 * 1000;
  const m = mergeStates(state(), state([], { gone: old, fresh: NOW - 1000 }), NOW);
  assert.equal(m.deleted.gone, undefined);
  assert.ok(m.deleted.fresh);
});

test('settings follow the most recent change', () => {
  const a = state([], {}, { at: 5, data: { theme: 'dark' } });
  const b = state([], {}, { at: 8, data: { theme: 'sepia' } });
  assert.equal(mergeStates(a, b, NOW).settings.data.theme, 'sepia');
  assert.equal(mergeStates(b, a, NOW).settings.data.theme, 'sepia');
});

test('merge is commutative and idempotent', () => {
  const a = state([song('a', T(4)), song('c', T(1))], { d: T(3) }, { at: 2, data: { x: 1 } });
  const b = state([song('a', T(6)), song('b', T(2))], { c: T(5) }, { at: 1, data: { x: 2 } });
  const ab = mergeStates(a, b, NOW);
  const ba = mergeStates(b, a, NOW);
  assert.equal(signature(ab), signature(ba));
  assert.equal(signature(mergeStates(ab, ab, NOW)), signature(ab));
  assert.equal(signature(mergeStates(ab, a, NOW)), signature(ab));
});

test('signature changes when content stamps change', () => {
  assert.notEqual(signature(state([song('a', 1)])), signature(state([song('a', 2)])));
  assert.equal(signature(state([song('a', 1)])), signature(state([song('a', 1)])));
});

test('normalize accepts empty and rejects non-objects', () => {
  assert.deepEqual(normalize({}), emptyState());
  assert.throws(() => normalize(null));
  assert.throws(() => normalize([]));
  const n = normalize({ songs: { a: { lines: [] }, bad: 5 }, deleted: { z: 'x', y: 3 } });
  assert.deepEqual(Object.keys(n.songs), ['a']);
  assert.equal(n.songs.a.id, 'a');
  assert.deepEqual(n.deleted, { y: 3 });
});
