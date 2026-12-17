import { json, safeJson, constantTimeEqual } from './auth.js';
import { nowSec, sha256Hex, bytesToBase64, base64ToBytes } from './utils.js';
import { clearRateLimitD1, rateLimitD1, rateLimitStatusD1 } from './ratelimit.js';
import { envAdminUsername } from './credential-policy.js';

const ACTIVE_SECRET_KEY = 'totp_secret';
const PENDING_SECRET_KEY = 'totp_pending_secret';
const SESSION_ID_KEY = 'totp_session_id';
const SESSION_EXPIRES_KEY = 'totp_session_expires';
const SESSIONS_KEY = 'totp_sessions';
const REPLAY_STEP_KEY_PREFIX = 'totp_last_used_step:';
const HASHED_SESSION_PREFIX = 'sha256:';
const MAX_ADMIN_SESSIONS = 5;
export const TOTP_FAILURE_LIMIT = 10;
export const TOTP_FAILURE_WINDOW_SEC = 15 * 60;

export async function setupTOTP(env) {
  if (!env.DB) return json({ ok: false, error: '需要 D1 数据库' }, 500, env);

  const activeSecret = await getMeta(env, ACTIVE_SECRET_KEY);
  if (activeSecret) {
    return json({ ok: false, error: 'TOTP 已配置，请先关闭现有配置。' }, 400, env);
  }

  const secret = generateSecret();
  await setMeta(env, PENDING_SECRET_KEY, await encryptSecret(secret, env));
  return json({ ok: true, secret, uri: totpUri(secret, env) }, 200, env);
}

export async function verifyTOTP(request, env, options = {}) {
  if (!env.DB) return json({ ok: false, error: '需要 D1 数据库' }, 500, env);

  const activeStored = await getMeta(env, ACTIVE_SECRET_KEY);
  const pendingStored = activeStored ? null : await getMeta(env, PENDING_SECRET_KEY);
  const storedSecret = activeStored || pendingStored;
  if (!storedSecret) return json({ ok: false, error: '尚未配置 TOTP' }, 400, env);

  const code = await readCode(request);
  if (!/^\d{6}$/.test(code)) {
    return json({ ok: false, error: 'TOTP 验证码必须是 6 位数字' }, 400, env);
  }

  try {
    const stored = await readStoredSecret(storedSecret, env);
    const secret = stored.secret;
    const verified = await verifyCodeWithFailureLimit(env, secret, code, 'totp-verify');
    if (!verified.ok) {
      if (verified.reason === 'rate_limited') return json({ ok: false, error: 'TOTP 尝试过于频繁，请稍后再试' }, 429, env);
      return json({ ok: false, error: verified.reason === 'replayed' ? 'TOTP 验证码无效或已使用' : 'TOTP 验证码无效' }, 401, env);
    }

    if (pendingStored || (stored.needsMigration && hasPrimaryEncryptionKey(env))) {
      await setMeta(env, ACTIVE_SECRET_KEY, await encryptSecret(secret, env));
      await deleteMeta(env, PENDING_SECRET_KEY);
    }

    const subject = await resolveAdminSubject(env, options.subject);
    const session = await createAdminSession(env, { provider: 'totp-setup', subject });
    return json({ ok: true, totp_enabled: true, session_id: session.session_id, expires_at: session.expires_at }, 200, env);
  } catch (err) {
    console.error('verifyTOTP error:', String(err?.message || err));
    return json({ ok: false, error: 'TOTP 验证失败' }, 400, env);
  }
}

