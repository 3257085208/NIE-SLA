import { enrichCfContext, probeTarget, saveCheck, runDueTargets, runFastStatusTargets, loadProbeTargetRows, commitR2StateSync } from './probe.js';
import { createR2StateSyncSession, readR2State } from './storage.js';
import { writeStatusSnapshot } from './status.js';
import { archiveYesterdayOncePerLocalDay, cleanupDebugLogs, cleanupFinishedAgentTasks, cleanupOldCheckBuckets, cleanupVolatileHistory, drainRestoreJobs, ensureV6Schema, getExchangeRates, refreshCheckBucketDays, reconcileOpenIncidents, writeProbeBucketsToD1 } from './admin.js';
import { appendBufferedProbeHistoryBatch } from './probe-history-buffer.js';
import { cleanupRateLimitsD1 } from './ratelimit.js';
import { cleanupAgentMetricsR2 } from './metrics.js';
import { runAlertChecks } from './alerts.js';
import { handleRequest } from './routes.js';
import { constantTimeEqual, internalRequestAuthorized, internalRequestHeaders, internalScheduleSecret, json } from './auth.js';
import { clamp, parseBoolean, shouldRunScheduledFollowups } from './utils.js';
import { routeStaticAssets } from './static-assets.js';
import { publishStatusEvents } from './status-stream.js';
import { withS3Archive } from './r2s3.js';
export { TelemetryBuffer } from './telemetry-buffer.js';
export { ProbeHistoryBuffer } from './probe-history-buffer.js';
export { StatusStream } from './status-stream.js';

const INTERNAL_SCHEDULE_PATH = '/api/internal/scheduled';



export class ProbeRegion {
  constructor(state, env) { this.state = state; this.env = withS3Archive(env); this.scheduledRun = null; }

  async fetch(request) {
    if (request.method !== 'POST') return json({ ok: false, error: '不支持该请求方法' }, 405);
    if (!internalRequestAuthorized(request, this.env)) return json({ ok: false, error: '未授权' }, 401, this.env);
    const url = new URL(request.url);
    if (url.pathname === '/scheduled') {
      const expected = internalScheduleSecret(this.env);
      const presented = String(request.headers.get('x-nie-sla-internal-secret') || request.headers.get('x-nstatus-internal-secret') || '');
      if (!expected || !constantTimeEqual(expected, presented)) return json({ ok: false, error: '未授权' }, 401, this.env);
      const body = await request.json().catch(() => ({}));
      if (this.scheduledRun) return json({ ok: true, skipped: true, reason: 'scheduled_run_in_progress' }, 200, this.env);
      this.scheduledRun = runScheduledTasks(this.env, String(body.cron || '* * * * *'), { serialized: true });
      try { return json(await this.scheduledRun, 200, this.env); }
      finally { this.scheduledRun = null; }
    }
    if (url.pathname === '/debug-colo') {
      const meta = await request.json().catch(() => ({}));
      const cf = await enrichCfContext(request.cf || {}, this.env);
      return json({ ok: true, region: meta.region || null, version: meta.version || null, objectName: meta.objectName || null, colo: cf.colo, echo_colo: cf.echo_colo, trace_colo: null, request_colo: cf.request_colo });
    }
    const body = await request.json();
    if (url.pathname === '/batch-probe-and-save') return json(await this.batchProbeAndSave(body, request.cf || {}), 200, this.env);
    if (url.pathname === '/batch-current-status') return json(await this.batchProbeCurrentStatus(body, request.cf || {}), 200, this.env);
    const target = body?.target || body;
    const checkedAt = Number(body?.checked_at || Math.floor(Date.now() / 1000));
    const result = await probeTarget(target, await enrichCfContext(request.cf || {}, this.env));
    if (url.pathname === '/probe-and-save') {
      const saved = await saveCheck(this.env, target, checkedAt, result, body?.previous || null);
      return json({ target_id: target.id, name: target.name, ...result, saved, state_update: saved.state_update });
    }
    return json(result);
  }

