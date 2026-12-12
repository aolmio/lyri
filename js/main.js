import { settings } from './settings.js';
import { SOURCES, urlItems, manualItem } from './sources.js';
import { detectLang, lineScript, alreadyTarget, parseLrc, parsePlain, cleanLines } from './lyrics.js';
import { translateLines, googleRoman, SOURCE_CODE, TARGETS, slotOf, parseSlot, slotLabel } from './translate.js';
import { thaiTone, koreanRoman, quickJapanese, japanese, pinyinChars } from './romanize.js';
import { isAbort, pool, tick } from './net.js';
import * as library from './library.js';
import * as trstore from './trstore.js';
import { toLrc, safeName, fmtClock } from './lrc.js';
import { makeZip, readZip, uniqueNames, downloadBlob } from './bulk.js';
import { initSync } from './sync.js';
import * as cloud from './cloud.js';

const $ = id => document.getElementById(id);

document.querySelectorAll('select[data-key="target"]').forEach(sel => {
  sel.textContent = '';
  Object.entries(TARGETS).forEach(([code, name]) => sel.append(new Option(name, code)));
});

const LANG_ATTR = { th: 'th', zh: 'zh-Hans', ja: 'ja', ko: 'ko', my: 'my', en: 'en' };
const targetAttr = code => (code === 'zh-CN' ? 'zh-Hans' : code || 'en');
const SEARCH_LIMIT_MS = 35000;
const LOAD_LIMIT_MS = 40000;
const TRANSLATE_LIMIT_MS = 70000;

function make(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

const S = {
  searchId: 0,
  searchCtl: null,
  searchTimer: 0,
  loadCtl: null,
  romCtl: null,
  trCtl: null,
  romGen: 0,
  results: [],
  seen: new Set(),
  chips: {},
  song: null,
  lang: 'en',
  rows: [],
  tab: 'search'
};

const sync = initSync({
  settings,
  toast: message => toast(message),
  getSong: () => S.song,
  isSaved: () => !!S.song && library.has(S.song.id),
  persist: () => {
    if (S.song && library.has(S.song.id)) library.update(S.song.id, { lines: S.song.lines, tr: S.song.tr || {}, roman: S.song.roman || null });
  },
  replaceLines: lines => replaceLines(lines)
});

const notes = {};

function setNote(key, text, error = false) {
  if (text) notes[key] = { text, error };
  else delete notes[key];
  const list = Object.values(notes);
  const el = $('status');
  el.textContent = list.map(n => n.text).join(' · ');
  el.classList.toggle('error', list.some(n => n.error));
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2200);
}

function refreshBusy() {
  const searching = !!S.searchCtl;
  const busy = searching || !!S.loadCtl || !!S.romCtl || !!S.trCtl;
  $('stopBtn').disabled = !busy;
  $('searchBtn').disabled = searching;
  $('searchBtn').textContent = searching ? 'Searching…' : 'Search';
  document.body.classList.toggle('busy', busy);
}

function setView(view) {
  document.body.dataset.view = view;
  if (view === 'song') window.scrollTo({ top: 0 });
}

