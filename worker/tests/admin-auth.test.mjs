import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { adminAuthConfig, completeGitHubOAuth, createAdminCredentialRecord, finishGitHubOAuth, getAdminAccount, passwordLogin, startGitHubOAuth, updateAdminAccount } from '../src/admin-auth.js';
import { checkTOTP, createAdminSession, disableTOTP, migrateTOTPEncryption, setupTOTP, validateAdminSession, verifyActiveTOTP, verifyActiveTOTPDetailed, verifyTOTP } from '../src/totp.js';
import {
  PASSWORD_ITERATIONS_FREE,
  PASSWORD_ITERATIONS_PAID,
  createCredentialRecord,
  pepperId,
  resolvePasswordIterations,
  verifyCredentialPassword,
} from '../src/credential-policy.js';

const ENV_PASSWORD = 'Correct-Horse1!Battery';
const TEST_PEPPER = 'test-admin-pepper-0123456789abcdef0123456789';
const ROTATED_PEPPER = 'rotated-admin-pepper-9876543210fedcba9876543210';
const WRONG_PEPPER = 'wrong-admin-pepper-1111111111111111111111111111';

function memoryDb() {
  const meta = new Map();
  const rateLimits = [];
  return {
    meta,
    rateLimits,
    prepare(sql) {
      return {
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() {
          if (/SELECT value FROM app_meta/i.test(sql)) {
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
          if (/UPDATE app_meta SET value = \?, updated_at = \? WHERE key = \? AND value = \?/i.test(sql)) {
            const [value, _updatedAt, key, expected] = this.values;
            if (meta.get(String(key)) !== String(expected)) return { success: true, meta: { changes: 0 } };
            meta.set(String(key), String(value));
            return { success: true, meta: { changes: 1 } };
          }
          if (/INSERT INTO app_meta/i.test(sql)) {
            const key = String(this.values[0]);
            if (/ON CONFLICT\(key\) DO NOTHING/i.test(sql) && meta.has(key)) return { success: true, meta: { changes: 0 } };
            meta.set(key, String(this.values[1]));
            return { success: true, meta: { changes: 1 } };
          }
          if (/DELETE FROM app_meta/i.test(sql)) meta.delete(String(this.values[0]));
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
            if (count >= limit) return { success: true, meta: { changes: 0 } };
            rateLimits.push({ key, ts });
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
      };
    },
  };
}

function jsonRequest(url, body) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function base32Decode(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of String(value).toUpperCase().replace(/=+$/, '')) {
    const index = alphabet.indexOf(ch);
    if (index < 0) throw new Error('invalid base32');
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return new Uint8Array(bytes);
}

async function totpCodeFor(secret, at = Date.now()) {
  const counter = Math.floor(at / 1000 / 30);
  const message = new Uint8Array(8);
  new DataView(message.buffer).setUint32(4, counter);
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 1_000_000).padStart(6, '0');
}

async function withClock(ms, task) {
  const original = Date.now;
  Date.now = () => ms;
  try {
    return await task();
  } finally {
    Date.now = original;
  }
}

async function wrongCodeFor(secret, at) {
  const valid = new Set(await Promise.all([-1, 0, 1].map((offset) => totpCodeFor(secret, at + offset * 30_000))));
  for (const code of ['000000', '111111', '222222', '333333', '444444']) {
    if (!valid.has(code)) return code;
  }
  throw new Error('unable to choose a wrong TOTP code');
}

async function encryptLegacySecret(secret, material) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  const key = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(secret),
  ));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv);
  combined.set(encrypted, iv.length);
  let binary = '';
  for (const byte of combined) binary += String.fromCharCode(byte);
  return `enc:v1:${btoa(binary)}`;
}

{
  const env = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD, ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  assert.deepEqual(await checkTOTP(env), { ok: true, totp_enabled: false });
  assert.deepEqual(await adminAuthConfig(env), { ok: true, password_enabled: true, github_enabled: false });
  const login = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: ENV_PASSWORD,
  }), env);
  assert.equal(login.session_valid, true);
  assert.equal(login.provider, 'password');
  assert.equal((await validateAdminSession(env, login.session_id)).valid, true);
  env.DB.meta.set('totp_secret', 'JBSWY3DPEHPK3PXP');
  const noCode = await disableTOTP(jsonRequest('https://status.example/api/totp/disable', {}), env);
  assert.equal(noCode.status, 400, 'disabling TOTP without a code must be rejected');
  assert.equal(env.DB.meta.get('totp_secret'), 'JBSWY3DPEHPK3PXP', 'the secret must survive a rejected disable');
  const disabled = await disableTOTP(jsonRequest('https://status.example/api/totp/disable', { code: await totpCodeFor('JBSWY3DPEHPK3PXP') }), env);
  assert.equal(disabled.status, 200);
  assert.equal(env.DB.meta.has('totp_secret'), false, 'a verified disable must remove the secret');
  assert.equal((await validateAdminSession(env, login.session_id)).valid, true);
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: 'wrong' }), env),
    /账号或密码错误/,
  );
}

{
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD };
  for (let attempt = 0; attempt < 10; attempt++) {
    const username = attempt % 2 ? 'OWNER' : 'owner';
    await assert.rejects(
      passwordLogin(jsonRequest('https://status.example/api/auth/login', { username, password: 'wrong' }), env),
      error => error?.status === 401,
    );
  }
  assert.equal(db.rateLimits.length, 10);
  assert.ok(db.rateLimits.every(row => /^login-account:[a-f0-9]{64}$/.test(row.key)));
  assert.ok(db.rateLimits.every(row => !row.key.includes('owner')));
  // The account window throttles brute force but must not lock the real owner
  // out: a correct password succeeds even with the failure window saturated,
  // and the successful login clears the stored failures.
  const recovered = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: ENV_PASSWORD,
  }), env);
  assert.equal(recovered.session_valid, true);
  assert.equal(db.rateLimits.length, 0, 'a successful login clears the failure window');
  // Wrong credentials keep hitting the account rate limit after re-saturation.
  for (let attempt = 0; attempt < 10; attempt++) {
    await assert.rejects(
      passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: 'wrong' }), env),
      error => error?.status === 401,
    );
  }
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: 'wrong' }), env),
    error => error?.status === 429 && Number(error?.headers?.['retry-after']) > 0,
  );
}

