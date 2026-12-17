// Central administrator credential policy and password KDF.
//
// This module is shared by the Worker authentication layer and the local
// reset-admin CLI. It intentionally has no Worker-only or Node-only imports so
// both runtimes can load the exact same rules, iteration profiles, password
// KDF and credential-record validation.

export const PASSWORD_ALGORITHM = 'pbkdf2-sha256';
export const PASSWORD_PREHASH_HMAC_SHA256 = 'hmac-sha256';
export const CREDENTIAL_RECORD_VERSION_LEGACY = 1;
export const CREDENTIAL_RECORD_VERSION = 2;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;
export const RECOMMENDED_PASSWORD_LENGTH = 16;
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 64;
export const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{3,64}$/;
export const DEFAULT_ADMIN_USERNAME = 'admin';
export const PASSWORD_POLICY_MESSAGE = '密码至少 12 位，且必须包含大写字母、小写字母、数字和特殊符号';

// The free Workers plan allows ~10 ms CPU per request. The free profile keeps
// the PBKDF2 cost at 50k (measured ~5-8 ms in WebCrypto) and relies on the
// keyed HMAC-SHA256 pre-hash (ADMIN_PASSWORD_PEPPER) to make a leaked D1 hash
// useless without the Worker secret. The paid/hardened profile raises the
// PBKDF2 target to 600k on top of the keyed pre-hash. A valid explicit
// ADMIN_PASSWORD_ITERATIONS value overrides the selected profile.
export const PASSWORD_ITERATIONS_MIN = 50_000;
export const PASSWORD_ITERATIONS_MAX = 1_000_000;
export const PASSWORD_ITERATIONS_FREE = 50_000;
export const PASSWORD_ITERATIONS_PAID = 600_000;
export const PASSWORD_ITERATIONS_DEFAULT = PASSWORD_ITERATIONS_FREE;
export const PASSWORD_PROFILE_ENV = 'ADMIN_PASSWORD_PROFILE';
export const PASSWORD_ITERATIONS_ENV = 'ADMIN_PASSWORD_ITERATIONS';
export const ADMIN_PASSWORD_PEPPER_ENV = 'ADMIN_PASSWORD_PEPPER';
export const PREVIOUS_ADMIN_PASSWORD_PEPPER_ENV = 'PREVIOUS_ADMIN_PASSWORD_PEPPER';
export const ADMIN_PASSWORD_PEPPER_MIN_LENGTH = 32;
export const PASSWORD_PROFILES = Object.freeze({
  free: Object.freeze({ name: 'free', iterations: PASSWORD_ITERATIONS_FREE, hardened: false }),
  paid: Object.freeze({ name: 'paid', iterations: PASSWORD_ITERATIONS_PAID, hardened: true }),
});

const PASSWORD_PREHASH_CONTEXT = 'nie-sla:admin-credential:v2';
const SALT_BYTES = 16;
const PASSWORD_HASH_BYTES = 32;
const SALT_PATTERN = /^[A-Za-z0-9+/]{20,}={0,2}$/;
const HASH_PATTERN = /^[A-Za-z0-9+/]{40,}={0,2}$/;
const PEPPER_ID_PATTERN = /^[a-f0-9]{16}$/;

export class CredentialPolicyError extends Error {
  constructor(message, { code = 'credential_policy', status = 400 } = {}) {
    super(message);
    this.name = 'CredentialPolicyError';
    this.code = code;
    this.status = status;
  }
}

export class CredentialConfigError extends CredentialPolicyError {
  constructor(message, { code = 'credential_config' } = {}) {
    super(message, { code, status: 503 });
    this.name = 'CredentialConfigError';
  }
}

export function constantTimeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return diff === 0;
}

export function normalizeUsername(value) {
  const username = String(value || '').trim();
  return USERNAME_PATTERN.test(username) ? username : '';
}

export function isValidUsername(value) {
  return Boolean(normalizeUsername(value));
}

export function assertValidUsername(value) {
  const username = normalizeUsername(value);
  if (!username) {
    throw new CredentialPolicyError(`账号需为 ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} 位字母、数字或 . _ @ -`, { code: 'invalid_username' });
  }
  return username;
}

function assertPasswordComplexity(password) {
  const value = String(password ?? '');
  if (value.length < MIN_PASSWORD_LENGTH
    || value.length > MAX_PASSWORD_LENGTH
    || !/[a-z]/.test(value)
    || !/[A-Z]/.test(value)
    || !/[0-9]/.test(value)
    || !/[^A-Za-z0-9]/.test(value)) {
    throw new CredentialPolicyError(PASSWORD_POLICY_MESSAGE, { code: 'weak_password' });
  }
  return value;
}

