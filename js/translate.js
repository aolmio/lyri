import { request, pool, isAbort } from './net.js';
import { alreadyTarget } from './lyrics.js';

export const TARGETS = {
  en: 'English',
  'zh-CN': '中文 (Chinese)',
  my: 'မြန်မာ (Burmese)',
  th: 'ไทย (Thai)'
};

export const SOURCE_CODE = { th: 'th', zh: 'zh-CN', ja: 'ja', ko: 'ko', my: 'my', en: 'en' };

export function slotOf(target, service, tone) {
  return service === 'gemini' ? target + '|ai|' + tone : service === 'mymemory' ? target + '|mm' : target;
}

export function parseSlot(slot) {
  const [target, kind, tone] = String(slot).split('|');
  if (kind === 'ai') return { target, service: 'gemini', tone: TONES[tone] ? tone : 'natural' };
  if (kind === 'mm') return { target, service: 'mymemory', tone: null };
  return { target, service: 'auto', tone: null };
}

export function slotLabel(slot) {
  const p = parseSlot(slot);
  const lang = TARGETS[p.target] || p.target;
  if (p.service === 'gemini') return lang + ' · Gemini · ' + p.tone[0].toUpperCase() + p.tone.slice(1);
  if (p.service === 'mymemory') return lang + ' · MyMemory';
  return lang + ' · Google';
}

export const SERVICES = ['auto', 'google', 'mymemory', 'gemini'];

export const TONES = {
  natural: 'Natural and idiomatic, the way a native speaker would phrase it. Keep the meaning and the emotion, and smooth out awkward word-for-word phrasing.',
  poetic: 'Poetic and lyrical. Keep the imagery, metaphors and mood. Favour rhythm and flow where it does not change the meaning.',
  casual: 'Casual and conversational, like everyday speech. Simple words and relaxed phrasing.',
  literal: 'Faithful and close to the original wording, line by line. Prefer accuracy over style.'
};

const LANGUAGE_NAMES = {
  en: 'English',
  'zh-CN': 'Simplified Chinese',
  my: 'Burmese',
  th: 'Thai',
  ja: 'Japanese',
  ko: 'Korean'
};

const cache = new Map();
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' };

class QuotaError extends Error {}

const GEMINI_FALLBACKS = ['gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      if (signal) signal.removeEventListener('abort', stop);
      resolve();
    }
    function stop() {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    if (signal) signal.addEventListener('abort', stop, { once: true });
  });
}

async function gtx(text, sl, tl, signal, rm) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + sl + '&tl=' + tl + '&dt=t' + (rm ? '&dt=rm' : '');
  const attempts = [() => request(url, { signal, timeout: 9000, as: 'json', method: 'POST', headers: FORM, body: 'q=' + encodeURIComponent(text) })];
  if (text.length < 1200) attempts.push(() => request(url + '&q=' + encodeURIComponent(text), { signal, timeout: 9000, as: 'json' }));
  for (const run of attempts) {
    try {
      const data = await run();
      if (data && data[0]) return data;
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
  }
  return null;
}

