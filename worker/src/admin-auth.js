import { ApiError, constantTimeEqual, safeJson } from './auth.js';
import { nowSec, sha256Hex, bytesToBase64, base64ToBytes } from './utils.js';
import { checkTOTP, createAdminSession, revokeAdminSession, revokeAllAdminSessions, verifyActiveTOTPDetailed } from './totp.js';
import { revokeUsageSummaryAccess } from './admin/usage-summary-access.js';
import { getAdminPath } from './admin-path.js';
import { clearRateLimitD1, rateLimitD1, rateLimitStatusD1 } from './ratelimit.js';
import { requireTurnstile, turnstileTokenFromBody, turnstileTokenFromUrl } from './turnstile.js';

const OAUTH_STATES_KEY = 'github_oauth_states';
const OAUTH_TICKETS_KEY = 'github_oauth_tickets';
const OAUTH_STATE_COOKIE = 'nie_sla_oauth_state';
const LEGACY_OAUTH_STATE_COOKIE = 'nstatus_oauth_state';
const OAUTH_STATE_TTL_SEC = 600;
const OAUTH_TICKET_TTL_SEC = 300;
const MAX_PENDING_OAUTH = 10;
const ADMIN_CREDENTIALS_KEY = 'admin_credentials_v1';
const PASSWORD_ALGORITHM = 'pbkdf2-sha256';
const PASSWORD_FAILURE_LIMIT = 10;
const PASSWORD_FAILURE_WINDOW_SEC = 15 * 60;
const TOTP_TICKET_FAILURE_LIMIT = 5;
const TOTP_TICKET_FAILURE_WINDOW_SEC = 300;


// Free Workers plans get ~10 ms of CPU per request, so the default stays at
// 50k PBKDF2 rounds (~7.5 ms locally). Paid deployments may raise the target
// through ADMIN_PASSWORD_ITERATIONS (50k-1M); stored hashes are upgraded
// transparently on the next successful password login.
const PASSWORD_ITERATIONS_DEFAULT = 50_000;
const PASSWORD_ITERATIONS_MIN = 50_000;
const PASSWORD_ITERATIONS_MAX = 1_000_000;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
const PASSWORD_POLICY_MESSAGE = '密码至少 12 位，且必须包含大写字母、小写字母、数字和特殊符号';

export async function adminAuthConfig(env) {
  const credentials = await resolveAdminCredentials(env);
  return {
    ok: true,
    password_enabled: Boolean(credentials),
    github_enabled: githubEnabled(env),
  };
}

export async function passwordLogin(request, env) {
  if (!env.DB) throw new ApiError(500, '登录需要 D1 数据库');
  const body = await safeJson(request, 8_192);
  // Turnstile is a server-side precondition when the operator enabled it;
  // a previous client-side /api/turnstile/verify result is never trusted.
  await requireTurnstile(request, env, turnstileTokenFromBody(body));
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const accountKey = await passwordFailureKey(username);
  const credentials = await resolveAdminCredentials(env);
  if (!credentials) throw new ApiError(503, '尚未配置管理员账号密码，请先设置 ADMIN_PASSWORD 或运行 reset-admin');
  const usernameValid = credentials && constantTimeEqual(username, credentials.username);
  const passwordValid = credentials && await verifyPassword(password, credentials);
  if (!usernameValid || !passwordValid) {
    // The failure counter is a brute-force brake, not a lock: check it only for
    // rejected credentials so a third party cannot lock the real administrator
    // out of a correct password by burning the account window from other IPs.
    const failureStatus = await rateLimitStatusD1(env, accountKey, PASSWORD_FAILURE_LIMIT, PASSWORD_FAILURE_WINDOW_SEC);
    if (failureStatus.limited) throw passwordRateLimitError(failureStatus.retryAfter);
    if (!await rateLimitD1(env, accountKey, PASSWORD_FAILURE_LIMIT, PASSWORD_FAILURE_WINDOW_SEC)) {
      throw passwordRateLimitError(PASSWORD_FAILURE_WINDOW_SEC);
    }
    throw new ApiError(401, '账号或密码错误');
  }

  const totp = await checkTOTP(env);
  if (totp.totp_enabled) {
    const code = String(body.totp || '').trim();
    if (!code) return { ok: true, totp_required: true };
    // A correct password does not exempt the second factor from account-level
    // brute-force throttling. The counter is separate from the password counter
    // so failed passwords cannot lock out a valid TOTP login.
    const totpResult = await verifyActiveTOTPDetailed(env, code, { failureKey: await totpFailureKey(credentials.username) });
    if (!totpResult.ok) {
      if (totpResult.reason === 'rate_limited') throw totpRateLimitError(totpResult.retryAfter);
      throw new ApiError(401, totpResult.reason === 'replayed' ? 'TOTP 验证码无效或已使用' : 'TOTP 验证码无效');
    }
  }

  if (!await upgradePasswordHashIfNeeded(env, credentials, password)) {
    throw new ApiError(409, '管理员账号已发生变化，请重新登录');
  }
  const session = await createAdminSession(env, { provider: 'password', subject: username });
  if (credentials.source === 'db') {
    // Close the last race window: a password change may have committed while
    // this session was being inserted. Never leave an old-password session
    // behind after the credential row no longer matches what was verified.
    let stillCurrent = true;
    try {
      const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(ADMIN_CREDENTIALS_KEY).first();
      stillCurrent = (row?.value == null ? '' : String(row.value)) === credentials._storedRaw;
    } catch (_) { stillCurrent = false; }
    if (!stillCurrent) {
      await revokeAdminSession(env, session.session_id).catch(() => {});
      throw new ApiError(409, '管理员账号已发生变化，请重新登录');
    }
  }
  await clearRateLimitD1(env, accountKey);
  return loginResult(session, totp.totp_enabled, 'password', username);
}

