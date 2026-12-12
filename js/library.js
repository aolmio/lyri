import { lockList } from './merge.js';
const KEY = 'lyricsStudio.library';
const DELETED_KEY = 'lyricsStudio.deleted';
const listeners = new Set();

function read() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function write(list, silent = false) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch (e) {
    return false;
  }
  if (!silent) listeners.forEach(fn => fn());
  return true;
}

function readDeleted() {
  try {
    const map = JSON.parse(localStorage.getItem(DELETED_KEY) || '{}');
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  } catch (e) {
    return {};
  }
}

function writeDeleted(map) {
  try {
    localStorage.setItem(DELETED_KEY, JSON.stringify(map));
    return true;
  } catch (e) {
    return false;
  }
}

function markDeleted(ids) {
  if (!ids.length) return;
  const map = readDeleted();
  const now = Date.now();
  ids.forEach(id => { map[id] = now; });
  writeDeleted(map);
}

function unmarkDeleted(ids) {
  const map = readDeleted();
  let hit = false;
  ids.forEach(id => {
    if (id in map) {
      delete map[id];
      hit = true;
    }
  });
  if (hit) writeDeleted(map);
}

export function songId(song) {
  const base = song.url || (song.title || '') + '|' + (song.artist || '') + '|' + song.lines.length;
  return (song.source || 'x') + '|' + base;
}

export function list() {
  return read().sort((a, b) => b.savedAt - a.savedAt);
}

export function has(id) {
  return read().some(s => s.id === id);
}

export function get(id) {
  return read().find(s => s.id === id) || null;
}

export function save(song) {
  const now = Date.now();
  const items = read().filter(s => s.id !== song.id);
  items.push({ ...song, savedAt: now, updatedAt: now });
  const ok = write(items);
  if (ok) unmarkDeleted([song.id]);
  return ok;
}

function sameText(a, b) {
  return a.length === b.length && a.every((l, i) => (l && l.text) === (b[i] && b[i].text));
}

export function saveMany(songs) {
  const map = new Map(read().map(s => [s.id, s]));
  const now = Date.now();
  songs.forEach((song, i) => {
    const old = map.get(song.id);
    const locks = ((old && lockList(old)) || []).filter(k => old.tr && old.tr[k]);
    const keep = old && locks.length && sameText(old.lines, song.lines);
    const extra = keep ? { tr: old.tr, trLocks: lockList(old), trDel: old.trDel || {}, trPart: old.trPart || {}, roman: old.roman || song.roman || null } : {};
    map.set(song.id, { ...song, ...extra, savedAt: now + i, updatedAt: now + i });
  });
  const ok = write([...map.values()]);
  if (ok) unmarkDeleted(songs.map(s => s.id));
  return ok;
}

export function update(id, patch) {
  const items = read();
  const i = items.findIndex(s => s.id === id);
  if (i < 0) return false;
  items[i] = { ...items[i], ...patch, updatedAt: Date.now() };
  const ok = write(items);
  if (ok && patch.id && patch.id !== id) {
    markDeleted([id]);
    unmarkDeleted([patch.id]);
  }
  return ok;
}

export function remove(id) {
  const items = read();
  const rest = items.filter(s => s.id !== id);
  if (rest.length === items.length) return true;
  const ok = write(rest);
  if (ok) markDeleted([id]);
  return ok;
}

export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function exportState() {
  const songs = {};
  read().forEach(s => { songs[s.id] = s; });
  return { songs, deleted: readDeleted() };
}

export function applyState(songs, deleted) {
  if (!write(Object.values(songs), true)) return false;
  writeDeleted(deleted);
  return true;
}