  async batchProbeAndSave(body, cf = {}) {
    const targets = Array.isArray(body?.targets) ? body.targets : [];
    const previous = body?.previous && typeof body.previous === 'object' && !Array.isArray(body.previous) ? body.previous : {};
    const checkedAt = Number(body?.checked_at || Math.floor(Date.now() / 1000));
    const concurrency = clamp(Number(this.env.CONCURRENCY || 20), 1, 40);
    const results = [];
    // Collect every due target's probe buckets during the batch and append them
    // to the shared history hub with one DO request instead of one per target.
    const historyEntries = [];
    const historyAppend = async (targetId, writes) => { historyEntries.push({ target_id: targetId, writes }); };
    const statements = [];
    for (let i = 0; i < targets.length; i += concurrency) {
      const chunk = targets.slice(i, i + concurrency);
      const settled = await Promise.allSettled(chunk.map(async (target) => {
        const result = await probeTarget(target, await enrichCfContext(cf, this.env));
        const saved = await saveCheck(this.env, target, checkedAt, result, previous[target.id] || null, { historyAppend, statementCollector: statements });
        return { target_id: target.id, name: target.name, ...result, saved, state_update: saved.state_update };
      }));
      for (let index = 0; index < settled.length; index += 1) {
        const item = settled[index];
        if (item.status === 'fulfilled') results.push(item.value);
        else results.push(batchFailure(chunk[index], item.reason));
      }
    }
    if (statements.length) {
      try {
        for (let i = 0; i < statements.length; i += 50) {
          await this.env.DB.batch(statements.slice(i, i + 50));
        }
      } catch (error) {
        console.error('region batch D1 writes failed:', String(error?.message || error));
      }
    }
    if (historyEntries.length) {
      try {
        await appendBufferedProbeHistoryBatch(this.env, historyEntries);
      } catch (error) {
        console.error('probe history batch append failed, falling back to D1:', String(error?.message || error));
        await writeProbeBucketsToD1(this.env, historyEntries);
      }
    }
    return { ok: true, count: results.length, results };
  }

  async batchProbeCurrentStatus(body, cf = {}) {
    const targets = Array.isArray(body?.targets) ? body.targets : [];
    const concurrency = clamp(Number(this.env.CONCURRENCY || 20), 1, 40);
    const results = [];
    for (let i = 0; i < targets.length; i += concurrency) {
      const chunk = targets.slice(i, i + concurrency);
      const settled = await Promise.allSettled(chunk.map(async (target) => {
        const result = await probeTarget(target, await enrichCfContext(cf, this.env));
        return { target_id: target.id, name: target.name, ...result };
      }));
      for (let index = 0; index < settled.length; index += 1) {
        const item = settled[index];
        if (item.status === 'fulfilled') results.push(item.value);
        else results.push(batchFailure(chunk[index], item.reason));
      }
    }
    return { ok: true, count: results.length, results };
  }
}

function batchFailure(target, reason) {
  return {
    ok: false,
    target_id: target?.id ?? null,
    name: target?.name || null,
    error: String(reason?.message || reason),
  };
}



export default {
  async fetch(request, env, ctx) {
    try {
      env = withS3Archive(env);
      const url = new URL(request.url);
      // The workers.dev hostname is the only entry point for self-hosted
      // one-click deployments, so it stays available by default. Deployments
      // with a custom domain that want to reject the parallel hostname set
      // ALLOW_WORKERS_DEV="false"; the official production worker also turns
      // workers.dev off at the configuration level.
      const host = String(url.hostname || '').toLowerCase();
      const workersDevFlag = String(env.ALLOW_WORKERS_DEV ?? 'true').trim().toLowerCase();
      if (host.endsWith('.workers.dev') && (workersDevFlag === 'false' || workersDevFlag === '0')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.pathname === INTERNAL_SCHEDULE_PATH) return handleInternalScheduledRequest(request, env);
      if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') {
        const assetResponse = await routeStaticAssets(request, env);
        if (assetResponse) return assetResponse;
      }
      return await handleRequest(request, env, ctx);
    }
    catch (err) {
      const status = err?.status || 500;
      const message = status === 500 ? '服务器内部错误' : String(err?.message || '请求失败');
      if (status >= 500) {
        // Server-side failures must leave a trail: the client only receives a
        // generic message, so the route and stack are the only way to debug a
        // broken deployment from Workers Logs.
        let route = 'unknown';
        try { route = new URL(request.url).pathname; } catch (_) {}
        console.error('unhandled request error', String(request.method || 'GET'), route, String(err?.stack || err?.message || err).slice(0, 1200));
      }
      return json({ ok: false, error: message }, status, env, err?.headers || null);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(dispatchScheduledTasks(withS3Archive(env), controller.cron));
  },
};