function showTab(tab) {
  S.tab = tab;
  document.querySelectorAll('.tabs button').forEach(b => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  $('searchPanel').hidden = tab !== 'search';
  $('savedPanel').hidden = tab !== 'saved';
  if (tab === 'saved') renderSaved();
}

function renderChips() {
  const box = $('chips');
  box.textContent = '';
  for (const [name, info] of Object.entries(S.chips)) {
    const text = info.st === 'ok' ? `${name} · ${info.n}` : info.st === 'empty' ? `${name} · 0` : info.st === 'fail' ? `${name} · failed` : info.st === 'stopped' ? `${name} · stopped` : name;
    box.append(make('span', 'chip ' + info.st, text));
  }
}

function renderResults() {
  const ul = $('resultList');
  ul.textContent = '';
  if (!S.results.length) {
    const text = S.searchCtl ? 'Searching…' : Object.keys(S.chips).length ? 'No results found. Try another keyword or paste a SiamZone link.' : 'Results will appear here.';
    ul.append(make('li', 'empty-note', text));
    return;
  }
  for (const item of S.results) {
    const li = make('li', 'item');
    const open = make('button', 'open');
    open.type = 'button';
    open.append(make('span', 'name', item.title || 'Untitled'));
    if (item.artist) open.append(make('span', 'by', item.artist));
    const tags = make('span', 'tags');
    tags.append(make('span', 'tag', item.source));
    if (item.synced) tags.append(make('span', 'tag', 'synced'));
    open.append(tags);
    open.addEventListener('click', () => openItem(item));
    li.append(open);
    ul.append(li);
  }
}

function abortSearch() {
  S.searchId++;
  clearTimeout(S.searchTimer);
  const ctl = S.searchCtl;
  S.searchCtl = null;
  if (ctl) ctl.abort();
  for (const info of Object.values(S.chips)) if (info.st === 'loading') info.st = 'stopped';
  renderChips();
  refreshBusy();
}

function startSearch(raw) {
  const q = raw.trim();
  if (!q) return;
  abortSearch();
  const id = S.searchId;
  const ctl = new AbortController();
  S.searchCtl = ctl;
  S.results = [];
  S.seen = new Set();
  S.chips = {};
  setNote('search', '');
  showTab('search');
  setView('list');
  const isUrl = /^https?:\/\//i.test(q);
  const jobs = isUrl
    ? [{ name: 'Page', run: async (query, signal, emit) => emit(await urlItems(query, signal)) }]
    : SOURCES.filter(s => settings.get(s.setting)).map(s => ({ name: s.name, run: s.search }));
  if (!jobs.length) {
    S.searchCtl = null;
    refreshBusy();
    renderResults();
    setNote('search', 'Enable at least one source in Options.', true);
    return;
  }
  let pending = jobs.length;
  for (const job of jobs) S.chips[job.name] = { st: 'loading', n: 0 };
  refreshBusy();
  renderChips();
  renderResults();

  S.searchTimer = setTimeout(() => {
    if (id !== S.searchId) return;
    abortSearch();
    renderResults();
    setNote('search', 'Some sources were too slow and were stopped.');
  }, SEARCH_LIMIT_MS);

  for (const job of jobs) {
    const state = S.chips[job.name];
    const emit = items => {
      if (id !== S.searchId) return;
      const fresh = items.filter(it => {
        const key = it.source + '|' + (it.url || it.title + '|' + it.artist);
        if (S.seen.has(key)) return false;
        S.seen.add(key);
        return true;
      });
      if (!fresh.length) return;
      state.n += fresh.length;
      S.results = S.results.concat(fresh);
      renderResults();
      renderChips();
    };
    Promise.resolve()
      .then(() => job.run(q, ctl.signal, emit))
      .then(() => {
        if (id === S.searchId) state.st = state.n ? 'ok' : 'empty';
      })
      .catch(e => {
        if (id !== S.searchId) return;
        state.st = state.n ? 'ok' : isAbort(e) ? 'stopped' : 'fail';
      })
      .finally(() => {
        if (id !== S.searchId) return;
        renderChips();
        pending--;
        if (pending === 0) {
          clearTimeout(S.searchTimer);
          S.searchCtl = null;
          refreshBusy();
          renderResults();
        }
      });
  }
}

function cancelRoman() {
  S.romGen++;
  const ctl = S.romCtl;
  S.romCtl = null;
  if (ctl) ctl.abort();
  setNote('rom', '');
}

function cancelTranslate() {
  const ctl = S.trCtl;
  S.trCtl = null;
  if (ctl) ctl.abort();
  setNote('tr', '');
}

function cancelSong() {
  const ctl = S.loadCtl;
  S.loadCtl = null;
  if (ctl) ctl.abort();
  setNote('load', '');
  cancelRoman();
  cancelTranslate();
  refreshBusy();
}

function stopAll() {
  const wasLoadingSong = !!S.loadCtl && !S.song;
  abortSearch();
  cancelSong();
  renderResults();
  if (wasLoadingSong) setNote('load', 'Stopped.');
  toast('Stopped');
}

async function openItem(item) {
  abortSearch();
  cancelSong();
  const ctl = new AbortController();
  S.loadCtl = ctl;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, LOAD_LIMIT_MS);
  sync.detach();
  S.song = null;
  S.rows = [];
  $('placeholder').hidden = true;
  $('song').hidden = false;
  $('songTitle').textContent = item.title || 'Loading…';
  $('songArtist').textContent = item.artist || '';
  updateSourceLink(item);
  $('lyrics').textContent = '';
  updateSaveButton();
  refreshBusy();
  setView('song');
  setNote('load', 'Loading lyrics from ' + item.source + '…');
  try {
    const res = await item.load(ctl.signal);
    if (S.loadCtl !== ctl) return;
    if (!res.lines || !res.lines.some(l => l.text)) throw new Error('No lyrics found');
    const title = res.title || (item.title && !/^SiamZone #\d+$/.test(item.title) ? item.title : '') || 'Untitled';
    const artist = res.artist || item.artist || '';
    S.loadCtl = null;
    setNote('load', '');
    setSong({
      id: library.songId({ source: item.source, url: item.url, title, artist, lines: res.lines }),
      source: item.source,
      url: item.url,
      title,
      artist,
      lines: res.lines,
      roman: res.roman || null,
      tr: {}
    });
  } catch (e) {
    if (S.loadCtl !== ctl) return;
    S.loadCtl = null;
    if (timedOut) setNote('load', 'Loading from ' + item.source + ' timed out. Try another result.', true);
    else if (isAbort(e)) setNote('load', 'Stopped.');
    else setNote('load', 'Could not load lyrics from ' + item.source + ': ' + e.message, true);
  } finally {
    clearTimeout(timer);
    refreshBusy();
  }
}

function updateSourceLink(song) {
  const a = $('songSource');
  a.textContent = song.source ? 'Source: ' + song.source : '';
  if (song.url && /^https?:/.test(song.url)) a.href = song.url;
  else a.removeAttribute('href');
}

function effectiveLang() {
  const forced = settings.get('langOverride');
  return forced === 'auto' ? detectLang(S.song.lines) : forced;
}

function setSong(song) {
  cancelRoman();
  cancelTranslate();
  S.song = song;
  S.lang = effectiveLang();
  $('songTitle').textContent = song.title;
  $('songArtist').textContent = song.artist;
  updateSourceLink(song);
  updateSaveButton();
  renderLyrics();
  applyView();
  runRoman();
  const lock = lockedSlot(song);
  if (lock && currentSlot() !== lock) useSlot(lock, false);
  runTranslate();
  renderSaved();
}

function formatTime(t) {
  return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(Math.floor(t % 60)).padStart(2, '0');
}

function renderLyrics() {
  const box = $('lyrics');
  const target = settings.get('target');
  box.textContent = '';
  S.rows = [];
  S.song.lines.forEach((line, i) => {
    if (!line.text) {
      box.append(make('div', 'gap'));
      S.rows[i] = null;
      return;
    }
    const row = make('div', 'row');
    row.dataset.i = String(i);
    const left = make('div', 'left');
    const o = make('div', 'o');
    o.lang = LANG_ATTR[S.lang] || 'en';
    if (typeof line.t === 'number') o.append(make('span', 'ts', formatTime(line.t)));
    const txt = make('span', 'txt', line.text);
    o.append(txt);
    const r = make('div', 'r');
    r.lang = 'en';
    left.append(o, r);
    const t = make('div', 't');
    t.lang = targetAttr(target);
    row.append(left, t);
    box.append(row);
    S.rows[i] = { o, txt, r, t };
  });
  sync.attach();
}

function replaceLines(lines) {
  if (!S.song) return;
  S.song.lines = lines;
  S.song.tr = {};
  S.song.trLock = '';
  S.song.trDel = {};
  S.song.roman = null;
  S.lang = effectiveLang();
  renderLyrics();
  applyView();
  runRoman();
  runTranslate();
  if (library.has(S.song.id)) library.update(S.song.id, { lines, tr: {}, trLock: '', trDel: {}, roman: null });
}

function applyAppearance() {
  const root = document.documentElement;
  root.dataset.theme = settings.get('theme');
  root.dataset.font = settings.get('font');
  root.dataset.align = settings.get('align');
  root.dataset.layout = settings.get('layout');
  root.dataset.dim = String(!!settings.get('dimRom'));
  root.style.setProperty('--fs', settings.get('fontSize') + 'px');
  root.style.setProperty('--lh', String(settings.get('lineHeight')));
  root.style.setProperty('--gap', settings.get('stanzaGap') + 'em');
  root.style.setProperty('--maxw', settings.get('maxWidth') + 'px');
  document.querySelectorAll('[data-out]').forEach(o => {
    const key = o.dataset.out;
    const v = settings.get(key);
    o.textContent = key === 'fontSize' || key === 'maxWidth' ? v + 'px' : key === 'stanzaGap' ? v + 'em' : key === 'tapLag' ? v + 's' : v;
  });
  document.body.classList.toggle('keep-chrome', !settings.get('readingHidesChrome'));
}

function applyView() {
  const box = $('lyrics');
  box.classList.toggle('hide-o', !settings.get('showOrig'));
  box.classList.toggle('hide-r', !settings.get('showRom'));
  box.classList.toggle('hide-t', !settings.get('showTr'));
  box.classList.toggle('show-ts', !!settings.get('timestamps'));
}

function syncControls() {
  const svc = settings.get('trService');
  document.querySelectorAll('[data-svc]').forEach(el => {
    el.hidden = !el.dataset.svc.split(' ').includes(svc);
  });
  document.querySelectorAll('[data-key]').forEach(el => {
    const v = settings.get(el.dataset.key);
    if (el.type === 'checkbox') el.checked = !!v;
    else if (el !== document.activeElement || el.type === 'range') el.value = v;
  });
}

function setRom(i, value) {
  const row = S.rows[i];
  if (row) row.r.textContent = value || '';
}

function setRuby(i, pairs) {
  const row = S.rows[i];
  if (!row) return;
  row.txt.textContent = '';
  for (const [ch, py] of pairs) {
    if (py) {
      const ruby = document.createElement('ruby');
      ruby.append(document.createTextNode(ch));
      ruby.append(make('rt', '', py));
      row.txt.append(ruby);
    } else {
      row.txt.append(document.createTextNode(ch));
    }
  }
}

async function runRoman() {
  cancelRoman();
  const song = S.song;
  if (!song) {
    refreshBusy();
    return;
  }
  S.rows.forEach((row, i) => {
    if (!row) return;
    row.r.textContent = '';
    row.txt.textContent = song.lines[i].text;
  });
  if (!settings.get('showRom')) {
    refreshBusy();
    return;
  }
  const ctl = new AbortController();
  const gen = S.romGen;
  S.romCtl = ctl;
  refreshBusy();
  const thaiMode = settings.get('thaiMode');
  const slow = [];
  const han = [];
  const alive = () => !ctl.signal.aborted && S.song === song && S.romGen === gen;
  try {
    let n = 0;
    for (let i = 0; i < song.lines.length; i++) {
      if (!alive()) return;
      const text = song.lines[i].text;
      if (!text || !S.rows[i]) continue;
      const kind = lineScript(text, S.lang);
      if (!kind) continue;
      if (kind === 'th') {
        if (thaiMode === 'tone') setRom(i, thaiTone(text));
        else slow.push({ i, text, kind });
      } else if (kind === 'ko') {
        setRom(i, koreanRoman(text));
      } else if (kind === 'ja') {
        const quick = quickJapanese(text);
        if (quick) setRom(i, quick);
        slow.push({ i, text, kind });
      } else if (kind === 'zh') {
        han.push({ i, text, kind });
      }
      if (++n % 25 === 0) await tick();
    }
    if (han.length) {
      try {
        let k = 0;
        for (const job of han) {
          if (!alive()) return;
          setRuby(job.i, await pinyinChars(job.text));
          if (++k % 15 === 0) await tick();
        }
      } catch (e) {
        if (!alive()) return;
        slow.push(...han);
      }
    }
    if (slow.length) {
      setNote('rom', 'Romanizing…');
      await pool(slow, 4, async job => {
        if (!alive()) return;
        try {
          let v = '';
          if (job.kind === 'ja') v = await japanese(job.text, ctl.signal);
          else if (job.kind === 'th') v = (song.roman && song.roman[job.i]) || (await googleRoman(job.text, ctl.signal));
          else v = await googleRoman(job.text, ctl.signal);
          if (v && alive()) setRom(job.i, v);
        } catch (e) {
          if (!alive()) throw e;
        }
      });
    }
  } catch (e) {
    if (alive() && !isAbort(e)) setNote('rom', 'Romanization is partly unavailable.');
  } finally {
    if (S.romCtl === ctl) {
      S.romCtl = null;
      if (alive()) setNote('rom', '');
      refreshBusy();
    }
  }
}

function currentSlot() {
  return slotOf(settings.get('target'), settings.get('trService'), settings.get('trTone'));
}

function savedSlots(song) {
  return Object.keys((song && song.tr) || {}).filter(k => Array.isArray(song.tr[k]) && song.tr[k].length);
}

function lockedSlot(song) {
  return song && song.trLock && song.tr && song.tr[song.trLock] ? song.trLock : '';
}

function renderVersions() {
  const sel = $('trVersions');
  const slots = savedSlots(S.song);
  const has = slots.length > 0;
  sel.hidden = !has;
  $('trRedo').hidden = !has;
  $('trRemove').hidden = !has;
  $('trLock').hidden = !has;
  if (!has) return;
  const now = currentSlot();
  sel.textContent = '';
  if (!slots.includes(now)) sel.append(new Option('Saved translations (' + slots.length + ')', ''));
  const lock = lockedSlot(S.song);
  slots.forEach(k => sel.append(new Option((k === lock ? '🔒 ' : '') + slotLabel(k), k)));
  const lockBtn = $('trLock');
  const isLocked = !!lock && lock === now;
  lockBtn.textContent = isLocked ? '🔒 Locked' : 'Lock';
  lockBtn.classList.toggle('on', isLocked);
  lockBtn.setAttribute('aria-pressed', String(isLocked));
  lockBtn.title = isLocked ? 'Locked as your final choice. Click to unlock.' : lock ? 'Make this your locked final choice instead of ' + slotLabel(lock) : 'Lock this as your final choice so it is protected';
  sel.value = slots.includes(now) ? now : '';
  $('trRemove').disabled = !slots.includes(now);
}

function toggleLock() {
  const song = S.song;
  const slot = currentSlot();
  if (!song || !song.tr || !song.tr[slot]) return;
  const cur = lockedSlot(song);
  if (cur === slot) {
    song.trLock = '';
    toast('Unlocked');
  } else {
    if (cur && !confirm('Replace your locked translation (' + slotLabel(cur) + ') with this one?')) return;
    song.trLock = slot;
    toast(library.has(song.id) ? 'Locked as your final choice' : 'Locked. Save the song to keep the lock.');
  }
  if (library.has(song.id)) library.update(song.id, { trLock: song.trLock });
  renderVersions();
}

function useSlot(slot, show = true) {
  const p = parseSlot(slot);
  settings.set('trService', p.service);
  if (p.tone) settings.set('trTone', p.tone);
  settings.set('target', p.target);
  if (show && !settings.get('showTr')) settings.set('showTr', true);
}

function removeVersion() {
  const song = S.song;
  const slot = currentSlot();
  if (!song || !song.tr || !song.tr[slot]) return;
  const wasLocked = lockedSlot(song) === slot;
  if (wasLocked && !confirm('This is your locked final translation (' + slotLabel(slot) + '). Remove it anyway? This cannot be undone.')) return;
  const tr = { ...song.tr };
  delete tr[slot];
  song.tr = tr;
  song.trDel = { ...(song.trDel || {}), [slot]: Date.now() };
  if (wasLocked) song.trLock = '';
  trstore.remove(song.lines.map(l => l.text), slot);
  if (library.has(song.id)) library.update(song.id, { tr, trDel: song.trDel, trLock: song.trLock || '' });
  const next = savedSlots(song)[0];
  if (next) useSlot(next);
  else {
    settings.set('showTr', false);
    runTranslate();
  }
  renderVersions();
  toast('Removed ' + slotLabel(slot));
}

async function runTranslate(fresh = false) {
  cancelTranslate();
  renderVersions();
  const song = S.song;
  if (!song) {
    refreshBusy();
    return;
  }
  const target = settings.get('target');
  S.rows.forEach(r => {
    if (!r) return;
    r.t.textContent = '';
    r.t.lang = targetAttr(target);
  });
  if (!settings.get('showTr')) {
    refreshBusy();
    return;
  }
  const sl = SOURCE_CODE[S.lang] || 'auto';
  if (sl === target) {
    refreshBusy();
    return;
  }
  const service = settings.get('trService');
  const tone = settings.get('trTone');
  const slot = slotOf(target, service, tone);
  const texts = song.lines.map(l => l.text);
  const own = !fresh && song.tr && song.tr[slot];
  const cached = fresh ? null : own || trstore.get(texts, slot);
  if (cached) {
    if (!own) {
      song.tr = { ...(song.tr || {}), [slot]: cached };
      if (library.has(song.id)) library.update(song.id, { tr: song.tr });
    }
    cached.forEach((value, i) => {
      if (S.rows[i]) S.rows[i].t.textContent = value;
    });
    refreshBusy();
    return;
  }
  const ctl = new AbortController();
  S.trCtl = ctl;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, TRANSLATE_LIMIT_MS);
  refreshBusy();
  setNote('tr', 'Translating…');
  const notices = [];
  try {
    const out = await translateLines(texts, sl, target, ctl.signal, (i, value) => {
      if (!ctl.signal.aborted && S.song === song && S.rows[i]) S.rows[i].t.textContent = value;
    }, {
      service,
      tone,
      geminiKey: settings.get('geminiKey'),
      geminiModel: settings.get('geminiModel'),
      mmEmail: settings.get('mmEmail'),
      fresh,
      onNotice: m => notices.push(m)
    });
    if (S.trCtl !== ctl || S.song !== song) return;
    const missing = out.some((v, i) => texts[i] && !v && !alreadyTarget(texts[i], target));
    if (!missing && !notices.length) {
      trstore.put(texts, slot, out);
      song.tr = { ...(song.tr || {}), [slot]: out };
      if (song.trDel && slot in song.trDel) {
        song.trDel = { ...song.trDel };
        delete song.trDel[slot];
      }
      if (library.has(song.id)) library.update(song.id, { tr: song.tr, trDel: song.trDel || {} });
      renderVersions();
    }
    const message = notices.join(' ') || (missing ? 'Some lines could not be translated.' : '');
    setNote('tr', message, !!message);
  } catch (e) {
    if (S.trCtl !== ctl) return;
    if (timedOut) setNote('tr', 'Translation timed out. Lines shown so far are partial.', true);
    else if (!isAbort(e)) setNote('tr', 'Translation failed: ' + e.message, true);
  } finally {
    clearTimeout(timer);
    if (S.trCtl === ctl) {
      S.trCtl = null;
      refreshBusy();
    }
  }
}

