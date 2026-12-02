import { GOOGLE_CLIENT_ID } from './config.js';
import { settings } from './settings.js';
import * as library from './library.js';
import { emptyState, normalize, mergeStates, signature } from './merge.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FILE_NAME = 'lyrics-studio-data.json';
const PREF_KEY = 'lyricsStudio.cloud';
const DEBOUNCE_MS = 3000;
const STALE_MS = 60000;
const POLL_MS = 300000;
const SILENT_LIMIT_MS = 12000;

class AuthError extends Error {}

function loadPref() {
  try {
    const v = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (e) {
    return {};
  }
}

const pref = loadPref();

function savePref() {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(pref));
  } catch (e) {
    return;
  }
}

let handlers = { onStatus() {}, onApplied() {} };
let state = 'off';
let token = '';
let expiresAt = 0;
let client = null;
let pending = null;
let gisPromise = null;
let running = null;
let rerun = false;
let timer = 0;
let applying = false;
let gesture = true;

export function configured() {
  return GOOGLE_CLIENT_ID.endsWith('.apps.googleusercontent.com') && !GOOGLE_CLIENT_ID.startsWith('YOUR_');
}

function describe(kind, message) {
  if (message) return message;
  if (kind === 'unconfigured') return 'Cloud sync is not set up yet. Add your Google client ID in js/config.js.';
  if (kind === 'off') return 'Not connected. Connect to keep your songs and options in sync across devices.';
  if (kind === 'syncing') return 'Syncing…';
  if (kind === 'reauth') return 'Sign-in expired. Press Reconnect to continue syncing.';
  const when = pref.last ? new Date(pref.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return 'Synced' + (when ? ' at ' + when : '') + (pref.account ? ' · ' + pref.account : '');
}

function emit(kind, message) {
  state = kind;
  handlers.onStatus({ state: kind, message: describe(kind, message), last: pref.last || 0, account: pref.account || '' });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function gisReady() {
  return !!(window.google && window.google.accounts && window.google.accounts.oauth2);
}

function loadGis() {
  if (gisReady()) return Promise.resolve();
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        gisPromise = null;
        s.remove();
        reject(new Error('Could not reach Google. Check your connection.'));
      };
      document.head.append(s);
    });
  }
  return gisPromise;
}

function ensureClient() {
  if (client) return client;
  client = window.google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: SCOPE,
    callback: res => {
      const p = pending;
      pending = null;
      if (!p) return;
      if (res.error || !res.access_token) {
        p.reject(new AuthError(res.error || 'denied'));
        return;
      }
      token = res.access_token;
      expiresAt = Date.now() + (Number(res.expires_in) || 3600) * 1000;
      p.resolve();
    },
    error_callback: err => {
      const p = pending;
      pending = null;
      if (p) p.reject(new AuthError((err && err.type) || 'popup_closed'));
    }
  });
  return client;
}

function requestToken(prompt, limit) {
  return new Promise((resolve, reject) => {
    if (pending) pending.reject(new AuthError('superseded'));
    let timeout = 0;
    pending = {
      resolve: () => { clearTimeout(timeout); resolve(); },
      reject: e => { clearTimeout(timeout); reject(e); }
    };
    if (limit) {
      timeout = setTimeout(() => {
        pending = null;
        reject(new AuthError('timeout'));
      }, limit);
    }
    ensureClient().requestAccessToken({ prompt });
  });
}

function ensureToken(interactive) {
  if (token && Date.now() < expiresAt - 60000) return Promise.resolve();
  const go = () => requestToken(interactive ? '' : 'none', interactive ? 0 : SILENT_LIMIT_MS);
  return gisReady() ? go() : loadGis().then(go);
}

async function errorText(res) {
  try {
    const body = await res.json();
    if (body && body.error && body.error.message) return body.error.message;
  } catch (e) {
    return 'Google Drive error ' + res.status;
  }
  return 'Google Drive error ' + res.status;
}

async function call(url, opts = {}, tries = 3) {
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
    } catch (e) {
      if (i >= tries - 1) throw new Error('No connection to Google Drive');
      await wait(800 * 2 ** i);
      continue;
    }
    if (res.ok) return res;
    if (res.status === 401) {
      token = '';
      expiresAt = 0;
      throw new AuthError('expired');
    }
    if ((res.status === 429 || res.status >= 500) && i < tries - 1) {
      await wait(800 * 2 ** i);
      continue;
    }
    throw new Error(await errorText(res));
  }
}

async function listFiles() {
  const q = encodeURIComponent("name='" + FILE_NAME + "' and trashed=false");
  const res = await call(API + '/files?spaces=appDataFolder&orderBy=createdTime&pageSize=10&fields=files(id,version)&q=' + q);
  const body = await res.json();
  return Array.isArray(body.files) ? body.files : [];
}

