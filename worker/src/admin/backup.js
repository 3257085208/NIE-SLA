import { ApiError, safeJson } from '../auth.js';
import { bytesToBase64, base64ToBytes, sanitizeAgentId } from '../utils.js';
import { decryptScopedSecret, encryptScopedSecret, exportAgentTokens, restoreAgentTokens } from '../agent-credentials.js';
import { decryptSecretValue, encryptSecretValue, ENCRYPTED_SECRET_PREFIX, revokeAllAdminSessions } from '../totp.js';
import { verifyCurrentAdminPassword } from '../admin-auth.js';
import { writeR2Json } from '../storage.js';
import { getTurnstileSecret } from './settings.js';

const BACKUP_SCHEMA = 'nie-sla-backup-v1';
const D1_BATCH_SIZE = 50;
const BACKUP_PBKDF2_ITERATIONS = 100_000;
const RECOVERABLE_SECRET_MATERIAL_VERSION = 2;
const NQ_IMAGE_TOKEN_CONTEXT = new TextEncoder().encode('NIE-SLA:nq-image-host-token:v1');
const PORTABLE_TABLES = ['targets', 'ping_targets', 'latency_agents', 'proxy_targets'];
const SENSITIVE_TABLES = ['agent_credentials', 'proxy_target_secrets'];
const RUNTIME_TABLES = [
  'latest_status', 'check_buckets', 'incident_events', 'alert_state',
  'agent_metrics_state', 'agent_metrics_history', 'agent_daily_availability',
  'agent_traffic_monthly', 'agent_traffic_daily', 'ping_history', 'agent_tasks',
  'agent_install_tickets',
];
// Explicit allowlist: a new app_meta key is private until it is deliberately
// classified as shareable configuration below. Runtime markers, leases, cached
// derived data and credentials are intentionally absent.
const PORTABLE_META_KEYS = new Set([
  'admin_path',
  'agent_ping_interval_sec',
  'agent_report_interval',
  'agent_retention_hours',
  'agent_auto_update',
  'agent_public_base',
  'frontend_appearance',
  'geoip_provider',
  'geoip_custom_url',
  'latency_cloudflare_color',
  'turnstile_site_key',
  'turnstile_enabled',
  'cf_usage_account_tag',
  'themes:registry:v1',
  'themes:builtin-state:v1',
  'extensions:registry:v1',
]);
const TOTP_ENCRYPTED_META_KEYS = new Set([
  'totp_secret',
  'totp_pending_secret',
  'cf_usage_api_token',
  'turnstile_secret_key',
]);
const ALERT_ENCRYPTED_META_KEYS = new Set([
  'alert_telegram_bot_token',
  'alert_resend_api_key',
  'alert_channel_secrets',
]);
const NQ_ENCRYPTED_META_KEYS = new Set(['nq_image_host_token']);
const RAW_SENSITIVE_META_KEYS = new Set([
  'admin_credentials_v1',
  'alert_settings',
  'nq_image_host_settings',
]);
const SENSITIVE_META_KEYS = new Set([
  ...TOTP_ENCRYPTED_META_KEYS,
  ...ALERT_ENCRYPTED_META_KEYS,
  ...NQ_ENCRYPTED_META_KEYS,
  ...RAW_SENSITIVE_META_KEYS,
]);
// Portable keys that can alter the login/update supply chain or inject
// same-origin HTML/JS. They are skipped unless the caller explicitly requests
// privileged restore and re-authenticates with the current admin password.
const PROTECTED_PORTABLE_META_KEYS = new Set(['admin_path', 'agent_public_base', 'frontend_appearance']);
const MAX_RESTORE_TOTAL_ROWS = 20_000;
const MAX_RESTORE_ROWS_PER_TABLE = 10_000;