export async function getAdminAccount(env) {
  const credentials = await resolveAdminCredentials(env);
  if (!credentials) throw new ApiError(503, '尚未配置管理员账号密码');
  return {
    ok: true,
    username: credentials.username,
    credentials_source: credentials.source,
    password_min_length: MIN_PASSWORD_LENGTH,
  };
}

export async function updateAdminAccount(request, env) {
  if (!env.DB) throw new ApiError(500, '修改账号需要 D1 数据库');
  const body = await safeJson(request, 16_384);
  const currentPassword = String(body.current_password || '');
  const requestedCurrentUsername = normalizeUsername(body.current_username);
  const hasUsernameChangeIntent = typeof body.change_username === 'boolean';
  const changeUsername = body.change_username === true;
  const username = normalizeUsername(body.username);
  const password = String(body.new_password || '');
  const confirmPassword = String(body.confirm_password || '');
  const current = await resolveAdminCredentials(env);

  if (!current || !await verifyPassword(currentPassword, current)) throw new ApiError(401, '当前密码错误');
  if (requestedCurrentUsername && requestedCurrentUsername !== current.username) {
    throw new ApiError(409, '管理员账号已发生变化，请刷新页面后重试');
  }
  if (hasUsernameChangeIntent && changeUsername && username === current.username) {
    throw new ApiError(400, '新管理员账号与当前账号相同，请重新输入');
  }
  if (hasUsernameChangeIntent && !changeUsername && username !== current.username) {
    throw new ApiError(400, '账号变更状态不一致，请刷新页面后重试');
  }
  validateNewCredentials(username, password, confirmPassword);

  const totp = await checkTOTP(env);
  if (totp.totp_enabled) {
    const code = String(body.totp || '').trim();
    if (!/^\d{6}$/.test(code)) throw new ApiError(401, '需要有效的 TOTP 验证码');
    const totpResult = await verifyActiveTOTPDetailed(env, code, { failureKey: await totpFailureKey(current.username) });
    if (!totpResult.ok) {
      if (totpResult.reason === 'rate_limited') throw totpRateLimitError(totpResult.retryAfter);
      throw new ApiError(401, '需要有效的 TOTP 验证码');
    }
  }

  const record = await createAdminCredentialRecord(username, password, { env });
  // Compare-and-swap against the exact credential row that was verified above.
  // An unconditional upsert could silently overwrite a concurrent password
  // change (or let two simultaneous updates both report success).
  const nextRaw = JSON.stringify(record);
  const now = nowSec();
  if (current.source === 'db') {
    const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .bind(nextRaw, now, ADMIN_CREDENTIALS_KEY, current._storedRaw).run();
    if (Number(updated?.meta?.changes || 0) !== 1) throw new ApiError(409, '管理员账号已发生变化，请刷新页面后重试');
  } else {
    const existingRow = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(ADMIN_CREDENTIALS_KEY).first().catch(() => null);
    if (existingRow?.value != null) {
      // An unreadable/corrupt legacy row made resolveAdminCredentials fall back
      // to env credentials; replace that exact value without racing another edit.
      const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
        .bind(nextRaw, now, ADMIN_CREDENTIALS_KEY, String(existingRow.value)).run();
      if (Number(updated?.meta?.changes || 0) !== 1) throw new ApiError(409, '管理员账号已发生变化，请刷新页面后重试');
    } else {
      const inserted = await env.DB.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
        .bind(ADMIN_CREDENTIALS_KEY, nextRaw, now).run();
      if (Number(inserted?.meta?.changes || 0) !== 1) throw new ApiError(409, '管理员账号已发生变化，请刷新页面后重试');
    }
  }
  const stored = await resolveAdminCredentials(env);
  if (!stored
    || stored.source !== 'db'
    || stored.username !== username
    || stored.algorithm !== record.algorithm
    || Number(stored.iterations) !== record.iterations
    || !constantTimeEqual(stored.salt, record.salt)
    || !constantTimeEqual(stored.password_hash, record.password_hash)) {
    throw new ApiError(500, '管理员账号写入后校验失败，请重试');
  }
  await Promise.all([
    revokeAllAdminSessions(env),
    revokeUsageSummaryAccess(env),
  ]);
  await Promise.all([
    deleteMeta(env, OAUTH_STATES_KEY),
    deleteMeta(env, OAUTH_TICKETS_KEY),
  ]);
  return {
    ok: true,
    username,
    username_changed: username !== current.username,
    totp_enabled: Boolean(totp.totp_enabled),
    session_valid: false,
    logout_required: true,
    credentials_source: 'db',
    message: '账号密码已更新，请重新登录',
  };
}

