import { ApiError } from './auth.js';
import { nowSec, parseBoolean, sha256Hex } from './utils.js';
import { getMeta, getTurnstileConfig, getTurnstileSecret } from './admin/settings.js';

// Server-side Cloudflare Turnstile verification shared by the admin login
// routes and the public verification endpoint. A successful client-side
// widget or an earlier /api/turnstile/verify response is never trusted: every
// protected login action must present its own fresh token which is checked
// against siteverify here.
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const USED_TOKEN_PREFIX = 'turnstile_used:';
const USED_TOKEN_TTL_SEC = 600;
const MAX_TOKEN_LENGTH = 4096;

function firstToken(candidates) {
  for (const value of candidates) {
    const token = String(value ?? '').trim();
    if (token) return token;
  }
  return '';
}

export function turnstileTokenFromBody(body) {
  if (!body || typeof body !== 'object') return '';
  return firstToken([
    body.turnstile_token,
    body.turnstileToken,
    body.cf_turnstile_response,
    body.cfTurnstileResponse,
    body['cf-turnstile-response'],
  ]);
}

export function turnstileTokenFromUrl(url) {
  try {
    const parsed = url instanceof URL ? url : new URL(String(url));
    return firstToken([
      parsed.searchParams.get('turnstile_token'),
      parsed.searchParams.get('turnstileToken'),
      parsed.searchParams.get('cf_turnstile_response'),
      parsed.searchParams.get('cf-turnstile-response'),
    ]);
  } catch (_) {
    return '';
  }
}

function requestClientIp(request) {
  return String(request?.headers?.get?.('cf-connecting-ip') || '').trim().slice(0, 80);
}

export async function isTurnstileEnabled(env) {
  try {
    const config = await getTurnstileConfig(env);
    return Boolean(config?.enabled);
  } catch (_) {
    return false;
  }
}

// Atomically burn a Turnstile token before calling siteverify. Cloudflare
// tokens are single use, but recording the hash locally as well stops a
// replayed token from even reaching siteverify and keeps one-time semantics
// if the upstream response is ever mocked or cached incorrectly.
export async function consumeTurnstileToken(env, token) {
  const normalized = String(token || '').trim();
  if (!env?.DB) throw new ApiError(503, '人机验证服务暂时不可用，请稍后重试');
  if (!normalized || normalized.length > MAX_TOKEN_LENGTH) return false;
  const key = `${USED_TOKEN_PREFIX}${await sha256Hex(normalized)}`;
  const now = nowSec();
  const expiresAt = now + USED_TOKEN_TTL_SEC;
  try {
    const existing = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first();
    if (existing?.value != null) return false;
    // Expired markers are harmless for replay protection (TTL > token lifetime)
    // but should not accumulate forever.
    await env.DB.prepare('DELETE FROM app_meta WHERE key LIKE ? AND CAST(value AS INTEGER) < ?')
      .bind(`${USED_TOKEN_PREFIX}%`, now).run().catch(() => {});
    const nonce = crypto.randomUUID().replace(/-/g, '');
    // Keep the expiry as the leading integer so SQLite CAST(value AS INTEGER)
    // can prune old rows; the random suffix proves which concurrent insert won.
    const stored = `${expiresAt}:${nonce}`;
    const result = await env.DB.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
      .bind(key, stored, now).run();
    if (Number(result?.meta?.changes || 0) === 1) return true;
    // Some lightweight D1 doubles do not report changes for INSERT; only treat
    // the write as ours when the exact nonce we generated is what was stored.
    const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first().catch(() => null);
    return String(check?.value || '') === stored;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('turnstile replay store failed:', String(error?.message || error));
    throw new ApiError(503, '人机验证服务暂时不可用，请稍后重试');
  }
}

const REJECTED_CACHE_MAX = 2000;
const rejectedTokenCache = new Map();

function rememberRejectedToken(key, expiresAt) {
  if (rejectedTokenCache.size >= REJECTED_CACHE_MAX) {
    const oldestKey = rejectedTokenCache.keys().next().value;
    if (oldestKey !== undefined) rejectedTokenCache.delete(oldestKey);
  }
  rejectedTokenCache.set(key, expiresAt);
}

function isRejectedTokenCached(key, now) {
  const expiresAt = rejectedTokenCache.get(key);
  if (expiresAt == null) return false;
  if (expiresAt <= now) {
    rejectedTokenCache.delete(key);
    return false;
  }
  return true;
}

