import { ApiError, safeJson } from '../auth.js';
import { bytesToBase64, base64ToBytes, sanitizeAgentId, sha256Hex, nowSec } from '../utils.js';
import { decryptScopedSecret, encryptScopedSecret, exportAgentTokens } from '../agent-credentials.js';
import { decryptSecretValue, encryptSecretValue, ENCRYPTED_SECRET_PREFIX } from '../totp.js';
import { verifyCurrentAdminPassword } from '../admin-auth.js';
import { readR2JsonStrict, writeR2Json } from '../storage.js';
import { getTurnstileSecret } from './settings.js';
import { ensureV6Schema } from './schema.js';

const BACKUP_SCHEMA = 'nie-sla-backup-v1';
const D1_BATCH_SIZE = 50;
const BACKUP_PBKDF2_ITERATIONS = 100_000;
const RECOVERABLE_SECRET_MATERIAL_VERSION = 2;
const NQ_IMAGE_TOKEN_CONTEXT = new TextEncoder().encode('NIE-SLA:nq-image-host-token:v1');
const PORTABLE_TABLES = ['targets', 'ping_targets', 'latency_agents', 'proxy_targets'];
const SENSITIVE_TABLES = ['agent_credentials', 'proxy_target_secrets'];
const RUNTIME_TABLES = [
  'latest_status', 'check_buckets', 'check_bucket_days', 'incident_events', 'alert_state',
  'agent_metrics_state', 'agent_metrics_history', 'agent_daily_availability',
  'agent_traffic_monthly', 'agent_traffic_daily', 'ping_history', 'agent_tasks',
  'agent_install_tickets', 'agent_contacts', 'latency_results',
];
// Session keys owned by totp.js; duplicated here so revocation commits in the
// same atomic D1 batch as the terminal restore-job transition.
const ADMIN_SESSION_META_KEYS = ['totp_sessions', 'totp_session_id', 'totp_session_expires'];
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

// --- Durable async restore job constants -----------------------------------
const RESTORE_JOB_ENVELOPE_SCHEMA = 'nie-sla-internal-restore-job-v1';
const RESTORE_JOB_KEY_PREFIX = 'restore-jobs/';
const RESTORE_LEASE_TTL_SEC = 30;
const RESTORE_STAGE_ROWS_PER_STEP = 500;
const RESTORE_CRYPTO_ROWS_PER_STEP = 25;
const RESTORE_RUNTIME_DELETE_ROWS = 500;
const RESTORE_RUNTIME_STATEMENTS_PER_STEP = 4;
const RESTORE_R2_LIST_LIMIT = 100;
const RESTORE_CLEANUP_ATTEMPTS = 5;
const RESTORE_JOB_ID_RE = /^[a-f0-9]{32}$/;
const RESTORE_TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);
// Phases before the atomic apply. Cancellation is accepted only while the job
// is in one of these phases; once 'applying' is durably recorded the apply is
// committed and a cancel request is answered with too_late=true.
const RESTORE_CANCELLABLE_PHASES = ['queued', 'staging', 'preparing_apply', 'ready_to_apply', 'cancelling'];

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

// ---------------------------------------------------------------------------
// Restore submission: validate synchronously, persist an encrypted payload in
// R2 and queue a durable D1 job. No live table is read completely, snapshotted
// or mutated inside this request.
// ---------------------------------------------------------------------------
export async function restoreBackup(request, env) {
  await ensureV6Schema(env);
  const body = await safeJson(request, 2 * 1024 * 1024);
  const submission = await prepareRestoreSubmission(env, body);
  const jobId = submission.jobId;
  const payloadKey = `${RESTORE_JOB_KEY_PREFIX}${jobId}.json`;
  const envelope = await encryptJobPayload(env, jobId, submission.payload);
  await writeR2Json(env, payloadKey, envelope, { schema: RESTORE_JOB_ENVELOPE_SCHEMA });
  const now = nowSec();
  const progress = initialRestoreProgress(submission.plan, submission.payload);
  let inserted;
  try {
    // Single-active-job admission control. The NOT EXISTS predicate and the
    // insert are one SQLite statement, so simultaneous submissions serialize
    // on D1 and at most one row is created. This prevents two restore jobs
    // from staging, applying and cleaning up against the same live tables.
    inserted = await env.DB.prepare(`INSERT INTO restore_jobs
      (id, status, phase, mode, payload_key, plan, progress, summary, created_at, updated_at)
      SELECT ?, 'queued', 'queued', ?, ?, ?, ?, '{}', ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM restore_jobs WHERE status IN ('queued', 'running'))`)
      .bind(jobId, submission.plan.mode, payloadKey, JSON.stringify(submission.plan), JSON.stringify(progress), now, now)
      .run();
  } catch (error) {
    try { await env.ARCHIVE.delete(payloadKey); } catch (_) {}
    throw error;
  }
  if (Number(inserted?.meta?.changes || 0) !== 1) {
    try { await env.ARCHIVE.delete(payloadKey); } catch (_) {}
    throw new ApiError(409, '已有恢复任务正在进行，请等待完成或取消后再提交新的恢复任务');
  }
  const row = await loadRestoreJob(env, jobId);
  return { ok: true, job_id: jobId, status: 'queued', job: publicRestoreJob(row) };
}

async function prepareRestoreSubmission(env, body) {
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
  // The job payload must be encrypted at rest and persisted before queueing.
  // Fail closed when the deployment has neither an R2 binding nor server key
  // material; never fall back to plaintext or in-memory job state.
  if (!env.ARCHIVE) throw new ApiError(503, '缺少 R2 的 ARCHIVE 绑定，无法持久化恢复任务载荷');
  if (!restoreJobMaterial(env)) {
    throw new ApiError(503, '缺少恢复任务加密材料（BACKUP_SNAPSHOT_KEY 或 TOTP_ENCRYPTION_KEY），已拒绝恢复');
  }
  const restorablePortableMeta = (rows) => (Array.isArray(rows) ? rows : []).filter((row) => {
    const key = String(row?.key || '');
    if (!isPortableMetaKey(key)) return false;
    if (PROTECTED_PORTABLE_META_KEYS.has(key) && !privilegedRestore) return false;
    return true;
  });

  const tableSchemas = {};
  const inspectTables = [...PORTABLE_TABLES, 'app_meta', ...(sensitive ? SENSITIVE_TABLES : [])];
  for (const table of new Set(inspectTables)) tableSchemas[table] = await loadTableSchema(env, table);

  const now = nowSec();
  const payloadRows = {
    targets: normalizeRowsForTable('targets', archive.portable?.targets, tableSchemas.targets.columns, ['id']),
    ping_targets: normalizeRowsForTable('ping_targets', archive.portable?.ping_targets, tableSchemas.ping_targets.columns, ['id']),
    latency_agents: normalizeRowsForTable('latency_agents', archive.portable?.latency_agents, tableSchemas.latency_agents.columns, ['id']),
    proxy_targets: normalizeRowsForTable('proxy_targets', archive.portable?.proxy_targets, tableSchemas.proxy_targets.columns, ['id']),
    app_meta_portable: normalizeRowsForTable('app_meta', restorablePortableMeta(portableRows), tableSchemas.app_meta.columns, ['key']),
    agent_credentials_raw: [],
    proxy_target_secrets: [],
    sensitive_meta: [],
    agent_tokens: [],
  };
  let sensitiveRowCount = 0;
  if (sensitive) {
    payloadRows.agent_tokens = normalizeAgentTokens(sensitive.agent_tokens ?? []);
    payloadRows.agent_credentials_raw = normalizeRowsForTable(
      'agent_credentials',
      sensitive.agent_credentials,
      tableSchemas.agent_credentials.columns,
      ['subject_type', 'subject_id'],
      'sensitive.agent_credentials',
    );
    if (recoverableSensitive) {
      payloadRows.proxy_target_secrets = normalizeRecoverableProxySecrets(sensitive.proxy_target_secrets, now);
      payloadRows.sensitive_meta = normalizeRecoverableSensitiveMeta(sensitive.app_meta, now);
    } else {
      payloadRows.proxy_target_secrets = normalizeRowsForTable(
        'proxy_target_secrets',
        sensitive.proxy_target_secrets,
        tableSchemas.proxy_target_secrets.columns,
        ['target_id'],
        'sensitive.proxy_target_secrets',
      );
      const rawMeta = sensitive.app_meta;
      if (rawMeta != null && !Array.isArray(rawMeta)) throw new ApiError(400, '敏感配置备份格式无效');
      if (Array.isArray(rawMeta) && rawMeta.length > MAX_RESTORE_ROWS_PER_TABLE) {
        throw new ApiError(413, `备份表 sensitive.app_meta 行数超过上限 ${MAX_RESTORE_ROWS_PER_TABLE}`);
      }
      const filteredMeta = (rawMeta || []).filter(row => SENSITIVE_META_KEYS.has(String(row?.key || '')));
      payloadRows.sensitive_meta = normalizeRowsForTable('app_meta', filteredMeta, tableSchemas.app_meta.columns, ['key'], 'sensitive.app_meta');
    }
    sensitiveRowCount = payloadRows.agent_tokens.length
      + payloadRows.agent_credentials_raw.length
      + payloadRows.proxy_target_secrets.length
      + payloadRows.sensitive_meta.length;
  }
  const portableRowCount = payloadRows.targets.length
    + payloadRows.ping_targets.length
    + payloadRows.latency_agents.length
    + payloadRows.proxy_targets.length
    + payloadRows.app_meta_portable.length;
  if (portableRowCount + sensitiveRowCount > MAX_RESTORE_TOTAL_ROWS) {
    throw new ApiError(413, `备份总行数超过上限 ${MAX_RESTORE_TOTAL_ROWS}`);
  }
  assertRewrapMaterials(env, payloadRows, recoverableSensitive);

  const skipped = {};
  if (sensitiveArchivePresent && !explicitSensitive) {
    skipped.sensitive = { reason: 'explicit_approval_required', message: '敏感凭据/配置默认不恢复；需 allow_sensitive_restore=true 且验证当前管理员密码' };
  }
  if (protectedKeysInBackup.length && !privilegedRestore) {
    skipped.protected_meta_keys = protectedKeysInBackup;
  }

  const jobId = crypto.randomUUID().replace(/-/g, '');
  const tableOrder = [...PORTABLE_TABLES, 'app_meta', ...(sensitive ? SENSITIVE_TABLES : [])];
  const stageTables = {};
  const tables = {};
  for (const table of tableOrder) {
    stageTables[table] = restoreStageTableName(jobId, table);
    const schema = tableSchemas[table];
    tables[table] = {
      columns: schema.columns,
      create_sql: shadowCreateTableSql(table, stageTables[table], schema.sql),
      indexes: schema.indexes,
    };
  }
  const plan = {
    v: 1,
    mode,
    sensitive: Boolean(sensitive),
    recoverable_sensitive: recoverableSensitive,
    privileged_restore: privilegedRestore,
    revoke_sessions: privilegedRestore || mode === 'replace',
    runtime_cleanup: mode === 'replace',
    table_order: tableOrder,
    stage_tables: stageTables,
    tables,
    skipped,
    expected: {
      targets: payloadRows.targets.length,
      ping_targets: payloadRows.ping_targets.length,
      latency_agents: payloadRows.latency_agents.length,
      proxy_targets: payloadRows.proxy_targets.length,
      app_meta: payloadRows.app_meta_portable.length,
      agent_credentials: payloadRows.agent_credentials_raw.length,
      agent_tokens: payloadRows.agent_tokens.length,
      proxy_target_secrets: payloadRows.proxy_target_secrets.length,
      sensitive_meta: payloadRows.sensitive_meta.length,
    },
  };
  const payload = {
    v: 1,
    job_id: jobId,
    rows: payloadRows,
    flags: { recoverable_sensitive: recoverableSensitive },
  };
  return { jobId, plan, payload };
}