export async function createAdminCredentialRecord(username, password, options = {}) {
  const normalizedUsername = normalizeUsername(username);
  validateNewCredentials(normalizedUsername, String(password || ''), String(password || ''));
  const iterations = passwordIterations(options);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = await derivePasswordHash(password, salt, iterations);
  return {
    version: 1,
    username: normalizedUsername,
    algorithm: PASSWORD_ALGORITHM,
    iterations,
    salt: bytesToBase64(salt),
    password_hash: bytesToBase64(passwordHash),
    updated_at: nowSec(),
  };
}

export async function startGitHubOAuth(request, env) {
  assertGitHubEnabled(env);
  if (!env.DB) throw new ApiError(500, 'GitHub 登录需要 D1 数据库');
  // The OAuth entry point is protected by the same one-time Turnstile check
  // as password login; callback/complete remain reachable only through the
  // state and ticket issued after this gate.
  let turnstileToken = turnstileTokenFromUrl(new URL(request.url));
  if (request.method === 'POST') {
    // The admin UI submits a top-level form so GitHub's 302 and the OAuth state
    // cookie still work. Reading the token from the body keeps it out of URLs,
    // history, Referer and edge access logs. GET stays for older clients.
    const contentType = String(request.headers.get('content-type') || '').toLowerCase();
    let body = {};
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const text = await request.text().catch(() => '');
      if (text.length > 16_384) throw new ApiError(413, '登录请求过大');
      body = Object.fromEntries(new URLSearchParams(text));
    } else {
      body = await safeJson(request, 16_384).catch(() => ({}));
    }
    turnstileToken = turnstileTokenFromBody(body);
  }
  await requireTurnstile(request, env, turnstileToken);

  const state = randomToken();
  const stateHash = await sha256Hex(state);
  await updatePending(env, OAUTH_STATES_KEY, (entries, now) => {
    const next = entries.slice(-(MAX_PENDING_OAUTH - 1));
    next.push({ token_hash: stateHash, expires_at: now + OAUTH_STATE_TTL_SEC });
    return { entries: next };
  });

  const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
  authorizeUrl.searchParams.set('client_id', String(env.GITHUB_OAUTH_CLIENT_ID).trim());
  authorizeUrl.searchParams.set('redirect_uri', githubCallbackUrl(request, env));
  authorizeUrl.searchParams.set('scope', 'read:user');
  authorizeUrl.searchParams.set('state', state);

  return redirect(authorizeUrl.toString(), {
    'set-cookie': `${OAUTH_STATE_COOKIE}=${state}; Path=/api/auth/github; HttpOnly; Secure; SameSite=Lax; Max-Age=${OAUTH_STATE_TTL_SEC}`,
  });
}