{
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD };
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: 'wrong' }), env),
    /账号或密码错误/,
  );
  assert.equal(db.rateLimits.length, 1);
  const login = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: ENV_PASSWORD,
  }), env);
  assert.equal(login.session_valid, true);
  assert.equal(db.rateLimits.length, 0, 'a completed password login must clear account failures');
}

{
  const env = { DB: memoryDb(), ADMIN_PASSWORD: ENV_PASSWORD };
  await assert.rejects(
    startGitHubOAuth(new Request('https://status.example/api/auth/github/start'), env),
    error => error?.status === 404,
  );
  assert.equal((await finishGitHubOAuth(new Request('https://status.example/api/auth/github/callback'), env)).status, 404);
  await assert.rejects(
    completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket: 'unused' }), env),
    error => error?.status === 404,
  );
}

{
  const env = {
    DB: memoryDb(),
    ADMIN_PASSWORD: 'Admin-fallback1!',
    TOTP_ENCRYPTION_KEY: 'stable-test-key-with-at-least-32-characters',
  };
  const response = await setupTOTP(env);
  assert.equal(response.status, 200);
  assert.match(env.DB.meta.get('totp_pending_secret'), /^enc:v1:/);
  assert.deepEqual(await checkTOTP(env), { ok: true, totp_enabled: false }, 'TOTP remains disabled until the first code is verified');
}

{
  const env = { DB: memoryDb(), ADMIN_PASSWORD: 'Admin-fallback1!' };
  await assert.rejects(
    setupTOTP(env),
    /TOTP_ENCRYPTION_KEY/,
    'new TOTP setup must require a dedicated long-term key',
  );
}

{
  const legacyPassword = 'Legacy-admin-password1!';
  const db = memoryDb();
  db.meta.set('totp_secret', await encryptLegacySecret('JBSWY3DPEHPK3PXP', legacyPassword));
  const rotatingEnv = {
    DB: db,
    ADMIN_PASSWORD: legacyPassword,
    TOTP_ENCRYPTION_KEY: 'new-totp-encryption-key-with-at-least-32-chars',
  };
  assert.deepEqual(await migrateTOTPEncryption(rotatingEnv), { total: 1, migrated: 1 });
  delete rotatingEnv.ADMIN_PASSWORD;
  assert.deepEqual(await migrateTOTPEncryption(rotatingEnv), { total: 1, migrated: 0 });
}

{
  const env = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD, ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  const oldLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: ENV_PASSWORD,
  }), env);
  const changed = await updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
    username: 'new.owner',
    current_username: 'owner',
    change_username: true,
    current_password: ENV_PASSWORD,
    new_password: 'A-much-stronger-replacement1',
    confirm_password: 'A-much-stronger-replacement1',
  }), env);
  assert.equal(changed.credentials_source, 'db');
  assert.equal(changed.username_changed, true);
  assert.equal(changed.logout_required, true);
  assert.equal(changed.session_valid, false);
  assert.equal(changed.message, '账号密码已更新，请重新登录');
  assert.equal((await getAdminAccount(env)).username, 'new.owner');
  assert.equal((await validateAdminSession(env, oldLogin.session_id)).valid, false, 'changing credentials must revoke older sessions');
  assert.equal(changed.session_id, undefined, 'changing credentials must not issue a replacement session');
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'owner',
      password: ENV_PASSWORD,
    }), env),
    /账号或密码错误/,
  );
  const newLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'new.owner',
    password: 'A-much-stronger-replacement1',
  }), env);
  assert.equal(newLogin.session_valid, true);
  const stored = JSON.parse(env.DB.meta.get('admin_credentials_v1'));
  assert.equal(stored.version, 2);
  assert.equal(stored.algorithm, 'pbkdf2-sha256');
  assert.equal(stored.prehash, 'hmac-sha256');
  assert.equal(stored.pepper_id, await pepperId(TEST_PEPPER));
  assert.equal(stored.iterations, 50_000, 'the free profile must keep PBKDF2 cost inside the free Worker CPU budget');
  assert.ok(stored.password_hash && !JSON.stringify(stored).includes('A-much-stronger-replacement1'));
  assert.equal(JSON.stringify(stored).includes(TEST_PEPPER), false, 'the record must store only a non-secret pepper id');
  await assert.rejects(
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      username: 'new.owner',
      current_password: 'wrong password',
      new_password: 'Another-sufficiently-long1!',
      confirm_password: 'Another-sufficiently-long1!',
    }), env),
    /当前密码错误/,
  );

  env.DB.meta.set('totp_secret', 'JBSWY3DPEHPK3PXP');
  await assert.rejects(
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      username: 'new.owner',
      current_password: 'A-much-stronger-replacement1',
      new_password: 'Another-sufficiently-long1!',
      confirm_password: 'Another-sufficiently-long1!',
    }), env),
    /需要有效的 TOTP 验证码/,
  );
}

{
  const env = { DB: memoryDb(), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Admin-current1!', ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  const passwordOnly = await updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
    username: 'admin',
    current_username: 'admin',
    change_username: false,
    current_password: 'Admin-current1!',
    new_password: 'Admin-replacement2!',
    confirm_password: 'Admin-replacement2!',
  }), env);
  assert.equal(passwordOnly.username, 'admin');
  assert.equal(passwordOnly.username_changed, false);
  assert.equal((await getAdminAccount(env)).username, 'admin');
  assert.equal((await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'admin',
    password: 'Admin-replacement2!',
  }), env)).session_valid, true);

  await assert.rejects(
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      username: 'admin',
      current_username: 'admin',
      change_username: true,
      current_password: 'Admin-replacement2!',
      new_password: 'Another-replacement3!',
      confirm_password: 'Another-replacement3!',
    }), env),
    /新管理员账号与当前账号相同/,
  );
  await assert.rejects(
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      username: 'new.admin',
      current_username: 'stale.admin',
      change_username: true,
      current_password: 'Admin-replacement2!',
      new_password: 'Another-replacement3!',
      confirm_password: 'Another-replacement3!',
    }), env),
    /管理员账号已发生变化/,
  );
}