function updateSaveButton() {
  const btn = $('saveBtn');
  const saved = !!S.song && library.has(S.song.id);
  btn.textContent = saved ? '★ Saved' : '☆ Save';
  btn.classList.toggle('on', saved);
  btn.disabled = !S.song;
}

function toggleSave() {
  if (!S.song) return;
  if (library.has(S.song.id)) {
    if (lockedSlot(library.get(S.song.id)) && !confirm('This song has a locked translation. Remove it from Saved and lose that translation?')) return;
    library.remove(S.song.id);
    toast('Removed from Saved');
  } else if (library.save({ ...S.song })) {
    toast('Saved');
  } else {
    setNote('save', 'Could not save: browser storage is full or disabled.', true);
  }
  updateSaveButton();
  renderSaved();
}

function savedPreview(rec) {
  return rec.lines.filter(l => l.text).slice(0, 2).map(l => l.text).join(' • ');
}

let editId = '';

function parseEditorText(raw) {
  const out = [];
  for (const row of String(raw || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n')) {
    const stamps = [...row.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length && /^\s*\[[a-z]{2,8}:[^\]]*\]\s*$/i.test(row)) continue;
    const body = row.replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim();
    if (!body) {
      out.push({ text: '' });
      continue;
    }
    if (!stamps.length) {
      out.push({ text: body });
      continue;
    }
    for (const m of stamps) {
      out.push({ text: body, t: Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number('0.' + m[3]) : 0) });
    }
  }
  return cleanLines(out);
}