export async function finishGitHubOAuth(request, env) {
  if (!githubEnabled(env)) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  const site = publicSiteOrigin(request, env);
  try {
    assertGitHubEnabled(env);
    if (!env.DB) throw new ApiError(500, 'GitHub 登录需要 D1 数据库');
    const url = new URL(request.url);
    const error = String(url.searchParams.get('error') || '').trim();
    if (error) throw new ApiError(401, 'GitHub 授权已取消');

    const state = String(url.searchParams.get('state') || '').trim();
    const code = String(url.searchParams.get('code') || '').trim();
    const cookieState = readCookie(request, OAUTH_STATE_COOKIE) || readCookie(request, LEGACY_OAUTH_STATE_COOKIE);
    if (!state || !code || !cookieState || !constantTimeEqual(state, cookieState)) {
      throw new ApiError(401, 'GitHub 登录状态无效或已过期');
    }
    if (!await consumePendingToken(env, OAUTH_STATES_KEY, state)) {
      throw new ApiError(401, 'GitHub 登录状态无效或已过期');
    }

    const accessToken = await exchangeGitHubCode(code, request, env);
    const profile = await fetchGitHubProfile(accessToken);
    const login = String(profile.login || '').trim();
    if (!login || !allowedGitHubUsers(env).includes(login.toLowerCase())) {
      throw new ApiError(403, '此 GitHub 账号没有后台访问权限');
    }

    const ticket = randomToken();
    const ticketHash = await sha256Hex(ticket);
    await updatePending(env, OAUTH_TICKETS_KEY, (entries, now) => {
      const next = entries.slice(-(MAX_PENDING_OAUTH - 1));
      next.push({
        token_hash: ticketHash,
        expires_at: now + OAUTH_TICKET_TTL_SEC,
        subject: login,
      });
      return { entries: next };
    });
    const adminPath = await getAdminPath(env);
    return redirect(`${site}${adminPath}#github_ticket=${encodeURIComponent(ticket)}`, { 'set-cookie': clearOAuthCookie() });
  } catch (error) {
    const message = error instanceof ApiError ? error.message : 'GitHub 登录暂时不可用';
    // Error redirects happen before state/identity validation. Never resolve or
    // include the hidden admin path here: an unauthenticated callback request
    // used to disclose it via Location.
    return redirect(`${site}/#github_error=${encodeURIComponent(message)}`, { 'set-cookie': clearOAuthCookie() });
  }
}

export async function completeGitHubOAuth(request, env) {
  assertGitHubEnabled(env);
  if (!env.DB) throw new ApiError(500, 'GitHub 登录需要 D1 数据库');
  const body = await safeJson(request, 8_192);
  const ticket = String(body.ticket || '').trim();
  const ticketHash = await sha256Hex(ticket);
  const sourceIp = String(request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 80);
  if (!await rateLimitD1(env, `github-ticket:${ticketHash}:${sourceIp}`, 10, 300)) {
    throw new ApiError(429, 'GitHub 登录票据尝试次数过多，请稍后重试。', { 'retry-after': '300' });
  }
  const entry = await findPendingToken(env, OAUTH_TICKETS_KEY, ticket);
  if (!entry) throw new ApiError(401, 'GitHub 登录票据无效或已过期');

  const totp = await checkTOTP(env);
  if (totp.totp_enabled) {
    const code = String(body.totp || '').trim();
    if (!code) return { ok: true, totp_required: true };
    // Failed TOTP guesses are counted per ticket (not only per source IP).
    // Once the threshold is reached the ticket itself is revoked.
    const totpResult = await verifyActiveTOTPDetailed(env, code, {
      failureKey: `github-ticket-totp:${ticketHash}`,
      failureLimit: TOTP_TICKET_FAILURE_LIMIT,
      failureWindowSec: TOTP_TICKET_FAILURE_WINDOW_SEC,
    });
    if (!totpResult.ok) {
      if (totpResult.limitReached || totpResult.reason === 'rate_limited') {
        await consumePendingToken(env, OAUTH_TICKETS_KEY, ticket);
      }
      if (totpResult.reason === 'rate_limited') {
        const seconds = Math.max(1, Math.ceil(Number(totpResult.retryAfter) || TOTP_TICKET_FAILURE_WINDOW_SEC));
        throw new ApiError(429, 'TOTP 验证失败次数过多，请重新登录。', { 'retry-after': String(seconds) });
      }
      throw new ApiError(401, totpResult.reason === 'replayed' ? 'TOTP 验证码无效或已使用' : 'TOTP 验证码无效');
    }
  }

  const consumed = await consumePendingToken(env, OAUTH_TICKETS_KEY, ticket);
  if (!consumed) throw new ApiError(401, 'GitHub 登录票据已被使用');
  const subject = String(entry.subject || '').trim();
  const session = await createAdminSession(env, { provider: 'github', subject });
  return loginResult(session, totp.totp_enabled, 'github', subject);
}

