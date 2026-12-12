import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeStates, emptyState, signature } from '../js/merge.js';
import { alreadyTarget } from '../js/lyrics.js';
import { TARGETS, slotOf, parseSlot, slotLabel } from '../js/translate.js';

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
  assert.deepEqual(Object.keys(TARGETS), ['en', 'zh-CN', 'my', 'th']);
  assert.equal(alreadyTarget('สวัสดี', 'th'), true);
  assert.equal(alreadyTarget('こんにちは', 'ja'), true);
  assert.equal(alreadyTarget('안녕', 'ko'), true);
  assert.equal(alreadyTarget('hello', 'es'), false);
});

test('removed version is not brought back by sync', () => {
  const kept = { ...song({ en: ['1', '2'], my: ['3', '4'] }, 100) };
  const removed = { ...song({ en: ['1', '2'] }, 200), trDel: { my: 200 } };
  for (const m of [mergeStates(state(kept), state(removed)), mergeStates(state(removed), state(kept))]) {
    assert.deepEqual(Object.keys(m.songs.s.tr), ['en']);
  }
});

test('one song keeps several versions side by side', () => {
  const m = mergeStates(state(song({ en: ['1', '2'], 'en|ai|poetic': ['5', '6'] }, 100)), state(song({ 'en|mm': ['7', '8'], my: ['3', '4'] }, 200)));
  assert.equal(Object.keys(m.songs.s.tr).length, 4);
});

test('slot helpers round trip', () => {
  for (const [t, s, tone] of [['en', 'auto', 'natural'], ['my', 'mymemory', 'natural'], ['zh-CN', 'gemini', 'casual']]) {
    const p = parseSlot(slotOf(t, s, tone));
    assert.equal(p.target, t);
    assert.equal(p.service, s === 'google' ? 'auto' : s);
  }
  assert.equal(slotLabel('en|ai|poetic'), 'English · Gemini · Poetic');
  assert.equal(slotLabel('my|mm'), 'မြန်မာ (Burmese) · MyMemory');
});

test('lock survives sync and cannot be deleted by a stale removal', () => {
  const a = { ...song({ en: ['1', '2'], my: ['3', '4'] }, 100), trLock: 'my' };
  const b = { ...song({ en: ['1', '2'] }, 200), trDel: { my: 200 } };
  for (const m of [mergeStates(state(a), state(b)), mergeStates(state(b), state(a))]) {
    assert.ok(m.songs.s.tr.my);
    assert.equal(m.songs.s.trLock, 'my');
  }
});

test('explicit unlock wins over an older lock', () => {
  const a = { ...song({ en: ['1', '2'] }, 100), trLock: 'en' };
  const b = { ...song({ en: ['1', '2'] }, 200), trLock: '' };
  assert.equal(mergeStates(state(a), state(b)).songs.s.trLock, '');
  assert.equal(mergeStates(state(b), state(a)).songs.s.trLock, '');
});
