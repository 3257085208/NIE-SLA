import { nowSec, sanitizeAgentId, sha256Hex, bytesToBase64, base64ToBytes } from './utils.js';

const CIPHERTEXT_PREFIX = 'enc:v1:';
const TOKEN_PREFIX = 'nst_';
const TOKEN_BYTES = 32;
const SUBJECT_TYPES = new Set(['agent', 'latency']);
const credentialTouchCaches = new WeakMap();

export async function getOrCreateAgentToken(env, subjectType, subjectId) {
  const subject = normalizeSubject(subjectType, subjectId);
  if (!env.DB) throw new Error('生成节点 Token 需要 D1 数据库');

  const existing = await readCredential(env, subject.type, subject.id);
  if (existing?.token_hash && existing?.token_ciphertext) return decryptCredential(existing, env, subject);

  const legacy = await legacyScopedToken(env, subject.type, subject.id);
  if (legacy) return legacy;

  const token = randomToken();
  const now = nowSec();
  const ciphertext = await encryptToken(token, env, subject);
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare(`INSERT OR IGNORE INTO agent_credentials
    (subject_type, subject_id, token_hash, token_ciphertext, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(subject.type, subject.id, tokenHash, ciphertext, now, now)
    .run();

  const stored = await readCredential(env, subject.type, subject.id);
  if (!stored) throw new Error('保存节点 Token 失败');
  return decryptCredential(stored, env, subject);
}

// Re-install helper: returns the live credential, or issues a fresh one when
// the stored ciphertext can no longer be decrypted (for example after the
// deployment key was rotated during a migration). Only the install-command
// paths use this — reading tokens for display keeps the protective failure.
export async function getOrCreateAgentTokenForReinstall(env, subjectType, subjectId) {
  try {
    return { token: await getOrCreateAgentToken(env, subjectType, subjectId), rotated: false };
  } catch (error) {
    if (!/无法读取现有节点 Token/.test(String(error?.message || error))) throw error;
    return await rotateAgentCredential(env, subjectType, subjectId);
  }
}

// Issues a replacement credential for an existing subject and stores the new
// hash + ciphertext (the previous token stops authenticating immediately).
export async function rotateAgentCredential(env, subjectType, subjectId) {
  const subject = normalizeSubject(subjectType, subjectId);
  const token = randomToken();
  const now = nowSec();
  const ciphertext = await encryptToken(token, env, subject);
  const tokenHash = await sha256Hex(token);
  const updated = await env.DB.prepare(`UPDATE agent_credentials SET token_hash = ?, token_ciphertext = ?, updated_at = ? WHERE subject_type = ? AND subject_id = ?`)
    .bind(tokenHash, ciphertext, now, subject.type, subject.id)
    .run();
  if (Number(updated?.meta?.changes || 0) === 0) {
    await env.DB.prepare(`INSERT OR IGNORE INTO agent_credentials
      (subject_type, subject_id, token_hash, token_ciphertext, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(subject.type, subject.id, tokenHash, ciphertext, now, now)
      .run();
  }
  return { token, needsMigration: false, rotated: true };
}

export async function verifyAgentCredential(env, subjectType, subjectId, token) {
  const subject = normalizeSubject(subjectType, subjectId);
  const presented = String(token || '').trim();
  if (!presented || !env.DB) return false;
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(`SELECT token_hash FROM agent_credentials
    WHERE subject_type = ? AND subject_id = ?`)
    .bind(subject.type, subject.id)
    .first()
    .catch(() => null);
  if (!row?.token_hash || !constantTimeEqual(hash, row.token_hash)) return false;
  await touchCredential(env, subject.type, subject.id);
  return true;
}

// Legacy AGENT_TOKEN-derived credentials are only a migration bridge. Once a
// subject has a row (including a rotated/restored credential), that row owns
// the live token and the derived value must never be accepted again.
export async function hasAgentCredentialRecord(env, subjectType, subjectId) {
  if (!env?.DB) return false;
  const subject = normalizeSubject(subjectType, subjectId);
  const row = await env.DB.prepare(`SELECT 1 AS ok FROM agent_credentials
    WHERE subject_type = ? AND subject_id = ? LIMIT 1`)
    .bind(subject.type, subject.id)
    .first()
    .catch(() => ({ ok: 1 }));
  // A failed credential-table read must not reopen the legacy bridge: keep the
  // target on the database credential path and fail closed for older tokens.
  return Boolean(row?.ok);
}

export async function findAgentCredential(env, token) {
  const presented = String(token || '').trim();
  if (!presented || !env.DB) return null;
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(`SELECT subject_id, token_hash FROM agent_credentials
    WHERE subject_type = 'agent' AND token_hash = ? LIMIT 1`)
    .bind(hash)
    .first()
    .catch(() => null);
  if (!row?.subject_id || !constantTimeEqual(hash, row.token_hash)) return null;
  await touchCredential(env, 'agent', row.subject_id);
  return { agent_id: String(row.subject_id) };
}

export async function findEnabledAgentCredential(env, token) {
  return findEnabledCredential(env, 'agent', token, 'targets', 'agent_id');
}

export async function findLatencyCredential(env, token) {
  const presented = String(token || '').trim();
  if (!presented || !env.DB) return null;
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(`SELECT subject_id, token_hash FROM agent_credentials
    WHERE subject_type = 'latency' AND token_hash = ? LIMIT 1`)
    .bind(hash)
    .first()
    .catch(() => null);
  if (!row?.subject_id || !constantTimeEqual(hash, row.token_hash)) return null;
  await touchCredential(env, 'latency', row.subject_id);
  return { node_id: String(row.subject_id) };
}

export async function findEnabledLatencyCredential(env, token) {
  return findEnabledCredential(env, 'latency', token, 'latency_agents', 'node_id');
}

export async function verifyEnabledAgentCredential(env, subjectType, subjectId, token) {
  const subject = normalizeSubject(subjectType, subjectId);
  const presented = String(token || '').trim();
  if (!presented || !env.DB) return false;
  const hash = await sha256Hex(presented);
  const table = subject.type === 'agent' ? 'targets' : 'latency_agents';
  const row = await env.DB.prepare(`SELECT c.token_hash FROM agent_credentials c
    JOIN ${table} t ON t.id = c.subject_id AND t.enabled = 1
    WHERE c.subject_type = ? AND c.subject_id = ? AND c.token_hash = ? LIMIT 1`)
    .bind(subject.type, subject.id, hash)
    .first()
    .catch(() => null);
  if (!row?.token_hash || !constantTimeEqual(hash, row.token_hash)) return false;
  await touchCredential(env, subject.type, subject.id);
  return true;
}

async function findEnabledCredential(env, subjectType, token, table, field) {
  const presented = String(token || '').trim();
  if (!presented || !env.DB) return null;
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(`SELECT c.subject_id, c.token_hash, t.id AS enabled_target_id FROM agent_credentials c
    LEFT JOIN ${table} t ON t.id = c.subject_id AND t.enabled = 1
    WHERE c.subject_type = ? AND c.token_hash = ? LIMIT 1`)
    .bind(subjectType, hash)
    .first()
    .catch(() => null);
  if (!row?.subject_id || !row?.token_hash || !constantTimeEqual(hash, row.token_hash)) return null;
  await touchCredential(env, subjectType, row.subject_id);
  return { [field]: String(row.subject_id), target_enabled: Boolean(row.enabled_target_id) };
}

export async function exportAgentTokens(env) {
  if (!env.DB) throw new Error('导出节点凭据需要 D1 数据库');
  const result = await env.DB.prepare(`SELECT subject_type, subject_id, token_hash, token_ciphertext
    FROM agent_credentials ORDER BY subject_type, subject_id`).all();
  const tokens = [];
  for (const row of result.results || []) {
    const subject = normalizeSubject(row.subject_type, row.subject_id);
    const token = await decryptCredential(row, env, subject);
    tokens.push({ subject_type: subject.type, subject_id: subject.id, token });
  }
  return tokens;
}

export async function restoreAgentTokens(env, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  if (!env.DB) throw new Error('恢复节点凭据需要 D1 数据库');
  const statements = [];
  const seen = new Set();
  const now = nowSec();
  for (const row of rows.slice(0, 10_000)) {
    const subject = normalizeSubject(row?.subject_type, row?.subject_id);
    const token = String(row?.token || '').trim();
    if (!/^nst_[a-f0-9]{48}(?:[a-f0-9]{16})?$/.test(token)) throw new Error(`节点 ${subject.id} 的备份 Token 格式无效`);
    const key = `${subject.type}:${subject.id}`;
    if (seen.has(key)) throw new Error(`节点 ${subject.id} 的备份凭据重复`);
    seen.add(key);
    statements.push(env.DB.prepare(`INSERT INTO agent_credentials
      (subject_type, subject_id, token_hash, token_ciphertext, created_at, updated_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(subject_type, subject_id) DO UPDATE SET
        token_hash = excluded.token_hash,
        token_ciphertext = excluded.token_ciphertext,
        updated_at = excluded.updated_at`)
      .bind(
        subject.type,
        subject.id,
        await sha256Hex(token),
        await encryptToken(token, env, subject),
        now,
        now,
      ));
  }
  for (let offset = 0; offset < statements.length; offset += 50) {
    await env.DB.batch(statements.slice(offset, offset + 50));
  }
  return statements.length;
}

export async function migrateAgentCredentialEncryption(env) {
  if (!primaryEncryptionMaterial(env)) throw new Error('缺少 TOTP_ENCRYPTION_KEY');
  if (!env.DB) throw new Error('迁移节点凭据需要 D1 数据库');
  const result = await env.DB.prepare(`SELECT subject_type, subject_id, token_hash, token_ciphertext
    FROM agent_credentials ORDER BY subject_type, subject_id`).all();
  let migrated = 0;
  for (const row of result.results || []) {
    const subject = normalizeSubject(row.subject_type, row.subject_id);
    const decrypted = await decryptCredentialValue(row, env, subject);
    if (decrypted.migrated) migrated += 1;
  }
  return { total: (result.results || []).length, migrated };
}

// Shared envelope helpers for other per-node secrets.  The value is always
// encrypted with the primary TOTP material for writes and can be read with
// the same rotation/legacy candidates as Agent credentials.  The scope is
// included in AES-GCM additional data so ciphertext from one subject cannot
// be replayed for another.
export async function encryptScopedSecret(value, env, scope) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: scopedSecretBytes(scope) },
    await encryptionKey(requirePrimaryEncryptionMaterial(env), ['encrypt']),
    new TextEncoder().encode(String(value ?? '')),
  ));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return CIPHERTEXT_PREFIX + bytesToBase64(combined);
}

