import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker/gdrive-auth.js';
const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', ALLOWED_ORIGINS: 'https://me.github.io, http://localhost:8765' };
let sent = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, o) => { sent = { url, body: new URLSearchParams(o.body) }; return new Response(JSON.stringify({ access_token: 'a', expires_in: 3599, refresh_token: 'r', scope: 'x', id_token: 'leak' }), { status: 200 }); };
const req = (path, body, origin = 'https://me.github.io', method = 'POST') => worker.fetch(new Request('https://w.dev' + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body) : undefined }), env);

test('worker proxies token exchange safely', async () => {
let r = await req('/token', { code: 'c', code_verifier: 'v', redirect_uri: 'https://me.github.io/lyri/' });
assert.equal(r.status, 200);
assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://me.github.io');
assert.deepEqual(Object.keys(await r.json()).sort(), ['access_token', 'expires_in', 'refresh_token']);
assert.equal(sent.body.get('client_secret'), 'sec');
assert.equal(sent.body.get('grant_type'), 'authorization_code');
assert.equal(sent.body.get('code_verifier'), 'v');

r = await req('/token', { code: 'c', code_verifier: 'v', redirect_uri: 'https://evil.com/' });
assert.equal(r.status, 400);
r = await req('/refresh', { refresh_token: 'r' });
assert.equal(sent.body.get('grant_type'), 'refresh_token');
assert.equal(r.status, 200);
r = await req('/refresh', { refresh_token: 'r' }, 'https://evil.com');
assert.equal(r.status, 403);
assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
r = await req('/nope', {});
assert.equal(r.status, 404);
r = await req('/refresh', {}, 'http://localhost:8765', 'OPTIONS');
assert.equal(r.status, 204);
r = await req('/refresh', null, 'https://me.github.io', 'GET');
assert.equal(r.status, 405);
globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'x' }), { status: 400 });
r = await req('/refresh', { refresh_token: 'bad' });
assert.equal(r.status, 400);
assert.deepEqual(await r.json(), { error: 'invalid_grant' });
globalThis.fetch = realFetch;
});