function editorText(lines) {
  return lines.map(l => (!l.text ? '' : typeof l.t === 'number' ? '[' + fmtClock(l.t, 2) + ']' + l.text : l.text)).join('\n');
}

function lineSig(lines) {
  return JSON.stringify(lines.map(l => [l.text, typeof l.t === 'number' ? Math.round(l.t * 100) : null]));
}

function openEditor(id) {
  const rec = S.song && S.song.id === id ? S.song : library.get(id);
  if (!rec) return;
  editId = id;
  $('editTitle').value = rec.title || '';
  $('editArtist').value = rec.artist || '';
  $('editSource').value = rec.source || '';
  $('editLyrics').value = editorText(rec.lines);
  $('editNote').textContent = '';
  $('editNote').classList.remove('error');
  $('editDlg').showModal();
}

function saveEditor() {
  const saved = library.get(editId);
  const current = S.song && S.song.id === editId ? S.song : null;
  const rec = current || saved;
  if (!rec) {
    $('editDlg').close();
    return;
  }
  const raw = $('editLyrics').value;
  const lines = parseEditorText(raw);
  if (!lines.some(l => l.text)) {
    $('editNote').textContent = 'Lyrics cannot be empty.';
    $('editNote').classList.add('error');
    return;
  }
  const title = $('editTitle').value.trim() || 'Untitled';
  const artist = $('editArtist').value.trim();
  const source = $('editSource').value.trim() || rec.source || 'File';
  const linesChanged = lineSig(lines) !== lineSig(cleanLines(rec.lines.map(l => ({ ...l }))));
  if (linesChanged && (lockedSlot(rec) || lockedSlot(current)) && !confirm('Changing the lyrics will erase this song\'s saved translations, including your locked final choice. Save the changes anyway?')) return;
  const next = { ...rec, title, artist, source };
  const newId = rec.url ? rec.id : library.songId({ source, url: rec.url, title, artist, lines });
  next.id = newId;
  if (saved) {
    if (newId !== editId && library.has(newId)) library.remove(newId);
    library.update(editId, { id: newId, title, artist, source });
  }
  if (current) {
    current.id = newId;
    current.title = title;
    current.artist = artist;
    current.source = source;
    $('songTitle').textContent = title;
    $('songArtist').textContent = artist;
    updateSourceLink(current);
    if (linesChanged) replaceLines(lines);
  } else if (saved && linesChanged) {
    library.update(newId, { lines, tr: {}, trLock: '', trDel: {}, roman: null });
  }
  updateSaveButton();
  renderSaved();
  $('editDlg').close();
  toast('Changes saved');
}