export async function decryptScopedSecret(value, env, scope) {
  const stored = String(value || '');
  if (!stored.startsWith(CIPHERTEXT_PREFIX)) throw new Error('受保护配置密文格式无效');
  const combined = base64ToBytes(stored.slice(CIPHERTEXT_PREFIX.length));
  if (combined.length <= 12) throw new Error('受保护配置密文无效');
  let lastError = null;
  for (const candidate of encryptionMaterials(env)) {
    try {
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: combined.slice(0, 12), additionalData: scopedSecretBytes(scope) },
        await encryptionKey(candidate.material, ['decrypt']),
        combined.slice(12),
      );
      return {
        value: new TextDecoder().decode(decrypted),
        needsMigration: candidate.source !== 'primary',
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('没有可用的受保护配置加密材料');
}

export async function legacyScopedToken(env, subjectType, subjectId) {
  const configured = String(env.AGENT_TOKEN || '').trim();
  if (!configured) return '';
  const subject = normalizeSubject(subjectType, subjectId);
  const scopedId = subject.type === 'latency' ? `latency:${subject.id}` : subject.id;
  return `${TOKEN_PREFIX}${(await sha256Hex(`${configured}:${scopedId}`)).slice(0, 48)}`;
}

async function readCredential(env, subjectType, subjectId) {
  return env.DB.prepare(`SELECT token_hash, token_ciphertext FROM agent_credentials
    WHERE subject_type = ? AND subject_id = ?`)
    .bind(subjectType, subjectId)
    .first()
    .catch(() => null);
}

async function decryptCredential(row, env, subject) {
  try {
    return (await decryptCredentialValue(row, env, subject)).token;
  } catch (err) {
    throw new Error(`无法读取现有节点 Token，请检查节点凭据加密密钥或管理员密码；为避免在线节点失效，系统未自动轮换 Token。${err?.message ? ` ${err.message}` : ''}`);
  }
}

async function decryptCredentialValue(row, env, subject) {
  try {
    const decrypted = await decryptToken(row.token_ciphertext, env, subject);
    const hash = await sha256Hex(decrypted.token);
    if (!constantTimeEqual(hash, row.token_hash)) throw new Error('节点 Token 完整性校验失败');
    let migrated = false;
    if (decrypted.needsMigration && primaryEncryptionMaterial(env)) {
      await env.DB.prepare(`UPDATE agent_credentials SET token_ciphertext = ?, updated_at = ?
        WHERE subject_type = ? AND subject_id = ?`)
        .bind(await encryptToken(decrypted.token, env, subject), nowSec(), subject.type, subject.id)
        .run();
      migrated = true;
    }
    return { token: decrypted.token, migrated };
  } catch (err) {
    throw err;
  }
}

async function encryptToken(token, env, subject) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: subjectBytes(subject) },
    await encryptionKey(requirePrimaryEncryptionMaterial(env), ['encrypt']),
    new TextEncoder().encode(token),
  ));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return CIPHERTEXT_PREFIX + bytesToBase64(combined);
}

