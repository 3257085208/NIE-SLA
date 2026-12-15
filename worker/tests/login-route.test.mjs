import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleRequest } from '../src/routes.js';

function memoryDb() {
  const meta = new Map();
  const rateLimits = [];
  const api = {
    meta,
    rateLimits,
    failMetaReads: false,
    prepare(sql) {
      return {
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() {
          if (/SELECT value FROM app_meta/i.test(sql)) {
            if (api.failMetaReads) throw new Error('simulated D1 outage');
            const value = meta.get(String(this.values[0]));
            return value === undefined ? null : { value };
          }
          if (/SELECT COUNT\(\*\) AS count, MIN\(ts\) AS oldest_ts/i.test(sql)) {
            const [key, cutoff] = this.values;
            const rows = rateLimits.filter(row => row.key === key && row.ts >= cutoff);
            return { count: rows.length, oldest_ts: rows.length ? Math.min(...rows.map(row => row.ts)) : null };
          }
          return null;
        },
        async run() {
          if (/INSERT INTO app_meta/i.test(sql)) meta.set(String(this.values[0]), String(this.values[1]));
          if (/DELETE FROM rate_limits WHERE key = \? AND ts < \?/i.test(sql)) {
            const [key, cutoff] = this.values;
            for (let index = rateLimits.length - 1; index >= 0; index--) {
              if (rateLimits[index].key === key && rateLimits[index].ts < cutoff) rateLimits.splice(index, 1);
            }
          } else if (/DELETE FROM rate_limits WHERE key = \?/i.test(sql)) {
            const [key] = this.values;
            for (let index = rateLimits.length - 1; index >= 0; index--) {
              if (rateLimits[index].key === key) rateLimits.splice(index, 1);
            }
          }
          if (/INSERT INTO rate_limits/i.test(sql)) {
            const [key, ts, countKey, cutoff, limit] = this.values;
            const count = rateLimits.filter(row => row.key === countKey && row.ts >= cutoff).length;
            if (count >= limit) return { meta: { changes: 0 } };
            rateLimits.push({ key, ts });
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
      };
    },
  };
  return api;
}

function loginRequest(ip) {
  return new Request('https://status.example/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ username: 'owner', password: 'wrong' }),
  });
}

{
  const env = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(handleRequest(loginRequest('192.0.2.10'), env), error => error?.status === 401);
  }
  const limited = await handleRequest(loginRequest('192.0.2.10'), env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
}

{
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  for (let attempt = 0; attempt < 8; attempt++) {
    await assert.rejects(handleRequest(loginRequest('192.0.2.11'), env), error => error?.status === 401);
    for (const row of db.rateLimits) if (row.key === 'login-ip-short:192.0.2.11') row.ts -= 61;
  }
  const limited = await handleRequest(loginRequest('192.0.2.11'), env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '300');
}

// ---------------------------------------------------------------------------
// Turnstile server-side enforcement on admin login and verification endpoints
// ---------------------------------------------------------------------------
function loginRequestWith(ip, body) {
  return new Request('https://status.example/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify(body),
  });
}

function seedTurnstile(db) {
  db.meta.set('turnstile_enabled', '1');
  db.meta.set('turnstile_site_key', 'site-key');
  db.meta.set('turnstile_secret_key', 'turnstile-secret');
}

