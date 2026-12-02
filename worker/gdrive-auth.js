const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

function reply(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }
  });
}

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch (e) {
    return '';
  }
}

export default {
  async fetch(request, env) {
    const allowed = String(env.ALLOWED_ORIGINS || '')
      .split(',')
      .map(s => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    const origin = request.headers.get('Origin') || '';
    const permitted = allowed.includes(origin);
    const cors = permitted
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin'
        }
      : {};

    if (request.method === 'OPTIONS') return new Response(null, { status: permitted ? 204 : 403, headers: cors });
    if (!permitted) return reply({ error: 'origin_not_allowed' }, 403, cors);
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405, cors);
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return reply({ error: 'worker_not_configured' }, 500, cors);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return reply({ error: 'bad_request' }, 400, cors);
    }
    if (!body || typeof body !== 'object') return reply({ error: 'bad_request' }, 400, cors);

    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    const form = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET
    });

    if (path === '/token') {
      const ok =
        typeof body.code === 'string' &&
        typeof body.code_verifier === 'string' &&
        typeof body.redirect_uri === 'string' &&
        allowed.includes(originOf(body.redirect_uri));
      if (!ok) return reply({ error: 'bad_request' }, 400, cors);
      form.set('grant_type', 'authorization_code');
      form.set('code', body.code);
      form.set('code_verifier', body.code_verifier);
      form.set('redirect_uri', body.redirect_uri);
    } else if (path === '/refresh') {
      if (typeof body.refresh_token !== 'string' || !body.refresh_token) return reply({ error: 'bad_request' }, 400, cors);
      form.set('grant_type', 'refresh_token');
      form.set('refresh_token', body.refresh_token);
    } else {
      return reply({ error: 'not_found' }, 404, cors);
    }

    let res;
    try {
      res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form
      });
    } catch (e) {
      return reply({ error: 'upstream_unreachable' }, 502, cors);
    }
    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      return reply({ error: 'upstream_invalid' }, 502, cors);
    }
    const out = {};
    for (const key of ['access_token', 'expires_in', 'refresh_token', 'error']) {
      if (data[key] !== undefined) out[key] = data[key];
    }
    return reply(out, res.ok ? 200 : res.status === 400 || res.status === 401 ? 400 : 502, cors);
  }
};