{
  const pepperEnv = { ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  const accepted = await createAdminCredentialRecord('owner', 'Abcdef1234!x', { env: pepperEnv });
  assert.equal(accepted.username, 'owner');
  assert.equal(accepted.version, 2);
  for (const password of ['Abcd1!xy', 'abcdef1!x', 'ABCDEF1!X', 'Abcdefg!x', 'Abcdef12x']) {
    await assert.rejects(
      createAdminCredentialRecord('owner', password, { env: pepperEnv }),
      /密码至少 12 位，且必须包含大写字母、小写字母、数字和特殊符号/,
    );
  }
  await assert.rejects(
    createAdminCredentialRecord('owner', 'Abcdef1234!x'),
    error => error?.status === 503 && /ADMIN_PASSWORD_PEPPER/.test(error.message),
    'creating a new DB credential without a configured pepper must fail closed',
  );
  await assert.rejects(
    createAdminCredentialRecord('owner', 'Abcdef1234!x', { env: { ADMIN_PASSWORD_PEPPER: 'too-short-pepper' } }),
    error => error?.status === 503 && /ADMIN_PASSWORD_PEPPER/.test(error.message),
    'a short pepper must not be accepted for new credentials',
  );
  await assert.rejects(
    createAdminCredentialRecord('owner', 'Abcdef1234!x', {
      env: {
        ADMIN_USERNAME: 'owner',
        ADMIN_PASSWORD: 'Abcdef1234!Valid-Password-Long-Enough',
        ADMIN_PASSWORD_PEPPER: 'Abcdef1234!Valid-Password-Long-Enough',
      },
    }),
    error => error?.status === 503 && /不能与 ADMIN_PASSWORD 相同/.test(error.message),
    'the pepper must be independent from the administrator password',
  );
}

{
  // Environment passwords are active credentials: weak/short values fail
  // closed with an actionable configuration error instead of authenticating.
  const weakEnv = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'W3ak!short' };
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'owner',
      password: 'W3ak!short',
    }), weakEnv),
    error => error?.status === 503
      && /ADMIN_PASSWORD/.test(error.message)
      && /密码策略/.test(error.message)
      && /12 位/.test(error.message)
      && !error.message.includes('W3ak!short'),
  );
  await assert.rejects(adminAuthConfig(weakEnv), error => error?.status === 503 && /ADMIN_PASSWORD/.test(error.message));
  await assert.rejects(getAdminAccount(weakEnv), error => error?.status === 503 && /ADMIN_PASSWORD/.test(error.message));
  await assert.rejects(
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      username: 'owner',
      current_password: 'W3ak!short',
      new_password: 'Abcdef1234!x',
      confirm_password: 'Abcdef1234!x',
    }), weakEnv),
    error => error?.status === 503 && /ADMIN_PASSWORD/.test(error.message),
  );

  // Legacy ADMIN_TOKEN is treated as a password fallback and follows the same policy.
  const weakTokenEnv = { DB: memoryDb(), ADMIN_TOKEN: 'legacy-password' };
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'admin',
      password: 'legacy-password',
    }), weakTokenEnv),
    error => error?.status === 503 && /ADMIN_TOKEN/.test(error.message) && /密码策略/.test(error.message),
  );
  const tokenEnv = { DB: memoryDb(), ADMIN_TOKEN: 'Legacy-Token1!Password' };
  const tokenLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'admin',
    password: 'Legacy-Token1!Password',
  }), tokenEnv);
  assert.equal(tokenLogin.session_valid, true, 'a compliant legacy ADMIN_TOKEN remains usable as a password');

  // A password equal to the account name fails the shared username rule for env credentials too.
  const sameEnv = { DB: memoryDb(), ADMIN_USERNAME: 'Admin.Pass12', ADMIN_PASSWORD: 'Admin.Pass12' };
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'Admin.Pass12',
      password: 'Admin.Pass12',
    }), sameEnv),
    error => error?.status === 503 && /不能与账号相同/.test(error.message),
  );

  // ADMIN_PASSWORD takes precedence over a stale legacy ADMIN_TOKEN.
  const precedenceEnv = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD, ADMIN_TOKEN: 'legacy-password' };
  const precedenceLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: ENV_PASSWORD,
  }), precedenceEnv);
  assert.equal(precedenceLogin.session_valid, true);
}

{
  // Unset ADMIN_USERNAME keeps the legacy constant "admin"; an invalid
  // configured username fails closed with a configuration error.
  const defaultEnv = { DB: memoryDb(), ADMIN_PASSWORD: ENV_PASSWORD };
  const defaultLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'admin',
    password: ENV_PASSWORD,
  }), defaultEnv);
  assert.equal(defaultLogin.session_valid, true);
  assert.equal(defaultLogin.subject, 'admin');
  assert.equal((await getAdminAccount(defaultEnv)).username, 'admin');

  const invalidNameEnv = { DB: memoryDb(), ADMIN_USERNAME: 'x!', ADMIN_PASSWORD: ENV_PASSWORD };
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'x!',
      password: ENV_PASSWORD,
    }), invalidNameEnv),
    error => error?.status === 503 && /ADMIN_USERNAME/.test(error.message),
  );
  await assert.rejects(adminAuthConfig(invalidNameEnv), error => error?.status === 503 && /ADMIN_USERNAME/.test(error.message));

  // Username matching stays exact/case-sensitive with constant-time comparison.
  const caseEnv = { DB: memoryDb(), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: ENV_PASSWORD };
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'ADMIN',
      password: ENV_PASSWORD,
    }), caseEnv),
    error => error?.status === 401,
  );
}