export async function disableTOTP(request, env) {
  if (!env.DB) return json({ ok: false, error: '需要 D1 数据库' }, 500, env);

  const activeSecret = await getMeta(env, ACTIVE_SECRET_KEY);
  const pendingSecret = activeSecret ? null : await getMeta(env, PENDING_SECRET_KEY);
  const storedSecret = activeSecret || pendingSecret;
  if (!storedSecret) return json({ ok: false, error: 'TOTP not enabled' }, 400, env);

  // Disabling 2FA is itself a security-sensitive operation: a stolen admin
  // session must not be able to remove the second factor. Require a current
  // TOTP code before deleting the secret.
  const code = await readCode(request);
  if (!/^\d{6}$/.test(code)) {
    return json({ ok: false, error: '关闭 TOTP 需要当前 6 位验证码' }, 400, env);
  }
  try {
    const stored = await readStoredSecret(storedSecret, env);
    const verified = await verifyCodeWithFailureLimit(env, stored.secret, code, 'totp-disable');
    if (!verified.ok) {
      if (verified.reason === 'rate_limited') return json({ ok: false, error: 'TOTP 尝试过于频繁，请稍后再试' }, 429, env);
      return json({ ok: false, error: verified.reason === 'replayed' ? 'TOTP 验证码无效或已使用' : 'TOTP 验证码无效' }, 401, env);
    }
  } catch (err) {
    console.error('disableTOTP verify error:', String(err?.message || err));
    return json({ ok: false, error: 'TOTP 验证失败' }, 400, env);
  }

  await deleteMeta(env, ACTIVE_SECRET_KEY);
  await deleteMeta(env, PENDING_SECRET_KEY);
  return json({ ok: true }, 200, env);
}

export async function encryptSecretValue(value, env) {
  return encryptSecret(value, env);
}

export async function decryptSecretValue(payload, env) {
  return decryptSecret(payload, env);
}

export const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';

export async function checkTOTP(env) {
  if (!env.DB) return { ok: false, totp_enabled: false };
  const secret = await getMeta(env, ACTIVE_SECRET_KEY);
  return { ok: true, totp_enabled: !!secret };
}

export async function createAdminSession(env, { provider = 'password', subject = 'admin' } = {}) {
  const sessionId = crypto.randomUUID().replace(/-/g, '');
  const expiresAt = nowSec() + 86400;
  const tokenHash = HASHED_SESSION_PREFIX + await sha256Hex(sessionId);
  const now = nowSec();
  const entry = {
    token_hash: tokenHash,
    expires_at: expiresAt,
    created_at: now,
    provider: String(provider || 'password').slice(0, 32),
    subject: String(subject || 'admin').slice(0, 100),
  };
  let saved = false;
  // Optimistic compare-and-swap on the session list so concurrent logins do
  // not overwrite each other's freshly issued sessions.
  for (let attempt = 0; attempt < 8 && !saved; attempt += 1) {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(SESSIONS_KEY).first();
    const raw = row?.value == null ? null : String(row.value);
    let sessions;
    if (raw === null) {
      sessions = await readLegacySessions(env);
    } else {
      try {
        const parsed = JSON.parse(raw);
        sessions = Array.isArray(parsed) ? parsed.filter((s) => s && s.token_hash) : [];
      } catch (_) {
        sessions = [];
      }
    }
    sessions = sessions.filter((s) => Number(s.expires_at || 0) > now);
    sessions.push(entry);
    while (sessions.length > MAX_ADMIN_SESSIONS) sessions.shift();
    const next = JSON.stringify(sessions);
    if (raw === null) {
      const inserted = await env.DB.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
        .bind(SESSIONS_KEY, next, now).run();
      if (Number(inserted?.meta?.changes || 0) === 1) {
        saved = true;
        break;
      }
      // Verify an ambiguous write (or a simple D1 test double that does not
      // report changes for INSERT) actually persisted this exact session.
      const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(SESSIONS_KEY).first().catch(() => null);
      const stored = String(check?.value || '');
      if (stored === next || stored.includes(tokenHash)) {
        saved = true;
        break;
      }
    } else {
      const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
        .bind(next, now, SESSIONS_KEY, raw).run();
      if (Number(updated?.meta?.changes || 0) === 1) {
        saved = true;
        break;
      }
      const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(SESSIONS_KEY).first().catch(() => null);
      if (String(check?.value || '') === next) {
        saved = true;
        break;
      }
    }
  }
  if (!saved) throw new Error('创建管理会话失败，请重试');

  await setMeta(env, SESSION_ID_KEY, tokenHash);
  await setMeta(env, SESSION_EXPIRES_KEY, String(expiresAt));
  return { session_id: sessionId, expires_at: expiresAt };
}

