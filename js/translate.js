import { request, pool, sleep, abortError, isAbort } from './net.js';
import { alreadyTarget } from './lyrics.js';

export const TARGETS = {
  en: 'English',
  'zh-CN': '中文 (Chinese)',
  my: 'မြန်မာ (Burmese)',
  th: 'ไทย (Thai)'
};

export const SOURCE_CODE = { th: 'th', zh: 'zh-CN', ja: 'ja', ko: 'ko', my: 'my', en: 'en' };

export const AI_SERVICES = ['gemini', 'openai', 'claude'];
export const SERVICES = ['auto', 'google', 'mymemory', ...AI_SERVICES];

export function cleanName(name) {
  return String(name || '').replace(/[|\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Pasted';
}

export const TONES = {
  natural: 'Natural and idiomatic, the way a native speaker would phrase it. Keep the meaning and the emotion, and smooth out awkward word-for-word phrasing.',
  poetic: 'Poetic and lyrical. Keep the imagery, metaphors and mood. Favour rhythm and flow where it does not change the meaning.',
  casual: 'Casual and conversational, like everyday speech. Simple words and relaxed phrasing.',
  literal: 'Faithful and close to the original wording, line by line. Prefer accuracy over style.'
};

const KIND = { gemini: 'ai', openai: 'oa', claude: 'cl' };
const LABEL = { gemini: 'Gemini', openai: 'OpenAI-compatible', claude: 'Claude' };

export function isAI(service) {
  return AI_SERVICES.includes(service);
}

export function modelTag(service, o = {}) {
  if (service === 'gemini') return String(o.geminiModel || 'gemini-flash-latest').trim();
  if (service === 'claude') return String(o.claudeModel || 'claude-haiku-4-5').trim();
  if (service === 'openai') {
    const base = String(o.openaiBase || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    return base + '::' + String(o.openaiModel || 'gpt-4o-mini').trim();
  }
  return '';
}

export function slotOf(target, service, tone, model = '') {
  if (service === 'pasted') return target + '|ext|' + cleanName(model);
  if (isAI(service)) return target + '|' + KIND[service] + '|' + tone + (model ? '|' + model : '');
  return service === 'mymemory' ? target + '|mm' : target;
}

export function legacySlot(slot) {
  const parts = String(slot).split('|');
  return parts.length > 3 && parts[1] !== 'ext' ? parts.slice(0, 3).join('|') : '';
}

export function parseSlot(slot) {
  const [target, kind, tone, ...rest] = String(slot).split('|');
  if (kind === 'ext') return { target, service: 'pasted', tone: null, model: [tone, ...rest].join('|') };
  const service = AI_SERVICES.find(s => KIND[s] === kind);
  if (service) return { target, service, tone: TONES[tone] ? tone : 'natural', model: rest.join('|') };
  if (kind === 'mm') return { target, service: 'mymemory', tone: null, model: '' };
  return { target, service: 'auto', tone: null, model: '' };
}

export function slotLabel(slot) {
  const p = parseSlot(slot);
  const lang = TARGETS[p.target] || p.target;
  if (p.service === 'pasted') return lang + ' · ' + p.model + ' (pasted)';
  if (isAI(p.service)) {
    const tone = p.tone[0].toUpperCase() + p.tone.slice(1);
    let name = LABEL[p.service];
    if (p.model) {
      const at = p.model.indexOf('::');
      if (at < 0) name = p.model;
      else {
        let host = p.model.slice(0, at);
        try {
          host = new URL(host).hostname.replace(/^(api|www)\./, '');
        } catch (e) {}
        name = p.model.slice(at + 2) + ' (' + host + ')';
      }
    }
    return lang + ' · ' + name + ' · ' + tone;
  }
  if (p.service === 'mymemory') return lang + ' · MyMemory';
  return lang + ' · Google';
}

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

class StopError extends Error {}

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


function reasonOf(e, label) {
  const msg = String((e && e.message) || e);
  const code = Number((msg.match(/HTTP (\d+)/) || [])[1]);
  if (code === 400) return label + ' rejected the request. Check your API key and model name.';
  if (code === 401 || code === 403) return label + ' did not accept the API key.';
  if (code === 404) return label + ' could not find that model. Check the model name in Options.';
  if (code === 402) return label + ' has no credit or tokens left for now.';
  if (code === 429) return label + ' says the limit is reached. Try again later.';
  if (code >= 500) return label + ' is overloaded or down right now.';
  if (/timed out/i.test(msg)) return label + ' took too long to answer.';
  return label + ': ' + msg.replace(/\.$/, '') + '.';
}

function parseLines(text, expected) {
  const body = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let data = null;
  try {
    data = JSON.parse(body);
  } catch (e) {
    const a = body.indexOf('[');
    const b = body.lastIndexOf(']');
    if (a >= 0 && b > a) {
      try {
        data = JSON.parse(body.slice(a, b + 1));
      } catch (e2) {
        data = null;
      }
    }
  }
  if (data && !Array.isArray(data) && Array.isArray(data.lines)) data = data.lines;
  if (!Array.isArray(data) || data.length !== expected) return null;
  const out = data.map(v => (typeof v === 'string' ? v.trim() : ''));
  return out.every(Boolean) ? out : null;
}

const GEMINI_FALLBACKS = ['gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];

function provider(service, opts) {
  if (service === 'gemini') {
    const model = String(opts.geminiModel || 'gemini-flash-latest').trim();
    return {
      label: 'Gemini',
      key: String(opts.geminiKey || '').trim(),
      keyHelp: 'Add a Gemini API key in Options.',
      models: [model, ...GEMINI_FALLBACKS.filter(m => m !== model)],
      build(name, system, user, temperature, key) {
        return {
          url: 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(name) + ':generateContent',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: {
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { temperature, responseMimeType: 'application/json' },
            safetySettings: ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'].map(category => ({ category, threshold: 'BLOCK_NONE' }))
          }
        };
      },
      read(res) {
        const parts = res && res.candidates && res.candidates[0] && res.candidates[0].content && res.candidates[0].content.parts;
        return parts ? parts.map(p => p.text || '').join('') : '';
      }
    };
  }
  if (service === 'openai') {
    const base = String(opts.openaiBase || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(base);
    return {
      label: 'The AI service',
      key: String(opts.openaiKey || '').trim() || (local ? 'none' : ''),
      keyHelp: 'Add your API key in Options.',
      models: [String(opts.openaiModel || 'gpt-4o-mini').trim()],
      build(name, system, user, temperature, key) {
        const headers = { 'Content-Type': 'application/json' };
        if (key && key !== 'none') headers.Authorization = 'Bearer ' + key;
        return {
          url: base + '/chat/completions',
          headers,
          body: { model: name, temperature, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }
        };
      },
      read(res) {
        const msg = res && res.choices && res.choices[0] && res.choices[0].message;
        return msg && typeof msg.content === 'string' ? msg.content : '';
      }
    };
  }
  return {
    label: 'Claude',
    key: String(opts.claudeKey || '').trim(),
    keyHelp: 'Add your Claude API key in Options.',
    models: [String(opts.claudeModel || 'claude-haiku-4-5').trim()],
    build(name, system, user, temperature, key) {
      return {
        url: 'https://api.anthropic.com/v1/messages',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body: { model: name, max_tokens: 4096, temperature: Math.min(temperature, 1), system, messages: [{ role: 'user', content: user }] }
      };
    },
    read(res) {
      return res && Array.isArray(res.content) ? res.content.filter(p => p.type === 'text').map(p => p.text).join('') : '';
    }
  };
}

async function aiBlock(service, texts, sl, tl, opts, signal) {
  const p = provider(service, opts);
  if (!p.key) throw new StopError(p.keyHelp);
  const tone = TONES[opts.tone] ? opts.tone : 'natural';
  const key = ['ai', service, p.models[0], tone, sl, tl, texts.join('\n')].join('|');
  if (cache.has(key)) return cache.get(key);
  const from = sl && sl !== 'auto' ? LANGUAGE_NAMES[sl] || sl : 'the original language (detect it)';
  const system =
    'You are a professional song lyric translator. Translate the lyrics from ' + from + ' into ' + (LANGUAGE_NAMES[tl] || tl) + '. ' +
    'Tone: ' + TONES[tone] + ' ' +
    'The input is a JSON array of lyric lines in order. Return only a JSON array of strings with exactly ' + texts.length + ' items, one translation per input line, in the same order. ' +
    'Never merge, split, skip or add lines. Use the surrounding lines for context, keep names and repeated phrases consistent, and do not add notes or explanations.';
  const temperature = tone === 'poetic' ? 0.8 : tone === 'literal' ? 0.2 : 0.5;
  const user = JSON.stringify(texts);
  const delays = opts.retryDelays || [1500, 4000];
  let firstError = null;
  for (const name of p.models) {
    const req = p.build(name, system, user, temperature, p.key);
    let retry = true;
    for (let attempt = 0; attempt < 3 && retry; attempt++) {
      if (attempt) await sleep(delays[attempt - 1], signal);
      try {
        const res = await request(req.url, { signal, timeout: 45000, as: 'json', method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
        const lines = parseLines(p.read(res), texts.length);
        if (lines) {
          cache.set(key, lines);
          return lines;
        }
        throw new Error('The model returned the wrong number of lines');
      } catch (e) {
        if (isAbort(e) || (signal && signal.aborted)) throw e;
        if (!firstError) firstError = e;
        const code = Number((String(e.message).match(/HTTP (\d+)/) || [])[1]);
        if (code === 400 || code === 401 || code === 402 || code === 403 || code === 429) throw new StopError(reasonOf(firstError, p.label));
        if (code === 404) retry = false;
      }
    }
  }
  throw new StopError(reasonOf(firstError, p.label));
}

function batches(lines, indexes, maxLines, maxChars) {
  const out = [];
  let group = [];
  let size = 0;
  for (const i of indexes) {
    const len = lines[i].length + 1;
    const gap = group.length && (i - group[group.length - 1] > 1 || !lines[i - 1]);
    const full = group.length >= maxLines || (group.length && size + len > maxChars);
    const softCut = gap && group.length >= Math.ceil(maxLines / 2);
    if (full || softCut) {
      out.push(group);
      group = [];
      size = 0;
    }
    group.push(i);
    size += len;
  }
  if (group.length) out.push(group);
  return out;
}

export async function translateLines(lines, sl, tl, signal, onItem, opts = {}) {
  const resume = Array.isArray(opts.resume) && opts.resume.length === lines.length ? opts.resume : null;
  const out = lines.map((_, i) => (resume && resume[i]) || '');
  const indexes = [];
  lines.forEach((text, i) => {
    if (text && !out[i] && !alreadyTarget(text, tl)) indexes.push(i);
  });
  out.stopped = '';
  if (!indexes.length) return out;
  if (opts.fresh) cache.clear();
  const emit = (i, value) => {
    out[i] = value;
    if (onItem) onItem(i, value);
  };
  const mode = SERVICES.includes(opts.service) ? opts.service : 'auto';
  const size = Math.max(3, Math.min(40, Number(opts.batchSize) || 10));
  const maxChars = isAI(mode) ? 2500 : 1500;
  for (const group of batches(lines, indexes, size, maxChars)) {
    if (signal && signal.aborted) throw abortError();
    const texts = group.map(i => lines[i]);
    try {
      let part = null;
      if (isAI(mode)) part = await aiBlock(mode, texts, sl, tl, opts, signal);
      else if (mode !== 'mymemory') part = await translateBlock(texts, sl, tl, signal);
      if (part) {
        group.forEach((i, k) => emit(i, part[k]));
      } else {
        const res = group.map(() => '');
        let quota = '';
        await pool(group.map((_, k) => k), 3, async k => {
          if ((signal && signal.aborted) || quota) return;
          try {
            res[k] = await translateOne(lines[group[k]], sl, tl, signal, mode, opts.mmEmail);
          } catch (e) {
            if (e instanceof QuotaError) quota = e.message;
            else throw e;
          }
        });
        if (signal && signal.aborted) throw abortError();
        group.forEach((i, k) => {
          if (res[k]) emit(i, res[k]);
        });
        if (quota) throw new StopError(quota);
        if (res.some(v => !v)) throw new StopError((mode === 'mymemory' ? 'MyMemory' : 'Google Translate') + ' did not answer for some lines.');
      }
    } catch (e) {
      if (isAbort(e) || (signal && signal.aborted)) throw e;
      if (e instanceof StopError) {
        out.stopped = e.message;
        break;
      }
      throw e;
    }
    if (opts.onProgress) opts.onProgress(out);
  }
  return out;
}

export function alignPasted(raw, lines) {
  const rows = String(raw || '').replace(/^\uFEFF/, '').replace(/\r/g, '').replace(/\s+$/, '').split('\n').map(r => r.trim());
  const need = [];
  lines.forEach((l, i) => {
    if (l && l.text) need.push(i);
  });
  const filled = rows.filter(Boolean);
  const info = { pasted: filled.length, rows: rows.length, total: lines.length, needed: need.length, out: null };
  if (!filled.length) return info;
  if (rows.length === lines.length && need.every(i => rows[i])) {
    info.out = rows;
  } else if (filled.length === need.length) {
    const out = lines.map(() => '');
    need.forEach((i, k) => {
      out[i] = filled[k];
    });
    info.out = out;
  }
  return info;
}
