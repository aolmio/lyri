const TOMBSTONE_TTL = 180 * 24 * 3600 * 1000;

export function emptyState() {
  return { v: 1, songs: {}, deleted: {}, settings: { at: 0, data: {} } };
}

function plain(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

export function stamp(song) {
  return Number(song && (song.updatedAt || song.savedAt)) || 0;
}

export function normalize(raw) {
  if (!plain(raw)) throw new Error('The cloud file is not valid, so nothing was changed');
  const out = emptyState();
  if (plain(raw.songs)) {
    for (const [id, song] of Object.entries(raw.songs)) {
      if (plain(song) && Array.isArray(song.lines)) out.songs[id] = { ...song, id };
    }
  }
  if (plain(raw.deleted)) {
    for (const [id, t] of Object.entries(raw.deleted)) {
      if (Number(t) > 0) out.deleted[id] = Number(t);
    }
  }
  if (plain(raw.settings) && plain(raw.settings.data)) {
    out.settings = { at: Number(raw.settings.at) || 0, data: raw.settings.data };
  }
  return out;
}

function sameLines(a, b) {
  if (a.lines.length !== b.lines.length) return false;
  for (let i = 0; i < a.lines.length; i++) {
    if ((a.lines[i] && a.lines[i].text) !== (b.lines[i] && b.lines[i].text)) return false;
  }
  return true;
}

export function lockList(song) {
  if (!song) return undefined;
  if (Array.isArray(song.trLocks)) return song.trLocks;
  if (song.trLock) return [song.trLock];
  if (song.trLock === '') return [];
  return undefined;
}

function pickSong(x, y) {
  const win = stamp(x) > stamp(y) ? x : y;
  const lose = win === x ? y : x;
  if (!sameLines(win, lose)) return win;
  const own = plain(win.tr) ? win.tr : {};
  const wl = lockList(win);
  const locks = wl !== undefined ? wl : lockList(lose);
  const tr = plain(lose.tr) ? { ...lose.tr } : {};
  if (plain(win.trDel)) for (const k of Object.keys(win.trDel)) if (!(locks || []).includes(k)) delete tr[k];
  Object.assign(tr, own);
  const sameTr = Object.keys(tr).length === Object.keys(own).length;
  if (sameTr && locks === wl) return win;
  const out = { ...win, tr };
  if (locks !== undefined) {
    out.trLocks = locks;
    delete out.trLock;
  }
  return out;
}

export function mergeStates(a, b, now = Date.now()) {
  const songs = {};
  for (const id of new Set([...Object.keys(a.songs), ...Object.keys(b.songs)])) {
    const x = a.songs[id];
    const y = b.songs[id];
    songs[id] = !x ? y : !y ? x : pickSong(x, y);
  }
  const deleted = {};
  for (const id of new Set([...Object.keys(a.deleted), ...Object.keys(b.deleted)])) {
    deleted[id] = Math.max(a.deleted[id] || 0, b.deleted[id] || 0);
  }
  for (const id of Object.keys(deleted)) {
    if (songs[id] && stamp(songs[id]) > deleted[id]) delete deleted[id];
    else delete songs[id];
  }
  for (const id of Object.keys(deleted)) {
    if (now - deleted[id] > TOMBSTONE_TTL) delete deleted[id];
  }
  const settings = a.settings.at > b.settings.at ? a.settings : b.settings;
  return { v: 1, songs, deleted, settings };
}

export function signature(state) {
  const songs = Object.keys(state.songs).sort().map(id => id + ':' + stamp(state.songs[id]) + ':' + Object.keys(state.songs[id].tr || {}).sort().join(',') + ':' + (lockList(state.songs[id]) || []).slice().sort().join('+'));
  const deleted = Object.keys(state.deleted).sort().map(id => id + ':' + state.deleted[id]);
  return songs.join('\n') + '\u0000' + deleted.join('\n') + '\u0000' + state.settings.at;
}