async function readLegacySessions(env) {
  const legacyId = await getMeta(env, SESSION_ID_KEY);
  const legacyExp = Number(await getMeta(env, SESSION_EXPIRES_KEY) || 0);
  if (legacyId && legacyExp > nowSec()) {
    return [{ token_hash: legacyId, expires_at: legacyExp, created_at: legacyExp - 86400 }];
  }
  return [];
}

async function readSessions(env) {
  const raw = await getMeta(env, SESSIONS_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((s) => s && s.token_hash);
    } catch (_) {}
  }
  return readLegacySessions(env);
}

export async function validateAdminSession(env, sessionId) {
  const presented = String(sessionId || '').trim();
  if (!presented || !env.DB) return { valid: false, expires_at: null };
  const presentedHash = HASHED_SESSION_PREFIX + await sha256Hex(presented);
  const now = nowSec();
  const sessions = await readSessions(env);
  for (const entry of sessions) {
    const exp = Number(entry.expires_at || 0);
    if (exp <= now) continue;
    const stored = String(entry.token_hash || '');
    if (!stored) continue;
    if (stored.startsWith(HASHED_SESSION_PREFIX)) {
      if (stored === presentedHash) return { valid: true, expires_at: exp, provider: entry.provider || 'legacy', subject: entry.subject || 'admin' };
    } else if (stored === presented) {
      return { valid: true, expires_at: exp, provider: entry.provider || 'legacy', subject: entry.subject || 'admin' };
    }
  }
  return { valid: false, expires_at: null };
}

export async function revokeAdminSession(env, sessionId) {
  const presented = String(sessionId || '').trim();
  if (!env?.DB || !presented) return false;
  const targetHash = HASHED_SESSION_PREFIX + await sha256Hex(presented);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(SESSIONS_KEY).first().catch(() => null);
    if (row?.value == null) return false;
    const raw = String(row.value);
    let sessions;
    try {
      const parsed = JSON.parse(raw);
      sessions = Array.isArray(parsed) ? parsed.filter((entry) => entry && entry.token_hash) : [];
    } catch (_) {
      return false;
    }
    const remaining = sessions.filter((entry) => String(entry.token_hash || '') !== targetHash);
    if (remaining.length === sessions.length) return false;
    const next = JSON.stringify(remaining);
    const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .bind(next, nowSec(), SESSIONS_KEY, raw).run();
    if (Number(updated?.meta?.changes || 0) === 1) return true;
    const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(SESSIONS_KEY).first().catch(() => null);
    if (String(check?.value || '') === next) return true;
  }
  return false;
}

export async function revokeAllAdminSessions(env) {
  if (!env.DB) return;
  await Promise.all([
    deleteMeta(env, SESSIONS_KEY),
    deleteMeta(env, SESSION_ID_KEY),
    deleteMeta(env, SESSION_EXPIRES_KEY),
  ]);
}

export async function verifyActiveTOTP(env, code, options = {}) {
  const result = await verifyActiveTOTPDetailed(env, code, options);
  return Boolean(result.ok);
}