function assertPasswordNotUsername(password, username) {
  const normalizedUsername = normalizeUsername(username) || String(username || '').trim();
  if (normalizedUsername && constantTimeEqual(normalizedUsername.toLowerCase(), String(password || '').toLowerCase())) {
    throw new CredentialPolicyError('密码不能与账号相同', { code: 'password_equals_username' });
  }
}

export function assertPasswordPolicy(password, { username = '' } = {}) {
  const value = assertPasswordComplexity(password);
  assertPasswordNotUsername(value, username);
  return value;
}

// Validation order matches the account form: username, password complexity,
// confirmation, then the password-must-differ-from-username rule.
export function assertNewAdminCredentials(username, password, confirmation) {
  const normalizedUsername = assertValidUsername(username);
  const value = assertPasswordComplexity(password);
  if (value !== String(confirmation ?? '')) {
    throw new CredentialPolicyError('两次输入的新密码不一致', { code: 'password_mismatch' });
  }
  assertPasswordNotUsername(value, normalizedUsername);
  return { username: normalizedUsername, password: value };
}

export function envAdminUsername(env) {
  const raw = String(env?.ADMIN_USERNAME ?? '').trim();
  return raw || DEFAULT_ADMIN_USERNAME;
}

function envAdminPasswordField(env) {
  return String(env?.ADMIN_PASSWORD || '') ? 'ADMIN_PASSWORD' : 'ADMIN_TOKEN';
}

function envAdminPasswordValue(env) {
  return String(env?.ADMIN_PASSWORD || env?.ADMIN_TOKEN || '');
}

// Resolve the environment-provided administrator credential (ADMIN_PASSWORD,
// with the legacy ADMIN_TOKEN fallback). A configured but weak/short password
// fails closed with an actionable configuration error; it never authenticates.
export function resolveEnvAdminCredential(env) {
  const password = envAdminPasswordValue(env);
  if (!password) return null;
  const username = envAdminUsername(env);
  if (normalizeUsername(username) !== username) {
    throw new CredentialConfigError(`ADMIN_USERNAME 配置无效：需为 ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} 位字母、数字或 . _ @ -。`, { code: 'env_username_policy' });
  }
  const field = envAdminPasswordField(env);
  try {
    assertPasswordPolicy(password, { username });
  } catch (error) {
    if (error instanceof CredentialPolicyError) {
      const action = field === 'ADMIN_TOKEN'
        ? '请更新 Worker Secret ADMIN_PASSWORD（或兼容的 ADMIN_TOKEN）'
        : '请更新 Worker Secret ADMIN_PASSWORD';
      throw new CredentialConfigError(
        `管理员环境凭据 ${field} 不符合密码策略：${error.message}。${action}，或运行 reset-admin 写入符合策略的 DB 凭据。`,
        { code: 'env_password_policy' },
      );
    }
    throw error;
  }
  return { username, password, source: 'env' };
}

function parseIterations(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed < PASSWORD_ITERATIONS_MIN || parsed > PASSWORD_ITERATIONS_MAX) return null;
  return parsed;
}

export function resolvePasswordProfile(env = {}) {
  const raw = String(env?.[PASSWORD_PROFILE_ENV] ?? '').trim().toLowerCase();
  if (!raw || raw === 'free') return PASSWORD_PROFILES.free;
  if (raw === 'paid' || raw === 'hardened') return PASSWORD_PROFILES.paid;
  throw new CredentialConfigError(`${PASSWORD_PROFILE_ENV} 配置无效：可选 free、paid 或 hardened。`, { code: 'invalid_password_profile' });
}

export function resolvePasswordIterations(env = {}, options = {}) {
  const explicit = parseIterations(options?.iterations);
  if (explicit !== null) return explicit;
  const configured = parseIterations(env?.[PASSWORD_ITERATIONS_ENV]);
  if (configured !== null) return configured;
  return resolvePasswordProfile(env).iterations;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value ?? '')));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Non-secret key identifier stored in version 2 records so rotation knows