function savedItems() {
  const all = library.list();
  const q = $('savedFilter').value.trim().toLowerCase();
  return q ? all.filter(r => (r.title + ' ' + r.artist + ' ' + r.source + ' ' + savedPreview(r)).toLowerCase().includes(q)) : all;
}

function renderSaved() {
  const all = library.list();
  const items = savedItems();
  const ul = $('savedList');
  ul.textContent = '';
  $('savedCount').textContent = all.length ? String(all.length) : '';
  $('clearSaved').hidden = !all.length;
  $('bulkExportBtn').disabled = !all.length;
  if (!items.length) {
    ul.append(make('li', 'empty-note', all.length ? 'No saved songs match your filter.' : 'Songs you save appear here.'));
    return;
  }
  for (const rec of items) {
    const li = make('li', 'item');
    if (S.song && S.song.id === rec.id) li.classList.add('active');
    const open = make('button', 'open');
    open.type = 'button';
    open.append(make('span', 'name', rec.title || 'Untitled'));
    if (rec.artist) open.append(make('span', 'by', rec.artist));
    open.append(make('span', 'preview', savedPreview(rec)));
    const tags = make('span', 'tags');
    tags.append(make('span', 'tag', rec.source));
    open.append(tags);
    open.addEventListener('click', () => openSaved(rec.id));
    const edit = make('button', 'edit', '✎');
    edit.type = 'button';
    edit.title = 'Edit title, artist and lyrics';
    edit.setAttribute('aria-label', 'Edit ' + (rec.title || 'song'));
    edit.addEventListener('click', () => openEditor(rec.id));
    const del = make('button', 'del', '✕');
    del.type = 'button';
    del.title = 'Delete saved song';
    del.setAttribute('aria-label', 'Delete ' + (rec.title || 'song'));
    del.addEventListener('click', () => {
      if (lockedSlot(rec) && !confirm('"' + (rec.title || 'This song') + '" has a locked translation. Delete it anyway?')) return;
      library.remove(rec.id);
      updateSaveButton();
      renderSaved();
      toast('Deleted');
    });
    li.append(open, edit, del);
    ul.append(li);
  }
}