function loginResult(session, totpEnabled, provider, subject) {
  return {
    ok: true,
    totp_enabled: Boolean(totpEnabled),
    totp_required: false,
    session_valid: true,
    session_id: session.session_id,
    session_expires_at: session.expires_at,
    auth_mode: 'session',
    provider,
    subject,
  };
}

function envAdminUsername(env) {
  return String(env.ADMIN_USERNAME || 'admin').trim() || 'admin';
}

function envAdminPassword(env) {
  return String(env.ADMIN_PASSWORD || env.ADMIN_TOKEN || '');
}

// Used by high-risk operations (sensitive backup restore, replace-mode wipe)
// to re-authenticate the current administrator even though the session is valid.
export async function verifyCurrentAdminPassword(env, password) {
  const credentials = await resolveAdminCredentials(env);
  if (!credentials) return false;
  return verifyPassword(String(password || ''), credentials);
}

async function resolveAdminCredentials(env) {
  if (env.DB) {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(ADMIN_CREDENTIALS_KEY).first().catch(() => null);
    if (row?.value) {
      try {
        const record = JSON.parse(row.value);
        if (validCredentialRecord(record)) return { ...record, source: 'db', _storedRaw: String(row.value) };
      } catch (_) {}
    }
  }
  const password = envAdminPassword(env);
  return password ? { username: envAdminUsername(env), password, source: 'env' } : null;
}

async function verifyPassword(password, credentials) {
  const candidate = String(password || '');
  if (credentials?.source === 'db') {
    try {
      const salt = base64ToBytes(credentials.salt);
      const expected = base64ToBytes(credentials.password_hash);
      const actual = await derivePasswordHash(candidate, salt, Number(credentials.iterations));
      return constantTimeEqual(bytesToBase64(actual), bytesToBase64(expected));
    } catch (_) {
      return false;
    }
  }
  return Boolean(credentials?.password) && constantTimeEqual(candidate, credentials.password);
}

function passwordIterations(options = {}) {
  const requested = Math.floor(Number(options?.iterations ?? options?.env?.ADMIN_PASSWORD_ITERATIONS ?? 0));
  if (Number.isFinite(requested) && requested >= PASSWORD_ITERATIONS_MIN && requested <= PASSWORD_ITERATIONS_MAX) {
    return requested;
  }
  return PASSWORD_ITERATIONS_DEFAULT;
}