export async function exportBackup(request, env) {
  const body = request.method === 'POST' ? await safeJson(request, 32 * 1024).catch(() => ({})) : {};
  const includeSecrets = body?.include_secrets === true;
  const password = String(body?.password || '');
  if (includeSecrets && password.length < 10) throw new ApiError(400, '敏感备份密码至少需要 10 位');

  const portable = {};
  for (const table of PORTABLE_TABLES) portable[table] = await tableRows(env, table);
  const metaRows = await tableRows(env, 'app_meta');
  portable.app_meta = metaRows.filter(row => isPortableMetaKey(row.key));
  const archive = {
    schema: BACKUP_SCHEMA,
    version: 1,
    created_at: new Date().toISOString(),
    source: 'NIE-SLA',
    portable,
    history: {
      included: false,
      note: 'D1/R2 历史数据未写入便携 JSON；同账号迁移请复用原 D1 与 R2 绑定。',
    },
  };
  if (includeSecrets) {
    const sensitive = {
      material_version: RECOVERABLE_SECRET_MATERIAL_VERSION,
      agent_tokens: await exportAgentTokens(env),
      proxy_target_secrets: await exportProxyTargetSecrets(env),
      app_meta: await exportSensitiveMeta(metaRows, env),
    };
    archive.sensitive = await encryptJson(sensitive, password);
    archive.sensitive.compatibility = '节点 Token、代理凭据及加密配置会在恢复时使用新部署的加密材料重新封装；旧格式受保护备份仍可能需要原加密材料。';
  }
  return { ok: true, backup: archive };
}

export async function previewBackup(request) {
  const body = await safeJson(request, 2 * 1024 * 1024);
  const archive = normalizeArchive(body?.backup ?? body);
  validateArchiveShape(archive);
  const sensitive = archive.sensitive ? await decryptJson(archive.sensitive, String(body?.password || '')) : null;
  return {
    ok: true,
    preview: backupPreview(archive, sensitive),
  };
}

export async function restoreBackup(request, env) {
  const body = await safeJson(request, 2 * 1024 * 1024);
  const archive = normalizeArchive(body?.backup);
  validateArchiveShape(archive);
  const mode = body?.mode === 'replace' ? 'replace' : 'merge';
  if (body?.confirm !== 'RESTORE') throw new ApiError(400, '恢复前必须明确确认 RESTORE');
  const portableRows = archive.portable?.app_meta || [];
  const protectedKeysInBackup = portableRows
    .map(row => String(row?.key || ''))
    .filter(key => PROTECTED_PORTABLE_META_KEYS.has(key));
  const explicitSensitive = body?.allow_sensitive_restore === true;
  const sensitiveArchivePresent = Boolean(archive.sensitive);
  const needsPrivilegedApproval = sensitiveArchivePresent || protectedKeysInBackup.length > 0;
  // Replace mode wipes runtime tables and R2 history; privileged restores can
  // replace admin credentials/tokens/update base/appearance. Both require the
  // current administrator's password again, not just the existing session.
  const passwordRecheckRequired = mode === 'replace' || (explicitSensitive && needsPrivilegedApproval);
  if (passwordRecheckRequired) {
    const confirmed = await verifyCurrentAdminPassword(env, String(body?.current_password || ''));
    if (!confirmed) throw new ApiError(403, '恢复敏感配置或替换模式需要当前管理员密码确认');
  }
  const privilegedRestore = explicitSensitive && needsPrivilegedApproval;
  let sensitive = null;
  if (sensitiveArchivePresent && explicitSensitive) {
    sensitive = await decryptJson(archive.sensitive, String(body?.password || ''));
  }
  const recoverableSensitive = isRecoverableSensitive(sensitive);
  const restorablePortableMeta = (rows) => (Array.isArray(rows) ? rows : []).filter((row) => {
    const key = String(row?.key || '');
    if (!isPortableMetaKey(key)) return false;
    if (PROTECTED_PORTABLE_META_KEYS.has(key) && !privilegedRestore) return false;
    return true;
  });
  const before = await captureRestoreState(env);
  const snapshot = await createRestoreSnapshot(env, before);
  const restored = {};
  let runtimeCleanup = null;
  let turnstileWarning = null;
  try {
    if (mode === 'replace') {
      const keys = restorablePortableMeta(portableRows).map(row => String(row.key || ''));
      await runD1Batches(env, [
        ...[...PORTABLE_TABLES].reverse().map(table => env.DB.prepare(`DELETE FROM ${table}`)),
        ...(sensitive ? SENSITIVE_TABLES.map(table => env.DB.prepare(`DELETE FROM ${table}`)) : []),
        ...keys.map(key => env.DB.prepare(`DELETE FROM app_meta WHERE key = ?`).bind(key)),
      ]);
    }
    for (const table of PORTABLE_TABLES) restored[table] = await restoreRows(env, table, archive.portable?.[table]);
    restored.app_meta = await restoreRows(env, 'app_meta', restorablePortableMeta(portableRows));
    if (sensitive) {
      for (const table of SENSITIVE_TABLES) {
        const rows = recoverableSensitive && table === 'proxy_target_secrets'
          ? await rewrapProxyTargetSecrets(env, sensitive?.proxy_target_secrets)
          : sensitive?.[table];
        restored[table] = await restoreRows(env, table, rows);
      }
      restored.agent_tokens = await restoreAgentTokens(env, sensitive?.agent_tokens);
      const metaRows = recoverableSensitive
        ? await rewrapSensitiveMeta(env, sensitive?.app_meta)
        : (sensitive?.app_meta || []).filter(row => SENSITIVE_META_KEYS.has(String(row?.key || '')));
      restored.sensitive_meta = await restoreRows(env, 'app_meta', metaRows);
    }
    turnstileWarning = await reconcileRestoredTurnstile(env, before, sensitive);
    await rebuildCompatibilityTables(env);
    if (mode === 'replace') runtimeCleanup = await clearRuntimeState(env);
    if (privilegedRestore || mode === 'replace') await revokeAllAdminSessions(env);
  } catch (error) {
    let rollbackError = null;
    try {
      await replaceRestoreState(env, before);
      await rebuildCompatibilityTables(env);
    } catch (rollbackFailure) {
      rollbackError = rollbackFailure;
    }
    if (rollbackError) {
      throw new ApiError(500, `恢复失败且自动回滚未完成；加密快照：${snapshot.key || '不可用'}。${String(error?.message || error)}；回滚错误：${String(rollbackError?.message || rollbackError)}`);
    }
    throw new ApiError(500, `恢复失败，原数据已自动回滚。${String(error?.message || error)}`);
  }
  const skipped = {};
  if (sensitiveArchivePresent && !explicitSensitive) {
    skipped.sensitive = { reason: 'explicit_approval_required', message: '敏感凭据/配置默认不恢复；需 allow_sensitive_restore=true 且验证当前管理员密码' };
  }
  if (protectedKeysInBackup.length && !privilegedRestore) {
    skipped.protected_meta_keys = protectedKeysInBackup;
  }
  return {
    ok: true,
    mode,
    restored,
    restore_snapshot: snapshot,
    ...(privilegedRestore ? { privileged_restore: true, sessions_revoked: true } : {}),
    ...(mode === 'replace' ? { sessions_revoked: true } : {}),
    ...(Object.keys(skipped).length ? { skipped } : {}),
    ...(turnstileWarning ? { warnings: [turnstileWarning] } : {}),
    ...(runtimeCleanup ? { runtime_cleanup: runtimeCleanup } : {}),
  };
}