{
  // Disabled Turnstile must not require a token or call siteverify.
  const env = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  const originalFetch = globalThis.fetch;
  let siteverifyCalls = 0;
  globalThis.fetch = async (url) => { siteverifyCalls += 1; throw new Error('unexpected fetch: ' + url); };
  try {
    const response = await handleRequest(loginRequestWith('192.0.2.40', { username: 'owner', password: 'correct horse battery staple' }), env);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.session_valid, true);
    assert.equal(siteverifyCalls, 0, 'disabled Turnstile must not call siteverify');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  // Enabled: missing token is rejected without calling siteverify; an invalid
  // token is checked server-side once and its replay never reaches upstream.
  const db = memoryDb();
  seedTurnstile(db);
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    calls.push({ url: String(url), body });
    if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json({ success: body.response === 'valid-login-token' });
    }
    throw new Error('unexpected fetch: ' + url);
  };
  try {
    await assert.rejects(
      handleRequest(loginRequestWith('192.0.2.41', { username: 'owner', password: 'correct horse battery staple' }), env),
      error => error?.status === 400 && /人机验证/.test(error.message),
    );
    assert.equal(calls.length, 0, 'missing token must not call siteverify');

    await assert.rejects(
      handleRequest(loginRequestWith('192.0.2.42', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'invalid-login-token' }), env),
      error => error?.status === 403,
    );
    assert.equal(calls.length, 1, 'invalid token must call siteverify exactly once');
    assert.deepEqual(calls[0], {
      url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      body: { secret: 'turnstile-secret', response: 'invalid-login-token', remoteip: '192.0.2.42' },
    });
    await assert.rejects(
      handleRequest(loginRequestWith('192.0.2.43', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'invalid-login-token' }), env),
      error => error?.status === 403,
    );
    assert.equal(calls.length, 1, 'a replayed invalid token must not call siteverify again');

    const valid = await handleRequest(loginRequestWith('192.0.2.44', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'valid-login-token' }), env);
    assert.equal(valid.status, 200);
    const validData = await valid.json();
    assert.equal(validData.session_valid, true);
    assert.equal(validData.provider, 'password');
    assert.equal(calls.length, 2, 'valid token must call siteverify exactly once');
    assert.deepEqual(calls[1].body, { secret: 'turnstile-secret', response: 'valid-login-token', remoteip: '192.0.2.44' });

    await assert.rejects(
      handleRequest(loginRequestWith('192.0.2.45', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'valid-login-token' }), env),
      error => error?.status === 403,
    );
    assert.equal(calls.length, 2, 'a replayed valid token must be rejected without another siteverify call');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  // A token already spent through /api/turnstile/verify (the public experience
  // overlay) cannot be reused for admin login; the verify endpoint itself is
  // single-use and makes only one siteverify call per token.
  const db = memoryDb();
  seedTurnstile(db);
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    calls.push({ url: String(url), body });
    return Response.json({ success: body.response === 'public-token' });
  };
  try {
    const verifyRequest = () => new Request('https://status.example/api/turnstile/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.50' },
      body: JSON.stringify({ token: 'public-token' }),
    });
    const first = await handleRequest(verifyRequest(), env);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).ok, true);
    assert.equal(calls.length, 1);
    const replay = await handleRequest(verifyRequest(), env);
    assert.equal(replay.status, 403);
    assert.equal((await replay.json()).ok, false);
    assert.equal(calls.length, 1, 'replayed /api/turnstile/verify token must not reach siteverify twice');

    await assert.rejects(
      handleRequest(loginRequestWith('192.0.2.51', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'public-token' }), env),
      error => error?.status === 403,
    );
    assert.equal(calls.length, 1, 'a token spent by the public verify endpoint must not be accepted for admin login');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  // Unreadable or half-configured Turnstile must fail closed (503), not skip.
  const db = memoryDb();
  seedTurnstile(db);
  db.failMetaReads = true;
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  await assert.rejects(
    handleRequest(loginRequestWith('192.0.2.60', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'anything' }), env),
    error => error?.status === 503,
  );
  const half = memoryDb();
  half.meta.set('turnstile_enabled', '1');
  const halfEnv = { DB: half, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'correct horse battery staple' };
  await assert.rejects(
    handleRequest(loginRequestWith('192.0.2.61', { username: 'owner', password: 'correct horse battery staple', turnstile_token: 'anything' }), halfEnv),
    error => error?.status === 503,
  );
}

{
  // Admin login UI contract: load the official explicit widget, submit its token
  // for password login and pass it on the GitHub OAuth entry; remain inert when
  // the server reports Turnstile disabled.
  const adminHtml = await readFile(new URL('../../frontend/admin.html', import.meta.url), 'utf8');
  const adminJs = await readFile(new URL('../../frontend/js/admin.js', import.meta.url), 'utf8');
  const bootstrapJs = await readFile(new URL('../../frontend/js/theme-bootstrap.js', import.meta.url), 'utf8');
  assert.ok(adminHtml.includes('id="turnstileRow"'));
  assert.ok(adminHtml.includes('id="turnstileWidget"'));
  assert.ok(adminJs.includes('/api/turnstile/config'));
  assert.ok(adminJs.includes('challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'));
  assert.ok(adminJs.includes('turnstile.render(container'));
  assert.ok(adminJs.includes('payload.turnstile_token = turnstileToken'));
  assert.ok(adminJs.includes('form.action = `${API}/api/auth/github/start`'));
  assert.ok(adminJs.includes('tokenField.name = "turnstile_token"'));
  assert.ok(adminJs.includes('form.method = "POST"'));
  assert.ok(!adminJs.includes('?turnstile_token='), 'OAuth Turnstile tokens must stay out of URLs');
  assert.ok(adminJs.includes('turnstile.reset('));
  assert.ok(adminJs.includes('if (!githubTicket && !checkTurnstileToken()) return;'));
  assert.ok(bootstrapJs.includes('turnstile.render(widget'));
  assert.ok(bootstrapJs.includes('api.js?render=explicit'));
}

console.log('login route tests passed');