function assertRewrapMaterials(env, rows, recoverableSensitive) {
  const totpKey = String(env.TOTP_ENCRYPTION_KEY || '').trim();
  const needsTotp = rows.agent_tokens.length > 0 || (recoverableSensitive && rows.proxy_target_secrets.length > 0);
  if (needsTotp && !totpKey) {
    throw new ApiError(500, '缺少 TOTP_ENCRYPTION_KEY，无法重新加密节点 Token 或代理凭据，恢复已拒绝');
  }
  if (!recoverableSensitive) return;
  for (const row of rows.sensitive_meta) {
    if (!String(row.value || '').trim()) continue;
    if (TOTP_ENCRYPTED_META_KEYS.has(row.key)) {
      if (!totpKey) throw new ApiError(500, '缺少 TOTP_ENCRYPTION_KEY，无法重新加密敏感配置，恢复已拒绝');
    } else if (ALERT_ENCRYPTED_META_KEYS.has(row.key)) {
      if (!primaryAlertMaterial(env)) throw new ApiError(500, '缺少 ALERT_ENCRYPTION_KEY 或 TOTP_ENCRYPTION_KEY，无法重新加密敏感配置，恢复已拒绝');
    } else if (NQ_ENCRYPTED_META_KEYS.has(row.key)) {
      if (!primaryNqMaterial(env)) throw new ApiError(500, '缺少 NQ_IMGBED_ENCRYPTION_KEY、ALERT_ENCRYPTION_KEY 或 TOTP_ENCRYPTION_KEY，无法重新加密敏感配置，恢复已拒绝');
    }
  }
}

function initialRestoreProgress(plan, payload) {
  const rowsByTable = restoreRowsBySource(plan, payload.rows);
  let rowsTotal = 0;
  for (const table of plan.table_order) {
    for (const segment of rowsByTable[table] || []) rowsTotal += segment.rows.length;
  }
  return {
    stage: { table_index: 0, segment_index: 0, row_offset: 0 },
    tables_total: plan.table_order.length,
    tables_done: 0,
    current_table: plan.table_order[0] || null,
    rows_total: rowsTotal,
    rows_done: 0,
    created_tables: [],
    restored: {},
    warnings: [],
    adjustments: [],
    cleanup: { dropped: [], payload_deleted: false, payload_delete_failed: false, attempts: 0 },
    cleanup_warnings: [],
  };
}