async function decryptToken(value, env, subject) {
  const stored = String(value || '');
  if (!stored.startsWith(CIPHERTEXT_PREFIX)) throw new Error('节点 Token 密文格式无效');
  const combined = base64ToBytes(stored.slice(CIPHERTEXT_PREFIX.length));
  if (combined.length <= 12) throw new Error('节点 Token 密文无效');
  let lastError = null;
  for (const candidate of encryptionMaterials(env)) {
    try {
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: combined.slice(0, 12), additionalData: subjectBytes(subject) },
        await encryptionKey(candidate.material, ['decrypt']),
        combined.slice(12),
      );
      return {
        token: new TextDecoder().decode(decrypted),
        needsMigration: candidate.source !== 'primary',
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('没有可用的节点凭据加密材料');
}

function primaryEncryptionMaterial(env) {
  return String(env.TOTP_ENCRYPTION_KEY || '').trim();
}

function requirePrimaryEncryptionMaterial(env) {
  const material = primaryEncryptionMaterial(env);
  if (!material) throw new Error('生成或更新节点 Token 需要配置长期 TOTP_ENCRYPTION_KEY');
  return material;
}

function encryptionMaterials(env) {
  const candidates = [
    { material: primaryEncryptionMaterial(env), source: 'primary' },
    { material: String(env.PREVIOUS_ENCRYPTION_KEY || '').trim(), source: 'previous' },
    { material: String(env.ADMIN_PASSWORD || '').trim(), source: 'legacy_admin_password' },
    { material: String(env.ADMIN_TOKEN || '').trim(), source: 'legacy_admin_token' },
  ];
  return candidates.filter((candidate, index) => candidate.material
    && candidates.findIndex((entry) => entry.material === candidate.material) === index);
}

async function encryptionKey(material, usages) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM', length: 256 }, false, usages);
}