// which configured pepper to use without exposing the pepper itself.
export async function pepperId(pepper) {
  return (await sha256Hex(String(pepper ?? '').trim())).slice(0, 16);
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function readConfiguredPepper(env, name) {
  const raw = String(env?.[name] ?? '').trim();
  if (!raw) return { configured: false, value: '', tooShort: false };
  if (raw.length < ADMIN_PASSWORD_PEPPER_MIN_LENGTH) return { configured: true, value: '', tooShort: true };
  return { configured: true, value: raw, tooShort: false };
}

function sharesAdminPassword(value, env) {
  const adminPassword = envAdminPasswordValue(env);
  return Boolean(adminPassword) && (value === adminPassword || value === adminPassword.trim());
}

function missingPepperMessage() {
  return `缺少可用的 ${ADMIN_PASSWORD_PEPPER_ENV}：请配置至少 ${ADMIN_PASSWORD_PEPPER_MIN_LENGTH} 位随机字符的 Worker Secret（本地运行 reset-admin 时设置同名环境变量），用于管理员凭据的密钥化预哈希。`;
}

async function resolveCreationPepper(env, explicitPepper = '') {
  let value = '';
  if (typeof explicitPepper === 'string' && explicitPepper.trim()) {
    value = explicitPepper.trim();
    if (value.length < ADMIN_PASSWORD_PEPPER_MIN_LENGTH) {
      throw new CredentialConfigError(missingPepperMessage(), { code: 'pepper_missing' });
    }
    if (sharesAdminPassword(value, env)) {
      throw new CredentialConfigError(`${ADMIN_PASSWORD_PEPPER_ENV} 必须独立于管理员密码，不能与 ADMIN_PASSWORD 相同。`, { code: 'pepper_reused' });
    }
    return value;
  }
  const current = readConfiguredPepper(env, ADMIN_PASSWORD_PEPPER_ENV);
  if (!current.configured) return '';
  if (current.tooShort) throw new CredentialConfigError(missingPepperMessage(), { code: 'pepper_missing' });
  if (sharesAdminPassword(current.value, env)) {
    throw new CredentialConfigError(`${ADMIN_PASSWORD_PEPPER_ENV} 必须独立于管理员密码，不能与 ADMIN_PASSWORD 相同。`, { code: 'pepper_reused' });
  }
  return current.value;
}

async function resolveCandidatePeppers(env) {
  const out = [];
  for (const [name, source] of [
    [ADMIN_PASSWORD_PEPPER_ENV, 'current'],
    [PREVIOUS_ADMIN_PASSWORD_PEPPER_ENV, 'previous'],
  ]) {
    const read = readConfiguredPepper(env, name);
    if (!read.configured || read.tooShort) continue;
    if (out.some((entry) => entry.value === read.value)) continue;
    out.push({ value: read.value, source, id: await pepperId(read.value) });
  }
  return out;
}

async function derivePbkdf2(passwordBytes, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', passwordBytes, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    PASSWORD_HASH_BYTES * 8,
  ));
}

async function deriveLegacyPasswordHash(password, salt, iterations) {
  return derivePbkdf2(new TextEncoder().encode(String(password ?? '')), salt, iterations);
}

async function derivePepperedPasswordHash(password, salt, iterations, pepper) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(pepper)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = new TextEncoder().encode(`${PASSWORD_PREHASH_CONTEXT}\u0000${String(password ?? '')}`);
  const prehashed = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  return derivePbkdf2(prehashed, salt, iterations);
}

// Create a credential record. Version 2 records use a keyed HMAC-SHA256
// pre-hash with ADMIN_PASSWORD_PEPPER before PBKDF2 and therefore require a
// configured pepper. `requirePepper: false` is reserved for transparent
// upgrades of legacy version 1 records when no pepper is configured; it can
// only produce a legacy version 1 record in that case.
export async function createCredentialRecord(username, password, options = {}) {
  const normalizedUsername = assertValidUsername(username);
  const env = options.env || {};
  const iterations = resolvePasswordIterations(env, options);
  const pepper = await resolveCreationPepper(env, options.pepper || '');
  if (!pepper && options.requirePepper !== false) {
    throw new CredentialConfigError(missingPepperMessage(), { code: 'pepper_missing' });
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const prehashed = Boolean(pepper);
  const passwordHash = prehashed
    ? await derivePepperedPasswordHash(password, salt, iterations, pepper)
    : await deriveLegacyPasswordHash(password, salt, iterations);
  const record = {
    version: prehashed ? CREDENTIAL_RECORD_VERSION : CREDENTIAL_RECORD_VERSION_LEGACY,
    username: normalizedUsername,
    algorithm: PASSWORD_ALGORITHM,
  };
  if (prehashed) record.prehash = PASSWORD_PREHASH_HMAC_SHA256;
  record.iterations = iterations;
  record.salt = bytesToBase64(salt);
  record.password_hash = bytesToBase64(passwordHash);
  if (prehashed) record.pepper_id = await pepperId(pepper);
  record.updated_at = Math.floor(Date.now() / 1000);
  return record;
}

// Validate a new/updated administrator credential and create its version 2
// record. Every API and reset-CLI path that sets a password goes through here.
export async function createAdminCredentialRecord(username, password, options = {}) {
  const normalizedUsername = assertValidUsername(username);
  const value = assertPasswordPolicy(password, { username: normalizedUsername });
  return createCredentialRecord(normalizedUsername, value, { ...options, requirePepper: true });
}

export function isValidCredentialRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (record.algorithm !== PASSWORD_ALGORITHM) return false;
  if (normalizeUsername(record.username) !== record.username) return false;
  if (!Number.isInteger(record.iterations)
    || record.iterations < PASSWORD_ITERATIONS_MIN
    || record.iterations > PASSWORD_ITERATIONS_MAX) return false;
  if (!SALT_PATTERN.test(String(record.salt || '')) || !HASH_PATTERN.test(String(record.password_hash || ''))) return false;
  if (record.version === CREDENTIAL_RECORD_VERSION_LEGACY) return true;
  if (record.version === CREDENTIAL_RECORD_VERSION) {
    return record.prehash === PASSWORD_PREHASH_HMAC_SHA256 && PEPPER_ID_PATTERN.test(String(record.pepper_id || ''));
  }
  return false;
}