function restoreRowsBySource(plan, rows) {
  const map = {};
  for (const table of plan.table_order) {
    if (PORTABLE_TABLES.includes(table)) {
      map[table] = [{ kind: 'plain', rows: rows[table] || [] }];
    } else if (table === 'app_meta') {
      map[table] = [
        { kind: 'plain', rows: rows.app_meta_portable || [] },
        { kind: plan.recoverable_sensitive ? 'sensitive_meta_crypto' : 'plain', rows: rows.sensitive_meta || [] },
      ];
    } else if (table === 'agent_credentials') {
      map[table] = [
        { kind: 'plain', rows: rows.agent_credentials_raw || [] },
        { kind: 'tokens_crypto', rows: rows.agent_tokens || [] },
      ];
    } else if (table === 'proxy_target_secrets') {
      map[table] = [{ kind: plan.recoverable_sensitive ? 'proxy_crypto' : 'plain', rows: rows.proxy_target_secrets || [] }];
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Job status / cancel / advance
// ---------------------------------------------------------------------------
export async function getRestoreJobStatus(env, jobId) {
  validateRestoreJobId(jobId);
  await ensureV6Schema(env);
  let row = await loadRestoreJob(env, jobId);
  if (!row) throw new ApiError(404, '恢复任务不存在');
  if (!RESTORE_TERMINAL_STATUSES.has(row.status)) {
    await advanceRestoreJob(env, jobId);
    row = await loadRestoreJob(env, jobId);
  }
  return { ok: true, job: publicRestoreJob(row) };
}

export async function cancelRestoreJob(env, jobId) {
  validateRestoreJobId(jobId);
  await ensureV6Schema(env);
  let row = await loadRestoreJob(env, jobId);
  if (!row) throw new ApiError(404, '恢复任务不存在');
  let cancelAccepted = false;
  if (!RESTORE_TERMINAL_STATUSES.has(row.status) && RESTORE_CANCELLABLE_PHASES.includes(row.phase)) {
    const now = nowSec();
    const updated = await env.DB.prepare(`UPDATE restore_jobs
      SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
      WHERE id = ? AND status IN ('queued', 'running')
        AND phase IN ('queued', 'staging', 'preparing_apply', 'ready_to_apply', 'cancelling')`)
      .bind(now, now, jobId)
      .run();
    cancelAccepted = Number(updated?.meta?.changes || 0) === 1;
    if (cancelAccepted) await advanceRestoreJob(env, jobId);
    row = await loadRestoreJob(env, jobId);
  }
  const tooLate = !RESTORE_TERMINAL_STATUSES.has(row.status) && !RESTORE_CANCELLABLE_PHASES.includes(row.phase) && !cancelAccepted;
  let message = null;
  if (tooLate) message = '恢复数据已进入原子应用或后续清理阶段，无法取消；任务将继续完成。';
  else if (row.status === 'succeeded') message = '恢复任务已完成，无法取消。';
  else if (row.status === 'failed') message = '恢复任务已失败结束。';
  else if (row.status === 'cancelled') message = '恢复任务已取消，线上数据未变更。';
  return {
    ok: true,
    cancel_accepted: cancelAccepted,
    ...(tooLate ? { too_late: true } : {}),
    ...(row.status === 'cancelled' ? { cancelled: true } : {}),
    ...(message ? { message } : {}),
    job: publicRestoreJob(row),
  };
}

export async function advanceRestoreJob(env, jobId) {
  validateRestoreJobId(jobId);
  await ensureV6Schema(env);
  let row = await loadRestoreJob(env, jobId);
  if (!row) throw new ApiError(404, '恢复任务不存在');
  if (RESTORE_TERMINAL_STATUSES.has(row.status)) return publicRestoreJob(row);
  const leaseToken = crypto.randomUUID().replace(/-/g, '');
  const now = nowSec();

  // Cancellation is honored before the atomic apply. The cancel flag and the
  // phase transition are checked atomically so an apply claim can never race
  // past an accepted cancellation.
  if (row.cancel_requested_at && RESTORE_CANCELLABLE_PHASES.includes(row.phase)) {
    return await runCancellationStep(env, row, leaseToken, now);
  }

  let claimed = false;
  if (row.phase === 'queued') {
    claimed = await claimJobPhase(env, jobId, 'queued', leaseToken, now, {
      statusFrom: 'queued', toPhase: 'staging', statusTo: 'running', requireNoCancel: true,
    });
  } else if (row.phase === 'ready_to_apply') {
    // The transition to 'applying' is the cancellation cut-off. Once this
    // conditional update succeeds, cancel requests are rejected as too late
    // and a crash-resume re-runs the idempotent apply batch.
    claimed = await claimJobPhase(env, jobId, 'ready_to_apply', leaseToken, now, {
      toPhase: 'applying', requireNoCancel: true,
    });
  } else if (row.phase === 'applying') {
    claimed = await claimJobPhase(env, jobId, 'applying', leaseToken, now, {});
  } else if (['staging', 'preparing_apply', 'runtime_cleanup', 'finalizing', 'cleanup'].includes(row.phase)) {
    claimed = await claimJobPhase(env, jobId, row.phase, leaseToken, now, {
      requireNoCancel: ['staging', 'preparing_apply'].includes(row.phase),
    });
  } else {
    return publicRestoreJob(row);
  }
  if (!claimed) {
    const fresh = await loadRestoreJob(env, jobId);
    if (fresh && !RESTORE_TERMINAL_STATUSES.has(fresh.status) && fresh.cancel_requested_at && RESTORE_CANCELLABLE_PHASES.includes(fresh.phase)) {
      return await runCancellationStep(env, fresh, leaseToken, nowSec());
    }
    return publicRestoreJob(fresh || row);
  }
  row = await loadRestoreJob(env, jobId);
  if (!row) throw new ApiError(404, '恢复任务不存在');
  if (RESTORE_TERMINAL_STATUSES.has(row.status)) return publicRestoreJob(row);

  if (row.phase === 'staging') {
    try {
      return await runStagingStep(env, row, leaseToken);
    } catch (error) {
      return await failRestoreJobFromStep(env, row, leaseToken, error);
    }
  }
  if (row.phase === 'preparing_apply') {
    try {
      return await runPreparingApplyStep(env, row, leaseToken);
    } catch (error) {
      return await failRestoreJobFromStep(env, row, leaseToken, error);
    }
  }
  if (row.phase === 'applying') {
    return await runApplyStep(env, row, leaseToken);
  }
  if (row.phase === 'runtime_cleanup') {
    try {
      return await runRuntimeCleanupStep(env, row, leaseToken);
    } catch (error) {
      await releaseJobLease(env, jobId, leaseToken);
      throw error;
    }
  }
  if (['finalizing', 'cleanup'].includes(row.phase)) {
    try {
      return await runCleanupStep(env, row, leaseToken);
    } catch (error) {
      await releaseJobLease(env, jobId, leaseToken);
      throw error;
    }
  }
  return publicRestoreJob(row);
}

// Background liveness for durable restore jobs. Normal progress is driven by
// admin status polling, but a closed tab, lost response or crashed client must
// not leave an encrypted payload and shadow tables dormant forever. Scheduled
// maintenance calls this with a small step/time budget; lease/CAS still
// guarantees a live poller and the drain never execute the same step twice.
export async function drainRestoreJobs(env, options = {}) {
  if (!env?.DB) return { ok: true, skipped: true, skipped_reason: 'missing_db', advanced: 0 };
  await ensureV6Schema(env);
  const maxSteps = Math.min(10_000, Math.max(1, Number(options.maxSteps) || 12));
  const maxMs = Math.min(300_000, Math.max(100, Number(options.maxMs) || 5000));
  const startedAt = Date.now();
  let advanced = 0;
  let lastJob = null;
  let lastError = null;
  let skippedReason = null;
  for (let step = 0; step < maxSteps; step += 1) {
    if (Date.now() - startedAt >= maxMs) { skippedReason = 'time_budget'; break; }
    const now = nowSec();
    const next = await env.DB.prepare(`SELECT id FROM restore_jobs
      WHERE status IN ('queued', 'running')
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at < ?)
      ORDER BY updated_at ASC LIMIT 1`).bind(now).first();
    if (!next?.id) { skippedReason = 'no_runnable_job'; break; }
    try {
      lastJob = await advanceRestoreJob(env, String(next.id));
      advanced += 1;
      if (RESTORE_TERMINAL_STATUSES.has(lastJob?.status)) break;
    } catch (error) {
      lastError = String(error?.message || error);
      break;
    }
  }
  return {
    ok: true,
    advanced,
    ...(lastJob ? { job: { id: lastJob.id, status: lastJob.status, phase: lastJob.phase } } : {}),
    ...(skippedReason ? { skipped_reason: skippedReason } : {}),
    ...(lastError ? { error: lastError } : {}),
  };
}

async function releaseJobLease(env, jobId, leaseToken) {
  try {
    await env.DB.prepare(`UPDATE restore_jobs SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND status IN ('running', 'queued')`)
      .bind(nowSec(), jobId, leaseToken)
      .run();
  } catch (_) {}
}

async function runCancellationStep(env, row, leaseToken, now) {
  const jobId = row.id;
  let claimed = false;
  if (row.phase === 'cancelling') {
    claimed = await claimJobPhase(env, jobId, 'cancelling', leaseToken, now, {});
  } else if (RESTORE_CANCELLABLE_PHASES.includes(row.phase)) {
    claimed = await claimJobPhase(env, jobId, row.phase, leaseToken, now, {
      statusFrom: row.status, toPhase: 'cancelling', statusTo: 'running',
    });
  }
  if (!claimed) {
    const fresh = await loadRestoreJob(env, jobId);
    return publicRestoreJob(fresh || row);
  }
  const claimedRow = await loadRestoreJob(env, jobId);
  if (!claimedRow) throw new ApiError(404, '恢复任务不存在');
  if (RESTORE_TERMINAL_STATUSES.has(claimedRow.status)) return publicRestoreJob(claimedRow);
  try {
    return await runCleanupStep(env, claimedRow, leaseToken);
  } catch (error) {
    await releaseJobLease(env, jobId, leaseToken);
    throw error;
  }
}

async function claimJobPhase(env, jobId, phase, leaseToken, now, options = {}) {
  const sets = ['lease_owner = ?', 'lease_expires_at = ?', 'updated_at = ?'];
  const binds = [leaseToken, now + RESTORE_LEASE_TTL_SEC, now];
  if (options.toPhase) { sets.push('phase = ?'); binds.push(options.toPhase); }
  if (options.statusTo) { sets.push('status = ?'); binds.push(options.statusTo); }
  const where = [
    'id = ?',
    'phase = ?',
    'status = ?',
    '(lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at < ?)',
  ];
  binds.push(jobId, phase, options.statusFrom || 'running', now);
  if (options.requireNoCancel) where.push('cancel_requested_at IS NULL');
  const result = await env.DB.prepare(`UPDATE restore_jobs SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`)
    .bind(...binds)
    .run();
  return Number(result?.meta?.changes || 0) === 1;
}

async function isCancelRequested(env, jobId) {
  const row = await env.DB.prepare('SELECT cancel_requested_at FROM restore_jobs WHERE id = ?').bind(jobId).first();
  return Boolean(row?.cancel_requested_at);
}

async function persistJobStep(env, jobId, leaseToken, patch) {
  const now = nowSec();
  const sets = ['updated_at = ?', 'lease_owner = NULL', 'lease_expires_at = NULL'];
  const binds = [now];
  if (patch.phase !== undefined) { sets.push('phase = ?'); binds.push(patch.phase); }
  if (patch.status !== undefined) { sets.push('status = ?'); binds.push(patch.status); }
  if (patch.progress !== undefined) { sets.push('progress = ?'); binds.push(JSON.stringify(patch.progress)); }
  if (patch.summary !== undefined) { sets.push('summary = ?'); binds.push(JSON.stringify(patch.summary)); }
  if (patch.error !== undefined) { sets.push('error = ?'); binds.push(patch.error); }
  if (patch.finished) { sets.push('finished_at = ?'); binds.push(now); }
  if (patch.clearPayloadKey) sets.push('payload_key = NULL');
  binds.push(jobId, leaseToken);
  const result = await env.DB.prepare(`UPDATE restore_jobs SET ${sets.join(', ')}
    WHERE id = ? AND lease_owner = ? AND status IN ('queued', 'running')`)
    .bind(...binds)
    .run();
  return Number(result?.meta?.changes || 0) === 1;
}

// ---------------------------------------------------------------------------
// Phase: staging. Creates one shadow table per live table and fills it from
// the encrypted job payload in bounded batches. Shadow tables carry the live
// table's DDL (constraints, primary key) but no live row is touched.
// ---------------------------------------------------------------------------
async function runStagingStep(env, row, leaseToken) {
  const jobId = row.id;
  const plan = parseJsonObject(row.plan);
  const progress = normalizeProgress(parseJsonObject(row.progress), plan);
  const stage = progress.stage;
  const tableIndex = Number(stage.table_index || 0);
  if (tableIndex >= plan.table_order.length) {
    await persistJobStep(env, jobId, leaseToken, { phase: 'preparing_apply', progress });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  const table = plan.table_order[tableIndex];
  const stageTable = plan.stage_tables[table];
  progress.current_table = table;

  if (!progress.created_tables.includes(table)) {
    await env.DB.batch([
      env.DB.prepare(`DROP TABLE IF EXISTS "${stageTable}"`),
      env.DB.prepare(plan.tables[table].create_sql),
    ]);
    progress.created_tables.push(table);
    if (await isCancelRequested(env, jobId)) {
      await persistJobStep(env, jobId, leaseToken, { phase: 'cancelling', progress });
      return publicRestoreJob(await loadRestoreJob(env, jobId));
    }
    await persistJobStep(env, jobId, leaseToken, { phase: 'staging', progress });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }

  const payload = await loadJobPayload(env, row);
  const segments = restoreRowsBySource(plan, payload.rows)[table] || [];
  let segmentIndex = Number(stage.segment_index || 0);
  let rowOffset = Number(stage.row_offset || 0);

  if (segmentIndex >= segments.length) {
    return await finishStagingTable(env, row, leaseToken, plan, progress);
  }
  const segment = segments[segmentIndex];
  const rows = segment.rows;
  const chunkLimit = segment.kind === 'plain' ? RESTORE_STAGE_ROWS_PER_STEP : RESTORE_CRYPTO_ROWS_PER_STEP;
  const chunk = rows.slice(rowOffset, rowOffset + chunkLimit);
  const now = nowSec();
  const statements = [];
  for (const item of chunk) {
    if (segment.kind === 'plain') {
      const columns = Object.keys(item);
      const marks = columns.map(() => '?').join(', ');
      const quoted = columns.map(column => `"${column}"`).join(', ');
      statements.push(env.DB.prepare(`INSERT OR REPLACE INTO "${stageTable}" (${quoted}) VALUES (${marks})`)
        .bind(...columns.map(column => item[column])));
    } else if (segment.kind === 'sensitive_meta_crypto') {
      const value = await encryptMetaSecretForRestore(item.key, item.value, env);
      statements.push(env.DB.prepare(`INSERT OR REPLACE INTO "${stageTable}" ("key", "value", "updated_at") VALUES (?, ?, ?)`)
        .bind(item.key, value, item.updated_at ?? now));
    } else if (segment.kind === 'tokens_crypto') {
      const ciphertext = await encryptAgentTokenForRestore(item.token, env, item.subject_type, item.subject_id);
      const tokenHash = await sha256Hex(item.token);
      statements.push(env.DB.prepare(`INSERT INTO "${stageTable}"
        ("subject_type", "subject_id", "token_hash", "token_ciphertext", "created_at", "updated_at", "last_used_at")
        VALUES (?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(subject_type, subject_id) DO UPDATE SET
          token_hash = excluded.token_hash,
          token_ciphertext = excluded.token_ciphertext,
          updated_at = excluded.updated_at`)
        .bind(item.subject_type, item.subject_id, tokenHash, ciphertext, now, now));
    } else if (segment.kind === 'proxy_crypto') {
      const ciphertext = await encryptScopedSecret(item.secret_value, env, proxySecretScope(item.agent_id, item.target_id));
      statements.push(env.DB.prepare(`INSERT OR REPLACE INTO "${stageTable}" ("target_id", "agent_id", "secret_ciphertext", "updated_at") VALUES (?, ?, ?, ?)`)
        .bind(item.target_id, item.agent_id, ciphertext, item.updated_at ?? now));
    } else {
      throw new Error(`未知恢复暂存类型：${String(segment.kind)}`);
    }
  }
  for (let offset = 0; offset < statements.length; offset += D1_BATCH_SIZE) {
    if (await isCancelRequested(env, jobId)) {
      await persistJobStep(env, jobId, leaseToken, { phase: 'cancelling', progress });
      return publicRestoreJob(await loadRestoreJob(env, jobId));
    }
    await env.DB.batch(statements.slice(offset, offset + D1_BATCH_SIZE));
  }
  rowOffset += chunk.length;
  progress.rows_done = Number(progress.rows_done || 0) + chunk.length;
  if (rowOffset >= rows.length) {
    segmentIndex += 1;
    rowOffset = 0;
  }
  progress.stage = { table_index: tableIndex, segment_index: segmentIndex, row_offset: rowOffset };
  if (segmentIndex >= segments.length) {
    return await finishStagingTable(env, row, leaseToken, plan, progress);
  }
  await persistJobStep(env, jobId, leaseToken, { phase: 'staging', progress });
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

async function finishStagingTable(env, row, leaseToken, plan, progress) {
  const jobId = row.id;
  const tableIndex = Number(progress.stage.table_index || 0);
  const table = plan.table_order[tableIndex];
  const expected = plan.expected || {};
  if (PORTABLE_TABLES.includes(table)) {
    progress.restored[table] = Number(expected[table] || 0);
  } else if (table === 'app_meta') {
    progress.restored.app_meta = Number(expected.app_meta || 0);
    if (plan.sensitive) progress.restored.sensitive_meta = Number(expected.sensitive_meta || 0);
  } else if (table === 'agent_credentials') {
    progress.restored.agent_credentials = Number(expected.agent_credentials || 0);
    progress.restored.agent_tokens = Number(expected.agent_tokens || 0);
  } else if (table === 'proxy_target_secrets') {
    progress.restored.proxy_target_secrets = Number(expected.proxy_target_secrets || 0);
  }
  progress.tables_done = Number(progress.tables_done || 0) + 1;
  const nextIndex = tableIndex + 1;
  progress.stage = { table_index: nextIndex, segment_index: 0, row_offset: 0 };
  progress.current_table = nextIndex < plan.table_order.length ? plan.table_order[nextIndex] : null;
  const nextPhase = nextIndex >= plan.table_order.length ? 'preparing_apply' : 'staging';
  await persistJobStep(env, jobId, leaseToken, { phase: nextPhase, progress });
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

// ---------------------------------------------------------------------------
// Phase: preparing_apply. Reads only Turnstile-related live keys plus the
// staged app_meta rows, reconciles the restored Turnstile flag, and records
// any post-upsert app_meta adjustments for the atomic apply batch.
// ---------------------------------------------------------------------------
async function runPreparingApplyStep(env, row, leaseToken) {
  const jobId = row.id;
  const plan = parseJsonObject(row.plan);
  const progress = normalizeProgress(parseJsonObject(row.progress), plan);
  const payload = await loadJobPayload(env, row);
  const stageMeta = plan.stage_tables.app_meta;
  const liveResult = await env.DB.prepare(`SELECT key, value FROM app_meta WHERE key IN ('turnstile_enabled', 'turnstile_site_key')`).all();
  const stagedResult = await env.DB.prepare(`SELECT key, value FROM "${stageMeta}" WHERE key IN ('turnstile_enabled', 'turnstile_site_key')`).all();
  const live = new Map((liveResult.results || []).map(item => [String(item.key || ''), String(item.value ?? '')]));
  const staged = new Map((stagedResult.results || []).map(item => [String(item.key || ''), String(item.value ?? '')]));
  const finalMeta = new Map(live);
  for (const [key, value] of staged) finalMeta.set(key, value);
  const previousSiteKey = String(live.get('turnstile_site_key') || '').trim();
  const enabled = /^(?:1|true|yes|on)$/i.test(String(finalMeta.get('turnstile_enabled') || '').trim());
  const siteKey = String(finalMeta.get('turnstile_site_key') || '').trim();
  const sensitiveSecretRow = (payload.rows.sensitive_meta || [])
    .find(metaRow => String(metaRow?.key || '') === 'turnstile_secret_key');
  const suppliedSecret = Boolean(sensitiveSecretRow && String(sensitiveSecretRow.value ?? '').trim());
  let turnstileWarning = null;
  if (enabled) {
    if (!siteKey) {
      turnstileWarning = 'Turnstile 已自动关闭：备份缺少站点 Key，请重新配置后再启用。';
    } else {
      let readableSecret = false;
      // If the backup overwrites turnstile_secret_key with an empty value the
      // restored instance has no usable secret even when the live instance
      // currently does; mirror the old post-restore readability check.
      if (!(sensitiveSecretRow && !suppliedSecret)) {
        try { readableSecret = Boolean(String(await getTurnstileSecret(env) || '').trim()); } catch (_) {}
      }
      if (!turnstileSecretUsable(suppliedSecret, readableSecret, previousSiteKey, siteKey)) {
        turnstileWarning = 'Turnstile 已自动关闭：便携备份不包含可用密钥，原站点密钥与目标实例不匹配或密钥缺失。请重新填写站点密钥和 Secret 后再启用。';
      }
    }
  }
  if (turnstileWarning) {
    progress.warnings = Array.isArray(progress.warnings) ? progress.warnings : [];
    if (!progress.warnings.includes(turnstileWarning)) progress.warnings.push(turnstileWarning);
    // Record the disable as a post-upsert adjustment executed later in the
    // same atomic apply batch; the staging table stays immutable so a retried
    // preparing step always computes the same warning and adjustment.
    progress.adjustments = Array.isArray(progress.adjustments) ? progress.adjustments : [];
    if (!progress.adjustments.some(item => item.key === 'turnstile_enabled')) {
      progress.adjustments.push({ key: 'turnstile_enabled', value: '0', updated_at: nowSec() });
    }
  }
  await persistJobStep(env, jobId, leaseToken, { phase: 'ready_to_apply', progress });
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

function turnstileSecretUsable(suppliedSecret, readableSecret, previousSiteKey, siteKey) {
  return Boolean(suppliedSecret || (readableSecret && previousSiteKey === siteKey));
}

// ---------------------------------------------------------------------------
// Phase: applying. One D1 batch = one SQLite transaction. Replace mode swaps
// staged shadow tables into place (DDL + index recreation), merge mode upserts
// staged rows, app_meta is scoped-key upsert, and the job row advances to the
// post-apply phase in the very same transaction. A failure leaves live tables
// untouched; a crash after the claim re-runs the idempotent batch.
// ---------------------------------------------------------------------------
async function runApplyStep(env, row, leaseToken) {
  const jobId = row.id;
  const plan = parseJsonObject(row.plan);
  const progress = normalizeProgress(parseJsonObject(row.progress), plan);
  const now = nowSec();
  const quotedCols = (table) => plan.tables[table].columns.map(column => `"${column}"`).join(', ');
  const statements = [];
  if (plan.mode === 'replace') {
    const stageTargets = plan.stage_tables.targets;
    statements.push(env.DB.prepare('DELETE FROM nodes'));
    statements.push(env.DB.prepare('DELETE FROM checks'));
    statements.push(env.DB.prepare(`INSERT INTO nodes (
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
    FROM "${stageTargets}" WHERE type = 'tcp'`));
    statements.push(env.DB.prepare(`INSERT INTO checks (
      id, legacy_target_id, node_id, name, group_name, type, target_host, target_port, url,
      method, expected_status, timeout_ms, interval_sec, probe_region, enabled, sort_order,
      created_at, updated_at
    ) SELECT
      id, id, CASE WHEN type = 'tcp' THEN id ELSE NULL END, name, group_name, type,
      target_host, target_port, url, method, expected_status, timeout_ms, interval_sec,
      probe_region, enabled, sort_order, created_at, updated_at
    FROM "${stageTargets}" WHERE type = 'http' OR COALESCE(no_public_ip, 0) = 0`));
    for (const table of plan.table_order) {
      if (table === 'app_meta') continue;
      const stageTable = plan.stage_tables[table];
      statements.push(env.DB.prepare(`DROP TABLE "${table}"`));
      statements.push(env.DB.prepare(`ALTER TABLE "${stageTable}" RENAME TO "${table}"`));
      for (const indexSql of plan.tables[table].indexes || []) statements.push(env.DB.prepare(indexSql));
    }
    statements.push(env.DB.prepare(`INSERT OR REPLACE INTO app_meta (${quotedCols('app_meta')}) SELECT ${quotedCols('app_meta')} FROM "${plan.stage_tables.app_meta}"`));
  } else {
    for (const table of plan.table_order) {
      const columns = quotedCols(table);
      if (table === 'agent_credentials') {
        // REPLACE resolves *any* uniqueness conflict by deleting the other
        // row. agent_credentials.token_hash is a secondary UNIQUE column, so
        // a backup token colliding with a different live subject must abort
        // the atomic batch instead of silently deleting that credential.
        statements.push(env.DB.prepare(`INSERT INTO "agent_credentials" (${columns})
          SELECT ${columns} FROM "${plan.stage_tables[table]}" WHERE 1 = 1
          ON CONFLICT(subject_type, subject_id) DO UPDATE SET
            token_hash = excluded.token_hash,
            token_ciphertext = excluded.token_ciphertext,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            last_used_at = excluded.last_used_at`));
        continue;
      }
      statements.push(env.DB.prepare(`INSERT OR REPLACE INTO "${table}" (${columns}) SELECT ${columns} FROM "${plan.stage_tables[table]}"`));
    }
    statements.push(env.DB.prepare('DELETE FROM nodes'));
    statements.push(env.DB.prepare('DELETE FROM checks'));
    statements.push(env.DB.prepare(`INSERT INTO nodes (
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
    FROM targets WHERE type = 'tcp'`));
    statements.push(env.DB.prepare(`INSERT INTO checks (
      id, legacy_target_id, node_id, name, group_name, type, target_host, target_port, url,
      method, expected_status, timeout_ms, interval_sec, probe_region, enabled, sort_order,
      created_at, updated_at
    ) SELECT
      id, id, CASE WHEN type = 'tcp' THEN id ELSE NULL END, name, group_name, type,
      target_host, target_port, url, method, expected_status, timeout_ms, interval_sec,
      probe_region, enabled, sort_order, created_at, updated_at
    FROM targets WHERE type = 'http' OR COALESCE(no_public_ip, 0) = 0`));
  }
  for (const adjustment of progress.adjustments || []) {
    statements.push(env.DB.prepare('INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)')
      .bind(adjustment.key, adjustment.value, adjustment.updated_at ?? now));
  }
  const nextPhase = plan.runtime_cleanup ? 'runtime_cleanup' : 'finalizing';
  const appliedProgress = { ...progress, applied: true, current_table: null, phase_detail: nextPhase };
  // Lease fence: the job transition is part of the same D1 batch as the live
  // mutations, so it must fail the whole transaction when this worker no
  // longer owns the applying phase. A plain "WHERE lease_owner = ?" UPDATE
  // would simply match zero rows while the other statements in the batch
  // still committed, letting a stale worker replace live tables without
  // advancing the job. Setting status to a value rejected by the CHECK
  // constraint aborts and rolls back the entire batch instead.
  statements.push(env.DB.prepare(`UPDATE restore_jobs
    SET status = CASE WHEN lease_owner = ? AND phase = 'applying' AND status = 'running' THEN status ELSE 'lease_lost' END,
        phase = CASE WHEN lease_owner = ? AND phase = 'applying' AND status = 'running' THEN ? ELSE phase END,
        progress = CASE WHEN lease_owner = ? AND phase = 'applying' AND status = 'running' THEN ? ELSE progress END,
        updated_at = CASE WHEN lease_owner = ? AND phase = 'applying' AND status = 'running' THEN ? ELSE updated_at END,
        lease_owner = NULL, lease_expires_at = NULL
    WHERE id = ?`)
    .bind(
      leaseToken,
      leaseToken, nextPhase,
      leaseToken, JSON.stringify(appliedProgress),
      leaseToken, now,
      jobId,
    ));
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const fresh = await loadRestoreJob(env, jobId);
    if (fresh && fresh.phase !== 'applying' && parseJsonObject(fresh.progress).applied) {
      // The transaction committed even though the client saw an error.
      return publicRestoreJob(fresh);
    }
    if (fresh && (fresh.phase !== 'applying' || fresh.lease_owner !== leaseToken)) {
      // The lease fence rolled our stale batch back (or another worker has
      // already moved the job on). Never mark a job failed based on a lease
      // we no longer own; the current owner continues from durable state.
      return publicRestoreJob(fresh);
    }
    const message = `应用恢复数据失败，线上数据未改变：${String(error?.message || error)}`;
    return await failRestoreJobFromStep(env, fresh || row, leaseToken, new Error(message), { fromPhase: 'applying' });
  }
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

async function failRestoreJobFromStep(env, row, leaseToken, error, options = {}) {
  const jobId = row.id;
  const plan = parseJsonObject(row.plan);
  const progress = normalizeProgress(parseJsonObject(row.progress), plan);
  const message = String(error?.message || error || '恢复失败').slice(0, 800);
  progress.failure = message;
  const updated = await env.DB.prepare(`UPDATE restore_jobs
    SET phase = 'cleanup', progress = ?, error = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL
    WHERE id = ? AND lease_owner = ? AND status IN ('queued', 'running')`)
    .bind(JSON.stringify(progress), message, nowSec(), jobId, leaseToken)
    .run();
  if (Number(updated?.meta?.changes || 0) !== 1) {
    // Lease was lost or the job already moved on (for example after a crash
    // claim was reclaimed). Re-read instead of overwriting newer state.
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

// ---------------------------------------------------------------------------
// Phase: runtime_cleanup (replace mode only). Bounded D1 runtime-table deletes
// and bounded R2 key/prefix cleanup, one unit per advance step.
// ---------------------------------------------------------------------------
async function runRuntimeCleanupStep(env, row, leaseToken) {
  const jobId = row.id;
  const plan = parseJsonObject(row.plan);
  const progress = normalizeProgress(parseJsonObject(row.progress), plan);
  const runtime = progress.runtime || {
    d1_index: 0,
    d1_done: false,
    r2: { state_keys_deleted: false, prefix_index: 0, done: false, warnings: [] },
  };
  progress.runtime = runtime;
  if (!runtime.d1_done) {
    let executed = 0;
    while (executed < RESTORE_RUNTIME_STATEMENTS_PER_STEP && runtime.d1_index < RUNTIME_TABLES.length) {
      const table = RUNTIME_TABLES[runtime.d1_index];
      try {
        const result = await env.DB.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} LIMIT ${RESTORE_RUNTIME_DELETE_ROWS})`).run();
        const changes = Number(result?.meta?.changes || 0);
        executed += 1;
        if (changes < RESTORE_RUNTIME_DELETE_ROWS) runtime.d1_index += 1;
      } catch (error) {
        if (/no such table/i.test(String(error?.message || error))) {
          runtime.d1_index += 1;
          executed += 1;
          continue;
        }
        throw error;
      }
    }
    if (runtime.d1_index >= RUNTIME_TABLES.length) runtime.d1_done = true;
    await persistJobStep(env, jobId, leaseToken, { phase: 'runtime_cleanup', progress });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  if (!runtime.r2) runtime.r2 = { state_keys_deleted: false, prefix_index: 0, done: false, warnings: [] };
  const r2 = runtime.r2;
  if (!r2.done) {
    if (!env.ARCHIVE) {
      if (!r2.warnings.includes('missing_r2')) r2.warnings.push('missing_r2');
      r2.done = true;
      progress.runtime.done = true;
      await persistJobStep(env, jobId, leaseToken, { phase: 'finalizing', progress });
      return publicRestoreJob(await loadRestoreJob(env, jobId));
    }
    const prefixes = runtimeR2Prefixes(env);
    if (!r2.state_keys_deleted) {
      const keys = [
        String(env.R2_STATE_KEY || 'state/status.json').replace(/^\/+/, ''),
        String(env.STATUS_SNAPSHOT_KEY || 'status/status.json').replace(/^\/+/, ''),
      ];
      try { await env.ARCHIVE.delete(keys); } catch (error) {
        r2.warnings.push(`runtime key cleanup failed: ${String(error?.message || error)}`);
      }
      r2.state_keys_deleted = true;
      await persistJobStep(env, jobId, leaseToken, { phase: 'runtime_cleanup', progress });
      return publicRestoreJob(await loadRestoreJob(env, jobId));
    }
    if (r2.prefix_index < prefixes.length) {
      const prefix = prefixes[r2.prefix_index];
      try {
        const page = await env.ARCHIVE.list({ prefix, limit: RESTORE_R2_LIST_LIMIT });
        const keys = (page.objects || []).map(item => item.key).filter(Boolean);
        if (keys.length) await env.ARCHIVE.delete(keys);
        if (keys.length === 0 || (!page.truncated && keys.length < RESTORE_R2_LIST_LIMIT)) r2.prefix_index += 1;
      } catch (error) {
        r2.warnings.push(`${prefix} cleanup failed: ${String(error?.message || error)}`);
        r2.prefix_index += 1;
      }
      await persistJobStep(env, jobId, leaseToken, { phase: 'runtime_cleanup', progress });
      return publicRestoreJob(await loadRestoreJob(env, jobId));
    }
    r2.done = true;
    progress.runtime.done = true;
    await persistJobStep(env, jobId, leaseToken, { phase: 'finalizing', progress });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  await persistJobStep(env, jobId, leaseToken, { phase: 'finalizing', progress });
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

function runtimeR2Prefixes(env) {
  // Mirror the exact prefixes used by storage.js, telemetry-buffer.js,
  // probe-history-buffer.js and the metrics readers. Replace-mode cleanup must
  // follow operator overrides instead of deleting unrelated default prefixes.
  const configuredPrefix = (value, fallback) => {
    const cleaned = String(value || fallback).replace(/^\/+|\/+$/g, '');
    return `${cleaned || fallback}/`;
  };
  return [...new Set([
    configuredPrefix(env.R2_HISTORY_PREFIX, 'history'),
    configuredPrefix(env.AGENT_R2_HISTORY_PREFIX, 'agent-history'),
    configuredPrefix(env.AGENT_R2_STATE_PREFIX, 'agent-state'),
    'latency/v1/',
    configuredPrefix(env.PROBE_HISTORY_R2_PREFIX, 'probe-history-v1'),
    configuredPrefix(env.AGENT_METRICS_R2_PREFIX, 'agent-metrics-v1'),
  ])];
}

// ---------------------------------------------------------------------------
// Phase: cleanup / finalizing / cancelling. Drops staged shadow tables one per
// step, deletes the encrypted job payload, revokes admin sessions atomically
// with the terminal transition when required, and records the final summary.
// ---------------------------------------------------------------------------
async function runCleanupStep(env, row, leaseToken) {
  const jobId = row.id;
  const plan = parseJsonObject(row.plan);
  const progress = normalizeProgress(parseJsonObject(row.progress), plan);
  const cleanup = progress.cleanup;
  const stageTables = Object.values(plan.stage_tables || {});
  const remaining = stageTables.filter(name => !cleanup.dropped.includes(name));
  if (remaining.length) {
    const name = remaining[0];
    try {
      await env.DB.prepare(`DROP TABLE IF EXISTS "${name}"`).run();
      delete cleanup.drop_attempts[name];
      cleanup.dropped.push(name);
    } catch (error) {
      const reason = String(error?.message || error);
      if (/no such table/i.test(reason)) {
        delete cleanup.drop_attempts[name];
        cleanup.dropped.push(name);
      } else {
        // Do not mark a table as dropped when DROP actually failed: retrying
        // on the next advance step removes transient leaks. Give up only
        // after the same bounded attempt count used for payload deletion.
        const attempts = Number(cleanup.drop_attempts[name] || 0) + 1;
        cleanup.drop_attempts[name] = attempts;
        if (attempts >= RESTORE_CLEANUP_ATTEMPTS) {
          cleanup.dropped.push(name);
          const warning = `暂存表 ${name} 清理失败：${reason}`;
          if (!progress.cleanup_warnings.includes(warning)) progress.cleanup_warnings.push(warning);
          const exhausted = `暂存表 ${name} 多次清理失败，已停止重试。`;
          if (!progress.cleanup_warnings.includes(exhausted)) progress.cleanup_warnings.push(exhausted);
        }
      }
    }
    await persistJobStep(env, jobId, leaseToken, { phase: row.phase, progress });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  if (!cleanup.payload_deleted && !cleanup.payload_delete_failed) {
    try {
      if (row.payload_key) await env.ARCHIVE.delete(row.payload_key);
      cleanup.payload_deleted = true;
    } catch (error) {
      cleanup.attempts = Number(cleanup.attempts || 0) + 1;
      if (!progress.cleanup_warnings.includes(`恢复任务载荷清理失败：${String(error?.message || error)}`)) {
        progress.cleanup_warnings.push(`恢复任务载荷清理失败：${String(error?.message || error)}`);
      }
      if (cleanup.attempts >= RESTORE_CLEANUP_ATTEMPTS) {
        cleanup.payload_delete_failed = true;
        progress.cleanup_warnings.push('恢复任务载荷多次清理失败，已停止重试。');
      }
      await persistJobStep(env, jobId, leaseToken, { phase: row.phase, progress });
      return publicRestoreJob(await loadRestoreJob(env, jobId));
    }
  }
  const now = nowSec();
  const payloadCleared = cleanup.payload_deleted || cleanup.payload_delete_failed;
  if (row.phase === 'cancelling') {
    const summary = {
      mode: plan.mode,
      cancelled: true,
      applied: Boolean(progress.applied),
      ...(Object.keys(plan.skipped || {}).length ? { skipped: plan.skipped } : {}),
      ...(progress.cleanup_warnings.length ? { cleanup_warnings: progress.cleanup_warnings } : {}),
    };
    await finalizeJobRow(env, jobId, leaseToken, {
      status: 'cancelled', phase: 'done', progress, summary, error: null, clearPayloadKey: Boolean(cleanup.payload_deleted),
    });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  if (row.phase === 'cleanup') {
    const message = progress.failure || row.error || '恢复失败';
    const summary = {
      mode: plan.mode,
      applied: Boolean(progress.applied),
      restored: progress.restored || {},
      error: message,
      ...(Object.keys(plan.skipped || {}).length ? { skipped: plan.skipped } : {}),
      ...(progress.cleanup_warnings.length ? { cleanup_warnings: progress.cleanup_warnings } : {}),
    };
    await finalizeJobRow(env, jobId, leaseToken, {
      status: 'failed', phase: 'done', progress, summary, error: message, clearPayloadKey: Boolean(cleanup.payload_deleted),
    });
    return publicRestoreJob(await loadRestoreJob(env, jobId));
  }
  // Success path ('finalizing'): build the terminal summary matching the old
  // synchronous restore response fields.
  const summary = {
    mode: plan.mode,
    restored: progress.restored || {},
    applied: true,
    ...(plan.privileged_restore ? { privileged_restore: true } : {}),
    ...(plan.revoke_sessions ? { sessions_revoked: true } : {}),
    ...(Object.keys(plan.skipped || {}).length ? { skipped: plan.skipped } : {}),
    ...((progress.warnings || []).length ? { warnings: progress.warnings } : {}),
    ...(plan.runtime_cleanup ? { runtime_cleanup: runtimeCleanupSummary(progress) } : {}),
    ...(progress.cleanup_warnings.length ? { cleanup_warnings: progress.cleanup_warnings } : {}),
  };
  await finalizeJobRow(env, jobId, leaseToken, {
    status: 'succeeded', phase: 'done', progress, summary, error: null,
    clearPayloadKey: Boolean(cleanup.payload_deleted), revokeSessions: Boolean(plan.revoke_sessions),
  });
  return publicRestoreJob(await loadRestoreJob(env, jobId));
}

function runtimeCleanupSummary(progress) {
  const runtime = progress.runtime || {};
  const r2 = runtime.r2 || {};
  const warnings = Array.isArray(r2.warnings) ? r2.warnings : [];
  return { d1_cleared: Boolean(runtime.d1_done), r2_cleared: warnings.length === 0, warnings };
}

async function finalizeJobRow(env, jobId, leaseToken, options) {
  const now = nowSec();
  const statements = [];
  if (options.revokeSessions) {
    // Guard revocation with the same lease/status precondition as the terminal
    // job update so a worker that lost its lease can never revoke sessions
    // without also committing the terminal transition in the same batch.
    statements.push(env.DB.prepare(`DELETE FROM app_meta
      WHERE key IN (${ADMIN_SESSION_META_KEYS.map(() => '?').join(', ')})
        AND EXISTS (SELECT 1 FROM restore_jobs WHERE id = ? AND lease_owner = ? AND status IN ('running', 'queued'))`)
      .bind(...ADMIN_SESSION_META_KEYS, jobId, leaseToken));
  }
  const sets = [
    'status = ?', 'phase = ?', 'progress = ?', 'summary = ?', 'error = ?',
    'finished_at = ?', 'updated_at = ?', 'lease_owner = NULL', 'lease_expires_at = NULL',
  ];
  const binds = [
    options.status, options.phase, JSON.stringify(options.progress), JSON.stringify(options.summary),
    options.error == null ? null : options.error, now, now,
  ];
  if (options.clearPayloadKey) sets.push('payload_key = NULL');
  binds.push(jobId, leaseToken);
  statements.push(env.DB.prepare(`UPDATE restore_jobs SET ${sets.join(', ')}
    WHERE id = ? AND lease_owner = ? AND status IN ('running', 'queued')`).bind(...binds));
  await env.DB.batch(statements);
}

function publicRestoreJob(row) {
  if (!row) return null;
  const progress = parseJsonObject(row.progress);
  const summary = parseJsonObject(row.summary);
  const publicProgress = {
    tables_total: Number(progress.tables_total || 0),
    tables_done: Number(progress.tables_done || 0),
    current_table: progress.current_table || null,
    rows_total: Number(progress.rows_total || 0),
    rows_done: Number(progress.rows_done || 0),
    applied: Boolean(progress.applied),
  };
  if (progress.runtime) {
    publicProgress.runtime = {
      d1_cleared: Boolean(progress.runtime.d1_done),
      r2_done: Boolean(progress.runtime.r2?.done),
    };
  }
  return {
    ...summary,
    id: row.id,
    ok: true,
    status: row.status,
    phase: row.phase,
    mode: row.mode,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at ?? null,
    cancel_requested: Boolean(row.cancel_requested_at),
    progress: publicProgress,
    ...(row.error ? { error: row.error } : {}),
  };
}

async function loadRestoreJob(env, jobId) {
  return await env.DB.prepare('SELECT * FROM restore_jobs WHERE id = ?').bind(jobId).first() || null;
}

function validateRestoreJobId(jobId) {
  if (!RESTORE_JOB_ID_RE.test(String(jobId || ''))) throw new ApiError(400, '恢复任务 ID 无效');
}

function normalizeProgress(progress, plan) {
  const out = progress && typeof progress === 'object' && !Array.isArray(progress) ? progress : {};
  if (!out.stage) out.stage = { table_index: 0, segment_index: 0, row_offset: 0 };
  if (!Array.isArray(out.created_tables)) out.created_tables = [];
  if (!out.restored) out.restored = {};
  if (!Array.isArray(out.warnings)) out.warnings = [];
  if (!Array.isArray(out.adjustments)) out.adjustments = [];
  if (!out.cleanup) out.cleanup = {};
  if (!Array.isArray(out.cleanup.dropped)) out.cleanup.dropped = [];
  if (!out.cleanup.drop_attempts || typeof out.cleanup.drop_attempts !== 'object' || Array.isArray(out.cleanup.drop_attempts)) out.cleanup.drop_attempts = {};
  if (!Array.isArray(out.cleanup_warnings)) out.cleanup_warnings = [];
  if (out.tables_total == null) out.tables_total = (plan.table_order || []).length;
  return out;
}

// ---------------------------------------------------------------------------
// Payload encryption / decryption. Uses server key material that already
// exists for pre-restore snapshots (BACKUP_SNAPSHOT_KEY or
// TOTP_ENCRYPTION_KEY); fails closed when neither is configured. The job id is
// bound as AES-GCM additional data so payloads cannot be swapped across jobs.
// ---------------------------------------------------------------------------
function restoreJobMaterial(env) {
  return String(env.BACKUP_SNAPSHOT_KEY || env.TOTP_ENCRYPTION_KEY || '').trim();
}

function restoreJobAad(jobId) {
  return new TextEncoder().encode(`NIE-SLA:restore-job:v1:${jobId}`);
}

async function encryptJobPayload(env, jobId, payload) {
  const material = restoreJobMaterial(env);
  if (!material) throw new ApiError(503, '缺少恢复任务加密材料（BACKUP_SNAPSHOT_KEY 或 TOTP_ENCRYPTION_KEY），已拒绝恢复');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: restoreJobAad(jobId) },
    await deriveSecretMaterialKey(material, ['encrypt']),
    new TextEncoder().encode(JSON.stringify(payload)),
  ));
  return {
    schema: RESTORE_JOB_ENVELOPE_SCHEMA,
    job_id: jobId,
    algorithm: 'A256GCM',
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(encrypted),
  };
}

async function decryptJobPayload(env, jobId, envelope) {
  const material = restoreJobMaterial(env);
  if (!material) throw new Error('缺少恢复任务加密材料（BACKUP_SNAPSHOT_KEY 或 TOTP_ENCRYPTION_KEY）');
  if (!envelope || typeof envelope !== 'object' || envelope.schema !== RESTORE_JOB_ENVELOPE_SCHEMA
    || envelope.job_id !== jobId || envelope.algorithm !== 'A256GCM') {
    throw new Error('恢复任务载荷格式无效');
  }
  try {
    const combined = base64ToBytes(String(envelope.ciphertext || ''));
    const iv = base64ToBytes(String(envelope.iv || ''));
    if (iv.length !== 12 || combined.length <= 16) throw new Error('invalid envelope');
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: restoreJobAad(jobId) },
      await deriveSecretMaterialKey(material, ['decrypt']),
      combined,
    );
    const payload = JSON.parse(new TextDecoder().decode(plaintext));
    if (!payload || payload.job_id !== jobId || !payload.rows) throw new Error('invalid payload');
    return payload;
  } catch (_) {
    throw new Error('恢复任务载荷无法解密或已损坏（加密材料可能已变更）');
  }
}

async function loadJobPayload(env, row) {
  if (!row.payload_key) throw new Error('恢复任务载荷已被清理');
  let envelope;
  try {
    envelope = await readR2JsonStrict(env, row.payload_key);
  } catch (error) {
    throw new Error(`恢复任务载荷读取失败：${String(error?.message || error)}`);
  }
  if (!envelope) throw new Error('恢复任务载荷缺失或已被清理');
  return await decryptJobPayload(env, row.id, envelope);
}

// ---------------------------------------------------------------------------
// Synchronous validation / normalization helpers
// ---------------------------------------------------------------------------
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

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isBindableCellValue(value) {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function normalizeRowsForTable(table, rows, columns, requiredKeys, label = table) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new ApiError(400, `备份表 ${label} 格式无效`);
  if (rows.length > MAX_RESTORE_ROWS_PER_TABLE) throw new ApiError(413, `备份表 ${label} 行数超过上限 ${MAX_RESTORE_ROWS_PER_TABLE}`);
  const out = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!isPlainObject(row)) throw new ApiError(400, `备份表 ${label} 包含无效行`);
    const projected = {};
    let columnCount = 0;
    for (const column of columns) {
      if (!Object.prototype.hasOwnProperty.call(row, column)) continue;
      const value = row[column];
      if (!isBindableCellValue(value)) throw new ApiError(400, `备份表 ${label} 第 ${index + 1} 行字段 ${column} 类型无效`);
      projected[column] = value;
      columnCount += 1;
    }
    // Unknown future columns are ignored for forward compatibility; rows that
    // only contain unknown columns are skipped just like the old restoreRows.
    if (!columnCount) continue;
    for (const key of requiredKeys) {
      const value = projected[key];
      if (value == null || String(value) === '') throw new ApiError(400, `备份表 ${label} 第 ${index + 1} 行缺少主键字段 ${key}`);
    }
    out.push(projected);
  }
  return out;
}

function normalizeAgentTokens(rows) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new ApiError(400, '节点凭据备份格式无效');
  if (rows.length > MAX_RESTORE_ROWS_PER_TABLE) throw new ApiError(413, `节点凭据行数超过上限 ${MAX_RESTORE_ROWS_PER_TABLE}`);
  const out = [];
  const seen = new Set();
  const seenTokens = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!isPlainObject(row)) throw new ApiError(400, '节点凭据备份包含无效行');
    const type = String(row.subject_type || '').trim().toLowerCase();
    const id = sanitizeAgentId(row.subject_id);
    if (!['agent', 'latency'].includes(type) || !id) throw new ApiError(400, '节点凭据标识无效');
    const token = String(row.token || '').trim();
    if (!/^nst_[a-f0-9]{48}(?:[a-f0-9]{16})?$/.test(token)) throw new ApiError(400, `节点 ${id} 的备份 Token 格式无效`);
    const key = `${type}:${id}`;
    if (seen.has(key)) throw new ApiError(400, `节点 ${id} 的备份凭据重复`);
    seen.add(key);
    // agent_credentials.token_hash is UNIQUE across subjects. Two subjects
    // cannot share one token, so reject such an archive up front instead of
    // letting the unique index turn the apply into a destructive REPLACE.
    if (seenTokens.has(token)) throw new ApiError(400, '节点凭据备份包含重复 Token');
    seenTokens.add(token);
    out.push({ subject_type: type, subject_id: id, token });
  }
  return out;
}

function normalizeRecoverableProxySecrets(rows, now) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new ApiError(400, '代理检测凭据备份格式无效');
  if (rows.length > MAX_RESTORE_ROWS_PER_TABLE) throw new ApiError(413, `代理检测凭据行数超过上限 ${MAX_RESTORE_ROWS_PER_TABLE}`);
  const out = [];
  for (const row of rows) {
    if (!isPlainObject(row)) throw new ApiError(400, '代理检测凭据备份包含无效行');
    const targetId = String(row.target_id || '');
    const agentId = String(row.agent_id || '');
    if (!targetId || !agentId) throw new ApiError(400, '代理检测凭据备份缺少目标标识');
    if (typeof row.secret_value !== 'string') throw new ApiError(400, `代理目标 ${targetId} 的凭据材料无效`);
    const updatedAt = row.updated_at ?? now;
    if (!isBindableCellValue(updatedAt)) throw new ApiError(400, `代理目标 ${targetId} 的更新时间无效`);
    out.push({ target_id: targetId, agent_id: agentId, secret_value: row.secret_value, updated_at: updatedAt });
  }
  return out;
}

function normalizeRecoverableSensitiveMeta(rows, now) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new ApiError(400, '敏感配置备份格式无效');
  if (rows.length > MAX_RESTORE_ROWS_PER_TABLE) throw new ApiError(413, `敏感配置行数超过上限 ${MAX_RESTORE_ROWS_PER_TABLE}`);
  const out = [];
  for (const row of rows) {
    if (!isPlainObject(row)) throw new ApiError(400, '敏感配置备份包含无效行');
    const key = String(row.key || '');
    if (!SENSITIVE_META_KEYS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(row, 'value')) throw new ApiError(400, `敏感配置 ${key} 缺少备份内容`);
    const updatedAt = row.updated_at ?? now;
    if (!isBindableCellValue(updatedAt)) throw new ApiError(400, `敏感配置 ${key} 的更新时间无效`);
    out.push({ key, value: String(row.value ?? ''), updated_at: updatedAt });
  }
  return out;
}

async function loadTableSchema(env, table) {
  const info = await env.DB.prepare(`PRAGMA table_info("${table}")`).all();
  const columns = (info.results || []).map(row => String(row.name || '')).filter(Boolean);
  if (!columns.length) throw new ApiError(500, `无法读取备份表结构：${table}`);
  const master = await env.DB.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).bind(table).first();
  const sql = String(master?.sql || '');
  if (!sql) throw new ApiError(500, `无法读取备份表结构：${table}`);
  const indexResult = await env.DB.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`).bind(table).all();
  const indexes = (indexResult.results || []).map(row => String(row.sql || '')).filter(Boolean);
  return { columns, sql, indexes };
}

function shadowCreateTableSql(table, shadow, sql) {
  const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"${escaped}"|\`${escaped}\`|\\[${escaped}\\]|${escaped})\\s*`, 'i');
  if (!pattern.test(sql)) throw new ApiError(500, `无法解析备份表结构：${table}`);
  return `CREATE TABLE "${shadow}" ${sql.replace(pattern, '').trimStart()}`;
}

function restoreStageTableName(jobId, table) {
  return `restore_stage_${jobId}_${table}`;
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

// Per-node token re-encryption for the staging phase. Mirrors the envelope
// format used by agent-credentials.js (AES-GCM with SHA-256(material) key and
// subject-bound additional data) so restoreAgentTokens' wire format stays
// identical without writing live rows before the atomic apply.
async function encryptAgentTokenForRestore(token, env, subjectType, subjectId) {
  const material = String(env.TOTP_ENCRYPTION_KEY || '').trim();
  if (!material) throw new Error('缺少 TOTP_ENCRYPTION_KEY，无法重新加密节点 Token');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`nie-sla:${subjectType}:${subjectId}`) },
    await deriveSecretMaterialKey(material, ['encrypt']),
    new TextEncoder().encode(token),
  ));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return ENCRYPTED_SECRET_PREFIX + bytesToBase64(combined);
}

// ---------------------------------------------------------------------------
// Export/preview helpers (unchanged semantics)
// ---------------------------------------------------------------------------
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