function normalizeSubject(subjectType, subjectId) {
  const type = String(subjectType || '').trim().toLowerCase();
  const id = sanitizeAgentId(subjectId);
  if (!SUBJECT_TYPES.has(type) || !id) throw new Error('节点凭据标识无效');
  return { type, id };
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  return TOKEN_PREFIX + Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

function subjectBytes(subject) {
  return new TextEncoder().encode(`nie-sla:${subject.type}:${subject.id}`);
}

function scopedSecretBytes(scope) {
  return new TextEncoder().encode(`nie-sla:scoped:${String(scope || '').slice(0, 256)}`);
}

async function touchCredential(env, subjectType, subjectId) {
  const now = nowSec();
  const interval = Math.max(3600, Math.min(86400, Number(env.AGENT_CREDENTIAL_TOUCH_SEC || 21600)));
  const database = env?.DB;
  if (!database || (typeof database !== 'object' && typeof database !== 'function')) return;
  let cache = credentialTouchCaches.get(database);
  if (!cache) {
    cache = { last: new Map(), pending: new Map() };
    credentialTouchCaches.set(database, cache);
  }
  const key = `${subjectType}:${subjectId}`;
  const last = cache.last.get(key);
  // The SQL predicate cannot become true again before this same interval.
  if (last && Date.now() - last < interval * 1000) return;
  const pending = cache.pending.get(key);
  if (pending) return pending;

  const promise = (async () => {
    try {
      await database.prepare(`UPDATE agent_credentials SET last_used_at = ?
        WHERE subject_type = ? AND subject_id = ?
          AND (last_used_at IS NULL OR last_used_at <= ?)`)
        .bind(now, subjectType, subjectId, now - interval)
        .run();
      cache.last.set(key, Date.now());
    } catch (_) {
      // Preserve the previous best-effort audit semantics: auth must not fail
      // merely because the optional last-used timestamp could not be updated.
    } finally {
      cache.pending.delete(key);
    }
  })();
  cache.pending.set(key, promise);
  return promise;
}

function constantTimeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) diff |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  return diff === 0;
}