// Shared verification path for password login, GitHub OAuth completion and
// account updates. Replay protection lives in verifyCode(); failure counting
// is scoped by the caller's key (account or ticket).
export async function verifyActiveTOTPDetailed(env, code, options = {}) {
  const normalized = String(code || '').trim();
  if (!/^\d{6}$/.test(normalized) || !env?.DB) return { ok: false, reason: 'invalid', limitReached: false };
  const failureKey = String(options.failureKey || '').trim();
  const failureLimit = Math.max(1, Math.floor(Number(options.failureLimit) || TOTP_FAILURE_LIMIT));
  const failureWindowSec = Math.max(1, Math.floor(Number(options.failureWindowSec) || TOTP_FAILURE_WINDOW_SEC));
  if (failureKey) {
    const status = await rateLimitStatusD1(env, failureKey, failureLimit, failureWindowSec).catch(() => null);
    if (status?.limited) {
      return { ok: false, reason: 'rate_limited', retryAfter: status.retryAfter || failureWindowSec, limitReached: true };
    }
  }
  const storedSecret = await getMeta(env, ACTIVE_SECRET_KEY);
  if (!storedSecret) return { ok: false, reason: 'disabled', limitReached: false };
  let outcome;
  try {
    const stored = await readStoredSecret(storedSecret, env);
    if (stored.needsMigration && hasPrimaryEncryptionKey(env)) {
      await setMeta(env, ACTIVE_SECRET_KEY, await encryptSecret(stored.secret, env));
    }
    outcome = await verifyCode(stored.secret, normalized, env);
  } catch (error) {
    console.error('verifyActiveTOTP error:', String(error?.message || error));
    return { ok: false, reason: 'invalid', limitReached: false };
  }
  if (outcome?.ok) {
    if (failureKey) await clearRateLimitD1(env, failureKey).catch(() => {});
    return { ok: true, reason: 'ok', limitReached: false, step: outcome.step };
  }
  const reason = outcome?.reason === 'replayed' ? 'replayed' : 'invalid';
  if (!failureKey) return { ok: false, reason, limitReached: false };
  const allowed = await rateLimitD1(env, failureKey, failureLimit, failureWindowSec);
  if (allowed === false) {
    const status = await rateLimitStatusD1(env, failureKey, failureLimit, failureWindowSec).catch(() => null);
    return { ok: false, reason: 'rate_limited', retryAfter: status?.retryAfter || failureWindowSec, limitReached: true, lastFailure: reason };
  }
  const status = await rateLimitStatusD1(env, failureKey, failureLimit, failureWindowSec).catch(() => null);
  if (status?.limited) {
    return { ok: false, reason, limitReached: true, retryAfter: status.retryAfter || failureWindowSec, lastFailure: reason };
  }
  return { ok: false, reason, limitReached: false };
}

export async function migrateTOTPEncryption(env) {
  if (!hasPrimaryEncryptionKey(env)) throw new Error('缺少 TOTP_ENCRYPTION_KEY');
  let total = 0;
  let migrated = 0;
  for (const key of [ACTIVE_SECRET_KEY, PENDING_SECRET_KEY]) {
    const value = await getMeta(env, key);
    if (!value) continue;
    total += 1;
    const stored = await readStoredSecret(value, env);
    if (!stored.needsMigration) continue;
    await setMeta(env, key, await encryptSecret(stored.secret, env));
    migrated += 1;
  }
  return { total, migrated };
}

async function readCode(request) {
  const body = await safeJson(request);
  return String(body?.code || request.headers.get('x-totp-code') || '').trim();
}

function totpUri(secret, env) {
  const issuer = encodeURIComponent(env.PUBLIC_SITE_NAME || 'NIE-SLA');
  return `otpauth://totp/${issuer}:admin?secret=${secret}&issuer=${issuer}`;
}

async function readStoredSecret(value, env) {
  const stored = String(value || '').trim();
  if (!stored) throw new Error('缺少 TOTP 密钥');
  if (isEncryptedSecret(stored)) return decryptSecret(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  if (looksLikePlainSecret(stored)) return { secret: stored.toUpperCase(), needsMigration: true };


  const legacy = await decryptSecret(stored, env);
  return { ...legacy, needsMigration: true };
}

function isEncryptedSecret(value) {
  return String(value || '').startsWith(ENCRYPTED_SECRET_PREFIX);
}

function looksLikePlainSecret(value) {
  return /^[A-Z2-7]{16,80}$/i.test(String(value || '').trim());
}

async function encryptSecret(secret, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const primary = primaryEncryptionMaterial(env);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await encryptionKey(primary.material, ['encrypt']),
    new TextEncoder().encode(secret),
  ));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return ENCRYPTED_SECRET_PREFIX + bytesToBase64(combined);
}