// Portable backups intentionally exclude Turnstile's secret. Restoring an
// enabled flag without the matching secret used to make login fail closed with
// HTTP 503 forever. Keep the setting only when the target already has a usable
// secret for the same site key, or when the optional encrypted backup supplied
// it; otherwise disable the challenge and tell the operator to re-enable it.
async function reconcileRestoredTurnstile(env, before, sensitive) {
  const rows = await tableRows(env, 'app_meta');
  const current = new Map(rows.map((row) => [String(row.key || ''), String(row.value ?? '')]));
  const enabled = /^(?:1|true|yes|on)$/i.test(String(current.get('turnstile_enabled') || '').trim());
  if (!enabled) return null;
  const siteKey = String(current.get('turnstile_site_key') || '').trim();
  const beforeMeta = new Map((before?.app_meta || []).map((row) => [String(row.key || ''), String(row.value ?? '')]));
  const previousSiteKey = String(beforeMeta.get('turnstile_site_key') || '').trim();
  const suppliedSecret = (sensitive?.app_meta || []).some((row) => (
    String(row?.key || '') === 'turnstile_secret_key' && String(row?.value ?? '').trim()
  ));
  if (!siteKey) {
    await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ?')
      .bind('0', Math.floor(Date.now() / 1000), 'turnstile_enabled')
      .run();
    return 'Turnstile 已自动关闭：备份缺少站点 Key，请重新配置后再启用。';
  }
  let readableSecret = false;
  try { readableSecret = Boolean(String(await getTurnstileSecret(env) || '').trim()); } catch (_) {}
  if (suppliedSecret || (readableSecret && previousSiteKey === siteKey)) return null;
  await env.DB.prepare('UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ?')
    .bind('0', Math.floor(Date.now() / 1000), 'turnstile_enabled')
    .run();
  return 'Turnstile 已自动关闭：便携备份不包含可用密钥，原站点密钥与目标实例不匹配或密钥缺失。请重新填写站点密钥和 Secret 后再启用。';
}

