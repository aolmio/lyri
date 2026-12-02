import { GOOGLE_CLIENT_ID } from './config.js';
import { settings } from './settings.js';
import * as library from './library.js';
import { emptyState, normalize, mergeStates, signature } from './merge.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FILE_NAME = 'lyrics-studio-data.json';
const PREF_KEY = 'lyricsStudio.cloud';
const STATE_KEY = 'lyricsStudio.authState';
const TRY_KEY = 'lyricsStudio.authTry';
const RETRY_GAP_MS = 120000;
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

function standalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
}

function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

function redirectAuth(prompt) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: SCOPE,
    state: nonce,
    include_granted_scopes: 'true'
  });
  if (prompt) params.set('prompt', prompt);
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ nonce, prompt }));
    localStorage.setItem(TRY_KEY, String(Date.now()));
  } catch (e) {
    return Promise.reject(new AuthError('storage_blocked'));
  }
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
  return new Promise(() => {});
}

function consumeRedirect() {
  if (!/[#&](access_token|error)=/.test(location.hash)) return null;
  const params = new URLSearchParams(location.hash.slice(1));
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STATE_KEY) || '{}');
    localStorage.removeItem(STATE_KEY);
  } catch (e) {
    saved = {};
  }
  history.replaceState(null, '', location.pathname + location.search);
  if (!saved.nonce || params.get('state') !== saved.nonce) return null;
  if (params.get('access_token')) {
    token = params.get('access_token');
    expiresAt = Date.now() + (Number(params.get('expires_in')) || 3600) * 1000;
    return { ok: true };
  }
  return { ok: false, error: params.get('error') || 'denied' };
}

function ensureToken(interactive, startup) {
  if (token && Date.now() < expiresAt - 60000) return Promise.resolve();
  if (standalone()) {
    if (interactive) return redirectAuth('');
    if (startup) return redirectAuth('none');
    return Promise.reject(new AuthError('needs_tap'));
  }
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

const QUIET = ['needs_tap', 'timeout', 'superseded', 'popup_closed', 'interaction_required', 'login_required', 'expired', 'consent_required'];

function reauthText(e) {
  if (!e || QUIET.includes(e.message)) return '';
  return 'Sign-in failed (' + e.message + '). Press Reconnect to try again.';
}

export function sync(interactive = false, startup = false) {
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
      await ensureToken(interactive, startup);
      await pass();
      pref.last = Date.now();
      savePref();
      gesture = true;
      if (!pref.account) await fetchAccount();
      emit('idle');
      return true;
    } catch (e) {
      if (e instanceof AuthError) emit('reauth', reauthText(e));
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
    if (state === 'reauth' && gesture && !running && !standalone()) {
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
  const back = consumeRedirect();
  if (back && back.ok) {
    pref.on = true;
    savePref();
  }
  loadGis().catch(() => {});
  if (!pref.on) {
    emit('off');
    return;
  }
  if (back && !back.ok) {
    emit('reauth', reauthText(new AuthError(back.error)));
    return;
  }
  let tried = 0;
  try {
    tried = Number(localStorage.getItem(TRY_KEY)) || 0;
  } catch (e) {
    tried = 0;
  }
  if (!token && standalone() && Date.now() - tried < RETRY_GAP_MS) emit('reauth');
  else sync(false, true);
}