function decodeEntities(text) {
  return text
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

async function myMemory(text, sl, tl, signal, email) {
  if (text.length > 480) return '';
  const pair = (sl && sl !== 'auto' ? sl : 'Autodetect') + '|' + tl;
  const url =
    'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) +
    '&langpair=' + encodeURIComponent(pair) +
    (email ? '&de=' + encodeURIComponent(email) : '');
  try {
    const res = await request(url, { signal, timeout: 8000, as: 'json' });
    const status = Number((res && res.responseStatus) || 200);
    const out = String((res && res.responseData && res.responseData.translatedText) || '');
    if (status === 429 || /MYMEMORY WARNING/i.test(out)) {
      throw new QuotaError('MyMemory daily limit reached. Add your email in Options to raise it, or try again tomorrow.');
    }
    if (status !== 200) return '';
    return decodeEntities(out);
  } catch (e) {
    if (e instanceof QuotaError || (signal && signal.aborted)) throw e;
    return '';
  }
}

function joinSegments(data) {
  let tr = '';
  for (const seg of data[0] || []) if (seg && seg[0]) tr += seg[0];
  return tr;
}

export async function googleRoman(text, signal, sl = 'auto') {
  const key = 'rm|' + sl + '|' + text;
  if (cache.has(key)) return cache.get(key);
  const data = await gtx(text, sl, 'en', signal, true);
  let rom = '';
  if (data) for (const seg of data[0] || []) if (seg && !seg[0] && seg[3]) rom += seg[3];
  cache.set(key, rom);
  return rom;
}

async function translateOne(text, sl, tl, signal, mode, email) {
  const key = mode + '|' + sl + '|' + tl + '|' + text;
  if (cache.has(key)) return cache.get(key);
  let out = '';
  if (mode !== 'mymemory') {
    const data = await gtx(text, sl === 'auto' ? 'auto' : sl, tl, signal, false);
    if (data) out = joinSegments(data).trim();
  }
  if (!out && mode !== 'google') out = (await myMemory(text, sl, tl, signal, email)).trim();
  if (out) cache.set(key, out);
  return out;
}

async function translateBlock(texts, sl, tl, signal) {
  const joined = texts.join('\n');
  const key = 'blk|' + sl + '|' + tl + '|' + joined;
  if (cache.has(key)) return cache.get(key);
  const data = await gtx(joined, 'auto', tl, signal, false);
  if (!data) return null;
  const parts = joinSegments(data).split('\n').map(s => s.trim());
  while (parts.length > texts.length && !parts[parts.length - 1]) parts.pop();
  if (parts.length === texts.length && parts.every(Boolean)) {
    cache.set(key, parts);
    return parts;
  }
  return null;
}

function geminiReason(e) {
  const msg = String((e && e.message) || e);
  const code = (msg.match(/HTTP (\d+)/) || [])[1];
  if (code === '400') return 'The request was rejected. Check your API key and model name.';
  if (code === '401' || code === '403') return 'The API key was not accepted.';
  if (code === '404') return 'That model was not found. Check the model name in Options.';
  if (code === '429') return 'The free quota is used up for now.';
  if (code && Number(code) >= 500) return 'Google\'s AI servers are overloaded right now, even after retrying and trying backup models.';
  return msg.replace(/\.$/, '') + '.';
}

function parseLines(text, expected) {
  let body = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let data;
  try {
    data = JSON.parse(body);
  } catch (e) {
    return null;
  }
  if (data && !Array.isArray(data) && Array.isArray(data.lines)) data = data.lines;
  if (!Array.isArray(data) || data.length !== expected) return null;
  const out = data.map(v => (typeof v === 'string' ? v.trim() : ''));
  return out.every(Boolean) ? out : null;
}

async function geminiBlock(texts, sl, tl, opts, signal) {
  const tone = TONES[opts.tone] ? opts.tone : 'natural';
  const model = String(opts.geminiModel || 'gemini-flash-latest').trim();
  const key = ['gem', model, tone, sl, tl, texts.join('\n')].join('|');
  if (cache.has(key)) return cache.get(key);
  const from = sl && sl !== 'auto' ? LANGUAGE_NAMES[sl] || sl : 'the original language (detect it)';
  const system =
    'You are a professional song lyric translator. Translate the lyrics from ' + from + ' into ' + (LANGUAGE_NAMES[tl] || tl) + '. ' +
    'Tone: ' + TONES[tone] + ' ' +
    'The input is a JSON array of lyric lines in order. Return only a JSON array of strings with exactly ' + texts.length + ' items, one translation per input line, in the same order. ' +
    'Never merge, split, skip or add lines. Use the surrounding lines for context, keep names and repeated phrases consistent, and do not add notes or explanations.';
  const temperature = tone === 'poetic' ? 0.8 : tone === 'literal' ? 0.2 : 0.5;
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(texts) }] }],
    generationConfig: { temperature, responseMimeType: 'application/json' },
    safetySettings: ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'].map(category => ({ category, threshold: 'BLOCK_NONE' }))
  });
  const models = [model, ...GEMINI_FALLBACKS.filter(m => m !== model)];
  let firstError = null;
  for (const name of models) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(name) + ':generateContent';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await pause((opts.retryDelays || [1500, 4000])[attempt - 1], signal);
      try {
        const res = await request(url, {
          signal,
          timeout: 60000,
          as: 'json',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.geminiKey },
          body
        });
        const parts = res && res.candidates && res.candidates[0] && res.candidates[0].content && res.candidates[0].content.parts;
        if (!parts) throw new Error('The model returned no text');
        const lines = parseLines(parts.map(p => p.text || '').join(''), texts.length);
        if (lines) {
          cache.set(key, lines);
          return lines;
        }
        throw new Error('The model returned the wrong number of lines');
      } catch (e) {
        if (signal && signal.aborted) throw e;
        if (!firstError) firstError = e;
        const code = Number((String(e.message).match(/HTTP (\d+)/) || [])[1]);
        if (code === 401 || code === 403 || code === 400) throw new Error(geminiReason(firstError));
        if (code === 404 || code === 429) break;
      }
    }
  }
  throw new Error(geminiReason(firstError));
}