async function download(id) {
  const res = await call(API + '/files/' + id + '?alt=media');
  const text = await res.text();
  return text.trim() ? JSON.parse(text) : {};
}

async function readVersion(id) {
  const res = await call(API + '/files/' + id + '?fields=version');
  const body = await res.json();
  return body.version;
}

async function upload(id, payload) {
  await call(UPLOAD + '/files/' + id + '?uploadType=media&fields=version', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

async function create(payload) {
  const boundary = 'lyri' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const meta = JSON.stringify({ name: FILE_NAME, parents: ['appDataFolder'], mimeType: 'application/json' });
  const body =
    '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n' +
    '--' + boundary + '\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(payload) + '\r\n' +
    '--' + boundary + '--';
  await call(UPLOAD + '/files?uploadType=multipart&fields=id', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body
  });
}

async function fetchAccount() {
  try {
    const res = await call(API + '/about?fields=user(emailAddress)', {}, 1);
    const body = await res.json();
    if (body.user && body.user.emailAddress) {
      pref.account = body.user.emailAddress;
      savePref();
    }
  } catch (e) {
    return;
  }
}

function localState() {
  const lib = library.exportState();
  return { v: 1, songs: lib.songs, deleted: lib.deleted, settings: settings.exportSync() };
}

function apply(merged) {
  applying = true;
  try {
    if (!library.applyState(merged.songs, merged.deleted)) {
      throw new Error('Not enough browser storage to keep the synced songs');
    }
    settings.applyRemote(merged.settings);
  } finally {
    applying = false;
  }
  handlers.onApplied();
}

async function pass() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const files = await listFiles();
    let remote = emptyState();
    let target = null;
    const extras = [];
    for (const file of files) {
      remote = mergeStates(remote, normalize(await download(file.id)));
      if (!target) target = file;
      else extras.push(file);
    }
    const local = localState();
    const merged = mergeStates(local, remote);
    const sig = signature(merged);
    if (sig !== signature(local)) apply(merged);
    if (sig !== signature(remote) || extras.length) {
      if (target) {
        if ((await readVersion(target.id)) !== target.version) continue;
        await upload(target.id, merged);
      } else {
        await create(merged);
      }
      for (const file of extras) {
        await call(API + '/files/' + file.id, { method: 'DELETE' }, 1).catch(() => {});
      }
    }
    return;
  }
  throw new Error('Another device is syncing right now. Try again in a moment.');
}

export function sync(interactive = false) {
  if (!pref.on || !configured()) return Promise.resolve(false);
  if (running) {
    if (!interactive) {
      rerun = true;
      return running;
    }
    const prior = running;
    return ensureToken(true).then(() => prior.then(() => sync(false)), () => false);
  }
  running = (async () => {
    emit('syncing');
    try {
      await ensureToken(interactive);
      await pass();
      pref.last = Date.now();
      savePref();
      gesture = true;
      if (!pref.account) await fetchAccount();
      emit('idle');
      return true;
    } catch (e) {
      if (e instanceof AuthError) emit('reauth');
      else emit('error', e && e.message ? e.message : 'Sync failed');
      return false;
    } finally {
      running = null;
      if (rerun) {
        rerun = false;
        schedule(500);
      }
    }
  })();
  return running;
}

function schedule(ms = DEBOUNCE_MS) {
  if (!pref.on || !configured()) return;
  clearTimeout(timer);
  timer = setTimeout(() => sync(false), ms);
}

export function connect() {
  if (!configured()) {
    emit('unconfigured');
    return Promise.resolve(false);
  }
  pref.on = true;
  savePref();
  return sync(true);
}

export function disconnect() {
  clearTimeout(timer);
  token = '';
  expiresAt = 0;
  pref.on = false;
  delete pref.last;
  delete pref.account;
  savePref();
  emit('off');
}

export function init(h) {
  handlers = { ...handlers, ...h };
  library.onChange(() => { if (!applying) schedule(); });
  settings.on(() => { if (!applying) schedule(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - (pref.last || 0) > STALE_MS) sync(false);
  });
  window.addEventListener('online', () => sync(false));
  document.addEventListener('pointerdown', () => {
    if (state === 'reauth' && gesture && !running) {
      gesture = false;
      sync(false);
    }
  }, true);
  setInterval(() => {
    if (document.visibilityState === 'visible') sync(false);
  }, POLL_MS);
  if (!configured()) {
    emit('unconfigured');
    return;
  }
  loadGis().catch(() => {});
  if (pref.on) sync(false);
  else emit('off');
}