{
  const env = {
    DB: memoryDb(),
    ADMIN_PASSWORD: ENV_PASSWORD,
    GITHUB_OAUTH_CLIENT_ID: 'client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
    GITHUB_OAUTH_ALLOWED_USERS: 'AllowedUser, second-user',
    PUBLIC_SITE_ORIGIN: 'https://status.example',
  };
  env.DB.meta.set('admin_path', '/console-7f3a');
  assert.equal((await adminAuthConfig(env)).github_enabled, true);
  const start = await startGitHubOAuth(new Request('https://status.example/api/auth/github/start'), env);
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get('location'));
  assert.equal(authorize.origin, 'https://github.com');
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://status.example/api/auth/github/callback');
  const state = authorize.searchParams.get('state');
  const cookie = start.headers.get('set-cookie').split(';')[0];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/login/oauth/access_token')) return Response.json({ access_token: 'github-access-token' });
    if (String(url) === 'https://api.github.com/user') return Response.json({ id: 123, login: 'AllowedUser' });
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const callback = await finishGitHubOAuth(new Request(
      `https://status.example/api/auth/github/callback?code=code&state=${encodeURIComponent(state)}`,
      { headers: { cookie } },
    ), env);
    assert.equal(callback.status, 302);
    const redirectUrl = callback.headers.get('location');
    assert.match(redirectUrl, /^https:\/\/status\.example\/console-7f3a#github_ticket=/);
    const ticket = new URLSearchParams(redirectUrl.split('#')[1]).get('github_ticket');
    const completed = await completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket }), env);
    assert.equal(completed.provider, 'github');
    assert.equal(completed.subject, 'AllowedUser');
    assert.equal((await validateAdminSession(env, completed.session_id)).valid, true);
    await assert.rejects(
      completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket }), env),
      /无效|过期|使用/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  const env = {
    DB: memoryDb(),
    ADMIN_PASSWORD: ENV_PASSWORD,
    GITHUB_OAUTH_CLIENT_ID: 'client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
    GITHUB_OAUTH_ALLOWED_USERS: 'owner',
    PUBLIC_SITE_ORIGIN: 'https://status.example',
  };
  const start = await startGitHubOAuth(new Request('https://api.example/api/auth/github/start'), env);
  const authorize = new URL(start.headers.get('location'));
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://api.example/api/auth/github/callback');
}

{
  // The default free profile uses the keyed pre-hash at 50k PBKDF2; the paid
  // profile selects 600k and explicit valid overrides win. Malformed or
  // out-of-range overrides fall back to the selected profile.
  const pep = { ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  assert.equal(resolvePasswordIterations({}), PASSWORD_ITERATIONS_FREE);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'free' }), PASSWORD_ITERATIONS_FREE);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'paid' }), PASSWORD_ITERATIONS_PAID);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'hardened' }), PASSWORD_ITERATIONS_PAID);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'paid', ADMIN_PASSWORD_ITERATIONS: '200000' }), 200_000);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: '1' }), PASSWORD_ITERATIONS_FREE);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: '1000001' }), PASSWORD_ITERATIONS_FREE);
  assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'paid', ADMIN_PASSWORD_ITERATIONS: '1' }), PASSWORD_ITERATIONS_PAID);
  assert.throws(
    () => resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'unknown' }),
    error => error?.status === 503 && /ADMIN_PASSWORD_PROFILE/.test(error.message),
  );

  const custom = await createAdminCredentialRecord('owner', 'Abcdef1234!x', { iterations: 200_000, env: pep });
  assert.equal(custom.version, 2);
  assert.equal(custom.prehash, 'hmac-sha256');
  assert.equal(custom.iterations, 200_000);

  const env = { DB: memoryDb(), ADMIN_PASSWORD_ITERATIONS: '200000', ...pep };
  env.DB.meta.set('admin_credentials_v1', JSON.stringify(custom));
  const login = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), env);
  assert.equal(login.session_valid, true);
  assert.equal(JSON.parse(env.DB.meta.get('admin_credentials_v1')).iterations, 200_000);

  // A legacy v1 50k record upgrades to v2 with the configured target iterations
  // and the current pepper on the next successful login.
  const legacy = await createCredentialRecord('owner', 'Abcdef1234!x', { iterations: 50_000, requirePepper: false });
  assert.equal(legacy.version, 1);
  const upgradeEnv = { DB: memoryDb(), ADMIN_PASSWORD_ITERATIONS: '300000', ...pep };
  upgradeEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(legacy));
  const upgraded = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), upgradeEnv);
  assert.equal(upgraded.session_valid, true);
  const upgradedRecord = JSON.parse(upgradeEnv.DB.meta.get('admin_credentials_v1'));
  assert.equal(upgradedRecord.version, 2);
  assert.equal(upgradedRecord.prehash, 'hmac-sha256');
  assert.equal(upgradedRecord.iterations, 300_000);
  assert.equal(upgradedRecord.pepper_id, await pepperId(TEST_PEPPER));
  assert.equal(await verifyCredentialPassword('Abcdef1234!x', upgradedRecord, pep), true);
  const relogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), upgradeEnv);
  assert.equal(relogin.session_valid, true, 'upgraded hash must still verify');

  // Out-of-range or malformed overrides fall back to the free default.
  const fallback = await createAdminCredentialRecord('owner', 'Abcdef1234!x', { iterations: 1, env: pep });
  assert.equal(fallback.iterations, PASSWORD_ITERATIONS_FREE);
  assert.equal(fallback.version, 2);

  // The paid/hardened profile produces 600k records and upgrades a legacy
  // record to the paid target on login.
  const paid = await createAdminCredentialRecord('owner', 'Abcdef1234!x', {
    env: { ...pep, ADMIN_PASSWORD_PROFILE: 'hardened' },
  });
  assert.equal(paid.iterations, PASSWORD_ITERATIONS_PAID);
  assert.equal(paid.version, 2);
  const paidEnv = { DB: memoryDb(), ADMIN_PASSWORD_PROFILE: 'paid', ...pep };
  paidEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(legacy));
  const paidLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), paidEnv);
  assert.equal(paidLogin.session_valid, true);
  const paidRecord = JSON.parse(paidEnv.DB.meta.get('admin_credentials_v1'));
  assert.equal(paidRecord.version, 2);
  assert.equal(paidRecord.iterations, PASSWORD_ITERATIONS_PAID);
}