async function decryptSecret(payload, env) {
  const combined = base64ToBytes(payload);
  if (combined.length <= 12) throw new Error('加密的 TOTP 密钥无效');
  const iv = combined.slice(0, 12);
  const encrypted = combined.slice(12);
  const candidates = encryptionKeyMaterials(env);
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        await encryptionKey(candidate.material, ['decrypt']),
        encrypted,
      );
      return {
        secret: new TextDecoder().decode(decrypted),
        needsMigration: candidate.source !== 'primary',
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Unable to decrypt TOTP secret');
}

async function encryptionKey(material, usages) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM', length: 256 }, false, usages);
}

function primaryEncryptionMaterial(env) {
  const dedicated = String(env.TOTP_ENCRYPTION_KEY || '').trim();
  if (dedicated) return { material: dedicated, source: 'primary' };
  throw new Error('启用或更新 TOTP 需要配置长期 TOTP_ENCRYPTION_KEY');
}

function encryptionKeyMaterials(env) {
  const out = [];
  let primary = null;
  try { primary = primaryEncryptionMaterial(env); } catch (_) {}
  if (primary) out.push(primary);
  for (const candidate of [
    { material: String(env.PREVIOUS_ENCRYPTION_KEY || '').trim(), source: 'previous' },
    { material: String(env.ADMIN_PASSWORD || '').trim(), source: 'legacy_admin_password' },
    { material: String(env.ADMIN_TOKEN || '').trim(), source: 'legacy_admin_token' },
  ]) {
    if (candidate.material && !out.some((entry) => entry.material === candidate.material)) {
      out.push(candidate);
    }
  }
  return out;
}

function hasPrimaryEncryptionKey(env) {
  return Boolean(String(env.TOTP_ENCRYPTION_KEY || '').trim());
}

async function resolveAdminSubject(env, explicit) {
  const requested = String(explicit || '').trim();
  if (requested) return requested.slice(0, 100);
  try {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind('admin_credentials_v1').first();
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      const username = String(parsed?.username || '').trim();
      if (username) return username.slice(0, 100);
    }
  } catch (_) {}
  return envAdminUsername(env).slice(0, 100) || 'admin';
}

function parseRecordedStep(raw) {
  if (raw == null) return -1;
  const head = String(raw).split(':')[0].trim();
  const value = Number.parseInt(head, 10);
  return Number.isFinite(value) ? value : -1;
}

// Optimistic CAS claim of a TOTP time step for one secret. The stored value
// is monotonic (never rewritten with an older step); a random suffix makes
// the winner of a concurrent first insert distinguishable without trusting a
// driver's meta.changes. The state is keyed by a hash of the secret so a new
// secret (setup after disable/rotation) is not blocked by the old one's step.
async function claimTOTPStep(env, secret, step) {
  const fingerprint = await sha256Hex(String(secret || '').trim().toUpperCase());
  const key = `${REPLAY_STEP_KEY_PREFIX}${fingerprint}`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first();
    const raw = row?.value == null ? null : String(row.value);
    if (parseRecordedStep(raw) >= step) return false;
    const nonce = crypto.randomUUID().replace(/-/g, '');
    const nextValue = `${step}:${nonce}`;
    const now = nowSec();
    if (raw === null) {
      const inserted = await env.DB.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
        .bind(key, nextValue, now).run();
      if (Number(inserted?.meta?.changes || 0) === 1) return true;
      const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first().catch(() => null);
      if (String(check?.value || '') === nextValue) return true;
      continue;
    }
    const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .bind(nextValue, now, key, raw).run();
    if (Number(updated?.meta?.changes || 0) === 1) return true;
    const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first().catch(() => null);
    if (String(check?.value || '') === nextValue) return true;
  }
  return false;
}