export async function runScheduledTasks(env, cron, options = {}) {
  const results = {};
  const timings = {};
  const measure = async (name, task) => {
    const started = Date.now();
    try { return await task(); }
    finally { timings[name] = Date.now() - started; }
  };
  try { await ensureV6Schema(env); } catch (err) { results.schema_error = String(err?.message || err); }


  // One target scan per scheduled run shared by both per-minute schedulers.
  let scheduledTargetRows = null;
  try { scheduledTargetRows = await loadProbeTargetRows(env); } catch (err) { results.target_scan_error = String(err?.message || err); }
  // Read the R2 status once per round and reuse it for both schedulers. The
  // due scheduler re-reads after taking its lease, so lease correctness is
  // unchanged; the fast scheduler applies the in-memory overlay of fresh probes.
  let scheduledState = null;
  if (scheduledTargetRows?.length) {
    try { scheduledState = await readR2State(env); } catch (err) { results.state_read_error = String(err?.message || err); }
  }
  const targetOptions = { ...(scheduledTargetRows ? { targetRows: scheduledTargetRows } : {}), ...(scheduledState ? { state: scheduledState } : {}) };
  // Both schedulers buffer their R2 state updates in one session; the durable
  // merge (and its app_meta lock) runs once per round instead of twice.
  const stateSync = createR2StateSyncSession();
  const historyEntries = [];
  const historyAppend = async (targetId, writes) => { historyEntries.push({ target_id: targetId, writes }); };
  try { results.probe = await measure('probe', () => runDueTargets(env, { skipLease: options.serialized === true, ...targetOptions, stateSync, historyAppend })); } catch (err) { results.probe_error = String(err?.message || err); }
  // One batched ProbeHistory DO request per round (max MAX_TARGETS_PER_RUN)
  // instead of one request per probed target. On failure keep the previous
  // durability guarantee by writing every collected bucket to the D1 fallback.
  if (historyEntries.length) {
    try { results.history_append = await appendBufferedProbeHistoryBatch(env, historyEntries); }
    catch (err) {
      console.error('scheduled probe history batch append failed:', String(err?.message || err));
      try {
        const fallback = await writeProbeBucketsToD1(env, historyEntries);
        if (fallback?.ok) results.history_fallback = 'd1';
        else results.history_append_error = String(fallback?.error || 'd1_fallback_failed');
      } catch (fallbackErr) { results.history_append_error = String(fallbackErr?.message || fallbackErr); }
    }
  }
  if (results.probe_error || shouldRunScheduledFollowups(results.probe)) {
    try { await recordProbeResult(env, cron, results.probe, results.probe_error, timings.probe); } catch (_) {}
  }
  const historyProbeCount = Number(results.probe?.count || 0);
  try { results.fast_status = await measure('fast_status', () => runFastStatusTargets(env, { skipLease: options.serialized === true, ...targetOptions, stateSync })); } catch (err) { results.fast_status_error = String(err?.message || err); }
  let stateCommit = null;
  try { stateCommit = await measure('state_sync', () => commitR2StateSync(env, stateSync)); } catch (err) { results.state_sync_error = String(err?.message || err); }
  if (stateCommit?.warning) {
    if (Array.isArray(results.probe?.results)) {
      results.probe.results = results.probe.results.map(item => (item && typeof item === 'object' ? { ...item, warning: stateCommit.warning } : item));
    }
    if (results.fast_status && typeof results.fast_status === 'object') results.fast_status.warning = stateCommit.warning;
  }
  const statusEvents = [...(results.probe?.events || []), ...(results.fast_status?.events || [])];
  if (statusEvents.length) {
    try { results.status_stream = await measure('status_stream', () => publishStatusEvents(env, statusEvents)); } catch (err) {
      results.status_stream_error = String(err?.message || err);
    }
  }
  // Alert rules are a minute-level product promise (docs/zh-CN/06-alerts.md).
  // They must not depend on a Worker probe having run: Agent-only targets
  // (no_public_ip = 1) are never probed by the Worker, and a probe outage must
  // not silence Agent offline / expiry / traffic alerts. Only the status
  // snapshot stays gated on fresh probe work.
  try { results.alerts = await measure('alerts', () => runAlertChecks(env)); } catch (err) { results.alerts_error = String(err?.message || err); }
  const hasCurrentStatus = historyProbeCount > 0 || Number(results.fast_status?.count || 0) > 0;
  if (!shouldRunScheduledFollowups(results.probe) && !hasCurrentStatus) {
    results.followups = { ok: true, skipped: true, reason: results.probe_error ? 'probe_failed' : 'no_targets_due' };
  } else {
    try { results.status_snapshot = await measure('status_snapshot', () => writeStatusSnapshot(env)); } catch (err) { results.status_snapshot_error = String(err?.message || err); }
  }
  let runHourlyMaintenance = false;
  try { runHourlyMaintenance = await claimHourlyMaintenanceSlot(env, cron); } catch (err) { results.hourly_claim_error = String(err?.message || err); }
  if (runHourlyMaintenance) {
    try { results.exchange_rates = await measure('exchange_rates', async () => ({ ok: Boolean(await getExchangeRates(env)) })); } catch (err) { results.exchange_rates_error = String(err?.message || err); }
    try { results.volatile_cleanup = await measure('volatile_cleanup', () => cleanupVolatileHistory(env)); } catch (err) { results.volatile_cleanup_error = String(err?.message || err); }
    try { results.rate_limit_cleanup = await measure('rate_limit_cleanup', () => cleanupRateLimitsD1(env)); } catch (err) { results.rate_limit_cleanup_error = String(err?.message || err); }
    let runDailyCleanup = false;
    try { runDailyCleanup = await claimDailyMaintenanceSlot(env); } catch (err) { results.daily_claim_error = String(err?.message || err); }
    if (runDailyCleanup) {
      try { results.check_bucket_cleanup = await measure('check_bucket_cleanup', () => cleanupOldCheckBuckets(env, 31)); } catch (err) { results.check_bucket_cleanup_error = String(err?.message || err); }
    } else {
      results.check_bucket_cleanup = { ok: true, skipped: true, reason: 'daily_slot_claimed' };
    }
    if (parseBoolean(env.DEBUG_LOG_CLEANUP_OFF ?? false, false)) results.debug_log_cleanup = { ok: true, skipped: true, reason: 'disabled' };
    else try { results.debug_log_cleanup = await measure('debug_log_cleanup', () => cleanupDebugLogs(env)); } catch (err) { results.debug_log_cleanup_error = String(err?.message || err); }
    try { results.check_bucket_days = await measure('check_bucket_days', () => refreshCheckBucketDays(env)); } catch (err) { results.check_bucket_days_error = String(err?.message || err); }
    try { results.agent_metrics_r2_cleanup = await measure('agent_metrics_r2_cleanup', () => cleanupAgentMetricsR2(env)); } catch (err) { results.agent_metrics_r2_cleanup_error = String(err?.message || err); }
    try { results.agent_task_cleanup = await measure('agent_task_cleanup', () => cleanupFinishedAgentTasks(env)); } catch (err) { results.agent_task_cleanup_error = String(err?.message || err); }
    try { results.incident_reconcile = await measure('incident_reconcile', () => reconcileOpenIncidents(env)); } catch (err) { results.incident_reconcile_error = String(err?.message || err); }
  }
  if (parseBoolean(env.ENABLE_DAILY_ARCHIVE ?? false, false)) {
    try { results.archive = await archiveYesterdayOncePerLocalDay(env); } catch (err) { results.archive_error = String(err?.message || err); }
  } else { results.archive = { ok: true, skipped: true, reason: 'disabled' }; }
  // Advance at most a bounded number of steps for orphaned restore jobs so a
  // closed admin tab cannot strand an encrypted payload and shadow tables.
  try { results.restore_jobs = await measure('restore_jobs', () => drainRestoreJobs(env, { maxSteps: 12, maxMs: 5000 })); } catch (err) { results.restore_jobs_error = String(err?.message || err); }
  results.timings_ms = timings;
  try { await recordScheduledResult(env, cron, results); } catch (_) {}
  return results;
}