{
  // A legacy v1 record whose password predates the policy may still log in
  // (no mass lockout). Its hash is upgraded to v2 with pepper on successful
  // login; the weak password itself is only replaced by an explicit change.
  const weakLegacyPassword = 'legacy-password';
  const legacy = await createCredentialRecord('admin', weakLegacyPassword, { iterations: 50_000, requirePepper: false });
  assert.equal(legacy.version, 1);
  const env = { DB: memoryDb(), ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  env.DB.meta.set('admin_credentials_v1', JSON.stringify(legacy));
  const login = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'admin',
    password: weakLegacyPassword,
  }), env);
  assert.equal(login.session_valid, true);
  const upgraded = JSON.parse(env.DB.meta.get('admin_credentials_v1'));
  assert.equal(upgraded.version, 2);
  assert.equal(upgraded.prehash, 'hmac-sha256');
  assert.equal(upgraded.pepper_id, await pepperId(TEST_PEPPER));
  assert.equal(await verifyCredentialPassword(weakLegacyPassword, upgraded, { ADMIN_PASSWORD_PEPPER: TEST_PEPPER }), true);
  const relogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'admin',
    password: weakLegacyPassword,
  }), env);
  assert.equal(relogin.session_valid, true, 'the upgraded legacy credential must keep working');
  await assert.rejects(
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      current_password: weakLegacyPassword,
      username: 'admin',
      new_password: 'weak-password1',
      confirm_password: 'weak-password1',
    }), env),
    /密码至少 12 位/,
    'an explicit password change must still meet the new policy',
  );

  // Without any pepper the legacy v1 record still logs in unchanged; it is
  // upgraded to v2 on the first login after ADMIN_PASSWORD_PEPPER is configured.
  const noPepperEnv = { DB: memoryDb() };
  noPepperEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(legacy));
  const plainLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'admin',
    password: weakLegacyPassword,
  }), noPepperEnv);
  assert.equal(plainLogin.session_valid, true);
  assert.equal(JSON.parse(noPepperEnv.DB.meta.get('admin_credentials_v1')).version, 1);
}

{
  // Version 2 records require the matching pepper. Missing/wrong peppers are
  // actionable configuration errors (not wrong-password attempts), rotation
  // with PREVIOUS_ADMIN_PASSWORD_PEPPER works and upgrades to the new pepper.
  const record = await createAdminCredentialRecord('owner', 'Abcdef1234!x', {
    env: { ADMIN_PASSWORD_PEPPER: TEST_PEPPER },
  });

  const missingEnv = { DB: memoryDb(), ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD };
  missingEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(record));
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'owner',
      password: 'Abcdef1234!x',
    }), missingEnv),
    error => error?.status === 503 && /ADMIN_PASSWORD_PEPPER/.test(error.message),
    'a v2 record must fail closed instead of falling back to env credentials when its pepper is missing',
  );
  assert.equal(missingEnv.DB.rateLimits.length, 0, 'a pepper configuration error must not burn the password failure window');

  const wrongEnv = { DB: memoryDb(), ADMIN_PASSWORD_PEPPER: WRONG_PEPPER };
  wrongEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(record));
  await assert.rejects(
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'owner',
      password: 'Abcdef1234!x',
    }), wrongEnv),
    error => error?.status === 503 && /ADMIN_PASSWORD_PEPPER/.test(error.message),
  );

  const previousOnlyEnv = { DB: memoryDb(), PREVIOUS_ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  previousOnlyEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(record));
  const previousOnlyLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), previousOnlyEnv);
  assert.equal(previousOnlyLogin.session_valid, true, 'previous pepper alone must keep existing accounts accessible');

  const rotateEnv = {
    DB: memoryDb(),
    ADMIN_PASSWORD_PEPPER: ROTATED_PEPPER,
    PREVIOUS_ADMIN_PASSWORD_PEPPER: TEST_PEPPER,
  };
  rotateEnv.DB.meta.set('admin_credentials_v1', JSON.stringify(record));
  const rotatedLogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), rotateEnv);
  assert.equal(rotatedLogin.session_valid, true);
  const rotatedRecord = JSON.parse(rotateEnv.DB.meta.get('admin_credentials_v1'));
  assert.equal(rotatedRecord.version, 2);
  assert.equal(rotatedRecord.pepper_id, await pepperId(ROTATED_PEPPER));
  assert.equal(await verifyCredentialPassword('Abcdef1234!x', rotatedRecord, { ADMIN_PASSWORD_PEPPER: ROTATED_PEPPER }), true);
  delete rotateEnv.PREVIOUS_ADMIN_PASSWORD_PEPPER;
  const relogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', {
    username: 'owner',
    password: 'Abcdef1234!x',
  }), rotateEnv);
  assert.equal(relogin.session_valid, true, 'the record must work with only the rotated current pepper');
}

{
  // An in-flight login must never write an old password back over a concurrent
  // credential change while performing the transparent KDF upgrade.
  const oldPassword = 'Abcdef1234!x';
  const newPassword = 'Zyxwvu9!y123';
  const legacy = await createCredentialRecord('owner', oldPassword, { iterations: 50_000, requirePepper: false });
  const env = { DB: memoryDb(), ADMIN_PASSWORD_ITERATIONS: '300000', ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  env.DB.meta.set('admin_credentials_v1', JSON.stringify(legacy));
  const [loginResult, updateResult] = await Promise.allSettled([
    passwordLogin(jsonRequest('https://status.example/api/auth/login', {
      username: 'owner',
      password: oldPassword,
    }), env),
    updateAdminAccount(jsonRequest('https://status.example/api/auth/account', {
      current_password: oldPassword,
      username: 'owner',
      new_password: newPassword,
      confirm_password: newPassword,
    }), env),
  ]);
  if (updateResult.status === 'fulfilled') {
    assert.equal(loginResult.status, 'rejected', 'a login that lost the credential race must not issue a session');
    await assert.rejects(
      passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: oldPassword }), env),
      /账号或密码错误/,
      'the old password must not be restored by the in-flight login upgrade',
    );
    const relogin = await passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: newPassword }), env);
    assert.equal(relogin.session_valid, true, 'the concurrently saved new password must remain valid');
  } else {
    assert.equal(updateResult.reason?.status, 409, 'a losing concurrent credential update must report a conflict');
    assert.equal(loginResult.status, 'fulfilled');
    assert.equal(loginResult.value.session_valid, true);
  }
}


// ---------------------------------------------------------------------------
// TOTP replay protection, setup/disable flows, account throttling, OAuth tickets
// ---------------------------------------------------------------------------
const FIXED_CLOCK = 1_800_000_000_000; // exact 30-second boundary