// A code is only consumed after its HMAC matches; the matched time step is
// then atomically recorded. With a +/-1 window a replayed code maps to the
// same step and is rejected. If the server clock moves backwards the recorded
// step remains ahead, so verification fails closed (rejects) until the clock
// catches up rather than accepting previously consumed steps again.
async function verifyCode(secret, code, env) {
  const normalized = String(code || '').trim();
  if (!/^\d{6}$/.test(normalized)) return { ok: false, reason: 'invalid' };
  if (!env?.DB) return { ok: false, reason: 'invalid' };
  const counter = Math.floor(Date.now() / 1000 / 30);
  let matchedStep = null;
  for (const offset of [0, -1, 1]) {
    if (constantTimeEqual(await generateCode(secret, counter + offset), normalized)) {
      matchedStep = counter + offset;
      break;
    }
  }
  if (matchedStep === null) return { ok: false, reason: 'invalid' };
  const claimed = await claimTOTPStep(env, secret, matchedStep).catch((error) => {
    console.error('TOTP replay guard failed:', String(error?.message || error));
    return false;
  });
  if (!claimed) return { ok: false, reason: 'replayed' };
  return { ok: true, reason: 'ok', step: matchedStep };
}

// Setup/verify/disable are not covered by the password-login account counter.
// Scope failures to the secret fingerprint so rotating the secret resets the
// window, while a stolen session cannot bypass the limit by changing IPs.
async function verifyCodeWithFailureLimit(env, secret, code, scope) {
  const fingerprint = (await sha256Hex(String(secret || ''))).slice(0, 32);
  const failureKey = `${scope}:${fingerprint}`;
  const status = await rateLimitStatusD1(env, failureKey, TOTP_FAILURE_LIMIT, TOTP_FAILURE_WINDOW_SEC).catch(() => null);
  if (status?.limited) return { ok: false, reason: 'rate_limited', retryAfter: status.retryAfter || TOTP_FAILURE_WINDOW_SEC };
  const verified = await verifyCode(secret, code, env);
  if (verified.ok) {
    await clearRateLimitD1(env, failureKey).catch(() => {});
    return verified;
  }
  const allowed = await rateLimitD1(env, failureKey, TOTP_FAILURE_LIMIT, TOTP_FAILURE_WINDOW_SEC);
  if (allowed === false) {
    const latest = await rateLimitStatusD1(env, failureKey, TOTP_FAILURE_LIMIT, TOTP_FAILURE_WINDOW_SEC).catch(() => null);
    return { ok: false, reason: 'rate_limited', retryAfter: latest?.retryAfter || TOTP_FAILURE_WINDOW_SEC };
  }
  return verified;
}

async function generateCode(secret, counter) {
  const key = base32ToBytes(secret);
  const msg = new ArrayBuffer(8);
  new DataView(msg).setUint32(4, counter, false);
  const hmacKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, msg));
  const offset = hmac[19] & 0xf;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(binary % 1000000).padStart(6, '0');
}

function base32ToBytes(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [];
  for (const ch of String(base32 || '').toUpperCase().replace(/=+$/g, '')) {
    const value = alphabet.indexOf(ch);
    if (value === -1) continue;
    for (let bit = 4; bit >= 0; bit--) bits.push((value >> bit) & 1);
  }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) {
    let value = 0;
    for (let bit = 0; bit < 8; bit++) value = (value << 1) | (bits[i * 8 + bit] || 0);
    bytes[i] = value;
  }
  return bytes;
}

function generateSecret() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (byte) => alphabet[byte % 32]).join('');
}

async function getMeta(env, key) {
  const row = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`).bind(key).first();
  return row?.value || null;
}

async function setMeta(env, key, value) {
  await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .bind(key, String(value), nowSec())
    .run();
}

async function deleteMeta(env, key) {
  await env.DB.prepare(`DELETE FROM app_meta WHERE key = ?`).bind(key).run();
}