export function resolveScheduledRunnerMode(env = {}) {
  const secret = internalScheduleSecret(env);
  const durable = parseBoolean(env.SCHEDULED_RUNNER_DO ?? false, false);
  return durable && secret && env.REGION_PROXY ? 'durable' : 'worker';
}

async function dispatchScheduledTasks(env, cron) {
  const secret = internalScheduleSecret(env);
  const base = String(env.PUBLIC_WORKER_URL || env.PUBLIC_AGENT_API_BASE || '').trim().replace(/\/+$/, '');
  if (resolveScheduledRunnerMode(env) === 'durable') {
    const id = env.REGION_PROXY.idFromName('nie-sla-scheduled-runner');
    const response = await env.REGION_PROXY.get(id).fetch('https://nie-sla.internal/scheduled', {
      method: 'POST',
      headers: internalRequestHeaders(env),
      body: JSON.stringify({ cron }),
    });
    if (!response.ok) console.error('scheduled durable dispatch failed', response.status, await response.text());
    return;
  }
  if (!secret || !base) return runScheduledTasks(env, cron);
  let endpoint;
  try {
    endpoint = new URL(`${base}${INTERNAL_SCHEDULE_PATH}`);
    if (endpoint.protocol !== 'https:' && endpoint.hostname !== 'localhost' && endpoint.hostname !== '127.0.0.1') throw new Error('internal schedule endpoint must use HTTPS');
  } catch (err) {
    console.error('scheduled dispatch URL invalid', String(err?.message || err));
    return;
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const cronValue = String(cron || '').slice(0, 64);
  const signature = await signInternalSchedule(secret, timestamp, cronValue);
  const response = await fetch(endpoint.toString(), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${timestamp}.${signature}`,
      'x-nie-sla-cron': cronValue,
    },
  });
  if (!response.ok) console.error('scheduled dispatch failed', response.status);
}

async function handleInternalScheduledRequest(request, env) {
  if (request.method !== 'POST') return new Response(null, { status: 404 });
  const secret = internalScheduleSecret(env);
  const authorization = String(request.headers.get('authorization') || '');
  const presented = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7) : '';
  const separator = presented.indexOf('.');
  const timestamp = Number(separator > 0 ? presented.slice(0, separator) : 0);
  const signature = separator > 0 ? presented.slice(separator + 1) : '';
  const cron = String(request.headers.get('x-nie-sla-cron') || '').slice(0, 64);
  if (!secret || !Number.isInteger(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 120) return new Response(null, { status: 404 });
  const expected = await signInternalSchedule(secret, timestamp, cron);
  if (!constantTimeEqual(signature, expected)) return new Response(null, { status: 404 });
  await runScheduledTasks(env, cron);
  return new Response(null, { status: 204 });
}

async function signInternalSchedule(secret, timestamp, cron) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}:${cron}`));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function recordProbeResult(env, cron, probe, error, durationMs) {
  if (!env.DB) return;
  const now = Math.floor(Date.now() / 1000);
  const ok = !error && probe?.ok !== false;
  const count = Number(probe?.count || 0);
  const failed = Array.isArray(probe?.results) ? probe.results.filter(item => !item?.ok).length : 0;
  // The mirror only has to move when the outcome changes, when a run fails,
  // or on a 300s heartbeat. The old unconditional upsert burned write rows
  // every minute while nothing consumed the intermediate values.
  const previous = await env.DB.prepare(`SELECT value, updated_at FROM app_meta WHERE key = ?`)
    .bind('scheduled:probe:last')
    .first()
    .catch(() => null);
  if (previous && !error) {
    let parsed = null;
    try { parsed = JSON.parse(String(previous.value || '')); } catch (_) {}
    const unchanged = parsed
      && parsed.ok === ok
      && Number(parsed.count || 0) === count
      && Number(parsed.failed || 0) === failed
      && !parsed.error;
    if (unchanged && now - Number(previous.updated_at || 0) < 300) return;
  }
  const value = JSON.stringify({
    at: now,
    cron,
    duration_ms: Number(durationMs || 0),
    ok,
    count,
    failed,
    error: error || null,
  });
  await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .bind('scheduled:probe:last', value, now)
    .run();
}

async function recordScheduledResult(env, cron, results) {
  if (!env.DB) return;
  const now = Math.floor(Date.now() / 1000);
  const value = JSON.stringify({ at: now, cron, results: compactScheduledResults(results) }).slice(0, 8000);
  await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    WHERE app_meta.updated_at <= ?`)
    .bind('scheduled:last', value, now, now - 300)
    .run();
}

function compactScheduledResults(results) {
  const out = { ...results };
  if (out.probe?.results) {
    const failed = out.probe.results.filter(item => !item?.ok).length;
    const warnings = [...new Set(out.probe.results.map(item => item?.warning).filter(Boolean))];
    out.probe = { ok: out.probe.ok, count: out.probe.count, failed, ...(warnings.length ? { warnings } : {}) };
  }
  if (out.fast_status?.events) delete out.fast_status.events;
  if (out.probe?.events) delete out.probe.events;
  if (out.alerts?.errors) {
    out.alerts = { ...out.alerts, errors: out.alerts.errors.slice(0, 5) };
  }
  if (out.agent_metrics_r2_cleanup?.errors) {
    out.agent_metrics_r2_cleanup = { ...out.agent_metrics_r2_cleanup, errors: out.agent_metrics_r2_cleanup.errors.slice(0, 5) };
  }
  return out;
}

export async function claimMaintenanceSlot(env, key, currentValue) {
  if (!env?.DB) return false;
  const current = Number(currentValue);
  if (!Number.isFinite(current)) return false;
  // The previous upsert ran on every minute even after the slot had already
  // been claimed. Read the single marker first so unchanged rounds cost one
  // row read and zero row writes; keep the conditional upsert as the cross-
  // instance race breaker when the slot actually advances.
  const existing = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`)
    .bind(key)
    .first()
    .catch(() => null);
  if (Number(existing?.value) >= current) return false;
  const now = Math.floor(Date.now() / 1000);
  const result = await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    WHERE CAST(app_meta.value AS INTEGER) < ?`)
    .bind(key, String(current), now, current)
    .run();
  return Number(result?.meta?.changes || 0) > 0;
}

// Once this isolate has observed/claimed an hourly slot, later cron ticks in
// the same hour need no D1 read: only the first claimant executes maintenance.
const hourlyClaimCache = new WeakMap();

async function claimHourlyMaintenanceSlot(env, cron = '') {
  if (String(cron || '').trim() === '0 * * * *') return true;
  if (!env.DB) return new Date().getUTCMinutes() < 5;
  const hour = Math.floor(Date.now() / 3600000);
  const cacheable = (typeof env.DB === 'object' && env.DB !== null) || typeof env.DB === 'function';
  if (cacheable && hourlyClaimCache.get(env.DB) === hour) return false;
  const claimed = await claimMaintenanceSlot(env, 'maintenance:hourly', hour);
  if (cacheable) hourlyClaimCache.set(env.DB, hour);
  return claimed;
}

// Expired probe buckets stay readable for 31 days and every read path filters
// by day, so sweeping them once per day is enough; the hourly sweep used to
// scan a full day of bucket rows per target every hour.
async function claimDailyMaintenanceSlot(env) {
  if (!env.DB) return new Date().getUTCHours() === 3;
  const day = Math.floor(Date.now() / 86400000);
  return claimMaintenanceSlot(env, 'maintenance:daily', day);
}
