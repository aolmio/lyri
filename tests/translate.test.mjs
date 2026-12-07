import test from 'node:test';
import assert from 'node:assert/strict';

const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), init });
  const u = String(url);
  if (u.includes('generativelanguage')) {
    const sent = JSON.parse(JSON.parse(init.body).contents[0].parts[0].text);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(sent.map(s => 'AI:' + s)) }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (u.includes('mymemory')) {
    return new Response(JSON.stringify({ responseStatus: 200, responseData: { translatedText: 'MM &amp; ok' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify([[['G', 'x']]]), { status: 200, headers: { 'content-type': 'application/json' } });
};

const { translateLines, TONES } = await import('../js/translate.js');

test('gemini sends tone and returns lines', async () => {
  calls.length = 0;
  const out = await translateLines(['สวัสดี', 'โลก'], 'th', 'en', undefined, null, { service: 'gemini', tone: 'poetic', geminiKey: 'k' });
  assert.deepEqual(out, ['AI:สวัสดี', 'AI:โลก']);
  const body = JSON.parse(calls[0].init.body);
  assert.ok(body.systemInstruction.parts[0].text.includes(TONES.poetic));
});

test('gemini without key falls back with notice', async () => {
  const notes = [];
  const out = await translateLines(['สวัสดี'], 'th', 'en', undefined, null, { service: 'gemini', tone: 'natural', geminiKey: '', onNotice: m => notes.push(m) });
  assert.ok(out[0]);
  assert.equal(notes.length, 1);
});

test('mymemory service decodes entities', async () => {
  const out = await translateLines(['สวัสดี'], 'th', 'en', undefined, null, { service: 'mymemory', mmEmail: 'a@b.co' });
  assert.equal(out[0], 'MM & ok');
  assert.ok(calls.at(-1).url.includes('de=a%40b.co'));
});