// Verify a password against a version 1 (plain PBKDF2) or version 2 (pepper
// pre-hash + PBKDF2) record. Missing/mismatched peppers for version 2 records
// are a configuration error rather than a wrong password so the operator gets
// an actionable failure instead of an unexplained lockout.
export async function verifyCredentialPassword(password, record, env = {}) {
  if (!isValidCredentialRecord(record)) return false;
  try {
    const salt = base64ToBytes(record.salt);
    let actual;
    if (record.version === CREDENTIAL_RECORD_VERSION_LEGACY) {
      actual = await deriveLegacyPasswordHash(password, salt, record.iterations);
    } else {
      const candidates = await resolveCandidatePeppers(env);
      const match = candidates.find((candidate) => constantTimeEqual(candidate.id, record.pepper_id));
      if (!match) {
        throw new CredentialConfigError(
          `管理员凭据需要匹配的 ${ADMIN_PASSWORD_PEPPER_ENV}，但当前配置缺失、过短或不匹配。请恢复原 pepper，配置 ${PREVIOUS_ADMIN_PASSWORD_PEPPER_ENV} 完成轮换，或运行 reset-admin 重置管理员密码。`,
          { code: 'pepper_unavailable' },
        );
      }
      actual = await derivePepperedPasswordHash(password, salt, record.iterations, match.value);
    }
    return constantTimeEqual(bytesToBase64(actual), record.password_hash);
  } catch (error) {
    if (error instanceof CredentialPolicyError) throw error;
    return false;
  }
}

// Decide how a successfully-verified DB record should be upgraded: legacy
// version 1 records move to version 2 (pepper + target iterations) as soon as
// a valid current pepper exists; version 2 records rotate to the current
// pepper and/or raise iterations to the selected profile. Upgrades never lower
// an existing iteration count. Without a usable current pepper only a legacy
// version 1 record can still be upgraded to a higher PBKDF2 cost.
export async function planCredentialUpgrade(record, env = {}, options = {}) {
  const targetIterations = resolvePasswordIterations(env, options);
  const storedIterations = Math.floor(Number(record?.iterations || 0));
  const nextIterations = Math.max(storedIterations, targetIterations);
  const current = readConfiguredPepper(env, ADMIN_PASSWORD_PEPPER_ENV);
  const currentPepper = current.configured && !current.tooShort && !sharesAdminPassword(current.value, env) ? current.value : '';
  if (currentPepper) {
    const id = await pepperId(currentPepper);
    const needed = record?.version !== CREDENTIAL_RECORD_VERSION
      || record?.prehash !== PASSWORD_PREHASH_HMAC_SHA256
      || record?.pepper_id !== id
      || storedIterations < targetIterations;
    return { needed, version: CREDENTIAL_RECORD_VERSION, iterations: nextIterations, pepper: currentPepper, pepper_id: id };
  }
  const needed = record?.version === CREDENTIAL_RECORD_VERSION_LEGACY && storedIterations < targetIterations;
  return { needed, version: CREDENTIAL_RECORD_VERSION_LEGACY, iterations: nextIterations, pepper: '', pepper_id: '' };
}
