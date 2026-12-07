const KEY = 'lyricsStudio.trcache';
const MAX = 60;

function read() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter(e => e && e.id && e.slot && Array.isArray(e.out)) : [];
  } catch (e) {
    return [];
  }
}

function write(list) {
  const items = list.slice(-MAX);
  if (!items.length) {
    try {
      localStorage.removeItem(KEY);
    } catch (e) {}
    return true;
  }
  while (items.length) {
    try {
      localStorage.setItem(KEY, JSON.stringify(items));
      return true;
    } catch (e) {
      items.shift();
    }
  }
  return false;
}

export function fingerprint(lines) {
  const text = lines.join('\n');
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + '.' + lines.length;
}

export function get(lines, slot) {
  const id = fingerprint(lines);
  const hit = read().find(e => e.id === id && e.slot === slot);
  return hit && hit.out.length === lines.length ? hit.out : null;
}

export function put(lines, slot, out) {
  if (!out || out.length !== lines.length) return false;
  const id = fingerprint(lines);
  const list = read().filter(e => !(e.id === id && e.slot === slot));
  list.push({ id, slot, out, at: Date.now() });
  return write(list);
}

export function all() {
  return read();
}

export function merge(entries) {
  if (!Array.isArray(entries)) return 0;
  const list = read();
  let added = 0;
  entries.forEach(e => {
    if (!e || !e.id || !e.slot || !Array.isArray(e.out)) return;
    if (list.some(x => x.id === e.id && x.slot === e.slot)) return;
    list.push({ id: String(e.id), slot: String(e.slot), out: e.out.map(String), at: Number(e.at) || Date.now() });
    added++;
  });
  if (added) write(list);
  return added;
}

export function remove(lines, slot) {
  const id = fingerprint(lines);
  const list = read();
  const rest = list.filter(e => !(e.id === id && e.slot === slot));
  if (rest.length !== list.length) write(rest);
}