{
  // Enabling TOTP records the consumed time step; every entry point (enable,
  // password login, disable) shares the same replay guard. A brand-new secret
  // can still be enabled in the same time step after a legitimate disable.
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD, TOTP_ENCRYPTION_KEY: 'stable-test-key-with-at-least-32-characters' };
  await withClock(FIXED_CLOCK, async () => {
    const setup = await setupTOTP(env);
    assert.equal(setup.status, 200);
    const { secret } = await setup.json();
    const code0 = await totpCodeFor(secret, FIXED_CLOCK);
    const enabled = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code: code0 }), env);
    assert.equal(enabled.status, 200);
    const enabledBody = await enabled.json();
    assert.equal(enabledBody.ok, true);
    const setupSession = await validateAdminSession(env, enabledBody.session_id);
    assert.equal(setupSession.valid, true);
    assert.equal(setupSession.subject, 'owner', 'TOTP enable must bind the session to the real administrator username');
    assert.equal(setupSession.provider, 'totp-setup');
    assert.equal(db.meta.has('totp_pending_secret'), false);
    assert.match(String(db.meta.get('totp_secret')), /^enc:v1:/);

    // The same code cannot be replayed to enable again or to log in.
    const replayEnable = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code: code0 }), env);
    assert.equal(replayEnable.status, 401);
    assert.equal(await verifyActiveTOTP(env, code0), false, 'verifyActiveTOTP must reject a replayed code');
    await assert.rejects(
      passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: code0 }), env),
      error => error?.status === 401 && /TOTP 验证码无效/.test(error.message),
    );

    const code1 = await totpCodeFor(secret, FIXED_CLOCK + 30_000);
    await withClock(FIXED_CLOCK + 30_000, async () => {
      const loggedIn = await passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: code1 }), env);
      assert.equal(loggedIn.session_valid, true);
      assert.equal(loggedIn.provider, 'password');
      await assert.rejects(
        passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: code1 }), env),
        error => error?.status === 401 && /TOTP 验证码无效/.test(error.message),
      );

      // Disabling with a consumed code must not delete the secret.
      const replayDisable = await disableTOTP(jsonRequest('https://status.example/api/totp/disable', { code: code1 }), env);
      assert.equal(replayDisable.status, 401);
      assert.equal(db.meta.has('totp_secret'), true, 'a replayed disable attempt must preserve the TOTP secret');
    });
    const code2 = await totpCodeFor(secret, FIXED_CLOCK + 60_000);
    await withClock(FIXED_CLOCK + 60_000, async () => {
      const disabled = await disableTOTP(jsonRequest('https://status.example/api/totp/disable', { code: code2 }), env);
      assert.equal(disabled.status, 200);
      assert.equal(db.meta.has('totp_secret'), false);

      // Legitimate setup after disable: a new secret gets a fresh replay window.
      const setup2 = await setupTOTP(env);
      assert.equal(setup2.status, 200);
      const { secret: secret2 } = await setup2.json();
      assert.notEqual(secret2, secret);
      const codeSameStepNewSecret = await totpCodeFor(secret2, FIXED_CLOCK + 60_000);
      const enabled2 = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code: codeSameStepNewSecret }), env);
      assert.equal(enabled2.status, 200, 'a new secret must not be blocked by the previous secret replay step');

      const code3 = await totpCodeFor(secret2, FIXED_CLOCK + 90_000);
      const explicit = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code: code3 }), env, { subject: 'explicit-owner' });
      assert.equal(explicit.status, 200);
      assert.equal((await validateAdminSession(env, (await explicit.json()).session_id)).subject, 'explicit-owner');
    });
  });
}

{
  // Without an explicit session subject the DB administrator record wins over
  // the generic fallback; the environment username is used only when absent.
  const db = memoryDb();
  db.meta.set('admin_credentials_v1', JSON.stringify({ username: 'db-owner' }));
  const env = { DB: db, ADMIN_USERNAME: 'env-owner', TOTP_ENCRYPTION_KEY: 'stable-test-key-with-at-least-32-characters' };
  await withClock(FIXED_CLOCK, async () => {
    const setup = await setupTOTP(env);
    const { secret } = await setup.json();
    const code = await totpCodeFor(secret, FIXED_CLOCK);
    const verified = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code }), env);
    assert.equal(verified.status, 200);
    const session = await validateAdminSession(env, (await verified.json()).session_id);
    assert.equal(session.subject, 'db-owner');
  });
}

{
  // Correct password + wrong TOTP is throttled per account (10 / 15 min);
  // a successful second-factor login clears that counter.
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD };
  const secret = 'JBSWY3DPEHPK3PXP';
  db.meta.set('totp_secret', secret);
  await withClock(FIXED_CLOCK, async () => {
    const wrong = await wrongCodeFor(secret, FIXED_CLOCK);
    await assert.rejects(
      passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: wrong }), env),
      error => error?.status === 401 && /TOTP 验证码无效/.test(error.message),
    );
    assert.equal(db.rateLimits.filter((row) => /^login-totp:[a-f0-9]{64}$/.test(row.key)).length, 1);
    assert.equal(db.rateLimits.filter((row) => /^login-account:/.test(row.key)).length, 0, 'a TOTP failure must not consume the password failure window');
    const right = await totpCodeFor(secret, FIXED_CLOCK);
    const loggedIn = await passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: right }), env);
    assert.equal(loggedIn.session_valid, true);
    assert.equal(db.rateLimits.filter((row) => /^login-totp:/.test(row.key)).length, 0, 'a valid TOTP login clears the TOTP failure window');
  });

  const throttleDb = memoryDb();
  const throttleEnv = { DB: throttleDb, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD };
  throttleDb.meta.set('totp_secret', secret);
  const throttleAt = FIXED_CLOCK + 30_000;
  await withClock(throttleAt, async () => {
    const wrong = await wrongCodeFor(secret, throttleAt);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await assert.rejects(
        passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: wrong }), throttleEnv),
        error => error?.status === 401,
      );
    }
    assert.equal(throttleDb.rateLimits.filter((row) => /^login-totp:[a-f0-9]{64}$/.test(row.key)).length, 10);
    assert.equal(throttleDb.rateLimits.filter((row) => /^login-account:/.test(row.key)).length, 0);
    const right = await totpCodeFor(secret, throttleAt);
    await assert.rejects(
      passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: right }), throttleEnv),
      error => error?.status === 429 && Number(error?.headers?.['retry-after']) > 0,
    );
  });
  await withClock(throttleAt + 15 * 60 * 1000 + 1000, async () => {
    const right = await totpCodeFor(secret, Date.now());
    const recovered = await passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: ENV_PASSWORD, totp: right }), throttleEnv);
    assert.equal(recovered.session_valid, true, 'the TOTP throttle must recover after its window');
    assert.equal(throttleDb.rateLimits.filter((row) => /^login-totp:/.test(row.key)).length, 0);
  });
}