function chunks(lines, indexes, limit) {
  const stanzas = [];
  let current = [];
  for (const i of indexes) {
    const broke = current.length && (!lines[i - 1] || i - current[current.length - 1] > 1 || current.length >= 16);
    if (broke) {
      stanzas.push(current);
      current = [];
    }
    current.push(i);
  }
  if (current.length) stanzas.push(current);
  const out = [];
  let group = [];
  let size = 0;
  for (const st of stanzas) {
    const len = st.reduce((n, i) => n + lines[i].length + 1, 0);
    if (group.length && size + len > limit) {
      out.push(group);
      group = [];
      size = 0;
    }
    group = group.concat(st);
    size += len;
  }
  if (group.length) out.push(group);
  return out;
}

export async function translateLines(lines, sl, tl, signal, onItem, opts = {}) {
  const out = new Array(lines.length).fill('');
  const indexes = [];
  lines.forEach((text, i) => {
    if (text && !alreadyTarget(text, tl)) indexes.push(i);
  });
  const emit = (i, value) => {
    out[i] = value;
    if (onItem) onItem(i, value);
  };
  const notice = message => {
    if (opts.onNotice) opts.onNotice(message);
  };
  if (!indexes.length) return out;
  if (opts.fresh) cache.clear();

  let mode = SERVICES.includes(opts.service) ? opts.service : 'auto';
  if (mode === 'gemini' && !String(opts.geminiKey || '').trim()) {
    notice('Add a Gemini API key in Options to use AI translation. Google Translate was used instead.');
    mode = 'auto';
  }

  const failed = [];
  if (mode === 'mymemory') {
    failed.push(...indexes);
  } else {
    for (const group of chunks(lines, indexes, mode === 'gemini' ? 6000 : 3600)) {
      const texts = group.map(i => lines[i]);
      let part = null;
      if (mode === 'gemini') {
        try {
          part = await geminiBlock(texts, sl, tl, opts, signal);
        } catch (e) {
          if (isAbort(e) || (signal && signal.aborted)) throw e;
          notice('Gemini: ' + e.message + ' Google Translate was used instead.');
          mode = 'auto';
        }
      }
      if (!part) part = await translateBlock(texts, sl, tl, signal);
      if (part) group.forEach((i, k) => emit(i, part[k]));
      else failed.push(...group);
    }
  }

  if (failed.length) {
    let quota = '';
    const perLine = mode === 'gemini' ? 'auto' : mode;
    await pool(failed, mode === 'mymemory' ? 3 : 4, async i => {
      if ((signal && signal.aborted) || quota) return;
      try {
        emit(i, await translateOne(lines[i], sl, tl, signal, perLine, opts.mmEmail));
      } catch (e) {
        if (e instanceof QuotaError) quota = e.message;
        else throw e;
      }
    });
    if (quota) notice(quota);
  }
  return out;
}