// Best-effort upgrade of an older hash after the operator raised
// ADMIN_PASSWORD_ITERATIONS. A failure must never block a valid login.
async function upgradePasswordHashIfNeeded(env, credentials, password) {
  if (!env?.DB || credentials?.source !== 'db') return true;
  // Revalidate the exact row after the (potentially slow) password/TOTP checks.
  // A concurrent password or username update must reject this in-flight login
  // instead of creating a session for credentials that are no longer current.
  let currentRaw;
  try {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(ADMIN_CREDENTIALS_KEY).first();
    currentRaw = row?.value == null ? '' : String(row.value);
  } catch (error) {
    console.error('admin credential recheck failed:', String(error?.message || error));
    return true;
  }
  if (currentRaw !== credentials._storedRaw) return false;
  const stored = Math.floor(Number(credentials.iterations || 0));
  const target = passwordIterations({ env });
  if (!Number.isFinite(stored) || stored <= 0 || stored >= target) return true;
  try {
    const record = await createAdminCredentialRecord(credentials.username, password, { env });
    const upgradedRaw = JSON.stringify(record);
    const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .bind(upgradedRaw, nowSec(), ADMIN_CREDENTIALS_KEY, credentials._storedRaw).run();
    if (Number(updated?.meta?.changes || 0) !== 1) return false;
    credentials._storedRaw = upgradedRaw;
    return true;
  } catch (error) {
    console.error('admin password hash upgrade failed:', String(error?.message || error));
    return true;
  }
}

async function derivePasswordHash(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password || '')),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  ));
}

function validCredentialRecord(record) {
  return record
    && record.version === 1
    && record.algorithm === PASSWORD_ALGORITHM
    && normalizeUsername(record.username) === record.username
    && Number.isInteger(record.iterations)
    && record.iterations >= PASSWORD_ITERATIONS_MIN
    && record.iterations <= PASSWORD_ITERATIONS_MAX
    && /^[A-Za-z0-9+/]{20,}={0,2}$/.test(String(record.salt || ''))
    && /^[A-Za-z0-9+/]{40,}={0,2}$/.test(String(record.password_hash || ''));
}

function validateNewCredentials(username, password, confirmation) {
  if (!username) throw new ApiError(400, '账号需为 3-64 位字母、数字或 . _ @ -');
  if (password.length < MIN_PASSWORD_LENGTH
    || password.length > MAX_PASSWORD_LENGTH
    || !/[a-z]/.test(password)
    || !/[A-Z]/.test(password)
    || !/[0-9]/.test(password)
    || !/[^A-Za-z0-9]/.test(password)) throw new ApiError(400, PASSWORD_POLICY_MESSAGE);
  if (password !== confirmation) throw new ApiError(400, '两次输入的新密码不一致');
  if (constantTimeEqual(username.toLowerCase(), password.toLowerCase())) throw new ApiError(400, '密码不能与账号相同');
}

function normalizeUsername(value) {
  const username = String(value || '').trim();
  return /^[A-Za-z0-9._@-]{3,64}$/.test(username) ? username : '';
}

function githubEnabled(env) {
  return Boolean(
    String(env.GITHUB_OAUTH_CLIENT_ID || '').trim()
    && String(env.GITHUB_OAUTH_CLIENT_SECRET || '').trim()
    && allowedGitHubUsers(env).length,
  );
}

function assertGitHubEnabled(env) {
  if (!githubEnabled(env)) throw new ApiError(404, '未找到');
}

async function passwordFailureKey(username) {
  const normalized = normalizeUsername(username).toLowerCase();
  return `login-account:${await sha256Hex(normalized)}`;
}

async function totpFailureKey(identifier) {
  const normalized = (normalizeUsername(identifier) || String(identifier || '').trim()).toLowerCase();
  return `login-totp:${await sha256Hex(normalized)}`;
}

function totpRateLimitError(retryAfter) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfter) || 15 * 60));
  return new ApiError(429, 'TOTP 验证失败次数过多，请稍后重试。', { 'retry-after': String(seconds) });
}

function passwordRateLimitError(retryAfter) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfter) || PASSWORD_FAILURE_WINDOW_SEC));
  return new ApiError(429, '登录失败次数过多，请稍后重试。', { 'retry-after': String(seconds) });
}

function allowedGitHubUsers(env) {
  return String(env.GITHUB_OAUTH_ALLOWED_USERS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 50);
}