async function rebuildCompatibilityTables(env) {
  await env.DB.prepare(`DELETE FROM checks`).run();
  await env.DB.prepare(`DELETE FROM nodes`).run();
  await env.DB.prepare(`INSERT INTO nodes (
    id, legacy_target_id, name, group_name, enabled, sort_order, provider, machine_type, tags,
    ipv4, ipv6, country_code, country, city, location_source, location_updated_at,
    expires_at, price, billing_cycle, currency, traffic_enabled, traffic_quota_gb, traffic_mode,
    traffic_reset_day, alert_enabled, alert_expiry_days, alert_traffic_remaining_percent,
    alert_traffic_remaining_gb, created_at, updated_at
  ) SELECT
    id, id, name, group_name, enabled, sort_order, provider, line_type, tags,
    ipv4, ipv6, CASE WHEN length(location) = 2 THEN upper(location) ELSE '' END,
    location, city, location_source, location_updated_at,
    expires_at, price, billing_cycle, currency, traffic_enabled, traffic_quota_gb, traffic_mode,
    traffic_reset_day, alert_enabled, alert_expiry_days, alert_traffic_remaining_percent,
    alert_traffic_remaining_gb, created_at, updated_at
  FROM targets WHERE type = 'tcp'`).run();
  await env.DB.prepare(`INSERT INTO checks (
    id, legacy_target_id, node_id, name, group_name, type, target_host, target_port, url,
    method, expected_status, timeout_ms, interval_sec, probe_region, enabled, sort_order,
    created_at, updated_at
  ) SELECT
    id, id, CASE WHEN type = 'tcp' THEN id ELSE NULL END, name, group_name, type,
    target_host, target_port, url, method, expected_status, timeout_ms, interval_sec,
    probe_region, enabled, sort_order, created_at, updated_at
  FROM targets WHERE type = 'http' OR COALESCE(no_public_ip, 0) = 0`).run();
}