{
  // Verify/disable are independent TOTP entry points and must share a
  // secret-scoped failure window instead of trusting per-IP route limits.
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: ENV_PASSWORD };
  const secret = 'JBSWY3DPEHPK3PXP';
  db.meta.set('totp_secret', secret);
  const at = FIXED_CLOCK + 240_000;
  await withClock(at, async () => {
    const wrong = await wrongCodeFor(secret, at);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code: wrong }), env);
      assert.ok([401, 429].includes(response.status), 'wrong TOTP is rejected or throttled');
    }
    assert.ok(db.rateLimits.some((row) => /^totp-verify:[a-f0-9]{32}$/.test(row.key)));
    const right = await totpCodeFor(secret, at);
    const locked = await verifyTOTP(jsonRequest('https://status.example/api/totp/verify', { code: right }), env);
    assert.equal(locked.status, 429, 'a correct code cannot bypass the verify failure window');
    const disableWrong = await disableTOTP(jsonRequest('https://status.example/api/totp/disable', { code: wrong }), env);
    assert.ok([401, 429].includes(disableWrong.status));
    assert.equal(db.meta.has('totp_secret'), true, 'failed disable attempts must preserve the secret');
    assert.ok(db.rateLimits.some((row) => /^totp-disable:[a-f0-9]{32}$/.test(row.key)));
  });
}

{
  // Account updates are also a TOTP entry point: replayed and wrong codes are
  // rejected through the same shared helper and fresh codes still work.
  const db = memoryDb();
  const env = { DB: db, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'Current!Pass1', ADMIN_PASSWORD_PEPPER: TEST_PEPPER };
  db.meta.set('totp_secret', 'JBSWY3DPEHPK3PXP');
  const secret = 'JBSWY3DPEHPK3PXP';
  const updateBody = (totp) => ({
    username: 'owner',
    current_username: 'owner',
    change_username: false,
    current_password: 'Current!Pass1',
    new_password: 'Next!Password2',
    confirm_password: 'Next!Password2',
    totp,
  });
  await withClock(FIXED_CLOCK, async () => {
    const code0 = await totpCodeFor(secret, FIXED_CLOCK);
    const login = await passwordLogin(jsonRequest('https://status.example/api/auth/login', { username: 'owner', password: 'Current!Pass1', totp: code0 }), env);
    assert.equal(login.session_valid, true);
    await assert.rejects(
      updateAdminAccount(jsonRequest('https://status.example/api/auth/account', updateBody(code0)), env),
      error => error?.status === 401 && /需要有效的 TOTP 验证码/.test(error.message),
    );
    const code1 = await totpCodeFor(secret, FIXED_CLOCK + 30_000);
    const updated = await updateAdminAccount(jsonRequest('https://status.example/api/auth/account', updateBody(code1)), env);
    assert.equal(updated.username, 'owner');
    assert.equal(updated.logout_required, true);
  });
}

{
  // GitHub OAuth completion counts TOTP failures per ticket and revokes the
  // ticket at the threshold, while valid codes still work on fresh tickets.
  const db = memoryDb();
  const env = {
    DB: db,
    ADMIN_PASSWORD: ENV_PASSWORD,
    GITHUB_OAUTH_CLIENT_ID: 'client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
    GITHUB_OAUTH_ALLOWED_USERS: 'owner',
    PUBLIC_SITE_ORIGIN: 'https://status.example',
  };
  const secret = 'JBSWY3DPEHPK3PXP';
  db.meta.set('totp_secret', secret);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/login/oauth/access_token')) return Response.json({ access_token: 'github-access-token' });
    if (String(url) === 'https://api.github.com/user') return Response.json({ id: 123, login: 'owner' });
    if (String(url).includes('/turnstile/v0/siteverify')) throw new Error('Turnstile is disabled in this test');
    throw new Error(`unexpected fetch: ${url}`);
  };
  async function obtainTicket() {
    const start = await startGitHubOAuth(new Request('https://status.example/api/auth/github/start'), env);
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const callback = await finishGitHubOAuth(new Request(
      `https://status.example/api/auth/github/callback?code=code&state=${encodeURIComponent(state)}`,
      { headers: { cookie } },
    ), env);
    assert.equal(callback.status, 302);
    const redirectUrl = callback.headers.get('location');
    assert.match(redirectUrl, /^https:\/\/status\.example\/admin#github_ticket=/);
    return new URLSearchParams(redirectUrl.split('#')[1]).get('github_ticket');
  }
  try {
    await withClock(FIXED_CLOCK, async () => {
      const ticket = await obtainTicket();
      const pending = await completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket }), env);
      assert.equal(pending.totp_required, true);
      const wrong = await wrongCodeFor(secret, FIXED_CLOCK);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await assert.rejects(
          completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket, totp: wrong }), env),
          error => error?.status === 401,
        );
      }
      assert.equal(JSON.parse(db.meta.get('github_oauth_tickets') || '[]').length, 0, 'reaching the TOTP failure threshold must revoke the ticket');
      const correctNext = await totpCodeFor(secret, FIXED_CLOCK + 30_000);
      await assert.rejects(
        completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket, totp: correctNext }), env),
        error => error?.status === 401 && /无效或已过期/.test(error.message),
      );

      const ticket2 = await obtainTicket();
      const completed = await completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket: ticket2, totp: correctNext }), env);
      assert.equal(completed.provider, 'github');
      assert.equal(completed.subject, 'owner');
      assert.equal((await validateAdminSession(env, completed.session_id)).valid, true);

      const ticket3 = await obtainTicket();
      await assert.rejects(
        completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket: ticket3, totp: correctNext }), env),
        error => error?.status === 401 && /TOTP 验证码无效/.test(error.message),
      );
      const nextCode = await totpCodeFor(secret, FIXED_CLOCK + 60_000);
      await withClock(FIXED_CLOCK + 30_000, async () => {
        const completed3 = await completeGitHubOAuth(jsonRequest('https://status.example/api/auth/github/complete', { ticket: ticket3, totp: nextCode }), env);
        assert.equal(completed3.session_valid, true);
      });
    });
    assert.equal((await adminAuthConfig(env)).github_enabled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  // Concurrent session creation and OAuth starts use optimistic updates and
  // must not silently drop each other's entries.
  const env = {
    DB: memoryDb(),
    ADMIN_PASSWORD: ENV_PASSWORD,
    GITHUB_OAUTH_CLIENT_ID: 'client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
    GITHUB_OAUTH_ALLOWED_USERS: 'owner',
  };
  const [first, second] = await Promise.all([
    createAdminSession(env, { provider: 'password', subject: 'owner' }),
    createAdminSession(env, { provider: 'github', subject: 'owner' }),
  ]);
  assert.equal((await validateAdminSession(env, first.session_id)).valid, true);
  assert.equal((await validateAdminSession(env, second.session_id)).valid, true);
  const sessions = JSON.parse(env.DB.meta.get('totp_sessions'));
  assert.equal(sessions.length, 2, 'concurrent logins must keep both sessions');
  const [startA, startB] = await Promise.all([
    startGitHubOAuth(new Request('https://status.example/api/auth/github/start'), env),
    startGitHubOAuth(new Request('https://status.example/api/auth/github/start'), env),
  ]);
  const states = [startA, startB].map((response) => new URL(response.headers.get('location')).searchParams.get('state'));
  assert.notEqual(states[0], states[1]);
  const storedStates = JSON.parse(env.DB.meta.get('github_oauth_states') || '[]');
  assert.equal(storedStates.length, 2, 'concurrent OAuth starts must keep both state entries');
}

