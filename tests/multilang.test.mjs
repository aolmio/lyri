import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeStates, emptyState, signature } from '../js/merge.js';
import { alreadyTarget } from '../js/lyrics.js';
import { TARGETS } from '../js/translate.js';

const song = (tr, at, text = 'a') => ({ id: 's', lines: [{ text }, { text: 'b' }], tr, updatedAt: at, savedAt: 1 });
const state = s => ({ ...emptyState(), songs: { s } });

test('translations of different languages from two devices are combined', () => {
  const a = state(song({ en: ['1', '2'] }, 100));
  const b = state(song({ 'zh-CN': ['3', '4'] }, 200));
  for (const m of [mergeStates(a, b), mergeStates(b, a)]) {
    assert.deepEqual(Object.keys(m.songs.s.tr).sort(), ['en', 'zh-CN']);
    assert.equal(m.songs.s.updatedAt, 200);
  }
});

test('newer record wins a conflicting language', () => {
  const m = mergeStates(state(song({ en: ['old', 'old'] }, 100)), state(song({ en: ['new', 'new'] }, 200)));
  assert.deepEqual(m.songs.s.tr.en, ['new', 'new']);
});

test('edited lyrics do not inherit old translations', () => {
  const m = mergeStates(state(song({ en: ['1', '2'] }, 100)), state(song({}, 200, 'changed')));
  assert.deepEqual(m.songs.s.tr, {});
});

test('signature changes when languages are added', () => {
  assert.notEqual(signature(state(song({ en: ['1', '2'] }, 100))), signature(state(song({ en: ['1', '2'], ja: ['1', '2'] }, 100))));
});

test('more target languages and script checks', () => {
  assert.ok(Object.keys(TARGETS).length >= 10);
  assert.equal(alreadyTarget('สวัสดี', 'th'), true);
  assert.equal(alreadyTarget('こんにちは', 'ja'), true);
  assert.equal(alreadyTarget('안녕', 'ko'), true);
  assert.equal(alreadyTarget('hello', 'es'), false);
});