export async function isTurnstileTokenUsed(env, token) {
  const normalized = String(token || '').trim();
  if (!env?.DB || !normalized || normalized.length > MAX_TOKEN_LENGTH) return false;
  const key = `${USED_TOKEN_PREFIX}${await sha256Hex(normalized)}`;
  if (isRejectedTokenCached(key, nowSec())) return true;
  try {
    const existing = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first();
    return existing?.value != null;
  } catch (_) {
    return false;
  }
}

export async function verifyTurnstileToken(env, token, options = {}) {
  const normalized = String(token || '').trim();
  if (!normalized) return { ok: false, reason: 'missing' };
  if (normalized.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'invalid' };
  let secret = String(options.secret || '').trim();
  if (!secret) {
    try { secret = String(await getTurnstileSecret(env) || '').trim(); } catch (_) { secret = ''; }
  }
  if (!secret) return { ok: false, reason: 'not_configured' };
  const tokenKey = `${USED_TOKEN_PREFIX}${await sha256Hex(normalized)}`;
  // Read-only replay check avoids both re-calling siteverify on known-replayed
  // tokens and writing D1 rows for arbitrary unauthenticated bogus tokens.
  if (await isTurnstileTokenUsed(env, normalized)) return { ok: false, reason: 'replayed' };
  const remoteIp = String(options.remoteIp || '').trim().slice(0, 80);
  const payload = { secret, response: normalized };
  if (remoteIp) payload.remoteip = remoteIp;
  let response;
  let data = {};
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort('turnstile-timeout'), 8000);
  try {
    response = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    data = await response.json().catch(() => ({}));
  } catch (error) {
    console.error('turnstile siteverify request failed:', String(error?.message || error));
    return { ok: false, reason: 'unavailable' };
  } finally {
    clearTimeout(timeout);
  }
  if (!response?.ok || data?.success !== true) {
    rememberRejectedToken(tokenKey, nowSec() + USED_TOKEN_TTL_SEC);
    return { ok: false, reason: 'rejected' };
  }
  if (!await consumeTurnstileToken(env, normalized)) return { ok: false, reason: 'replayed' };
  return { ok: true, reason: 'ok' };
}

// Gate a login action when Turnstile is enabled. Only an explicitly stored
// disabled flag (or an environment without D1 where Turnstile cannot be
// configured) skips verification; an unreadable or half-configured enabled
// state fails closed instead of silently bypassing the challenge.
export async function turnstileRequirement(env) {
  let rawEnabled;
  try {
    rawEnabled = await getMeta(env, 'turnstile_enabled');
  } catch (error) {
    console.error('turnstile config read failed:', String(error?.message || error));
    throw new ApiError(503, '人机验证配置暂时不可用，请稍后重试');
  }
  if (!parseBoolean(rawEnabled, false)) return { required: false };
  let config = null;
  try {
    config = await getTurnstileConfig(env);
  } catch (error) {
    console.error('turnstile config load failed:', String(error?.message || error));
    throw new ApiError(503, '人机验证配置暂时不可用，请稍后重试');
  }
  if (config?.enabled !== true) {
    // Operator enabled Turnstile but the site key/secret is missing or cannot
    // be decrypted; never downgrade that state to "disabled".
    console.error('turnstile is enabled but its configuration is incomplete');
    throw new ApiError(503, '人机验证配置不完整，请联系管理员检查 Turnstile 设置');
  }
  return { required: true };
}

export async function requireTurnstile(request, env, token) {
  let requirement;
  try {
    requirement = await turnstileRequirement(env);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('turnstile requirement failed:', String(error?.message || error));
    throw new ApiError(503, '人机验证配置暂时不可用，请稍后重试');
  }
  if (requirement.required !== true) return { required: false, ok: true };
  const normalized = String(token || '').trim();
  if (!normalized) throw new ApiError(400, '请完成人机验证');
  let secret = '';
  try { secret = String(await getTurnstileSecret(env) || '').trim(); } catch (_) { secret = ''; }
  if (!secret) throw new ApiError(503, '人机验证服务暂时不可用，请稍后重试');
  const result = await verifyTurnstileToken(env, normalized, { secret, remoteIp: requestClientIp(request) });
  if (!result.ok) {
    if (result.reason === 'unavailable' || result.reason === 'not_configured') {
      throw new ApiError(503, '人机验证服务暂时不可用，请稍后重试');
    }
    throw new ApiError(403, '人机验证失败，请重试');
  }
  return { required: true, ok: true };
}