export async function createRestoreSnapshot(env, captured = null) {
  if (!env.ARCHIVE) return { stored: false, reason: 'missing_r2' };
  const material = restoreSnapshotMaterial(env);
  if (!material) return { stored: false, reason: 'missing_encryption_material' };
  const portable = captured || await captureRestoreState(env);
  const key = `backups/pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const encrypted = await encryptJson(portable, material);
  await writeR2Json(env, key, { schema: 'nie-sla-internal-snapshot-v2', created_at: new Date().toISOString(), encrypted }, { schema: 'nie-sla-internal-snapshot-v2', encrypted: 'true' });
  return { stored: true, key };
}

async function captureRestoreState(env) {
  const state = {};
  for (const table of [...PORTABLE_TABLES, ...SENSITIVE_TABLES]) state[table] = await tableRows(env, table);
  state.app_meta = await tableRows(env, 'app_meta');
  return state;
}

async function replaceRestoreState(env, state) {
  await runD1Batches(env, [
    ...[...PORTABLE_TABLES, ...SENSITIVE_TABLES].reverse().map(table => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare('DELETE FROM app_meta'),
  ]);
  for (const table of [...PORTABLE_TABLES, ...SENSITIVE_TABLES]) await restoreRows(env, table, state?.[table]);
  await restoreRows(env, 'app_meta', state?.app_meta);
}

async function clearRuntimeState(env) {
  await env.DB.batch(RUNTIME_TABLES.map(table => env.DB.prepare(`DELETE FROM ${table}`)));
  if (!env.ARCHIVE) return { d1_cleared: true, r2_cleared: false, warnings: ['missing_r2'] };
  const warnings = [];
  const keys = [
    String(env.R2_STATE_KEY || 'state/status.json').replace(/^\/+/, ''),
    String(env.STATUS_SNAPSHOT_KEY || 'status/status.json').replace(/^\/+/, ''),
  ];
  try { await env.ARCHIVE.delete(keys); } catch (error) {
    warnings.push(`runtime key cleanup failed: ${String(error?.message || error)}`);
  }
  const metricsPrefix = `${String(env.AGENT_METRICS_R2_PREFIX || 'agent-metrics-v1').replace(/^\/+|\/+$/g, '')}/`;
  for (const prefix of ['history/', 'agent-history/', 'agent-state/', 'latency/v1/', metricsPrefix]) {
    try { await deleteR2Prefix(env, prefix); } catch (error) {
      warnings.push(`${prefix} cleanup failed: ${String(error?.message || error)}`);
    }
  }
  return { d1_cleared: true, r2_cleared: warnings.length === 0, warnings };
}

async function deleteR2Prefix(env, prefix) {
  let cursor;
  do {
    const page = await env.ARCHIVE.list({ prefix, cursor, limit: 1000 });
    const keys = (page.objects || []).map(item => item.key);
    for (let offset = 0; offset < keys.length; offset += 100) await env.ARCHIVE.delete(keys.slice(offset, offset + 100));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

function restoreSnapshotMaterial(env) {
  return String(env.BACKUP_SNAPSHOT_KEY || env.TOTP_ENCRYPTION_KEY || '').trim();
}

function normalizeArchive(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, '备份文件格式无效');
  if (value.schema !== BACKUP_SCHEMA || Number(value.version) !== 1 || !value.portable) throw new ApiError(400, '不支持的备份版本');
  return value;
}

function validateArchiveShape(archive) {
  let totalRows = 0;
  for (const table of [...PORTABLE_TABLES, 'app_meta']) {
    const rows = archive.portable?.[table];
    if (rows == null) continue;
    if (!Array.isArray(rows)) throw new ApiError(400, `备份表 ${table} 格式无效`);
    if (rows.length > MAX_RESTORE_ROWS_PER_TABLE) throw new ApiError(413, `备份表 ${table} 行数超过上限 ${MAX_RESTORE_ROWS_PER_TABLE}`);
    totalRows += rows.length;
    for (const row of rows) {
      if (row == null || typeof row !== 'object' || Array.isArray(row)) throw new ApiError(400, `备份表 ${table} 包含无效行`);
    }
  }
  if (totalRows > MAX_RESTORE_TOTAL_ROWS) throw new ApiError(413, `备份总行数超过上限 ${MAX_RESTORE_TOTAL_ROWS}`);
  return { total_rows: totalRows };
}

function backupPreview(archive, sensitive) {
  const counts = {};
  for (const table of [...PORTABLE_TABLES, 'app_meta']) counts[table] = Array.isArray(archive.portable?.[table]) ? archive.portable[table].length : 0;
  const sensitiveCounts = {};
  if (sensitive) for (const table of [...SENSITIVE_TABLES, 'app_meta']) sensitiveCounts[table] = Array.isArray(sensitive?.[table]) ? sensitive[table].length : 0;
  if (sensitive) sensitiveCounts.agent_tokens = Array.isArray(sensitive?.agent_tokens) ? sensitive.agent_tokens.length : 0;
  const protectedKeys = (archive.portable?.app_meta || [])
    .map(row => String(row?.key || ''))
    .filter(key => PROTECTED_PORTABLE_META_KEYS.has(key))
    .sort();
  const sensitiveKeys = (sensitive?.app_meta || [])
    .map(row => String(row?.key || ''))
    .filter(key => SENSITIVE_META_KEYS.has(key))
    .sort();
  const overwrites = [];
  for (const key of protectedKeys) overwrites.push({ key, source: 'backup.portable.app_meta', action: 'requires_explicit_approval' });
  for (const key of sensitiveKeys) overwrites.push({ key, source: 'backup.sensitive.app_meta', action: 'requires_explicit_approval' });
  if (Array.isArray(sensitive?.agent_tokens) && sensitive.agent_tokens.length) {
    overwrites.push({ key: 'agent_tokens', source: 'backup.sensitive.agent_tokens', count: sensitive.agent_tokens.length, action: 'requires_explicit_approval' });
  }
  for (const table of SENSITIVE_TABLES) {
    const count = Array.isArray(sensitive?.[table]) ? sensitive[table].length : 0;
    if (count) overwrites.push({ key: table, source: `backup.sensitive.${table}`, count, action: 'requires_explicit_approval' });
  }
  return {
    schema: archive.schema,
    created_at: archive.created_at || null,
    counts,
    sensitive: Boolean(archive.sensitive),
    sensitive_counts: sensitiveCounts,
    protected_meta_keys: protectedKeys,
    sensitive_meta_keys: sensitiveKeys,
    overwrites,
    requires_explicit_approval: Boolean(archive.sensitive || protectedKeys.length || overwrites.length),
    agent_connections_preserved: Boolean(
      sensitive && ((sensitiveCounts.agent_tokens || 0) + (sensitiveCounts.agent_credentials || 0) > 0),
    ),
    history_included: false,
  };
}

async function tableRows(env, table) {
  const result = await env.DB.prepare(`SELECT * FROM ${table}`).all();
  return result.results || [];
}

async function restoreRows(env, table, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const allowedColumns = await tableColumns(env, table);
  const statements = [];
  for (const row of rows.slice(0, 10_000)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const columns = Object.keys(row).filter(column => allowedColumns.has(column));
    if (!columns.length) continue;
    const quoted = columns.map(column => `"${column}"`).join(', ');
    const marks = columns.map(() => '?').join(', ');
    statements.push(env.DB.prepare(`INSERT OR REPLACE INTO ${table} (${quoted}) VALUES (${marks})`).bind(...columns.map(column => row[column])));
  }
  await runD1Batches(env, statements);
  return statements.length;
}

async function runD1Batches(env, statements) {
  for (let offset = 0; offset < statements.length; offset += D1_BATCH_SIZE) {
    await env.DB.batch(statements.slice(offset, offset + D1_BATCH_SIZE));
  }
}

async function tableColumns(env, table) {
  const result = await env.DB.prepare(`PRAGMA table_info("${table}")`).all();
  const columns = new Set((result.results || []).map(row => String(row.name || '')).filter(Boolean));
  if (!columns.size) throw new ApiError(500, `无法读取备份表结构：${table}`);
  return columns;
}

function isPortableMetaKey(keyValue) {
  const key = String(keyValue || '');
  if (PORTABLE_META_KEYS.has(key)) return true;
  if (/^themes:config:[a-z][a-z0-9-]{2,48}$/.test(key)) return true;
  if (key.startsWith('traffic_corr:')) {
    const id = key.slice('traffic_corr:'.length);
    return Boolean(id) && id.length <= 64 && sanitizeAgentId(id) === id;
  }
  return false;
}

function isRecoverableSensitive(sensitive) {
  return Number(sensitive?.material_version) >= RECOVERABLE_SECRET_MATERIAL_VERSION;
}

function proxySecretScope(agentId, targetId) {
  return `proxy:${sanitizeAgentId(agentId)}:${sanitizeAgentId(targetId)}`;
}

async function exportProxyTargetSecrets(env) {
  const rows = await tableRows(env, 'proxy_target_secrets');
  const exported = [];
  for (const row of rows) {
    const targetId = String(row?.target_id || '');
    const agentId = String(row?.agent_id || '');
    if (!targetId || !agentId) throw new Error('代理检测凭据缺少目标标识，无法导出');
    let decrypted;
    try {
      decrypted = await decryptScopedSecret(String(row?.secret_ciphertext || ''), env, proxySecretScope(agentId, targetId));
    } catch (error) {
      throw new Error(`代理目标 ${targetId} 的凭据无法解密：${String(error?.message || error)}`);
    }
    exported.push({
      target_id: row.target_id,
      agent_id: row.agent_id,
      secret_value: decrypted.value,
      updated_at: row.updated_at ?? Math.floor(Date.now() / 1000),
    });
  }
  return exported;
}

async function rewrapProxyTargetSecrets(env, rows) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new Error('代理检测凭据备份格式无效');
  const prepared = [];
  for (const row of rows.slice(0, 10_000)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const targetId = String(row.target_id || '');
    const agentId = String(row.agent_id || '');
    if (!targetId || !agentId) throw new Error('代理检测凭据备份缺少目标标识');
    if (typeof row.secret_value !== 'string') throw new Error(`代理目标 ${targetId} 的凭据材料无效`);
    let ciphertext;
    try {
      ciphertext = await encryptScopedSecret(row.secret_value, env, proxySecretScope(agentId, targetId));
    } catch (error) {
      throw new Error(`代理目标 ${targetId} 的凭据无法重新加密：${String(error?.message || error)}`);
    }
    prepared.push({
      target_id: row.target_id,
      agent_id: row.agent_id,
      secret_ciphertext: ciphertext,
      updated_at: row.updated_at ?? Math.floor(Date.now() / 1000),
    });
  }
  return prepared;
}

async function exportSensitiveMeta(rows, env) {
  const exported = [];
  for (const row of rows) {
    const key = String(row?.key || '');
    if (!SENSITIVE_META_KEYS.has(key)) continue;
    let value = String(row?.value ?? '');
    try {
      value = await decryptMetaSecretForExport(key, value, env);
    } catch (error) {
      throw new Error(`敏感配置 ${key} 无法解密：${String(error?.message || error)}`);
    }
    exported.push({ key, value, updated_at: row.updated_at ?? Math.floor(Date.now() / 1000) });
  }
  return exported;
}

async function decryptMetaSecretForExport(key, value, env) {
  if (TOTP_ENCRYPTED_META_KEYS.has(key)) {
    const stored = value.trim();
    if (!stored) return '';
    if (stored.startsWith(ENCRYPTED_SECRET_PREFIX)) {
      const decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
      return String(decrypted?.secret ?? '');
    }
    if (key === 'totp_secret' || key === 'totp_pending_secret') {
      if (/^[A-Z2-7]{16,80}$/i.test(stored)) return stored.toUpperCase();
      // Very old TOTP rows stored the raw iv+ciphertext envelope without a prefix.
      return await decryptEnvelopeWithMaterials(stored, totpLegacyMaterials(env));
    }
    // turnstile_secret_key / cf_usage_api_token rows from older deployments were plaintext.
    return stored;
  }
  if (ALERT_ENCRYPTED_META_KEYS.has(key)) {
    const stored = value.trim();
    if (!stored) return '';
    if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) return stored;
    return await decryptEnvelopeWithMaterials(stored.slice(ENCRYPTED_SECRET_PREFIX.length), alertBackupMaterials(env));
  }
  if (NQ_ENCRYPTED_META_KEYS.has(key)) {
    const stored = value.trim();
    if (!stored) return '';
    if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) throw new Error('图床 Token 密文格式无效');
    return await decryptEnvelopeWithMaterials(
      stored.slice(ENCRYPTED_SECRET_PREFIX.length),
      nqBackupMaterials(env),
      NQ_IMAGE_TOKEN_CONTEXT,
    );
  }
  return value;
}

async function rewrapSensitiveMeta(env, rows) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new Error('敏感配置备份格式无效');
  const prepared = [];
  for (const row of rows.slice(0, 10_000)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const key = String(row.key || '');
    if (!SENSITIVE_META_KEYS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(row, 'value')) throw new Error(`敏感配置 ${key} 缺少备份内容`);
    const plaintext = String(row.value ?? '');
    let value;
    try {
      value = await encryptMetaSecretForRestore(key, plaintext, env);
    } catch (error) {
      throw new Error(`敏感配置 ${key} 无法重新加密：${String(error?.message || error)}`);
    }
    prepared.push({ key, value, updated_at: row.updated_at ?? Math.floor(Date.now() / 1000) });
  }
  return prepared;
}

async function encryptMetaSecretForRestore(key, plaintext, env) {
  if (TOTP_ENCRYPTED_META_KEYS.has(key)) {
    if (!plaintext.trim()) return '';
    return await encryptSecretValue(plaintext, env);
  }
  if (ALERT_ENCRYPTED_META_KEYS.has(key)) {
    if (!plaintext.trim()) return '';
    const material = primaryAlertMaterial(env);
    if (!material) throw new Error('缺少 ALERT_ENCRYPTION_KEY 或 TOTP_ENCRYPTION_KEY');
    return await encryptEnvelopeWithMaterial(plaintext, material);
  }
  if (NQ_ENCRYPTED_META_KEYS.has(key)) {
    if (!plaintext.trim()) return '';
    const material = primaryNqMaterial(env);
    if (!material) throw new Error('缺少 NQ_IMGBED_ENCRYPTION_KEY、ALERT_ENCRYPTION_KEY 或 TOTP_ENCRYPTION_KEY');
    return await encryptEnvelopeWithMaterial(plaintext, material, NQ_IMAGE_TOKEN_CONTEXT);
  }
  return plaintext;
}

function uniqueMaterials(values) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const material = String(value || '').trim();
    if (!material || seen.has(material)) continue;
    seen.add(material);
    out.push(material);
  }
  return out;
}

function totpLegacyMaterials(env) {
  return uniqueMaterials([
    env?.TOTP_ENCRYPTION_KEY,
    env?.PREVIOUS_ENCRYPTION_KEY,
    env?.ADMIN_PASSWORD,
    env?.ADMIN_TOKEN,
  ]);
}

function primaryAlertMaterial(env) {
  return String(env?.ALERT_ENCRYPTION_KEY || env?.TOTP_ENCRYPTION_KEY || '').trim();
}

function alertBackupMaterials(env) {
  return uniqueMaterials([
    primaryAlertMaterial(env),
    env?.PREVIOUS_ENCRYPTION_KEY,
    env?.ALERT_ENCRYPTION_KEY,
    env?.TOTP_ENCRYPTION_KEY,
    env?.ADMIN_PASSWORD,
    env?.ADMIN_TOKEN,
  ]);
}

function primaryNqMaterial(env) {
  return String(env?.NQ_IMGBED_ENCRYPTION_KEY || env?.ALERT_ENCRYPTION_KEY || env?.TOTP_ENCRYPTION_KEY || '').trim();
}

function nqBackupMaterials(env) {
  return uniqueMaterials([
    primaryNqMaterial(env),
    env?.PREVIOUS_ENCRYPTION_KEY,
    env?.NQ_IMGBED_ENCRYPTION_KEY,
    env?.ALERT_ENCRYPTION_KEY,
    env?.TOTP_ENCRYPTION_KEY,
    env?.ADMIN_PASSWORD,
    env?.ADMIN_TOKEN,
  ]);
}

async function encryptEnvelopeWithMaterial(plaintext, material, additionalData = null) {
  if (!material) throw new Error('缺少加密材料');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const algorithm = { name: 'AES-GCM', iv };
  if (additionalData) algorithm.additionalData = additionalData;
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    algorithm,
    await deriveSecretMaterialKey(material, ['encrypt']),
    new TextEncoder().encode(plaintext),
  ));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return ENCRYPTED_SECRET_PREFIX + bytesToBase64(combined);
}

async function decryptEnvelopeWithMaterials(payload, materials, additionalData = null) {
  let combined;
  try {
    combined = base64ToBytes(String(payload || ''));
  } catch (_) {
    throw new Error('加密配置密文格式无效');
  }
  if (combined.length <= 12) throw new Error('加密配置密文无效');
  for (const material of materials) {
    try {
      const algorithm = { name: 'AES-GCM', iv: combined.slice(0, 12) };
      if (additionalData) algorithm.additionalData = additionalData;
      const decrypted = await crypto.subtle.decrypt(
        algorithm,
        await deriveSecretMaterialKey(material, ['decrypt']),
        combined.slice(12),
      );
      return new TextDecoder().decode(decrypted);
    } catch (_) {}
  }
  throw new Error('没有可用的解密加密材料');
}

async function deriveSecretMaterialKey(material, usages) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM', length: 256 }, false, usages);
}

async function encryptJson(value, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupKey(password, salt, ['encrypt']);
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return {
    algorithm: 'PBKDF2-SHA256+A256GCM',
    iterations: BACKUP_PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

async function decryptJson(envelope, password) {
  if (!password) throw new ApiError(400, '该备份包含敏感数据，请输入备份密码');
  if (envelope?.algorithm !== 'PBKDF2-SHA256+A256GCM') throw new ApiError(400, '不支持的敏感备份加密格式');
  const iterations = Number(envelope.iterations || 0);
  if (iterations !== BACKUP_PBKDF2_ITERATIONS) {
    throw new ApiError(400, '该敏感备份的 PBKDF2 迭代参数不受当前 Cloudflare 运行时支持');
  }
  try {
    const salt = base64ToBytes(envelope.salt);
    const iv = base64ToBytes(envelope.iv);
    const ciphertext = base64ToBytes(envelope.ciphertext);
    const key = await deriveBackupKey(password, salt, ['decrypt'], iterations);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch (_) {
    throw new ApiError(400, '备份密码错误或敏感数据已损坏');
  }
}

async function deriveBackupKey(password, salt, usages, iterations = BACKUP_PBKDF2_ITERATIONS) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, { name: 'AES-GCM', length: 256 }, false, usages);
}