function openSaved(id) {
  const rec = library.get(id);
  if (!rec) return;
  abortSearch();
  cancelSong();
  $('placeholder').hidden = true;
  $('song').hidden = false;
  setView('song');
  setSong({ ...rec, tr: rec.tr || {} });
}

function copyLyrics() {
  if (!S.song) return;
  const parts = [];
  S.song.lines.forEach((line, i) => {
    if (!line.text) {
      parts.push('');
      return;
    }
    const row = S.rows[i];
    const block = [];
    if (settings.get('showOrig')) block.push(line.text);
    if (settings.get('showRom') && row && row.r.textContent) block.push(row.r.textContent);
    if (settings.get('showTr') && row && row.t.textContent) block.push(row.t.textContent);
    parts.push(block.join('\n'));
  });
  const text = (S.song.title + (S.song.artist ? ' - ' + S.song.artist : '') + '\n\n' + parts.join('\n')).trim();
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('Copied'), () => toast('Copy failed'));
  else toast('Clipboard is not available');
}

const LRC_STAMP = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/;

function lrcItem(source, title, artist, text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const tag = name => {
    const m = raw.match(new RegExp('^\\[' + name + ':([^\\]]*)\\]', 'mi'));
    return m ? m[1].trim() : '';
  };
  return {
    source,
    title: title || tag('ti') || 'Untitled',
    artist: artist || tag('ar'),
    url: '',
    load: async () => {
      let lines = LRC_STAMP.test(raw) ? parseLrc(raw) : [];
      if (!lines.some(l => l.text)) lines = parsePlain(raw.replace(/^\[[a-z]{2,8}:[^\]]*\]\s*$/gim, ''));
      return { lines };
    }
  };
}

function songFromText(fileName, text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const item = lrcItem('File', '', '', raw);
  let lines = LRC_STAMP.test(raw) ? parseLrc(raw) : [];
  if (!lines.some(l => l.text)) lines = parsePlain(raw.replace(/^\[[a-z]{2,8}:[^\]]*\]\s*$/gim, ''));
  if (!lines.some(l => l.text)) return null;
  let base = String(fileName || '').replace(/\.[^.]+$/, '').replace(/_+/g, ' ').trim();
  let artist = item.artist;
  let title = item.title === 'Untitled' ? '' : item.title;
  if (!title) {
    const m = base.match(/^(.+?)\s+-\s+(.+)$/);
    if (m) {
      if (!artist) artist = m[1].trim();
      base = m[2].trim();
    }
    title = base || 'Untitled';
  }
  return {
    id: library.songId({ source: 'File', url: '', title, artist, lines }),
    source: 'File',
    url: '',
    title,
    artist,
    lines,
    roman: null,
    tr: {}
  };
}

async function collectImportEntries(files) {
  const entries = [];
  let zipped = false;
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      zipped = true;
      try {
        entries.push(...(await readZip(await file.arrayBuffer())).map(e => ({ ...e, zip: true })));
      } catch (e) {
        toast(file.name + ': ' + e.message);
      }
    } else {
      entries.push({ name: file.name, text: await file.text() });
    }
  }
  return { entries, zipped };
}

function applyBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return null;
  }
  if (!data || data.app !== 'lyrics-studio' || !Array.isArray(data.songs)) return null;
  const have = new Map(library.list().map(r => [r.id, r]));
  const add = [];
  let filled = 0;
  data.songs.forEach(r => {
    if (!r || !r.id || !Array.isArray(r.lines)) return;
    const cur = have.get(r.id);
    if (!cur) {
      add.push(r);
      return;
    }
    if (!r.tr || cur.lines.length !== r.lines.length) return;
    const merged = { ...r.tr, ...(cur.tr || {}) };
    const adopt = !lockedSlot(cur) && r.trLock && merged[r.trLock] ? { trLock: r.trLock } : {};
    if (Object.keys(merged).length > Object.keys(cur.tr || {}).length || adopt.trLock) {
      library.update(cur.id, { tr: merged, ...adopt });
      filled++;
    }
  });
  if (add.length && !library.saveMany(add)) return { failed: true, add: 0, filled, cached: 0 };
  const cached = trstore.merge(data.cache);
  return { failed: false, add: add.length, filled, cached };
}

async function importLyricsFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  try {
    const { entries, zipped } = await collectImportEntries(files);
    const backups = entries.filter(e => /\.json$/i.test(e.name));
    let restored = null;
    for (const b of backups) {
      const r = applyBackup(b.text);
      if (!r) continue;
      if (r.failed) {
        setNote('save', 'Could not save: browser storage is full or disabled.', true);
        return;
      }
      restored = restored
        ? { add: restored.add + r.add, filled: restored.filled + r.filled, cached: restored.cached + r.cached }
        : r;
    }
    const lyricEntries = entries.filter(e => !/\.json$/i.test(e.name) && !(restored && e.zip));
    const songs = lyricEntries.map(e => songFromText(e.name, e.text)).filter(Boolean);
    if (!songs.length && !restored) {
      toast('No lyrics found in the selected files');
      return;
    }
    if (songs.length === 1 && !zipped && !restored && S.tab === 'search') {
      const song = songs[0];
      openItem({
        source: 'File',
        title: song.title,
        artist: song.artist,
        url: '',
        load: async () => ({ lines: song.lines, title: song.title, artist: song.artist })
      });
      return;
    }
    if (songs.length && !library.saveMany(songs)) {
      setNote('save', 'Could not save: browser storage is full or disabled.', true);
      return;
    }
    if (S.song && library.has(S.song.id)) {
      const rec = library.get(S.song.id);
      if (rec && rec.tr) S.song.tr = rec.tr;
    }
    showTab('saved');
    renderSaved();
    updateSaveButton();
    if (restored && S.song) runTranslate();
    const total = songs.length + (restored ? restored.add : 0);
    const parts = [];
    if (total) parts.push(total + (total === 1 ? ' song' : ' songs'));
    if (restored && (restored.filled || restored.cached)) parts.push('translations restored');
    const skipped = lyricEntries.length - songs.length;
    toast('Imported ' + (parts.join(', ') || 'nothing new') + (skipped ? ', skipped ' + skipped : ''));
  } catch (e) {
    toast('Could not read the selected files');
  }
}

function exportSaved() {
  const items = savedItems();
  if (!items.length) {
    toast('Nothing to export');
    return;
  }
  const names = uniqueNames(items.map(r => safeName(r) + '.lrc'));
  const backup = { app: 'lyrics-studio', version: 1, exportedAt: new Date().toISOString(), songs: library.list(), cache: trstore.all() };
  const files = items.map((r, i) => ({ name: names[i], data: toLrc(r) }));
  files.push({ name: 'lyrics-studio-backup.json', data: JSON.stringify(backup) });
  downloadBlob(makeZip(files), 'lyrics-' + new Date().toISOString().slice(0, 10) + '.zip');
  toast('Exported ' + items.length + (items.length === 1 ? ' song' : ' songs') + ' with translations');
}

async function updateApp() {
  const btn = $('updateBtn');
  btn.disabled = true;
  btn.textContent = 'Updating…';
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.update().catch(() => {})));
      await Promise.all(regs.map(r => r.unregister()));
    }
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch (e) {
    toast('Update check failed, reloading anyway');
  }
  const url = new URL(location.href);
  url.searchParams.set('v', String(Date.now()));
  location.replace(url.toString());
}

function renderCloud(info) {
  const status = $('cloudStatus');
  status.textContent = info.message;
  status.classList.toggle('error', info.state === 'error');
  const linked = info.state !== 'off' && info.state !== 'unconfigured' && info.state !== 'reauth';
  $('cloudConnect').hidden = linked;
  $('cloudConnect').disabled = info.state === 'unconfigured';
  $('cloudConnect').textContent = info.state === 'reauth' ? 'Reconnect' : 'Connect Google Drive';
  $('cloudNow').hidden = !linked;
  $('cloudNow').disabled = info.state === 'syncing';
  $('cloudOff').hidden = info.state === 'off' || info.state === 'unconfigured';
}

function setReading(on) {
  document.body.classList.toggle('reading', on);
  $('exitReading').hidden = !on;
  if (on) window.scrollTo({ top: 0 });
  window.dispatchEvent(new Event('resize'));
}