{
  // GitHub OAuth entry is gated by the same one-time Turnstile token when enabled.
  const db = memoryDb();
  const env = {
    DB: db,
    ADMIN_PASSWORD: ENV_PASSWORD,
    GITHUB_OAUTH_CLIENT_ID: 'client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
    GITHUB_OAUTH_ALLOWED_USERS: 'owner',
    PUBLIC_SITE_ORIGIN: 'https://status.example',
  };
  db.meta.set('turnstile_enabled', '1');
  db.meta.set('turnstile_site_key', 'site-key');
  db.meta.set('turnstile_secret_key', 'turnstile-secret');
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body || '{}')) });
    if (String(url).includes('/turnstile/v0/siteverify')) {
      const token = JSON.parse(String(init.body || '{}')).response;
      return Response.json({ success: token === 'turnstile-valid' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    await assert.rejects(
      startGitHubOAuth(new Request('https://status.example/api/auth/github/start'), env),
      error => error?.status === 400,
    );
    assert.equal(calls.length, 0, 'missing token must not call siteverify');
    await assert.rejects(
      startGitHubOAuth(new Request('https://status.example/api/auth/github/start?turnstile_token=bad-token'), env),
      error => error?.status === 403,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(calls[0].body.secret, 'turnstile-secret');
    assert.equal(calls[0].body.response, 'bad-token');
    const allowed = await startGitHubOAuth(new Request('https://status.example/api/auth/github/start?turnstile_token=turnstile-valid'), env);
    assert.equal(allowed.status, 302);
    assert.match(allowed.headers.get('location'), /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
    assert.equal(calls.length, 2, 'a valid token must call siteverify exactly once');
    assert.equal(calls[1].body.response, 'turnstile-valid');
    await assert.rejects(
      startGitHubOAuth(new Request('https://status.example/api/auth/github/start?turnstile_token=turnstile-valid'), env),
      error => error?.status === 403,
    );
    assert.equal(calls.length, 2, 'a replayed token must not call siteverify again');
    assert.equal(JSON.parse(db.meta.get('github_oauth_states')).length, 1, 'rejected starts must not issue OAuth state');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Concurrent replay and session writes against a real SQLite-backed D1 shim.
{
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const db = {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() { const result = database.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes || 0) } }; },
        async first() { return database.prepare(sql).get(...values) || null; },
        async all() { return { results: database.prepare(sql).all(...values) }; },
      };
    },
  };
  const env = { DB: db, ADMIN_PASSWORD: ENV_PASSWORD, ADMIN_USERNAME: 'owner' };
  env.DB.metaSet = (key, value) => {
    database.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, 1);
  };
  await withClock(FIXED_CLOCK, async () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    env.DB.metaSet('totp_secret', secret);
    const code = await totpCodeFor(secret, FIXED_CLOCK);
    const results = await Promise.all([verifyActiveTOTP(env, code), verifyActiveTOTP(env, code)]);
    assert.equal(results.filter(Boolean).length, 1, 'one TOTP code must only be accepted once under concurrency');
    const [first, second] = await Promise.all([
      createAdminSession(env, { provider: 'password', subject: 'owner' }),
      createAdminSession(env, { provider: 'password', subject: 'owner' }),
    ]);
    assert.equal((await validateAdminSession(env, first.session_id)).valid, true);
    assert.equal((await validateAdminSession(env, second.session_id)).valid, true);
    const stored = JSON.parse(database.prepare('SELECT value FROM app_meta WHERE key = ?').get('totp_sessions').value);
    assert.equal(stored.length, 2, 'concurrent sessions must both survive optimistic updates');
  });
}

{
  // GitHub OAuth start accepts the one-time Turnstile token from a form POST
  // body and never reflects it in the redirect URL or logs.
  const db = memoryDb();
  db.meta.set('turnstile_enabled', '1');
  db.meta.set('turnstile_site_key', 'site-key');
  db.meta.set('turnstile_secret_key', 'turnstile-secret');
  const env = {
    DB: db,
    GITHUB_OAUTH_CLIENT_ID: 'client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
    GITHUB_OAUTH_ALLOWED_USERS: 'owner',
    PUBLIC_SITE_ORIGIN: 'https://status.example',
  };
  const originalFetch = globalThis.fetch;
  let verifyCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/turnstile/v0/siteverify')) {
      verifyCalls += 1;
      assert.equal(JSON.parse(init.body).response, 'form-token');
      return Response.json({ success: true });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const request = new Request('https://status.example/api/auth/github/start', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'turnstile_token=form-token&unused=value',
    });
    const response = await startGitHubOAuth(request, env);
    assert.equal(response.status, 302);
    assert.equal(verifyCalls, 1, 'form token must be verified server-side');
    const location = response.headers.get('location') || '';
    assert.match(location, /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
    assert.doesNotMatch(location, /form-token/, 'Turnstile token must never appear in a URL');
    assert.match(response.headers.get('set-cookie') || '', /HttpOnly; Secure; SameSite=Lax/);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log('admin auth tests passed');
