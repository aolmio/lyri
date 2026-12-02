import { GOOGLE_CLIENT_ID, AUTH_WORKER_URL } from './config.js';
import { settings } from './settings.js';
import * as library from './library.js';
import { emptyState, normalize, mergeStates, signature } from './merge.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FILE_NAME = 'lyrics-studio-data.json';
const PREF_KEY = 'lyricsStudio.cloud';
const STATE_KEY = 'lyricsStudio.authState';
const DEBOUNCE_MS = 3000;
const STALE_MS = 60000;
const POLL_MS = 300000;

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
let token = '';
let expiresAt = 0;
let running = null;
let rerun = false;
let timer = 0;
let applying = false;

export function configured() {
  return (
    GOOGLE_CLIENT_ID.endsWith('.apps.googleusercontent.com') &&
    !GOOGLE_CLIENT_ID.startsWith('YOUR_') &&
    /^https:\/\//.test(AUTH_WORKER_URL) &&
    !AUTH_WORKER_URL.includes('YOURNAME')
  );
}

function describe(kind, message) {
  if (message) return message;
  if (kind === 'unconfigured') return 'Cloud sync is not set up yet. Add your client ID and Worker address in js/config.js.';
  if (kind === 'off') return 'Not connected. Connect to keep your songs and options in sync across devices.';
  if (kind === 'syncing') return 'Syncing…';
  if (kind === 'reauth') return 'Google access was removed or expired. Press Reconnect to sign in again.';
  const when = pref.last ? new Date(pref.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return 'Synced' + (when ? ' at ' + when : '') + (pref.account ? ' · ' + pref.account : '');
}

function emit(kind, message) {
  handlers.onStatus({ state: kind, message: describe(kind, message), last: pref.last || 0, account: pref.account || '' });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function b64url(bytes) {
  let s = '';
  bytes.forEach(b => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

async function startAuth() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const redirect = redirectUri();
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ nonce, verifier, redirect }));
  } catch (e) {
    throw new Error('This browser blocks the storage needed to sign in');
  }
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirect,
    response_type: 'code',
    scope: SCOPE,
    state: nonce,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: b64url(new Uint8Array(digest)),
    code_challenge_method: 'S256'
  });
  location.assign(AUTH_URL + '?' + params.toString());
}

function consumeRedirect() {
  const params = new URLSearchParams(location.search);
  if (!params.has('state') || !(params.has('code') || params.has('error'))) return null;
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STATE_KEY) || '{}');
    localStorage.removeItem(STATE_KEY);
  } catch (e) {
    saved = {};
  }
  history.replaceState(null, '', location.pathname + location.hash);
  if (!saved.nonce || params.get('state') !== saved.nonce) return null;
  if (params.get('error')) return { error: params.get('error') };
  return { code: params.get('code'), verifier: saved.verifier, redirect: saved.redirect };
}

async function workerPost(path, payload) {
  let res;
  try {
    res = await fetch(AUTH_WORKER_URL.replace(/\/+$/, '') + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    throw new Error('Could not reach the sign-in service. Check your connection.');
  }
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (res.ok && data.access_token) return data;
  const code = data.error || 'failed';
  if (code === 'invalid_grant') throw new AuthError(code);
  throw new Error('Sign-in service error (' + code + ')');
}

function accept(data) {
  token = data.access_token;
  expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
}

async function ensureToken() {
  if (token && Date.now() < expiresAt - 60000) return;
  if (!pref.refresh) throw new AuthError('no_refresh');
  try {
    accept(await workerPost('/refresh', { refresh_token: pref.refresh }));
  } catch (e) {
    if (e instanceof AuthError) {
      delete pref.refresh;
      savePref();
    }
    throw e;
  }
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
      if (i < tries - 1) {
        await ensureToken();
        continue;
      }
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

export function sync() {
  if (!pref.on || !configured()) return Promise.resolve(false);
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    emit('syncing');
    try {
      await ensureToken();
      await pass();
      pref.last = Date.now();
      savePref();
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
  timer = setTimeout(() => sync(), ms);
}

export async function connect() {
  if (!configured()) {
    emit('unconfigured');
    return false;
  }
  try {
    await startAuth();
  } catch (e) {
    emit('error', e.message);
  }
  return false;
}

export function disconnect() {
  clearTimeout(timer);
  token = '';
  expiresAt = 0;
  pref.on = false;
  delete pref.refresh;
  delete pref.last;
  delete pref.account;
  savePref();
  emit('off');
}

async function finishSignIn(back) {
  emit('syncing', 'Finishing sign-in…');
  try {
    const data = await workerPost('/token', { code: back.code, code_verifier: back.verifier, redirect_uri: back.redirect });
    if (!data.refresh_token) throw new Error('Google did not return long-term access. Remove this app at myaccount.google.com/permissions and connect again.');
    accept(data);
    pref.refresh = data.refresh_token;
    pref.on = true;
    delete pref.account;
    savePref();
    await sync();
  } catch (e) {
    emit('error', e && e.message ? e.message : 'Sign-in failed');
  }
}

export function init(h) {
  handlers = { ...handlers, ...h };
  library.onChange(() => { if (!applying) schedule(); });
  settings.on(() => { if (!applying) schedule(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - (pref.last || 0) > STALE_MS) sync();
  });
  window.addEventListener('online', () => sync());
  setInterval(() => {
    if (document.visibilityState === 'visible') sync();
  }, POLL_MS);
  if (!configured()) {
    emit('unconfigured');
    return;
  }
  const back = consumeRedirect();
  if (back && back.error) {
    emit('reauth', back.error === 'access_denied' ? 'Sign-in was cancelled.' : 'Sign-in failed (' + back.error + ').');
    return;
  }
  if (back && back.code) {
    finishSignIn(back);
    return;
  }
  if (pref.on) sync();
  else emit('off');
}