async function exchangeGitHubCode(code, request, env) {
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'NIE-SLA' },
    body: JSON.stringify({
      client_id: String(env.GITHUB_OAUTH_CLIENT_ID).trim(),
      client_secret: String(env.GITHUB_OAUTH_CLIENT_SECRET).trim(),
      code,
      redirect_uri: githubCallbackUrl(request, env),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new ApiError(502, 'GitHub 授权令牌交换失败');
  return String(data.access_token);
}

async function fetchGitHubProfile(accessToken) {
  const response = await fetch('https://api.github.com/user', {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${accessToken}`,
      'user-agent': 'NIE-SLA',
      'x-github-api-version': '2022-11-28',
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.login) throw new ApiError(502, '无法读取 GitHub 用户信息');
  return data;
}

function publicSiteOrigin(request, env) {
  const configured = String(env.PUBLIC_SITE_ORIGIN || env.ALLOWED_ORIGIN || '').trim().replace(/\/+$/, '');
  if (configured) {
    try { return new URL(configured).origin; } catch (_) {}
  }
  return new URL(request.url).origin;
}

function githubCallbackUrl(request, env) {
  const configured = String(env.GITHUB_OAUTH_CALLBACK_ORIGIN || '').trim().replace(/\/+$/, '');
  if (configured) {
    try { return `${new URL(configured).origin}/api/auth/github/callback`; } catch (_) {}
  }
  return `${new URL(request.url).origin}/api/auth/github/callback`;
}

function randomToken() {
  return `${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`;
}

function readCookie(request, name) {
  const cookie = String(request.headers.get('cookie') || '');
  for (const part of cookie.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}

function clearOAuthCookie() {
  return `${OAUTH_STATE_COOKIE}=; Path=/api/auth/github; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function redirect(location, headers = {}) {
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...headers },
  });
}

async function findPendingToken(env, key, token) {
  const hash = await sha256Hex(String(token || ''));
  const now = nowSec();
  return (await readPending(env, key)).find((entry) => (
    Number(entry.expires_at || 0) > now && constantTimeEqual(String(entry.token_hash || ''), hash)
  )) || null;
}

async function consumePendingToken(env, key, token) {
  const hash = await sha256Hex(String(token || ''));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first();
    const raw = String(row?.value || '[]');
    let pending;
    try {
      const parsed = JSON.parse(raw);
      pending = Array.isArray(parsed) ? parsed.filter((entry) => entry && entry.token_hash) : [];
    } catch (_) {
      pending = [];
    }
    const now = nowSec();
    let found = null;
    const remaining = [];
    for (const entry of pending) {
      if (Number(entry.expires_at || 0) <= now) continue;
      if (!found && constantTimeEqual(String(entry.token_hash || ''), hash)) {
        found = entry;
        continue;
      }
      remaining.push(entry);
    }
    if (!found) return null;
    const result = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .bind(JSON.stringify(remaining.slice(-MAX_PENDING_OAUTH)), now, key, raw)
      .run();
    if (Number(result?.meta?.changes || 0) === 1) return found;
  }
  return null;
}

function parsePending(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && entry.token_hash) : [];
  } catch (_) {
    return [];
  }
}

async function readPending(env, key) {
  const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first();
  return parsePending(row?.value);
}

// Optimistic read-modify-write for the small pending-token lists. Every
// mutation uses the raw stored value as its compare-and-swap precondition so
// concurrent OAuth starts/callbacks cannot silently drop each other's entries.
async function updatePending(env, key, mutate) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first();
    const raw = row?.value == null ? null : String(row.value);
    const now = nowSec();
    const entries = parsePending(raw).filter((entry) => Number(entry.expires_at || 0) > now);
    const outcome = mutate(entries, now);
    const held = Array.isArray(outcome) ? outcome : outcome?.entries;
    const nextEntries = (Array.isArray(held) ? held : []).filter((entry) => entry && entry.token_hash);
    const next = JSON.stringify(nextEntries.slice(-MAX_PENDING_OAUTH));
    const resultValue = Array.isArray(outcome) ? undefined : outcome?.result;
    if (raw === null) {
      const inserted = await env.DB.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
        .bind(key, next, now).run();
      if (Number(inserted?.meta?.changes || 0) === 1) return resultValue;
      const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first().catch(() => null);
      if (String(check?.value || '') === next) return resultValue;
      continue;
    }
    const updated = await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .bind(next, now, key, raw).run();
    if (Number(updated?.meta?.changes || 0) === 1) return resultValue;
    const check = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(key).first().catch(() => null);
    if (String(check?.value || '') === next) return resultValue;
  }
  throw new ApiError(503, '登录状态更新失败，请稍后重试');
}

async function deleteMeta(env, key) {
  await env.DB.prepare('DELETE FROM app_meta WHERE key = ?').bind(key).run();
}