function onSettingChange(key) {
  syncControls();
  applyAppearance();
  applyView();
  if (key === null) {
    if (S.song) {
      S.lang = effectiveLang();
      renderLyrics();
      applyView();
      runRoman();
      runTranslate();
    }
    return;
  }
  if (key === 'target' || key === 'showTr' || key === 'trService' || key === 'trTone') runTranslate();
  if (key === 'geminiKey' || key === 'geminiModel' || key === 'mmEmail') {
    clearTimeout(S.trDebounce);
    S.trDebounce = setTimeout(() => {
      const svc = settings.get('trService');
      if ((key === 'mmEmail' && svc === 'mymemory') || (key !== 'mmEmail' && svc === 'gemini')) runTranslate();
    }, 900);
  }
  if (key === 'showRom' || key === 'thaiMode') runRoman();
  if (key === 'langOverride' && S.song) {
    S.lang = effectiveLang();
    renderLyrics();
    applyView();
    runRoman();
    runTranslate();
  }
}

function bindControls() {
  document.addEventListener('input', ev => {
    const el = ev.target;
    if (!el || !el.dataset || !el.dataset.key) return;
    let value;
    if (el.type === 'checkbox') value = el.checked;
    else if (el.type === 'range' || el.type === 'number') value = Number(el.value);
    else value = el.value;
    settings.set(el.dataset.key, value);
  });
  settings.on(onSettingChange);
}

function setupInstall() {
  let deferred = null;
  window.addEventListener('beforeinstallprompt', ev => {
    ev.preventDefault();
    deferred = ev;
    $('installBtn').hidden = false;
  });
  $('installBtn').addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice;
    deferred = null;
    $('installBtn').hidden = true;
  });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
  }
}

function init() {
  bindControls();
  applyAppearance();
  syncControls();
  showTab('search');
  renderResults();
  renderSaved();
  updateSaveButton();
  refreshBusy();
  setupInstall();

  $('searchForm').addEventListener('submit', ev => {
    ev.preventDefault();
    startSearch($('q').value);
  });
  $('stopBtn').addEventListener('click', stopAll);
  $('optionsBtn').addEventListener('click', () => {
    syncControls();
    $('optionsDlg').showModal();
  });
  $('resetBtn').addEventListener('click', () => {
    if (confirm('Reset all options to their defaults?')) settings.reset();
  });
  $('optionsDlg').addEventListener('click', ev => {
    if (ev.target === $('optionsDlg')) $('optionsDlg').close();
  });
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
    showTab(b.dataset.tab);
    if (document.body.dataset.view === 'song') setView('list');
  }));
  $('savedFilter').addEventListener('input', renderSaved);
  $('clearSaved').addEventListener('click', () => {
    const locks = library.list().filter(lockedSlot).length;
    if (!confirm('Delete all saved songs?' + (locks ? '\n\n' + locks + (locks === 1 ? ' song has' : ' songs have') + ' a locked translation that will be lost.' : ''))) return;
    library.list().forEach(r => library.remove(r.id));
    updateSaveButton();
    renderSaved();
  });
  $('backBtn').addEventListener('click', () => setView('list'));
  $('saveBtn').addEventListener('click', toggleSave);
  $('editBtn').addEventListener('click', () => S.song && openEditor(S.song.id));
  $('editSave').addEventListener('click', saveEditor);
  $('readBtn').addEventListener('click', () => setReading(true));
  $('exitReading').addEventListener('click', () => setReading(false));
  $('copyBtn').addEventListener('click', copyLyrics);
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && document.body.classList.contains('reading') && !$('optionsDlg').open) setReading(false);
  });
  $('pasteForm').addEventListener('submit', ev => {
    ev.preventDefault();
    const text = $('pasteText').value;
    const title = $('pasteTitle').value.trim();
    const artist = $('pasteArtist').value.trim();
    if (LRC_STAMP.test(text)) openItem(lrcItem('Manual', title, artist, text));
    else openItem(manualItem(title, artist, text));
  });
  $('importLrcBtn').addEventListener('click', () => $('lrcFile').click());
  $('bulkImportBtn').addEventListener('click', () => $('lrcFile').click());
  $('bulkExportBtn').addEventListener('click', exportSaved);
  $('lrcFile').addEventListener('change', () => {
    const files = Array.from($('lrcFile').files || []);
    $('lrcFile').value = '';
    importLyricsFiles(files);
  });
  $('trVersions').addEventListener('change', () => {
    if ($('trVersions').value) useSlot($('trVersions').value);
  });
  $('trLock').addEventListener('click', toggleLock);
  $('trRedo').addEventListener('click', () => {
    if (lockedSlot(S.song) === currentSlot() && !confirm('This is your locked final translation. Translate again and replace it?')) return;
    if (!settings.get('showTr')) settings.set('showTr', true);
    runTranslate(true);
  });
  $('trRemove').addEventListener('click', removeVersion);
  $('updateBtn').addEventListener('click', updateApp);
  $('cloudConnect').addEventListener('click', () => {
    cloud.connect().then(ok => ok && toast('Google Drive connected'));
  });
  $('cloudNow').addEventListener('click', () => {
    cloud.sync(true).then(ok => ok && toast('Synced'));
  });
  $('cloudOff').addEventListener('click', () => {
    if (confirm('Disconnect Google Drive on this device? Your songs stay here and in Drive.')) cloud.disconnect();
  });
  cloud.init({
    onStatus: renderCloud,
    onApplied: () => {
      renderSaved();
      updateSaveButton();
    }
  });
}

init();
