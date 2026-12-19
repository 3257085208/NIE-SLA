import { sanitizeAgentId, clamp, dayFromSec, nowSec, retentionSeconds, parseBoolean, publicCachePrivacyVersion, sanitizePublicAgentMetrics, MAX_AGENT_PAYLOAD_BYTES, trafficPeriodFromResetDay } from './utils.js';
import { summarizeTraffic, summarizeTrafficWithPending, trafficSettingsFromTarget, hasTrafficBaseline } from './traffic.js';
import { ApiError, requireAgentForId, requireAnyAgent, safeJson, json, internalScheduleSecret } from './auth.js';
import { readR2Json, readR2JsonStrict, writeR2Json } from './storage.js';
import { rateLimitByIp } from './ratelimit.js';
import { recordAgentAvailability } from './agent-availability.js';
import { ensureAgentCapabilitiesColumn, isMissingAgentCapabilitiesColumn, ensureAgentProxyChecksColumn } from './admin/schema.js';
import { appendBufferedAgentTelemetry, deleteBufferedAgentTelemetry, readBufferedAgentTelemetry, readBufferedAgentLatestState, readPublicAgentMetrics, touchBufferedAgentLastSeen } from './telemetry-buffer.js';
import { bufferedAgentStateEnabled, newerAgentMetricRow } from './agent-state.js';
import { getPingIntervalSec } from './ping-config.js';
import { getAdaptiveReportInterval } from './adaptive-report.js';
import { getRetentionHours } from './admin/retention.js';
import { getTrafficCorrection } from './admin/traffic-corrections.js';
import { normalizePublicProxyChecks } from './admin/proxy-targets.js';
import { PUBLIC_HISTORY_RAW_TIER_MAX_HOURS, storePublicMetricRollupHour, storePublicPingRollupHour, readPublicMetricRollups, readPublicPingRollups, buildMetricPublicRollup, buildPingPublicRollup, publicRollupDayFromKey } from './public-history-rollups.js';
import { isPublicTargetVisible, hiddenPublicTargetResponse } from './public-target-visibility.js';

const MAX_AGENT_SAMPLES_PER_REPORT = 910;
const MAX_AGENT_PINGS_PER_REPORT = 5_000;
const MAX_AGENT_PROXY_CHECKS_PER_REPORT = 100;
const MAX_AGENT_PROXY_HISTORY_HOURS = 720;
const MAX_AGENT_PROXY_HISTORY_POINTS = 50_000;
const PROXY_CHECK_STAGES = new Set(['config', 'connect', 'handshake', 'canary', 'runtime', 'failed']);
const PROXY_CHECK_ERRORS = new Set(['timeout', 'auth_failed', 'unsupported', 'handshake_failed', 'canary_failed', 'invalid_config', 'runtime_failed']);
const MAX_TELEMETRY_HOURS_PER_REPORT = 25;
const MAX_TELEMETRY_AGE_SEC = 7 * 86400;
const MAX_TELEMETRY_FUTURE_SEC = 300;
const MAX_METRIC_RATE = 1024 ** 5;
const MAX_METRIC_COUNT = 1_000_000_000;
const AGENT_ACTIONS = new Set(['nodequality', 'ip_unlock', 'backroute']);

function boundedMetric(value, min, max, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function normalizeCapacity(value = {}, unit = 'mb') {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const totalKey = `total_${unit}`;
  const usedKey = `used_${unit}`;
  const availableKey = unit === 'gb' ? 'avail_gb' : null;
  const total = boundedMetric(source[totalKey], 0, 1_000_000_000_000);
  const used = Math.min(total, boundedMetric(source[usedKey], 0, 1_000_000_000_000));
  const out = {
    [totalKey]: total,
    [usedKey]: used,
    percent: total > 0 ? Number(((used / total) * 100).toFixed(2)) : 0,
  };
  if (availableKey) out[availableKey] = Math.max(0, total - used);
  return out;
}

function normalizeMetricStat(value, min, max) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const values = ['min', 'avg', 'max'].map(key => boundedMetric(source[key], min, max));
  const low = Math.min(...values);
  const high = Math.max(...values);
  return { avg: Math.max(low, Math.min(high, values[1])), max: high, min: low };
}

function normalizeAgentStats(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    cpu: normalizeMetricStat(value.cpu, 0, 100),
    mem: normalizeMetricStat(value.mem, 0, 100),
    disk: normalizeMetricStat(value.disk, 0, 100),
    load: normalizeMetricStat(value.load, 0, 1_000_000),
    net_rx: normalizeMetricStat(value.net_rx, 0, MAX_METRIC_RATE),
    net_tx: normalizeMetricStat(value.net_tx, 0, MAX_METRIC_RATE),
    tcp_conns: normalizeMetricStat(value.tcp_conns, 0, MAX_METRIC_COUNT),
    udp_conns: normalizeMetricStat(value.udp_conns, 0, MAX_METRIC_COUNT),
    disk_read: normalizeMetricStat(value.disk_read, 0, MAX_METRIC_RATE),
    disk_write: normalizeMetricStat(value.disk_write, 0, MAX_METRIC_RATE),
  };
}

export function normalizeAgentVpsInfo(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = (key, max) => String(value[key] || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
  const out = {
    cpu_model: text('cpu_model', 256),
    cpu_cores: Math.floor(boundedMetric(value.cpu_cores, 0, 4096)),
    physical_cores: Math.floor(boundedMetric(value.physical_cores, 0, 4096)),
    arch: text('arch', 64),
    total_mem_mb: boundedMetric(value.total_mem_mb, 0, 1_000_000_000_000),
    total_swap_mb: boundedMetric(value.total_swap_mb, 0, 1_000_000_000_000),
    total_disk_gb: boundedMetric(value.total_disk_gb, 0, 1_000_000_000_000),
    os: text('os', 256),
    kernel: text('kernel', 256),
    virtualization: text('virtualization', 128),
    gpu_name: text('gpu_name', 256),
    gpu_count: Math.floor(boundedMetric(value.gpu_count, 0, 256)),
    gpu_accessible: value.gpu_accessible === true,
  };
  for (const key of ['cpu_temp_c', 'gpu_temp_c', 'motherboard_temp_c', 'disk_temp_c', 'chipset_temp_c']) {
    const number = Number(value[key]);
    if (Number.isFinite(number)) out[key] = boundedMetric(number, -100, 1_000);
  }
  const gpuUtil = Number(value.gpu_util);
  if (Number.isFinite(gpuUtil)) out.gpu_util = boundedMetric(gpuUtil, 0, 100);
  if (Array.isArray(value.disk_list)) {
    out.disk_list = value.disk_list.slice(0, 16).flatMap((entry) => {
      const device = String(entry?.device || '').trim().slice(0, 32);
      const mount = String(entry?.mount || '').trim().slice(0, 64);
      const total = boundedMetric(entry?.total_gb, 0, 1_000_000_000_000);
      const used = boundedMetric(entry?.used_gb, 0, 1_000_000_000_000);
      if (!device || !mount || !total) return [];
      return [{ device, mount, total_gb: total, used_gb: used }];
    });
    if (!out.disk_list.length) delete out.disk_list;
  }
  if (Array.isArray(value.temperature_sensors)) {
    out.temperature_sensors = value.temperature_sensors.slice(0, 128).flatMap((sensor) => {
      const id = String(sensor?.id || '').trim().slice(0, 64);
      const label = String(sensor?.label || '').trim().slice(0, 128);
      const rawTemp = sensor?.temp_c;
      const temp = Number(rawTemp);
      if (!label || rawTemp == null || rawTemp === '' || typeof rawTemp === 'boolean' || !Number.isFinite(temp)) return [];
      const kind = String(sensor?.kind || '');
      return [{
        id,
        label,
        kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
        temp_c: boundedMetric(temp, -100, 1_000),
      }];
    });
  }
  return out;
}

function normalizeTemperatureSensors(value, max = 16) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.slice(0, Math.max(1, max)).flatMap((sensor) => {
    const id = String(sensor?.id || '').trim().slice(0, 64);
    const label = String(sensor?.label || '').trim().slice(0, 128);
    const rawTemp = sensor?.temp_c;
    const temp = Number(rawTemp);
    if (!id || seen.has(id) || !label || rawTemp == null || rawTemp === '' || typeof rawTemp === 'boolean' || !Number.isFinite(temp)) return [];
    seen.add(id);
    const kind = String(sensor?.kind || '');
    return [{
      id,
      label,
      kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
      temp_c: boundedMetric(temp, -100, 1_000),
    }];
  });
}

export function normalizeAgentMetricState(metrics = {}) {
  const memory = normalizeCapacity(metrics.memory, 'mb');
  if (metrics.memory?.swap && typeof metrics.memory.swap === 'object') {
    memory.swap = normalizeCapacity(metrics.memory.swap, 'mb');
  }
  return {
    cpu_percent: boundedMetric(metrics.cpu_percent, 0, 100),
    process_count: Math.floor(boundedMetric(metrics.process_count, 0, MAX_METRIC_COUNT)),
    thread_count: Math.floor(boundedMetric(metrics.thread_count ?? metrics.process_count, 0, MAX_METRIC_COUNT)),
    memory,
    load: {
      load1: boundedMetric(metrics.load?.load1, 0, 1_000_000),
      load5: boundedMetric(metrics.load?.load5, 0, 1_000_000),
      load15: boundedMetric(metrics.load?.load15, 0, 1_000_000),
    },
    disk: normalizeCapacity(metrics.disk, 'gb'),
    net: {
      rx_bytes_sec: boundedMetric(metrics.net?.rx_bytes_sec, 0, MAX_METRIC_RATE),
      tx_bytes_sec: boundedMetric(metrics.net?.tx_bytes_sec, 0, MAX_METRIC_RATE),
      rx_bytes: boundedMetric(metrics.net?.rx_bytes, 0, Number.MAX_SAFE_INTEGER),
      tx_bytes: boundedMetric(metrics.net?.tx_bytes, 0, Number.MAX_SAFE_INTEGER),
      tcp_conns: Math.floor(boundedMetric(metrics.net?.tcp_conns, 0, MAX_METRIC_COUNT)),
      udp_conns: Math.floor(boundedMetric(metrics.net?.udp_conns, 0, MAX_METRIC_COUNT)),
    },
    diskio: {
      read_bytes_sec: boundedMetric(metrics.diskio?.read_bytes_sec, 0, MAX_METRIC_RATE),
      write_bytes_sec: boundedMetric(metrics.diskio?.write_bytes_sec, 0, MAX_METRIC_RATE),
    },
    stats: normalizeAgentStats(metrics.stats),
    uptime_sec: Math.floor(boundedMetric(metrics.uptime_sec, 0, 1_000_000_000_000)),
  };
}

export function normalizeAgentProxyChecks(value, fallbackTs = nowSec()) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_AGENT_PROXY_CHECKS_PER_REPORT).flatMap((item) => {
    const targetId = String(item?.target_id || item?.id || '').trim().slice(0, 128);
    const rawProtocol = String(item?.protocol || '').trim().toLowerCase();
    const protocol = /^[a-z][a-z0-9-]{0,31}$/.test(rawProtocol) ? rawProtocol : '';
    const ts = Math.floor(Number(item?.ts || fallbackTs));
    if (!targetId || !protocol || !Number.isFinite(ts) || ts <= 0) return [];
    const latency = item?.latency_ms == null ? null : Number(item.latency_ms);
    const duration = (key) => {
      const value = item?.[key] == null ? null : Number(item[key]);
      return Number.isFinite(value) && value >= 0 && value <= 120_000 ? Math.round(value) : null;
    };
    const ok = item?.ok === true || item?.ok === 1 || item?.ok === '1' ? 1 : 0;
    const stage = String(item?.stage || (ok ? 'canary' : 'failed')).trim().slice(0, 32);
    const error = String(item?.error || '').trim().slice(0, 64);
    return [{
      target_id: targetId,
      name: String(item?.name || targetId).trim().slice(0, 96),
      protocol,
      ts,
      latency_ms: Number.isFinite(latency) && latency >= 0 && latency <= 120_000 ? Math.round(latency) : null,
      handshake_ms: duration('handshake_ms'),
      first_byte_ms: duration('first_byte_ms'),
      total_ms: duration('total_ms'),
      ok,
      stage: PROXY_CHECK_STAGES.has(stage) ? stage : (ok ? 'canary' : 'failed'),
      error: PROXY_CHECK_ERRORS.has(error) ? error : null,
    }];
  });
}

export function normalizeAgentProcess(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rss = Number(value.rss_bytes);
  if (!Number.isFinite(rss) || rss < 0 || rss > 16 * 1024 * 1024 * 1024) return null;
  return { rss_bytes: Math.round(rss) };
}

export function normalizeAgentCapabilities(value, observedAt = nowSec()) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Number(value.protocol) !== 1) return null;
  const mode = ['manager', 'compatibility', 'telemetry_only'].includes(String(value.mode || ''))
    ? String(value.mode)
    : 'telemetry_only';
  let actions = Array.isArray(value.actions)
    ? [...new Set(value.actions.map(action => String(action || '').trim()).filter(action => AGENT_ACTIONS.has(action)))].slice(0, 8)
    : [];
  if (mode === 'compatibility') actions = actions.filter(action => action === 'ip_unlock');
  if (mode === 'telemetry_only') actions = [];
  const privileged = mode === 'manager' && value.privileged === true;
  if (!privileged) actions = actions.filter(action => action !== 'nodequality');
  const managerVersion = /^v?\d+\.\d+\.\d+$/.test(String(value.manager_version || ''))
    ? String(value.manager_version).slice(0, 32)
    : null;
  const updateState = ['current', 'restarting'].includes(String(value.update_state || ''))
    ? String(value.update_state)
    : null;
  return {
    protocol: 1,
    mode,
    manager_version: managerVersion,
    privileged,
    actions,
    service_schema: privileged ? clamp(Number(value.service_schema || 0), 0, 1000) : 0,
    update_state: updateState,
    observed_at: Math.floor(Number(observedAt) || nowSec()),
  };
}

export async function submitAgentMetrics(request, env, ctx = null) {
  // Rate limit before authentication: an unauthenticated caller must not be
  // able to trigger credential lookups and full target scans on every call.
  if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) {
    return json({ ok: false, error: '请求过于频繁，请稍后重试。' }, 429, env);
  }
  const identity = await requireAnyAgent(request, env);
  const body = await safeJson(request);
  const agentId = sanitizeAgentId(body?.agent_id || env.DEFAULT_AGENT_ID || 'vps');
  if (identity?.type !== 'scoped' || sanitizeAgentId(identity.agent_id) !== agentId) {
    await requireAgentForId(request, env, agentId);
  }
  try {
    const previousState = bufferedAgentStateEnabled(env)
      ? await readAgentLatestStateR2(env, agentId).catch(() => null)
      : null;
    return json(await processAgentMetricsPayload(env, body, ctx, agentId, { previousState }), 200, env, { 'cache-control': 'no-store' });
  } catch (err) {
    if (err instanceof ApiError) return json({ ok: false, error: err.message }, err.status, env, err.headers || null);
    throw err;
  }
}

export async function processAgentMetricsPayload(env, body, ctx = null, expectedAgentId = '', options = {}) {
  if (!env.DB) throw new ApiError(500, '缺少 D1 的 DB 绑定');
  const agentId = sanitizeAgentId(body?.agent_id || env.DEFAULT_AGENT_ID || 'vps');
  if (expectedAgentId && agentId !== sanitizeAgentId(expectedAgentId)) throw new ApiError(401, 'Agent ID 与连接身份不匹配');
  const agentLabel = String(body?.agent_label || agentId).trim().slice(0, 64) || agentId;
  const agentVersion = String(body?.agent_version || '').trim().slice(0, 32) || null;
  const capabilities = normalizeAgentCapabilities(body?.capabilities);
  const agentProcess = normalizeAgentProcess(body?.agent_process);
  const metrics = body?.metrics;
  if (!metrics || typeof metrics !== 'object') throw new ApiError(400, '必须提供 metrics 对象');
  const rawSamples = Array.isArray(metrics.samples) ? metrics.samples : [];
  if (rawSamples.length > MAX_AGENT_SAMPLES_PER_REPORT) throw new ApiError(400, `too many samples; max ${MAX_AGENT_SAMPLES_PER_REPORT}`);
  const serialized = JSON.stringify(metrics);
  if (serialized.length > MAX_AGENT_PAYLOAD_BYTES) throw new ApiError(400, `metrics 数据过大（上限 ${MAX_AGENT_PAYLOAD_BYTES} 字节）`);

  const ts = nowSec();

  const state = normalizeAgentMetricState(metrics);

  const vpsInfo = normalizeAgentVpsInfo(metrics.vps_info);
  const proxyChecks = normalizeAgentProxyChecks(metrics.proxy_checks, ts);
  const legacyPings = Array.isArray(metrics.pings) ? metrics.pings : [];
  const decodedSeries = pingSeriesToPoints(metrics.ping_series);
  if (decodedSeries.error) throw new ApiError(400, decodedSeries.error);
  const pings = legacyPings.concat(decodedSeries.pings);
  const telemetryBatch = filterTelemetryBatch(rawSamples, pings, proxyChecks, ts);
  if (telemetryBatch.error) throw new ApiError(400, telemetryBatch.error);
  const telemetrySamples = telemetryBatch.samples;
  const telemetryPings = telemetryBatch.pings;
  const telemetryProxyChecks = telemetryBatch.proxy_checks;
  const telemetryDropped = telemetryBatch.dropped;
  if (telemetryDropped > 0 && options.wss !== true) {
    console.error(`agent telemetry: dropped ${telemetryDropped} out-of-window points for ${agentId}`);
  }

  let latestState = null;
  let mapped = null;
  let storageWarning = '';
  try {
    const persisted = await persistAgentMetrics(env, { agentId, agentLabel, agentVersion, capabilities, agentProcess, metrics, state, vpsInfo, rawSamples: telemetrySamples, pings: telemetryPings, proxyChecks: telemetryProxyChecks, ts }, options);
    if (persisted && typeof persisted === 'object' && 'latest_state' in persisted) {
      latestState = persisted.latest_state;
      mapped = { points: persisted.mapped_points || [], pings: persisted.mapped_pings || [], proxyChecks: persisted.mapped_proxy_checks || [] };
      storageWarning = String(persisted.storage_warning || '');
    } else {
      latestState = persisted;
    }
  } catch (err) {
    console.error('persistAgentMetrics failed:', String(err?.message || err));
    throw new ApiError(503, '保存 Agent 监控数据暂时不可用', {
      'cache-control': 'no-store',
      'retry-after': '300',
    });
  }

  if (options.wss !== true) {
    const trafficTask = persistAgentTraffic(env, agentId, { net: metrics?.net, uptime_sec: state?.uptime_sec ?? metrics?.uptime_sec }, ts)
      .catch((err) => console.error('persistAgentTraffic failed:', String(err?.message || err)));
    // The offline alert must track real report arrivals, not the 900s-throttled
    // D1 state mirror, so the HTTP fallback records its own heartbeat.
    const heartbeatTask = touchBufferedAgentLastSeen(env, agentId, ts)
      .catch((err) => console.error('touch buffered Agent last-seen failed:', String(err?.message || err)));
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(trafficTask);
      ctx.waitUntil(heartbeatTask);
    } else {
      await trafficTask;
      await heartbeatTask;
    }
  }

  const reportIntervalSec = await getAdaptiveReportInterval(env);
  const result = {
    ok: true,
    agent_id: agentId,
    server_time: ts,
    ping_interval_sec: await getPingIntervalSec(env),
    ...(reportIntervalSec == null ? {} : { report_interval_sec: reportIntervalSec }),
    traffic_correction: await getTrafficCorrection(env, agentId),
  };
  if (storageWarning) result.storage_warning = storageWarning;
  if (options.returnLatestState && latestState) result.latest_state = latestState;
  if (options.wss === true) {
    result.mapped_points = mapped?.points || [];
    result.mapped_pings = mapped?.pings || [];
    result.mapped_proxy_checks = mapped?.proxyChecks || [];
    result.net = metrics?.net || null;
  }
  return result;
}

export function pingSeriesToPoints(seriesList) {
  if (seriesList == null) return { pings: [], error: '' };
  if (!Array.isArray(seriesList)) return { pings: [], error: 'ping_series must be an array' };
  const pings = [];
  for (const series of seriesList) {
    if (!series || typeof series !== 'object' || Array.isArray(series)) {
      return { pings: [], error: 'ping_series item must be an object' };
    }
    const targetId = String(series.target_id || '').trim();
    const t0 = Number(series.t0);
    const dt = series.dt;
    const latency = series.latency_ms;
    const ok = series.ok;
    if (!targetId || targetId.length > 128 || !Number.isInteger(t0) || t0 <= 0) {
      return { pings: [], error: 'ping_series has an invalid target_id or t0' };
    }
    if (!Array.isArray(dt) || !Array.isArray(latency) || !Array.isArray(ok)
      || dt.length !== latency.length || dt.length !== ok.length) {
      return { pings: [], error: 'ping_series arrays must have matching lengths' };
    }
    if (pings.length + dt.length > MAX_AGENT_PINGS_PER_REPORT) {
      return { pings: [], error: `too many pings; max ${MAX_AGENT_PINGS_PER_REPORT}` };
    }
    for (let index = 0; index < dt.length; index++) {
      const delta = Number(dt[index]);
      const okValue = ok[index];
      if (!Number.isInteger(delta) || delta < 0 || ![0, 1, false, true].includes(okValue)) {
        return { pings: [], error: 'ping_series contains an invalid sample' };
      }
      let latencyMs = latency[index] == null ? null : Number(latency[index]);
      if (latencyMs != null && (!Number.isFinite(latencyMs) || latencyMs < 0 || latencyMs > 1000)) latencyMs = null;
      pings.push({ target_id: targetId, ts: t0 + delta, latency_ms: latencyMs, ok: latencyMs == null ? 0 : okValue });
    }
  }
  return { pings, error: '' };
}

function agentMetricsStateRow(row) {
  if (!row) return null;
  const net = parseJsonSafe(row.net);
  if (net) { delete net.rx_raw; delete net.tx_raw; delete net.rx_bytes; delete net.tx_bytes; }
  return {
    schema: 'nie-sla-agent-metrics-v1', agent_id: row.agent_id, agent_label: row.agent_label,
    agent_version: row.agent_version || null,
    updated_at: row.updated_at, cpu_percent: row.cpu_percent,
    process_count: Number(row.process_count || 0) || 0,
    thread_count: Number(row.thread_count || row.process_count || 0) || 0,
    memory: parseJsonSafe(row.memory), load: parseJsonSafe(row.load), disk: parseJsonSafe(row.disk),
    net, diskio: parseJsonSafe(row.diskio),
    stats: row.stats ? parseJsonSafe(row.stats) : null, uptime_sec: row.uptime_sec,
    vps_info: row.vps_info ? parseJsonSafe(row.vps_info) : null,
    pings: row.pings ? parseJsonSafe(row.pings) : [],
    proxy_checks: row.proxy_checks ? parseJsonSafe(row.proxy_checks) : [],
  };
}

function unknownAgentCacheFor(db) {
  let cache = unknownAgentCache.get(db);
  if (!cache) {
    cache = new Map();
    unknownAgentCache.set(db, cache);
  }
  return cache;
}

async function isKnownEnabledAgent(env, agentId, bufferedState) {
  const db = env?.DB;
  if (!db || !agentId) return false;
  const cache = unknownAgentCacheFor(db);
  const cachedUntil = Number(cache.get(agentId) || 0);
  if (cachedUntil > Date.now()) return false;
  if (cachedUntil) cache.delete(agentId);
  let known = false;
  try {
    const row = await db.prepare(`SELECT 1 AS ok FROM targets WHERE id = ? AND enabled = 1 AND COALESCE(no_public_ip, 0) = 0 LIMIT 1`).bind(agentId).first();
    known = Boolean(row?.ok);
  } catch (_) {
    known = false;
  }
  if (known) {
    cache.delete(agentId);
    return true;
  }
  if (cache.size >= UNKNOWN_AGENT_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(agentId, Date.now() + UNKNOWN_AGENT_CACHE_TTL_MS);
  return false;
}

export async function getAgentMetrics(env, url, ctx = null) {
  if (!env.DB) return json({ ok: true, latest: null, history: [] }, 200, env);
  env = await metricsEnvWithRetention(env);

  const agentId = sanitizeAgentId(url.searchParams.get('agent_id') || env.DEFAULT_AGENT_ID || 'vps');
  const { hours, maxPoints } = resolvePublicMetricsQuery(url, env);
  const includeHistory = url.searchParams.get('history') !== '0';
  const responseFormat = String(url.searchParams.get('format') || '').toLowerCase();
  const fields = metricFieldsForRequest(url.searchParams.get('metric') || url.searchParams.get('fields') || '');
  // Random agent_id values used to trigger a per-hour R2 scan and instantiate a
  // fresh DO for every guess. Unknown agents short-circuit before any of that.
  const bufferedState = bufferedAgentStateEnabled(env);
  // The known/enabled check is deliberately independent of the history flag:
  // latest-only requests also instantiate the reader path and must not turn an
  // arbitrary ID into backend work.
  if (!await isKnownEnabledAgent(env, agentId, bufferedState)) {
    return hiddenPublicTargetResponse(env);
  }

  let latest = null;
  let latestTs = 0;
  const warnings = [];
  if (!bufferedState) {
    try {
      latest = agentMetricsStateRow(await env.DB.prepare(`SELECT * FROM agent_metrics_state WHERE agent_id = ?`).bind(agentId).first());
    } catch (error) {
      console.error('latest Agent metrics unavailable:', String(error?.message || error));
      warnings.push('Latest Agent metrics unavailable');
    }
  }

  if (bufferedState) {
    const buffered = await readBufferedAgentLatestState(env, agentId).catch((error) => {
      console.error('buffered latest Agent metrics unavailable:', String(error?.message || error));
      warnings.push('Buffered latest Agent metrics unavailable');
      return null;
    });
    latest = newerAgentMetricRow(latest, buffered);
    const r2Latest = await readAgentLatestStateR2(env, agentId).catch((error) => {
      console.error('R2 latest Agent metrics unavailable:', String(error?.message || error));
      return null;
    });
    latest = newerAgentMetricRow(latest, r2Latest);
    if (!latest) {
      try {
        latest = agentMetricsStateRow(await env.DB.prepare(`SELECT * FROM agent_metrics_state WHERE agent_id = ?`).bind(agentId).first());
      } catch (error) {
        console.error('latest Agent metrics D1 fallback unavailable:', String(error?.message || error));
        warnings.push('Latest Agent metrics unavailable');
      }
    }
  }
  if (latest) {
    latest.traffic = await readAgentTraffic(env, agentId, latest);
    latestTs = Math.floor(new Date(latest.updated_at || 0).getTime() / 1000);
  }

  const requestedUntil = nowSec();
  const until = includeHistory && latestTs > 0 ? Math.min(requestedUntil, latestTs + 600) : requestedUntil;
  const since = requestedUntil - hours * 3600;
  const historyByTs = new Map();
  let source = env.ARCHIVE ? 'r2-empty' : 'd1';
  let d1Fallback = false;
  let reportedRawCount = 0;
  let latestPointAdded = false;
  if (includeHistory && env.ARCHIVE) {
    if (hours <= PUBLIC_HISTORY_RAW_TIER_MAX_HOURS) {
      // A narrow live window touches at most two hourly objects; this keeps
      // high-resolution current charts without allowing multi-day raw scans.
      const r2 = await loadAgentMetricsR2History(env, agentId, since, until, historyByTs, fields, ctx);
      d1Fallback = parseBoolean(env.AGENT_METRICS_D1_FALLBACK ?? false, false);
      if (d1Fallback) await loadAgentMetricsD1History(env, agentId, since, historyByTs);
      source = r2.loaded ? (d1Fallback ? 'r2+d1-fallback' : 'r2') : (d1Fallback ? 'd1-fallback' : 'r2-empty');
    } else {
      // Broad public windows consume only persisted day rollups (fixed 30s
      // buckets) plus the current buffered chunk. No raw hourly object is
      // read or decoded by this path.
      const rollup = await readPublicMetricRollups(env, agentId, since, until);
      for (const warning of rollup.warnings) warnings.push(warning);
      for (const point of rollup.points) {
        const ts = Number(point?.ts || 0);
        if (ts > 0) historyByTs.set(ts, point);
      }
      reportedRawCount = rollup.raw_count;
      let buffered = { points: [] };
      try {
        buffered = await readBufferedAgentTelemetry(env, agentId, since, until);
      } catch (_) {}
      const livePoints = (buffered.points || []).filter(point => {
        const ts = Number(point?.ts || 0);
        return ts >= since && ts <= until;
      });
      if (livePoints.length) {
        reportedRawCount += livePoints.length;
        const liveRollup = buildMetricPublicRollup(livePoints, 30).points;
        for (const point of liveRollup) {
          if (point.ts >= since - 30 && point.ts <= until) historyByTs.set(point.ts, point);
        }
      }
      source = rollup.days || livePoints.length ? 'r2-rollups' : 'r2-rollup-empty';
    }
  } else if (includeHistory && !env.ARCHIVE) {
    d1Fallback = parseBoolean(env.AGENT_METRICS_D1_FALLBACK ?? true, true);
    if (d1Fallback) await loadAgentMetricsD1History(env, agentId, since, historyByTs);
    source = 'd1';
  }
  if (includeHistory && latest && latestTs >= since) {
    const latestPoint = toPoint(latest, latestTs, parseJsonSafe(latest.vps_info));
    const existing = historyByTs.get(latestTs);
    // Keep any fields already loaded from R2 while overlaying the complete
    // latest state; toPoint() now carries load5/load15/process/temperature/GPU
    // fields instead of replacing the newest bucket with a sparse point.
    historyByTs.set(latestTs, existing ? { ...existing, ...latestPoint, ts: latestTs } : latestPoint);
    latestPointAdded = true;
  }
  const rawHistory = [...historyByTs.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, pt]) => selectMetricFields(pt, fields));
  const history = compactMetricPoints(rawHistory, maxPoints);
  const rawHistoryCount = source === 'r2-rollups' || source === 'r2-rollup-empty'
    ? reportedRawCount + (latestPointAdded ? 1 : 0)
    : rawHistory.length;
  const payload = {
    ok: true,
    latest: sanitizePublicAgentMetrics(latest, env),
    history: responseFormat === 'columns' ? [] : history,
    history_raw_count: rawHistoryCount,
    history_downsampled: rawHistoryCount > history.length,
    source,
    warnings,
  };
  if (parseBoolean(env.PUBLIC_STATUS_AGENT_DETAILS ?? false, false)) payload.traffic = await readAgentTraffic(env, agentId);
  if (responseFormat === 'columns') payload.series = metricPointsToColumns(history, fields);

  return json(payload, 200, env, { 'cache-control': 'public, max-age=15, s-maxage=15, stale-while-revalidate=60' });
}

async function metricsEnvWithRetention(env) {
  const retention = await getRetentionHours(env);
  return { ...env, AGENT_METRICS_PUBLIC_MAX_HOURS: String(retention) };
}

export async function getAgentMetricsCached(request, env, url, ctx = null) {
  const requestedAgentId = sanitizeAgentId(url.searchParams.get('agent_id') || env.DEFAULT_AGENT_ID || 'vps');
  if (!await isPublicTargetVisible(env, requestedAgentId)) return hiddenPublicTargetResponse(env);
  if (!globalThis.caches?.default || request.method !== 'GET') return publicAgentMetricsResponse(env, url, ctx);
  const effectiveEnv = await metricsEnvWithRetention(env);
  const cacheUrl = normalizedMetricsCacheUrl(url, effectiveEnv);
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;
  const response = await publicAgentMetricsResponse(effectiveEnv, url, ctx);
  if (response.ok) {
    const task = caches.default.put(cacheKey, response.clone());
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else await task;
  }
  return response;
}

async function publicAgentMetricsResponse(env, url, ctx) {
  // Archive decompression, point selection and JSON encoding can exceed the
  // request CPU budget even for a one-hour chart. Keep the edge response a
  // stream; independent DO readers perform the existing history calculation.
  if (env.TELEMETRY_BUFFER && internalScheduleSecret(env) && url.searchParams.get('history') !== '0') {
    try {
      return await readPublicAgentMetrics(env, url);
    } catch (error) {
      console.error('public metrics DO reader failed; using direct R2 fallback:', String(error?.message || error));
    }
  }
  return getAgentMetrics(env, url, ctx);
}

export async function getAgentProxyChecks(env, url, ctx = null) {
  if (!env.DB) return json({ ok: true, target: null, latest: null, checks: [], source: 'unavailable' }, 200, env);

  const targetId = String(url.searchParams.get('target_id') || '').trim().slice(0, 128);
  if (!targetId) return json({ ok: false, error: '缺少代理检测目标 ID' }, 400, env);
  const target = await env.DB.prepare(`
    SELECT p.id, p.agent_id, p.name, p.protocol, p.transport, t.name AS agent_name
    FROM proxy_targets p
    INNER JOIN targets t ON t.id = p.agent_id
    WHERE p.id = ? AND p.enabled = 1 AND t.enabled = 1
  `).bind(targetId).first();
  if (!target) return json({ ok: false, error: '未找到请求的资源' }, 404, env);

  const { hours, maxPoints, publicMaxHours, hardMax } = resolvePublicProxyChecksQuery(url, env);
  const until = nowSec();
  const since = until - hours * 3600;
  const warnings = [];
  const history = [];
  let r2 = { loaded: false, count: 0 };
  try {
    r2 = await loadAgentProxyChecksR2History(env, target.agent_id, since, until, history, ctx, targetId);
  } catch (error) {
    console.error('Agent proxy check history unavailable:', String(error?.message || error));
    warnings.push('代理历史数据暂时不可用');
  }

  let latestState = null;
  if (bufferedAgentStateEnabled(env)) {
    latestState = await readBufferedAgentLatestState(env, target.agent_id).catch(() => null);
  }
  if (!latestState) {
    try {
      const row = await env.DB.prepare(`SELECT proxy_checks, updated_at FROM agent_metrics_state WHERE agent_id = ?`).bind(target.agent_id).first();
      latestState = row ? { proxy_checks: parseJsonSafe(row.proxy_checks), updated_at: row.updated_at || null } : null;
    } catch (error) {
      warnings.push('代理最新状态暂时不可用');
    }
  }

  const byKey = new Map();
  for (const check of history) {
    if (String(check?.target_id || '') === targetId) byKey.set(proxyCheckKey(check), check);
  }
  for (const check of normalizeAgentProxyChecks(latestState?.proxy_checks, until)) {
    if (check.target_id === targetId && check.ts >= since && check.ts <= until) byKey.set(proxyCheckKey(check), check);
  }
  const rawChecks = [...byKey.values()].sort((a, b) => a.ts - b.ts);
  const returnedChecks = rawChecks.length > maxPoints ? rawChecks.slice(-maxPoints) : rawChecks;
  const checks = returnedChecks.map(check => publicProxyCheck(check, until, target));
  const latest = checks[checks.length - 1] || null;
  const source = env.ARCHIVE ? (r2.loaded ? 'r2' : 'r2-empty') : (rawChecks.length ? 'd1-latest' : 'unavailable');

  return json({
    ok: true,
    target: {
      target_id: String(target.id),
      name: String(target.name || target.id).slice(0, 96),
      protocol: String(target.protocol || '').toLowerCase(),
      transport: String(target.transport || 'tcp').toLowerCase(),
      agent_name: String(target.agent_name || '').slice(0, 96) || null,
    },
    latest,
    checks,
    history_raw_count: rawChecks.length,
    history_returned_count: checks.length,
    history_truncated: rawChecks.length > checks.length,
    history_downsampled: false,
    source,
    retention_hours: clamp(Number(env.PROXY_CHECK_R2_RETENTION_HOURS || MAX_AGENT_PROXY_HISTORY_HOURS), 1, MAX_AGENT_PROXY_HISTORY_HOURS),
    query: { hours, max_points: maxPoints, public_max_hours: publicMaxHours, hard_max_points: hardMax },
    warnings,
  }, 200, env, { 'cache-control': 'public, max-age=15, s-maxage=15, stale-while-revalidate=60' });
}

export async function getAgentProxyChecksCached(request, env, url, ctx = null) {
  if (!globalThis.caches?.default || request.method !== 'GET') return getAgentProxyChecks(env, url, ctx);
  const cacheUrl = normalizedProxyChecksCacheUrl(url, env);
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;
  const response = await getAgentProxyChecks(env, url, ctx);
  if (response.ok) {
    const task = caches.default.put(cacheKey, response.clone());
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else await task;
  }
  return response;
}

export function resolvePublicProxyChecksQuery(url, env = {}) {
  const publicMaxHours = clamp(Number(env.PROXY_CHECK_PUBLIC_MAX_HOURS || MAX_AGENT_PROXY_HISTORY_HOURS), 1, MAX_AGENT_PROXY_HISTORY_HOURS);
  const hours = clamp(Math.floor(Number(url.searchParams.get('hours') || 24)), 1, publicMaxHours);
  const hardMax = clamp(Number(env.PROXY_CHECK_HARD_MAX_POINTS || MAX_AGENT_PROXY_HISTORY_POINTS), 1, MAX_AGENT_PROXY_HISTORY_POINTS);
  const maxPointsRaw = Number(url.searchParams.get('max_points') || hardMax);
  const maxPoints = clamp(Math.floor(Number.isFinite(maxPointsRaw) && maxPointsRaw > 0 ? maxPointsRaw : hardMax), 1, hardMax);
  return { hours, maxPoints, publicMaxHours, hardMax };
}

function normalizedProxyChecksCacheUrl(url, env) {
  const normalized = new URL(url.origin + '/api/proxy-checks');
  const { hours, maxPoints } = resolvePublicProxyChecksQuery(url, env);
  normalized.searchParams.set('target_id', String(url.searchParams.get('target_id') || '').trim().slice(0, 128));
  normalized.searchParams.set('hours', String(hours));
  normalized.searchParams.set('max_points', String(maxPoints));
  normalized.searchParams.set('privacy', publicCachePrivacyVersion(env));
  return normalized;
}

function publicProxyCheck(check, now, target = null) {
  const normalized = normalizePublicProxyChecks([{
    ...check,
    target_id: target?.id || check?.target_id,
    name: target?.name || check?.name,
    protocol: target?.protocol || check?.protocol,
  }], now)[0];
  return normalized || null;
}

function agentStateTimestamp(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric / 1000 : numeric;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed / 1000 : 0;
}

function normalizedMetricsCacheUrl(url, env) {
  const normalized = new URL(url.origin + '/api/agent/metrics');
  const { hours, maxPoints } = resolvePublicMetricsQuery(url, env);
  normalized.searchParams.set('agent_id', sanitizeAgentId(url.searchParams.get('agent_id') || env.DEFAULT_AGENT_ID || 'vps'));
  normalized.searchParams.set('hours', String(hours));
  normalized.searchParams.set('max_points', String(maxPoints));
  normalized.searchParams.set('history', url.searchParams.get('history') === '0' ? '0' : '1');
  normalized.searchParams.set('format', String(url.searchParams.get('format') || '').toLowerCase() === 'columns' ? 'columns' : 'rows');
  normalized.searchParams.set('fields', (metricFieldsForRequest(url.searchParams.get('metric') || url.searchParams.get('fields') || '') || []).join(','));
  normalized.searchParams.set('privacy', publicCachePrivacyVersion(env));
  return normalized;
}


export function resolvePublicMetricsQuery(url, env = {}) {
  const publicMaxHours = clamp(Number(env.AGENT_METRICS_PUBLIC_MAX_HOURS || 72), 1, 168);
  const hours = clamp(Math.floor(Number(url.searchParams.get('hours') || 24)), 1, publicMaxHours);
  const hardMax = clamp(Number(env.AGENT_METRICS_HARD_MAX_POINTS || 4000), 60, 10000);
  const defaultMax = defaultMetricsMaxPointsForHours(hours, env);
  let maxPointsRaw = url.searchParams.has('max_points')
    ? Number(url.searchParams.get('max_points'))
    : defaultMax;
  if (!Number.isFinite(maxPointsRaw) || maxPointsRaw <= 0) maxPointsRaw = defaultMax;
  const maxPoints = clamp(Math.floor(maxPointsRaw), 60, hardMax);
  return { hours, maxPoints, defaultMax, hardMax, publicMaxHours };
}

export function defaultMetricsMaxPointsForHours(hours, env = {}) {
  const h = Number(hours) || 24;
  if (h <= 1) return clamp(Number(env.AGENT_METRICS_MAX_POINTS_1H || 3600), 60, 10000);
  if (h <= 6) return clamp(Number(env.AGENT_METRICS_MAX_POINTS_6H || 1800), 60, 10000);
  if (h <= 24) return clamp(Number(env.AGENT_METRICS_MAX_POINTS_24H || 1200), 60, 10000);
  return clamp(Number(env.AGENT_METRICS_MAX_POINTS || 900), 60, 10000);
}

function filterTelemetryBatch(samples, pings, proxyChecks, now) {
  if (pings.length > MAX_AGENT_PINGS_PER_REPORT) return { error: `too many pings; max ${MAX_AGENT_PINGS_PER_REPORT}` };
  const candidates = [];
  const keptSamples = [];
  const keptPings = [];
  const keptProxyChecks = [];
  let dropped = 0;
  const keep = (point, sink) => {
    const ts = Math.floor(Number(point?.ts || 0));
    if (!Number.isFinite(ts) || ts <= 0) { dropped += 1; return; }
    if (ts < now - MAX_TELEMETRY_AGE_SEC) { dropped += 1; return; }
    if (ts > now + MAX_TELEMETRY_FUTURE_SEC) { dropped += 1; return; }
    candidates.push({ point, ts, sink });
  };
  for (const point of samples) keep(point, keptSamples);
  for (const point of pings) keep(point, keptPings);
  for (const point of proxyChecks) keep(point, keptProxyChecks);
  let allowedBuckets = null;
  const bucketOf = (ts) => hourStartSec(ts);
  const allBuckets = new Set(candidates.map(candidate => bucketOf(candidate.ts)));
  if (allBuckets.size > MAX_TELEMETRY_HOURS_PER_REPORT) {
    allowedBuckets = new Set([...allBuckets].sort((a, b) => b - a).slice(0, MAX_TELEMETRY_HOURS_PER_REPORT));
  }
  for (const candidate of candidates) {
    if (allowedBuckets && !allowedBuckets.has(bucketOf(candidate.ts))) { dropped += 1; continue; }
    candidate.sink.push(candidate.point);
  }
  return { samples: keptSamples, pings: keptPings, proxy_checks: keptProxyChecks, dropped };
}

const MAX_TRAFFIC_COUNTER_BYTES = 1e15;
// A genuine OS reboot makes both uptime and the boot epoch (report time minus
// uptime) move in opposite directions from any same-boot delayed report. The
// thresholds tolerate ordinary clock/network jitter without weakening replay
// protection for late reports carrying an older cumulative counter.
const TRAFFIC_REBOOT_UPTIME_DROP_SEC = 120;
const TRAFFIC_BOOT_EPOCH_TOLERANCE_SEC = 300;
const TRAFFIC_PERSIST_MAX_RETRIES = 2;

function trafficTableSupportsUptime(latest) {
  if (latest && typeof latest === 'object') {
    return Object.prototype.hasOwnProperty.call(latest, 'last_uptime_sec')
      && Object.prototype.hasOwnProperty.call(latest, 'last_counter_at');
  }
  return null;
}

async function detectTrafficTableUptimeColumns(env, latest) {
  const known = trafficTableSupportsUptime(latest);
  if (known !== null) return known;
  try {
    const info = await env.DB.prepare(`PRAGMA table_info(agent_traffic_monthly)`).all();
    const columns = info?.results || [];
    return columns.some((column) => column?.name === 'last_uptime_sec')
      && columns.some((column) => column?.name === 'last_counter_at');
  } catch (_) {
    return false;
  }
}

function classifyTrafficBoot(row, rxRaw, txRaw, uptimeRaw, ts) {
  const uptimeValue = Number(uptimeRaw);
  const uptimeSec = Number.isFinite(uptimeValue) && uptimeValue > 0 ? Math.floor(uptimeValue) : null;
  const storedUptime = Number(row?.last_uptime_sec);
  const storedCounterAt = Number(row?.last_counter_at);
  const hasHistory = Number.isFinite(storedUptime) && storedUptime > 0
    && Number.isFinite(storedCounterAt) && storedCounterAt > 0;
  const rxDropped = hasTrafficBaseline(row?.last_rx_bytes) && Math.floor(rxRaw) < Math.floor(Number(row.last_rx_bytes));
  const txDropped = hasTrafficBaseline(row?.last_tx_bytes) && Math.floor(txRaw) < Math.floor(Number(row.last_tx_bytes));
  const rawDropped = rxDropped || txDropped;
  if (!hasHistory) {
    return {
      rxDropped: false, txDropped: false, reboot: false, staleBoot: false,
      nextUptime: uptimeSec, nextCounterAt: uptimeSec === null ? null : ts,
    };
  }
  if (uptimeSec === null) {
    // Legacy Agents without uptime evidence keep the proven monotonic-baseline
    // replay protection and must not erase the stored boot metadata.
    return { rxDropped, txDropped, reboot: false, staleBoot: false, nextUptime: storedUptime, nextCounterAt: storedCounterAt };
  }
  const storedEpoch = storedCounterAt - storedUptime;
  const incomingEpoch = ts - uptimeSec;
  if (incomingEpoch < storedEpoch - TRAFFIC_BOOT_EPOCH_TOLERANCE_SEC) {
    // A delayed/retried report from a previous boot can surface after the new
    // boot lowered the baseline; it must never be credited as new traffic.
    return { rxDropped, txDropped, reboot: false, staleBoot: true, nextUptime: storedUptime, nextCounterAt: storedCounterAt };
  }
  const reboot = rawDropped
    && uptimeSec < storedUptime - TRAFFIC_REBOOT_UPTIME_DROP_SEC
    && incomingEpoch > storedEpoch + TRAFFIC_BOOT_EPOCH_TOLERANCE_SEC;
  const newer = reboot || ts >= storedCounterAt;
  return {
    rxDropped, txDropped, reboot, staleBoot: false,
    nextUptime: newer ? uptimeSec : storedUptime,
    nextCounterAt: newer ? ts : storedCounterAt,
  };
}

async function agentTrafficSettings(env, agentId, ts = nowSec()) {
  let row = null;
  try {
    row = await env.DB.prepare(`SELECT traffic_enabled, traffic_quota_gb, traffic_mode, traffic_reset_day, expires_at FROM targets WHERE id = ?`).bind(agentId).first();
  } catch (_) {
    try {
      row = await env.DB.prepare(`SELECT traffic_enabled, traffic_quota_gb, expires_at FROM targets WHERE id = ?`).bind(agentId).first();
    } catch (_) {}
  }
  if (!row) {
    try {
      const rows = await env.DB.prepare(`SELECT id, traffic_enabled, traffic_quota_gb, traffic_mode, traffic_reset_day, expires_at FROM targets`).all();
      row = (rows.results || []).find((item) => sanitizeAgentId(item.id) === agentId) || null;
    } catch (_) {
      try {
        const rows = await env.DB.prepare(`SELECT id, traffic_enabled, traffic_quota_gb, expires_at FROM targets`).all();
        row = (rows.results || []).find((item) => sanitizeAgentId(item.id) === agentId) || null;
      } catch (_) {}
    }
  }
  return trafficSettingsFromTarget(row, env, ts);
}

async function readAgentTraffic(env, agentId, metricOverride = null) {
  const settings = await agentTrafficSettings(env, agentId);
  if (!settings.enabled || !agentId) return summarizeTraffic(null, settings);
  try {
    const row = await env.DB.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = ? AND month = ?`).bind(agentId, settings.month).first();
    let metric = metricOverride;
    if (!metric) {
      if (bufferedAgentStateEnabled(env)) {
        metric = await readBufferedAgentLatestState(env, agentId).catch(() => null);
      }
      if (!metric) {
        metric = await env.DB.prepare(`SELECT net, updated_at FROM agent_metrics_state WHERE agent_id = ?`).bind(agentId).first().catch(() => null);
      }
    }
    return summarizeTrafficWithPending(row, settings, metric);
  } catch (_) {
    return summarizeTraffic(null, settings);
  }
}

async function dailyTrafficSum(env, agentId, periodStart, periodEnd) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(rx_bytes), 0) AS rx_bytes, COALESCE(SUM(tx_bytes), 0) AS tx_bytes
    FROM agent_traffic_daily WHERE agent_id = ? AND day >= ? AND day < ?`)
    .bind(agentId, periodStart, periodEnd).first();
  return {
    rx: Math.max(0, Number(row?.rx_bytes || 0) || 0),
    tx: Math.max(0, Number(row?.tx_bytes || 0) || 0),
  };
}

function rawTrafficDelta(raw, previous) {
  // NULL/empty baseline means "never counted before", not "counted 0 bytes":
  // adopting the current counter must not credit the whole boot-lifetime total.
  if (!hasTrafficBaseline(previous)) return 0;
  const last = Number(previous);
  return raw >= last ? Math.floor(raw - last) : 0;
}

function dayInTrafficPeriod(day, settings) {
  return Boolean(day && day >= settings.period_start && day < settings.period_end);
}

function finalizeTrafficDayStatement(env, agentId, row, ts) {
  if (!row?.active_day) return null;
  const rx = Math.max(0, Number(row.day_rx_bytes || 0) || 0);
  const tx = Math.max(0, Number(row.day_tx_bytes || 0) || 0);
  if (rx === 0 && tx === 0) return null;
  return env.DB.prepare(`INSERT INTO agent_traffic_daily (agent_id, day, rx_bytes, tx_bytes, updated_at)
    SELECT agent_id, active_day, ?, ?, ?
    FROM agent_traffic_monthly
    WHERE agent_id = ? AND month = ? AND active_day IS ? AND last_rx_bytes IS ? AND last_tx_bytes IS ?
    ON CONFLICT(agent_id, day) DO UPDATE SET
      rx_bytes = agent_traffic_daily.rx_bytes + excluded.rx_bytes,
      tx_bytes = agent_traffic_daily.tx_bytes + excluded.tx_bytes,
      updated_at = excluded.updated_at`)
    .bind(rx, tx, ts, agentId, row.month, row.active_day, row.last_rx_bytes ?? null, row.last_tx_bytes ?? null);
}

export async function rebuildAgentTrafficPeriod(env, agentId, target = null, ts = nowSec()) {
  const id = sanitizeAgentId(agentId);
  if (!env.DB || !id) return null;
  let source = target;
  if (!source) {
    source = await env.DB.prepare(`SELECT traffic_enabled, traffic_quota_gb, traffic_mode, traffic_reset_day, expires_at FROM targets WHERE id = ?`)
      .bind(agentId).first();
  }
  const settings = trafficSettingsFromTarget(source, env, ts);
  const latest = await env.DB.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = ? ORDER BY updated_at DESC, month DESC LIMIT 1`).bind(id).first();
  let metric = null;
  if (bufferedAgentStateEnabled(env)) {
    metric = await readBufferedAgentLatestState(env, id).catch(() => null);
  }
  if (!metric) {
    metric = await env.DB.prepare(`SELECT net FROM agent_metrics_state WHERE agent_id = ?`).bind(id).first().catch(() => null);
  }
  const daily = await dailyTrafficSum(env, id, settings.period_start, settings.period_end);
  const includeActive = dayInTrafficPeriod(latest?.active_day, settings);
  const net = parseJsonSafe(metric?.net);
  const currentRxRaw = Number(net?.rx_bytes);
  const currentTxRaw = Number(net?.tx_bytes);
  const pendingRx = includeActive && Number.isFinite(currentRxRaw) ? rawTrafficDelta(currentRxRaw, latest?.last_rx_bytes) : 0;
  const pendingTx = includeActive && Number.isFinite(currentTxRaw) ? rawTrafficDelta(currentTxRaw, latest?.last_tx_bytes) : 0;
  const activeRx = includeActive ? Math.max(0, Number(latest?.day_rx_bytes || 0) || 0) + pendingRx : 0;
  const activeTx = includeActive ? Math.max(0, Number(latest?.day_tx_bytes || 0) || 0) + pendingTx : 0;
  // Never persist a NULL baseline: without one the next Agent report would be
  // counted from scratch. Adopt the latest counter we know about instead.
  const baselineRx = hasTrafficBaseline(latest?.last_rx_bytes)
    ? latest.last_rx_bytes
    : (Number.isFinite(currentRxRaw) ? Math.floor(currentRxRaw) : null);
  const baselineTx = hasTrafficBaseline(latest?.last_tx_bytes)
    ? latest.last_tx_bytes
    : (Number.isFinite(currentTxRaw) ? Math.floor(currentTxRaw) : null);
  const latestUpdatedAt = Number(latest?.updated_at || 0) || 0;
  const updatedAt = Math.max(ts, latestUpdatedAt + (latest && latest.month !== settings.month ? 1 : 0));
  const carryUptime = trafficTableSupportsUptime(latest) === true;
  const rebuiltBaselineRx = pendingRx > 0 ? Math.floor(currentRxRaw) : baselineRx;
  const rebuiltBaselineTx = pendingTx > 0 ? Math.floor(currentTxRaw) : baselineTx;
  if (carryUptime) {
    await env.DB.prepare(`INSERT INTO agent_traffic_monthly
      (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at, last_uptime_sec, last_counter_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, month) DO UPDATE SET
        rx_bytes = excluded.rx_bytes,
        tx_bytes = excluded.tx_bytes,
        last_rx_bytes = excluded.last_rx_bytes,
        last_tx_bytes = excluded.last_tx_bytes,
        active_day = excluded.active_day,
        day_rx_bytes = excluded.day_rx_bytes,
        day_tx_bytes = excluded.day_tx_bytes,
        updated_at = excluded.updated_at,
        last_uptime_sec = excluded.last_uptime_sec,
        last_counter_at = excluded.last_counter_at`)
      .bind(
        id, settings.month, Math.floor(daily.rx + activeRx), Math.floor(daily.tx + activeTx),
        rebuiltBaselineRx, rebuiltBaselineTx,
        latest?.active_day || dayFromSec(ts, env), activeRx, activeTx, updatedAt,
        latest?.last_uptime_sec ?? null, latest?.last_counter_at ?? null,
      ).run();
  } else {
    await env.DB.prepare(`INSERT INTO agent_traffic_monthly
      (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, month) DO UPDATE SET
        rx_bytes = excluded.rx_bytes,
        tx_bytes = excluded.tx_bytes,
        last_rx_bytes = excluded.last_rx_bytes,
        last_tx_bytes = excluded.last_tx_bytes,
        active_day = excluded.active_day,
        day_rx_bytes = excluded.day_rx_bytes,
        day_tx_bytes = excluded.day_tx_bytes,
        updated_at = excluded.updated_at`)
      .bind(
        id, settings.month, Math.floor(daily.rx + activeRx), Math.floor(daily.tx + activeTx),
        rebuiltBaselineRx, rebuiltBaselineTx,
        latest?.active_day || dayFromSec(ts, env), activeRx, activeTx, updatedAt,
      ).run();
  }
  return summarizeTraffic({
    rx_bytes: daily.rx + activeRx,
    tx_bytes: daily.tx + activeTx,
    updated_at: updatedAt,
  }, settings);
}

export async function persistAgentTraffic(env, agentId, metrics, ts, options = {}) {
  // Buffered WSS reports are drained in batches with a settings snapshot taken
  // at drain time. Re-derive the billing period from the report's own receipt
  // timestamp so a report received just before a period boundary is still
  // booked into the period that was active when it arrived.
  const settings = options?.settings
    ? { ...options.settings, ...trafficPeriodFromResetDay(env, options.settings.reset_day, ts) }
    : await agentTrafficSettings(env, agentId, ts);
  if (!settings.enabled) return { persisted: false, reason: 'disabled' };
  if (!env.DB || !agentId) return;
  const rxRaw = Number(metrics?.net?.rx_bytes);
  const txRaw = Number(metrics?.net?.tx_bytes);
  if (!Number.isFinite(rxRaw) || !Number.isFinite(txRaw) || rxRaw < 0 || txRaw < 0) return;
  if (rxRaw > MAX_TRAFFIC_COUNTER_BYTES || txRaw > MAX_TRAFFIC_COUNTER_BYTES) return;
  const month = settings.month;
  const row = await env.DB.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = ? AND month = ?`)
    .bind(agentId, month).first();
  const latest = row || await env.DB.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = ? ORDER BY updated_at DESC, month DESC LIMIT 1`)
    .bind(agentId).first();
  const boot = classifyTrafficBoot(latest, rxRaw, txRaw, metrics?.uptime_sec, ts);
  if (boot.staleBoot) return { persisted: false, reason: 'stale_boot_replay' };
  let deltaRx = rawTrafficDelta(rxRaw, latest?.last_rx_bytes);
  let deltaTx = rawTrafficDelta(txRaw, latest?.last_tx_bytes);
  let nextBaselineRx = hasTrafficBaseline(latest?.last_rx_bytes) ? Math.max(Math.floor(Number(latest.last_rx_bytes)), Math.floor(rxRaw)) : Math.floor(rxRaw);
  let nextBaselineTx = hasTrafficBaseline(latest?.last_tx_bytes) ? Math.max(Math.floor(Number(latest.last_tx_bytes)), Math.floor(txRaw)) : Math.floor(txRaw);
  if (boot.reboot) {
    // Counters restarted from zero with the OS. Adopt the new generation's
    // counter as baseline instead of holding the previous boot's high-water
    // mark; only the direction that fell below its old baseline is reset.
    if (boot.rxDropped) { deltaRx = 0; nextBaselineRx = Math.floor(rxRaw); }
    if (boot.txDropped) { deltaTx = 0; nextBaselineTx = Math.floor(txRaw); }
  }
  const today = dayFromSec(ts, env);
  const flushInterval = clamp(Number(env.TRAFFIC_PERSIST_INTERVAL_SEC || 1800), 300, 3600);
  const countersContinuous = latest?.last_rx_bytes != null && latest?.last_tx_bytes != null
    && rxRaw >= Number(latest.last_rx_bytes) && txRaw >= Number(latest.last_tx_bytes);
  const retryAttempt = Number(options?._trafficRetry || 0);
  // A contention retry already knows an earlier writer consumed the throttle
  // window; it must persist the remaining delta instead of being skipped again.
  if (row && row.active_day === today && countersContinuous && !boot.reboot && retryAttempt === 0 && Number(row.updated_at || 0) > ts - flushInterval) return;

  if (row) {
    const crossedDay = Boolean(row.active_day && row.active_day !== today);
    // A replayed/late report can carry an older, lower cumulative counter.
    // Never move the baseline backwards: otherwise the next genuine report is
    // counted from the lowered value and its bytes are double-counted. Only
    // the uptime-verified reboot path above may lower it.
    const statements = [];
    if (crossedDay) {
      const finalize = finalizeTrafficDayStatement(env, agentId, row, ts);
      if (finalize) statements.push(finalize);
    }
    const dayRx = crossedDay || !row.active_day ? deltaRx : Math.max(0, Number(row.day_rx_bytes || 0) || 0) + deltaRx;
    const dayTx = crossedDay || !row.active_day ? deltaTx : Math.max(0, Number(row.day_tx_bytes || 0) || 0) + deltaTx;
    if (trafficTableSupportsUptime(row)) {
      statements.push(env.DB.prepare(`UPDATE agent_traffic_monthly SET
        rx_bytes = rx_bytes + ?, tx_bytes = tx_bytes + ?, last_rx_bytes = ?, last_tx_bytes = ?,
        active_day = ?, day_rx_bytes = ?, day_tx_bytes = ?, updated_at = ?, last_uptime_sec = ?, last_counter_at = ?
        WHERE agent_id = ? AND month = ? AND active_day IS ? AND last_rx_bytes IS ? AND last_tx_bytes IS ?`)
        .bind(
          deltaRx, deltaTx, nextBaselineRx, nextBaselineTx, today, dayRx, dayTx, ts,
          boot.nextUptime, boot.nextCounterAt, agentId, month,
          row.active_day ?? null, row.last_rx_bytes ?? null, row.last_tx_bytes ?? null,
        ));
    } else {
      statements.push(env.DB.prepare(`UPDATE agent_traffic_monthly SET
        rx_bytes = rx_bytes + ?, tx_bytes = tx_bytes + ?, last_rx_bytes = ?, last_tx_bytes = ?,
        active_day = ?, day_rx_bytes = ?, day_tx_bytes = ?, updated_at = ?
        WHERE agent_id = ? AND month = ? AND active_day IS ? AND last_rx_bytes IS ? AND last_tx_bytes IS ?`)
        .bind(
          deltaRx, deltaTx, nextBaselineRx, nextBaselineTx, today, dayRx, dayTx, ts,
          agentId, month,
          row.active_day ?? null, row.last_rx_bytes ?? null, row.last_tx_bytes ?? null,
        ));
    }
    const results = await env.DB.batch(statements);
    const updateResult = results[results.length - 1];
    if (Number(updateResult?.meta?.changes || 0) < 1) {
      // Another writer advanced the baseline or active day between our read
      // and this compare-and-set. Re-read and apply the remaining cumulative
      // delta instead of dropping this report's increment until the next one.
      if (retryAttempt < TRAFFIC_PERSIST_MAX_RETRIES) {
        return persistAgentTraffic(env, agentId, metrics, ts, { ...options, _trafficRetry: retryAttempt + 1 });
      }
      return { persisted: false, reason: 'contention' };
    }
  } else {
    const daily = await dailyTrafficSum(env, agentId, settings.period_start, settings.period_end);
    const carryActive = dayInTrafficPeriod(latest?.active_day, settings);
    const carriedRx = carryActive ? Math.max(0, Number(latest?.day_rx_bytes || 0) || 0) : 0;
    const carriedTx = carryActive ? Math.max(0, Number(latest?.day_tx_bytes || 0) || 0) : 0;
    const activeRx = latest?.active_day === today ? carriedRx + deltaRx : deltaRx;
    const activeTx = latest?.active_day === today ? carriedTx + deltaTx : deltaTx;
    const statements = [];
    if (latest?.active_day && latest.active_day !== today) {
      const finalize = finalizeTrafficDayStatement(env, agentId, latest, ts);
      if (finalize) {
        statements.push(finalize);
        // Consume the old row's active-day slice in the same batch. Otherwise
        // a second concurrent first report of the new period could finalize
        // the same day_rx_bytes again (ON CONFLICT adds), double-counting the
        // previous day in the rebuild ledger.
        statements.push(env.DB.prepare(`UPDATE agent_traffic_monthly SET active_day = NULL, day_rx_bytes = 0, day_tx_bytes = 0
          WHERE agent_id = ? AND month = ? AND active_day IS ? AND last_rx_bytes IS ? AND last_tx_bytes IS ?`)
          .bind(agentId, latest.month, latest.active_day, latest.last_rx_bytes ?? null, latest.last_tx_bytes ?? null));
      }
    }
    const updatedAt = Math.max(ts, (Number(latest?.updated_at || 0) || 0) + (latest ? 1 : 0));
    const hasUptimeColumns = await detectTrafficTableUptimeColumns(env, latest);
    if (hasUptimeColumns) {
      statements.push(env.DB.prepare(`INSERT INTO agent_traffic_monthly
        (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at, last_uptime_sec, last_counter_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          agentId, month, Math.floor(daily.rx + carriedRx + deltaRx), Math.floor(daily.tx + carriedTx + deltaTx),
          nextBaselineRx, nextBaselineTx, today, activeRx, activeTx, updatedAt,
          boot.nextUptime, boot.nextCounterAt,
        ));
    } else {
      statements.push(env.DB.prepare(`INSERT INTO agent_traffic_monthly
        (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          agentId, month, Math.floor(daily.rx + carriedRx + deltaRx), Math.floor(daily.tx + carriedTx + deltaTx),
          nextBaselineRx, nextBaselineTx, today, activeRx, activeTx, updatedAt,
        ));
    }
    try {
      await env.DB.batch(statements);
    } catch (error) {
      if (/unique|constraint/i.test(String(error?.message || error))) {
        // A concurrent first report for a new period created the row first.
        // Retry against that row so this report's higher counter is not lost.
        if (retryAttempt < TRAFFIC_PERSIST_MAX_RETRIES) {
          return persistAgentTraffic(env, agentId, metrics, ts, { ...options, _trafficRetry: retryAttempt + 1 });
        }
        return { persisted: false, reason: 'contention' };
      }
      throw error;
    }
  }
  if (latest?.active_day !== today) {
    try {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM agent_traffic_monthly WHERE agent_id = ? AND updated_at < ?`).bind(agentId, ts - 400 * 86400),
        env.DB.prepare(`DELETE FROM agent_traffic_daily WHERE agent_id = ? AND day < ?`).bind(agentId, dayFromSec(ts - 400 * 86400, env)),
      ]);
    } catch (_) {}
  }
}

async function loadAgentMetricsD1History(env, agentId, since, historyByTs) {
  try {
    const rows = await env.DB.prepare(`SELECT ts, data FROM agent_metrics_history WHERE agent_id = ? AND ts >= ? ORDER BY ts ASC`)
      .bind(agentId, since).all();
    for (const r of rows.results || []) {
      const d = parseJsonSafe(r.data);
      if (Array.isArray(d)) {
        for (const pt of d) {
          pt.ts = pt.ts || r.ts;
          historyByTs.set(Number(pt.ts) || Number(r.ts), pt);
        }
      } else if (Array.isArray(d.points)) {
        for (const pt of d.points) {
          pt.ts = pt.ts || r.ts;
          historyByTs.set(Number(pt.ts) || Number(r.ts), pt);
        }
      } else {
        d.ts = d.ts || r.ts;
        historyByTs.set(Number(d.ts) || Number(r.ts), d);
      }
    }
  } catch (_) {}
}

async function loadAgentMetricsR2History(env, agentId, since, until, historyByTs, fields = null, ctx = null) {
  if (!env.ARCHIVE) return { loaded: false, count: 0 };
  const counts = await mapWithConcurrency(historyHours(since, until), 24, async (hour) => {
    let localCount = 0;
    const telemetry = await readR2Json(env, agentTelemetryHourKey(env, agentId, hour), null);
    const payload = telemetry?.metrics || await readR2Json(env, agentMetricsHourKey(env, agentId, hour), null);
    if (!telemetry) scheduleMetricPayloadUpgrade(env, agentId, hour, payload, ctx);
    for (const point of metricPointsFromPayload(payload, fields)) {
      const ts = Number(point?.ts || 0);
      if (ts >= since && ts <= until) {
        historyByTs.set(ts, selectMetricFields(point, fields));
        localCount++;
      }
    }
    return localCount;
  });
  const buffered = await readBufferedAgentTelemetry(env, agentId, since, until).catch(() => ({ points: [] }));
  for (const point of buffered.points || []) {
    const ts = Number(point?.ts || 0);
    if (ts >= since && ts <= until) historyByTs.set(ts, selectMetricFields(point, fields));
  }
  const count = counts.reduce((a, b) => a + b, 0) + (buffered.points?.length || 0);
  return { loaded: count > 0, count };
}

export async function loadAgentProxyChecksR2History(env, agentId, since, until, out = [], ctx = null, targetId = '') {
  if (!env.ARCHIVE) return { loaded: false, count: 0, checks: out };
  const id = sanitizeAgentId(agentId);
  await mapWithConcurrency(historyHours(since, until), 24, async (hour) => {
    const telemetry = await readR2Json(env, agentTelemetryHourKey(env, id, hour), null);
    for (const check of proxyCheckPointsFromPayload(telemetry?.proxy_checks)) {
      if ((!targetId || check.target_id === targetId) && check.ts >= since && check.ts <= until) out.push(check);
    }
    return 0;
  });
  const buffered = await readBufferedAgentTelemetry(env, id, since, until).catch(() => ({ proxy_checks: [] }));
  for (const check of buffered.proxy_checks || []) {
    const normalized = normalizeAgentProxyChecks([check])[0];
    if (normalized && (!targetId || normalized.target_id === targetId) && normalized.ts >= since && normalized.ts <= until) out.push(normalized);
  }
  const unique = new Map();
  for (const check of out) {
    if (check?.target_id && check?.ts) unique.set(proxyCheckKey(check), check);
  }
  out.splice(0, out.length, ...[...unique.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id)));
  return { loaded: out.length > 0, count: out.length, checks: out };
}

export async function writeAgentTelemetryR2History(env, agentId, points = [], pings = [], proxyChecks = []) {
  if (!env.ARCHIVE || (!points?.length && !pings?.length && !proxyChecks?.length)) return { ok: true, skipped: true };
  try {
    const buffered = await appendBufferedAgentTelemetry(env, agentId, points, pings, proxyChecks);
    if (buffered) return buffered;
  } catch (error) {
    // A DO quota/outage must degrade to the direct, per-report R2 object path.
    // Falling through to D1 here was the source of the quota cascade.
    console.error('buffered telemetry append failed; writing direct R2:', String(error?.message || error));
  }
  const needsD1Lock = Boolean(env.DB) && !bufferedAgentStateEnabled(env);
  const lock = needsD1Lock ? await acquireAgentHistoryLock(env, agentId) : null;
  if (needsD1Lock && !lock) throw new Error('Agent 历史数据正在写入，请重试本次上报');
  try {
  const byHour = new Map();
  const ensureHour = (hour) => {
    const bucket = byHour.get(hour) || { points: [], pings: [], proxyChecks: [] };
    byHour.set(hour, bucket);
    return bucket;
  };
  for (const point of points) {
    const normalized = normalizeMetricPoint(point);
    const ts = Number(normalized.ts || 0);
    if (!ts) continue;
    const hour = hourStartSec(ts);
    ensureHour(hour).points.push(normalized);
  }
  for (const ping of pings || []) {
    const normalized = normalizePingPoint(ping);
    const ts = Number(normalized.ts || 0);
    if (!ts || !normalized.target_id) continue;
    ensureHour(hourStartSec(ts)).pings.push(normalized);
  }
  for (const check of proxyChecks || []) {
    const normalized = normalizeAgentProxyChecks([check])[0];
    const ts = Number(normalized?.ts || 0);
    if (!normalized || !ts) continue;
    ensureHour(hourStartSec(ts)).proxyChecks.push(normalized);
  }

  let written = 0;
  let pingWritten = 0;
  let proxyWritten = 0;
  for (const [hour, hourData] of byHour.entries()) {
    const telemetryKey = agentTelemetryHourKey(env, agentId, hour);
    const existingTelemetry = await readR2JsonStrict(env, telemetryKey);
    const [legacyMetrics, legacyPings] = existingTelemetry ? [null, null] : await Promise.all([
      readR2JsonStrict(env, agentMetricsHourKey(env, agentId, hour)),
      readR2JsonStrict(env, agentPingsHourKey(env, agentId, hour)),
    ]);
    const existingMetrics = existingTelemetry?.metrics || legacyMetrics;
    const existingMetricPoints = metricPointsFromPayload(existingMetrics);
    const byTs = new Map();
    for (const point of existingMetricPoints) {
      const ts = Number(point?.ts || 0);
      if (ts >= hour && ts < hour + 3600) byTs.set(ts, normalizeMetricPoint(point));
    }
    for (const point of hourData.points) byTs.set(Number(point.ts), point);
    const merged = [...byTs.entries()].sort((a, b) => a[0] - b[0]).map(([, point]) => point);
    const byPing = new Map();
    const existingPings = existingTelemetry?.pings || legacyPings;
    const existingPingPoints = pingPointsFromPayload(existingPings);
    for (const ping of existingPingPoints) {
      const normalized = normalizePingPoint(ping);
      const ts = Number(normalized.ts || 0);
      if (ts >= hour && ts < hour + 3600 && normalized.target_id) byPing.set(pingKey(normalized), normalized);
    }
    for (const ping of hourData.pings) byPing.set(pingKey(ping), ping);
    const mergedPings = [...byPing.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
    const existingProxyChecks = proxyCheckPointsFromPayload(existingTelemetry?.proxy_checks);
    const byProxyCheck = new Map();
    for (const check of existingProxyChecks) {
      const normalized = normalizeAgentProxyChecks([check])[0];
      if (normalized && normalized.ts >= hour && normalized.ts < hour + 3600) byProxyCheck.set(proxyCheckKey(normalized), normalized);
    }
    for (const check of hourData.proxyChecks) byProxyCheck.set(proxyCheckKey(check), check);
    const mergedProxyChecks = [...byProxyCheck.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
    const dayHour = utcDayHour(hour);
    await writeR2Json(env, telemetryKey, {
      schema: 'nie-sla-agent-telemetry-hour-v1',
      agent_id: sanitizeAgentId(agentId),
      day: dayHour.day,
      hour: dayHour.hour,
      updated_at: new Date().toISOString(),
      metrics: { schema: 'nie-sla-agent-metrics-hour-v2', series: metricPointsToColumns(merged) },
      pings: { schema: 'nie-sla-agent-pings-hour-v2', series: pingPointsToSeries(mergedPings) },
      proxy_checks: { schema: 'nie-sla-proxy-checks-hour-v1', series: proxyCheckPointsToSeries(mergedProxyChecks) },
    }, { schema: 'nie-sla-agent-telemetry-hour-v1', agent_id: sanitizeAgentId(agentId), day: dayHour.day, hour: dayHour.hour });
    await storePublicMetricRollupHour(env, agentId, hour, merged);
    await storePublicPingRollupHour(env, agentId, hour, mergedPings);
    written += merged.length;
    pingWritten += mergedPings.length;
    proxyWritten += mergedProxyChecks.length;
  }
  return { ok: true, hours: byHour.size, points: written, pings: pingWritten, proxy_checks: proxyWritten };
  } finally {
    await releaseAgentHistoryLock(env, lock);
  }
}

async function acquireAgentHistoryLock(env, agentId, ttlSec = 90) {
  if (!env.DB) return null;
  const key = `agent_history_lock:${sanitizeAgentId(agentId)}`;
  const now = nowSec();
  const token = `${now + ttlSec}:${crypto.randomUUID()}`;
  await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    WHERE CAST(substr(app_meta.value, 1, instr(app_meta.value, ':') - 1) AS INTEGER) < ?`)
    .bind(key, token, now, now).run();
  const row = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`).bind(key).first();
  return row?.value === token ? { key, token } : null;
}

async function releaseAgentHistoryLock(env, lock) {
  if (!env.DB || !lock) return;
  await env.DB.prepare(`DELETE FROM app_meta WHERE key = ? AND value = ?`).bind(lock.key, lock.token).run().catch(() => {});
}

export async function deleteAgentTelemetry(env, agentId) {
  const id = sanitizeAgentId(agentId);
  if (!id) return { d1: 0, r2: 0 };
  let d1 = 0;
  for (const table of ['agent_metrics_state', 'agent_metrics_history', 'agent_daily_availability', 'agent_traffic_monthly', 'agent_traffic_daily', 'ping_history']) {
    const result = await env.DB.prepare(`DELETE FROM ${table} WHERE agent_id = ?`).bind(id).run().catch(() => null);
    d1 += Number(result?.meta?.changes || 0);
  }
  let r2 = 0;
  if (env.ARCHIVE) {
    let cursor;
    const prefix = `${agentMetricsR2Prefix(env)}/${id}/`;
    do {
      const listed = await env.ARCHIVE.list({ prefix, cursor, limit: 1000 });
      const keys = (listed.objects || []).map(item => item.key);
      for (let i = 0; i < keys.length; i += 100) await env.ARCHIVE.delete(keys.slice(i, i + 100));
      r2 += keys.length;
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
  await deleteBufferedAgentTelemetry(env, id).catch((error) => {
    console.error('delete telemetry buffer failed:', String(error?.message || error));
  });
  return { d1, r2 };
}

export async function cleanupAgentMetricsR2(env, options = {}) {
  if (!env.ARCHIVE || !env.DB) return { ok: true, skipped: true };
  const configuredRetention = Math.max(
    await getRetentionHours(env),
    Number(env.PROXY_CHECK_R2_RETENTION_HOURS || MAX_AGENT_PROXY_HISTORY_HOURS),
  );
  const retentionHours = options.hours == null ? configuredRetention : Number(options.hours);
  const retention = clamp(retentionHours, 1, 720) * 3600;
  const cutoffHour = hourStartSec(nowSec() - retention);
  const maxDeletes = clamp(Number(options.max_deletes || 500), 1, 5000);
  const agentIds = new Set();
  if (options.agent_id) agentIds.add(sanitizeAgentId(options.agent_id));
  try {
    const rows = await env.DB.prepare(`SELECT agent_id FROM agent_metrics_state`).all();
    for (const row of rows.results || []) if (row.agent_id) agentIds.add(sanitizeAgentId(row.agent_id));
  } catch (_) {}

  // With buffered state enabled the D1 mirror no longer gains rows for every
  // agent, so R2 cleanup must also consider the enabled TCP targets.
  try {
    const rows = await env.DB.prepare(`SELECT id FROM targets WHERE enabled = 1 AND type = 'tcp'`).all();
    for (const row of rows.results || []) if (row.id) agentIds.add(sanitizeAgentId(row.id));
  } catch (_) {}

  let deleted = 0;
  const errors = [];
  for (const agentId of [...agentIds].filter(Boolean)) {
    let cursor = undefined;
    const prefix = `${agentMetricsR2Prefix(env)}/${agentId}/`;
    do {
      try {
        const listed = await env.ARCHIVE.list({ prefix, cursor, limit: 1000 });
        const stale = (listed.objects || []).map(obj => obj.key).filter(key => {
          const hour = hourFromAgentMetricsKey(key);
          if (hour) return hour < cutoffHour;
          const rollupDay = publicRollupDayFromKey(key);
          if (rollupDay) {
            const start = Math.floor(Date.parse(`${rollupDay}T00:00:00.000Z`) / 1000);
            return Number.isFinite(start) && start + 86400 <= cutoffHour;
          }
          return false;
        }).slice(0, Math.max(0, maxDeletes - deleted));
        for (let i = 0; i < stale.length; i += 100) await env.ARCHIVE.delete(stale.slice(i, i + 100));
        deleted += stale.length;
        cursor = listed.truncated && deleted < maxDeletes ? listed.cursor : undefined;
      } catch (err) {
        errors.push(`${agentId}: ${String(err?.message || err)}`);
        cursor = undefined;
      }
    } while (cursor && deleted < maxDeletes);
    if (deleted >= maxDeletes) break;
  }
  return { ok: errors.length === 0, deleted, cutoff_hour: cutoffHour, errors };
}

function agentMetricsR2Prefix(env) {
  return String(env.AGENT_METRICS_R2_PREFIX || 'agent-metrics-v1').replace(/^\/+|\/+$/g, '');
}

function agentMetricsHourKey(env, agentId, hourStart) {
  const dh = utcDayHour(hourStart);
  return `${agentMetricsR2Prefix(env)}/${sanitizeAgentId(agentId)}/${dh.day}/${dh.hour}/metrics.json`;
}

function agentPingsHourKey(env, agentId, hourStart) {
  const dh = utcDayHour(hourStart);
  return `${agentMetricsR2Prefix(env)}/${sanitizeAgentId(agentId)}/${dh.day}/${dh.hour}/pings.json`;
}

function agentTelemetryHourKey(env, agentId, hourStart) {
  const dh = utcDayHour(hourStart);
  return `${agentMetricsR2Prefix(env)}/${sanitizeAgentId(agentId)}/${dh.day}/${dh.hour}/telemetry.json`;
}

export function agentLatestStateR2Key(env, agentId) {
  return `${agentMetricsR2Prefix(env)}/${sanitizeAgentId(agentId)}/latest-state.json`;
}

export async function writeAgentLatestStateR2(env, state) {
  const agentId = sanitizeAgentId(state?.agent_id);
  if (!env?.ARCHIVE || !agentId || !state || typeof state !== 'object') return false;
  await writeR2Json(env, agentLatestStateR2Key(env, agentId), state, {
    schema: 'nie-sla-agent-metrics-latest-v1',
  });
  return true;
}

export async function readAgentLatestStateR2(env, agentId) {
  const id = sanitizeAgentId(agentId);
  if (!env?.ARCHIVE || !id) return null;
  const value = await readR2Json(env, agentLatestStateR2Key(env, id), null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (sanitizeAgentId(value.agent_id) !== id) return null;
  return value;
}

export async function readAgentLatestStatesR2(env, agentIds = []) {
  const ids = [...new Set((agentIds || []).map(sanitizeAgentId).filter(Boolean))];
  if (!env?.ARCHIVE || !ids.length) return {};
  const entries = await mapWithConcurrency(ids, 12, async (agentId) => {
    try {
      const state = await readAgentLatestStateR2(env, agentId);
      return state ? [agentId, state] : null;
    } catch (_) {
      return null;
    }
  });
  return Object.fromEntries(entries.filter(Boolean));
}

// Administrative migration for history written before rollups existed. It is
// never reachable from anonymous routes and does bounded work per invocation.
export async function backfillPublicHistoryRollups(env, options = {}) {
  if (!env?.ARCHIVE || !env?.DB) throw new ApiError(503, '缺少 R2 或 D1 绑定');
  const agentId = sanitizeAgentId(options.agent_id || options.agentId || '');
  if (!agentId) throw new ApiError(400, '必须提供 agent_id');
  const now = nowSec();
  const currentHour = hourStartSec(now);
  const requestedUntil = Number(options.until) > 0 ? Number(options.until) : now;
  const untilHour = Math.min(hourStartSec(requestedUntil), currentHour - 3600);
  const requestedSince = Number(options.since) > 0 ? Number(options.since) : untilHour - 24 * 3600 + 3600;
  const maxHours = clamp(Number(options.max_hours || options.maxHours || 24), 1, 48);
  const startHour = Math.max(hourStartSec(requestedSince), untilHour - (maxHours - 1) * 3600);
  let hours = 0;
  let metricPoints = 0;
  let pingPoints = 0;
  for (let hour = startHour; hour <= untilHour; hour += 3600) {
    const dh = utcDayHour(hour);
    let telemetry = null;
    try {
      telemetry = await readR2JsonStrict(env, agentTelemetryHourKey(env, agentId, hour));
    } catch (error) {
      throw new ApiError(502, `读取原始遥测小时失败（${dh.day}/${dh.hour}）`);
    }
    const metricsPayload = telemetry?.metrics || await readR2Json(env, agentMetricsHourKey(env, agentId, hour), null);
    const pingsPayload = telemetry?.pings || await readR2Json(env, agentPingsHourKey(env, agentId, hour), null);
    const points = metricPointsFromPayload(metricsPayload);
    const pings = pingPointsFromPayload(pingsPayload);
    if (!points.length && !pings.length) continue;
    if (points.length) await storePublicMetricRollupHour(env, agentId, hour, points);
    if (pings.length) await storePublicPingRollupHour(env, agentId, hour, pings);
    metricPoints += points.length;
    pingPoints += pings.length;
    hours += 1;
  }
  return { ok: true, agent_id: agentId, hours, metric_points: metricPoints, ping_points: pingPoints, window_start_hour: startHour };
}

function hourFromAgentMetricsKey(key) {
  const match = String(key || '').match(/\/(\d{4}-\d{2}-\d{2})\/(\d{2})(?:\/(?:metrics|pings|telemetry))?\.json$/);
  if (!match) return 0;
  const ts = Math.floor(Date.parse(`${match[1]}T${match[2]}:00:00.000Z`) / 1000);
  return Number.isFinite(ts) ? ts : 0;
}

function utcDayHour(ts) {
  const iso = new Date(hourStartSec(ts) * 1000).toISOString();
  return { day: iso.slice(0, 10), hour: iso.slice(11, 13) };
}

function hourStartSec(ts) {
  return Math.floor(Number(ts || 0) / 3600) * 3600;
}

function scheduleMetricPayloadUpgrade(env, agentId, hour, payload, ctx = null) {
  if (!ctx || typeof ctx.waitUntil !== 'function' || !Array.isArray(payload?.points) || payload.series || hour >= hourStartSec(nowSec())) return;
  const dh = utcDayHour(hour);
  const task = writeR2Json(env, agentMetricsHourKey(env, agentId, hour), {
    schema: 'nie-sla-agent-metrics-hour-v2',
    agent_id: sanitizeAgentId(agentId),
    day: dh.day,
    hour: dh.hour,
    updated_at: new Date().toISOString(),
    series: metricPointsToColumns(payload.points),
  }, { schema: 'nie-sla-agent-metrics-hour-v2', agent_id: sanitizeAgentId(agentId), day: dh.day, hour: dh.hour }).catch(() => {});
  ctx.waitUntil(task);
}

function schedulePingPayloadUpgrade(env, agentId, hour, payload, ctx = null) {
  if (!ctx || typeof ctx.waitUntil !== 'function' || !Array.isArray(payload?.pings) || payload.series || hour >= hourStartSec(nowSec())) return;
  const dh = utcDayHour(hour);
  const task = writeR2Json(env, agentPingsHourKey(env, agentId, hour), {
    schema: 'nie-sla-agent-pings-hour-v2',
    agent_id: sanitizeAgentId(agentId),
    day: dh.day,
    hour: dh.hour,
    updated_at: new Date().toISOString(),
    series: pingPointsToSeries(payload.pings),
  }, { schema: 'nie-sla-agent-pings-hour-v2', agent_id: sanitizeAgentId(agentId), day: dh.day, hour: dh.hour }).catch(() => {});
  ctx.waitUntil(task);
}

function historyHours(since, until) {
  const out = [];
  const startHour = hourStartSec(since);
  const endHour = hourStartSec(until);
  for (let hour = startHour; hour <= endHour; hour += 3600) out.push(hour);
  return out;
}

async function mapWithConcurrency(items, limit, fn) {
  const out = [];
  const batchSize = clamp(Number(limit || 1), 1, 50);
  for (let i = 0; i < items.length; i += batchSize) {
    out.push(...await Promise.all(items.slice(i, i + batchSize).map(fn)));
  }
  return out;
}

const METRIC_FIELDS = ['cpu', 'mem', 'disk', 'load1', 'load5', 'load15', 'process_count', 'net_rx', 'net_tx', 'tcp_conns', 'udp_conns', 'disk_read', 'disk_write', 'cpu_temp', 'gpu_temp', 'gpu_util', 'motherboard_temp', 'disk_temp', 'chipset_temp'];
const METRIC_FIELD_GROUPS = {
  cpu: ['cpu'],
  mem: ['mem'],
  disk: ['disk'],
  load: ['load1', 'load5', 'load15'],
  proc: ['process_count'],
  net: ['net_rx', 'net_tx'],
  conns: ['tcp_conns', 'udp_conns'],
  diskio: ['disk_read', 'disk_write'],
  temp: ['cpu_temp', 'gpu_temp', 'motherboard_temp', 'disk_temp', 'chipset_temp'],
  gpu: ['gpu_util', 'gpu_temp'],
};

export function metricFieldsForRequest(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  if (METRIC_FIELD_GROUPS[raw]) return METRIC_FIELD_GROUPS[raw];
  const fields = raw.split(',').map(item => item.trim()).filter(item => METRIC_FIELDS.includes(item));
  return fields.length ? [...new Set(fields)] : null;
}

export function selectMetricFields(point, fields = null) {
  const normalized = normalizeMetricPoint(point);
  if (!Array.isArray(fields) || !fields.length) return normalized;
  const out = { ts: normalized.ts };
  for (const field of fields) out[field] = normalized[field];
  if (normalized.temperature_sensors?.length) out.temperature_sensors = normalized.temperature_sensors;
  return out;
}

export function metricPointsToColumns(points, fields = null) {
  const list = (points || []).map(point => selectMetricFields(point, fields)).filter(p => Number(p.ts) > 0).sort((a, b) => a.ts - b.ts);
  const usedFields = Array.isArray(fields) && fields.length
    ? fields
    : METRIC_FIELDS.filter(field => list.some(point => point[field] !== undefined));
  const t0 = Number(list[0]?.ts || 0);
  const values = Object.fromEntries(usedFields.map(field => [field, []]));
  const dt = [];
  for (const point of list) {
    dt.push(Number(point.ts) - t0);
    for (const field of usedFields) values[field].push(roundMetric(point[field]));
  }
  const temperatureSensors = temperatureSensorSeries(list);
  return {
    t0,
    dt,
    fields: usedFields,
    values,
    ...(temperatureSensors.length ? { temperature_sensors: temperatureSensors } : {}),
  };
}

export function metricPointsFromPayload(payload, fields = null) {
  if (!payload) return [];
  if (payload.series && Array.isArray(payload.series.dt)) return metricColumnsToPoints(payload.series, fields);
  return (Array.isArray(payload.points) ? payload.points : []).map(point => selectMetricFields(point, fields));
}

function metricColumnsToPoints(series, fields = null) {
  const values = series?.values || {};
  const usedFields = Array.isArray(fields) && fields.length
    ? fields
    : Array.isArray(series?.fields) ? series.fields : Object.keys(values);
  const temperatureSensors = Array.isArray(series?.temperature_sensors) ? series.temperature_sensors : [];
  const t0 = Number(series?.t0 || 0);
  return (series?.dt || []).map((delta, index) => {
    const point = { ts: t0 + Number(delta || 0) };
    for (const field of usedFields) point[field] = Number(values?.[field]?.[index] || 0);
    const sensors = temperatureSensors.flatMap((sensor) => {
      const id = String(sensor?.id || '').trim().slice(0, 64);
      const label = String(sensor?.label || '').trim().slice(0, 128);
      const rawTemp = sensor?.temp_c?.[index];
      const temp = Number(rawTemp);
      if (!id || !label || rawTemp == null || rawTemp === '' || typeof rawTemp === 'boolean' || !Number.isFinite(temp)) return [];
      const kind = String(sensor?.kind || '');
      return [{
        id,
        label,
        kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
        temp_c: boundedMetric(temp, -100, 1_000),
      }];
    });
    if (sensors.length) point.temperature_sensors = sensors;
    return point;
  });
}

export function compactMetricPoints(points, maxPoints = 900) {
  const list = (points || []).map(normalizeMetricPoint).filter(p => Number(p.ts) > 0).sort((a, b) => a.ts - b.ts);
  const max = clamp(Number(maxPoints || 0), 2, 5000);
  if (list.length <= max) return list;
  const step = Math.ceil(list.length / max);
  const out = [];
  for (let i = 0; i < list.length; i += step) out.push(averageMetricChunk(list.slice(i, i + step)));
  out[0] = list[0];
  out[out.length - 1] = list[list.length - 1];
  return out;
}

function averageMetricChunk(chunk) {
  const keys = ['cpu', 'mem', 'disk', 'load1', 'load5', 'load15', 'process_count', 'net_rx', 'net_tx', 'tcp_conns', 'udp_conns', 'disk_read', 'disk_write', 'cpu_temp', 'gpu_temp', 'gpu_util', 'motherboard_temp', 'disk_temp', 'chipset_temp'];
  const out = { ts: Math.round(avgNumber(chunk, 'ts')) };
  for (const key of keys) {
    const avg = avgNumberOptional(chunk, key);
    if (avg != null) out[key] = roundMetric(avg);
    else if (!['cpu_temp', 'gpu_temp', 'gpu_util', 'motherboard_temp', 'disk_temp', 'chipset_temp'].includes(key)) out[key] = 0;
  }
  const temperatureSensors = averageTemperatureSensors(chunk);
  if (temperatureSensors.length) out.temperature_sensors = temperatureSensors;
  return out;
}

function temperatureSensorSeries(points) {
  const sensors = new Map();
  for (const point of points || []) {
    for (const sensor of point?.temperature_sensors || []) {
      const id = String(sensor?.id || '').trim().slice(0, 64);
      const label = String(sensor?.label || '').trim().slice(0, 128);
      if (!id || !label || sensors.has(id)) continue;
      const kind = String(sensor?.kind || '');
      sensors.set(id, {
        id,
        label,
        kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
      });
    }
  }
  return [...sensors.values()].map((sensor) => ({
    ...sensor,
    temp_c: (points || []).map((point) => {
      const match = (point?.temperature_sensors || []).find(item => String(item?.id || '').trim() === sensor.id);
      const temp = Number(match?.temp_c);
      return Number.isFinite(temp) ? roundMetric(boundedMetric(temp, -100, 1_000)) : null;
    }),
  }));
}

function averageTemperatureSensors(chunk) {
  const sensors = new Map();
  for (const point of chunk || []) {
    for (const sensor of point?.temperature_sensors || []) {
      const id = String(sensor?.id || '').trim().slice(0, 64);
      const label = String(sensor?.label || '').trim().slice(0, 128);
      const temp = Number(sensor?.temp_c);
      if (!id || !label || !Number.isFinite(temp)) continue;
      const kind = String(sensor?.kind || '');
      const item = sensors.get(id) || {
        id,
        label,
        kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
        values: [],
      };
      item.values.push(boundedMetric(temp, -100, 1_000));
      sensors.set(id, item);
    }
  }
  return [...sensors.values()].flatMap(({ values, ...sensor }) => values.length
    ? [{ ...sensor, temp_c: roundMetric(values.reduce((sum, value) => sum + value, 0) / values.length) }]
    : []);
}

function avgNumber(items, key) {
  const vals = items.map(item => Number(item?.[key])).filter(Number.isFinite);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
}

function avgNumberOptional(items, key) {
  const vals = items.map(item => Number(item?.[key])).filter(Number.isFinite);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

function roundMetric(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function normalizeMetricPoint(point) {
  const out = {
    ts: Number(point?.ts || 0),
    cpu: boundedMetric(point?.cpu, 0, 100),
    mem: boundedMetric(point?.mem, 0, 100),
    disk: boundedMetric(point?.disk, 0, 100),
    load1: boundedMetric(point?.load1 ?? point?.load, 0, 1_000_000),
    load5: boundedMetric(point?.load5, 0, 1_000_000),
    load15: boundedMetric(point?.load15, 0, 1_000_000),
    process_count: Math.floor(boundedMetric(point?.process_count, 0, MAX_METRIC_COUNT)),
    net_rx: boundedMetric(point?.net_rx, 0, MAX_METRIC_RATE),
    net_tx: boundedMetric(point?.net_tx, 0, MAX_METRIC_RATE),
    tcp_conns: Math.floor(boundedMetric(point?.tcp_conns, 0, MAX_METRIC_COUNT)),
    udp_conns: Math.floor(boundedMetric(point?.udp_conns, 0, MAX_METRIC_COUNT)),
    disk_read: boundedMetric(point?.disk_read, 0, MAX_METRIC_RATE),
    disk_write: boundedMetric(point?.disk_write, 0, MAX_METRIC_RATE),
  };
  for (const key of ['cpu_temp', 'gpu_temp', 'gpu_util', 'motherboard_temp', 'disk_temp', 'chipset_temp']) {
    const n = Number(point?.[key]);
    if (Number.isFinite(n)) out[key] = key === 'gpu_util'
      ? boundedMetric(n, 0, 100)
      : boundedMetric(n, -100, 1_000);
  }
  const temperatureSensors = normalizeTemperatureSensors(point?.temperature_sensors);
  if (temperatureSensors.length) out.temperature_sensors = temperatureSensors;
  return out;
}

function normalizePingPoint(point, fallbackTs = 0) {
  const rawLatency = point?.latency_ms == null ? null : Math.round(Number(point.latency_ms));
  const latency = Number.isFinite(rawLatency) && rawLatency >= 0 && rawLatency <= 1000 ? rawLatency : null;
  return {
    // Bound the id surface: control characters (newline injection into line
    // protocols / R2 keys) are stripped and the length is capped.
    target_id: String(point?.target_id || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 64),
    ts: Math.floor(Number(point?.ts || fallbackTs || 0)),
    latency_ms: Number.isFinite(latency) && latency >= 0 ? latency : null,
    ok: normalizeOkInt(latency == null ? false : (point?.ok === undefined ? true : point.ok)),
  };
}

function pingKey(point) {
  return `${point.target_id}:${point.ts}`;
}

export async function loadAgentPingsR2History(env, agentId, since, until, out = [], ctx = null) {
  if (!env.ARCHIVE) return { loaded: false, count: 0, pings: out };
  const id = sanitizeAgentId(agentId);
  await mapWithConcurrency(historyHours(since, until), 24, async (hour) => {
    let localCount = 0;
    const telemetry = await readR2Json(env, agentTelemetryHourKey(env, id, hour), null);
    const payload = telemetry?.pings || await readR2Json(env, agentPingsHourKey(env, id, hour), null);
    if (!telemetry) schedulePingPayloadUpgrade(env, id, hour, payload, ctx);
    for (const ping of pingPointsFromPayload(payload)) {
      const normalized = normalizePingPoint(ping);
      if (normalized.target_id && normalized.ts >= since && normalized.ts <= until) {
        out.push(normalized);
        localCount++;
      }
    }
    return localCount;
  });
  const buffered = await readBufferedAgentTelemetry(env, id, since, until).catch(() => ({ pings: [] }));
  for (const ping of buffered.pings || []) {
    const normalized = normalizePingPoint(ping);
    if (normalized.target_id && normalized.ts >= since && normalized.ts <= until) out.push(normalized);
  }
  const unique = new Map();
  for (const ping of out) unique.set(pingKey(ping), ping);
  out.splice(0, out.length, ...[...unique.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id)));
  const count = out.length;
  return { loaded: count > 0, count, pings: out };
}

export function compactPingPointsByTarget(pings, maxPerTarget = 360) {
  const max = clamp(Number(maxPerTarget || 0), 2, 5000);
  const grouped = new Map();
  for (const ping of pings || []) {
    const point = normalizePingPoint(ping);
    if (!point.target_id || !point.ts) continue;
    const list = grouped.get(point.target_id) || [];
    list.push(point);
    grouped.set(point.target_id, list);
  }
  const out = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => a.ts - b.ts);
    out.push(...compactPingSeries(list, max));
  }
  return out.sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
}

export function summarizePingPointsByTarget(pings) {
  const grouped = new Map();
  for (const ping of pings || []) {
    const point = normalizePingPoint(ping);
    if (!point.target_id || !point.ts) continue;
    const item = grouped.get(point.target_id) || { target_id: point.target_id, total: 0, ok: 0 };
    item.total += 1;
    item.ok += Number(point.ok) === 1 ? 1 : 0;
    grouped.set(point.target_id, item);
  }
  return [...grouped.values()].sort((a, b) => a.target_id.localeCompare(b.target_id)).map(item => ({
    ...item,
    lost: item.total - item.ok,
    loss_rate: item.total ? Number((((item.total - item.ok) / item.total) * 100).toFixed(4)) : null,
  }));
}

export function pingLossPointsToRuns(pings) {
  const grouped = new Map();
  for (const ping of pings || []) {
    const point = normalizePingPoint(ping);
    if (!point.target_id || !point.ts || Number(point.ok) === 1) continue;
    const timestamps = grouped.get(point.target_id) || [];
    timestamps.push(point.ts);
    grouped.set(point.target_id, timestamps);
  }
  return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([targetId, timestamps]) => {
    timestamps.sort((a, b) => a - b);
    let uniqueLength = 0;
    for (const timestamp of timestamps) {
      if (uniqueLength === 0 || timestamp !== timestamps[uniqueLength - 1]) timestamps[uniqueLength++] = timestamp;
    }
    timestamps.length = uniqueLength;
    const t0 = timestamps[0];
    const runs = [];
    for (let index = 0; index < timestamps.length;) {
      const start = timestamps[index];
      if (index + 1 >= timestamps.length) {
        runs.push([start - t0, 0, 1]);
        break;
      }
      const step = timestamps[index + 1] - start;
      let count = 2;
      while (index + count < timestamps.length && timestamps[index + count] - timestamps[index + count - 1] === step) count += 1;
      runs.push([start - t0, step, count]);
      index += count;
    }
    return { target_id: targetId, t0, runs };
  });
}

export function pingLossRunsToPoints(seriesList) {
  const out = [];
  for (const series of seriesList || []) {
    const targetId = String(series?.target_id || '').trim();
    const t0 = Math.floor(Number(series?.t0 || 0));
    if (!targetId || !Number.isFinite(t0) || t0 <= 0 || !Array.isArray(series?.runs)) continue;
    for (const run of series.runs) {
      if (!Array.isArray(run) || run.length < 3) continue;
      const start = Math.floor(Number(run[0]));
      const step = Math.floor(Number(run[1]));
      const count = Math.floor(Number(run[2]));
      if (!Number.isFinite(start) || !Number.isFinite(step) || !Number.isFinite(count) || start < 0 || step < 0 || count < 1) continue;
      for (let index = 0; index < count; index += 1) {
        out.push({ target_id: targetId, ts: t0 + start + step * index, latency_ms: null, ok: 0 });
      }
    }
  }
  return out.sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
}

export function pingPointsToSeries(pings) {
  const grouped = new Map();
  for (const ping of pings || []) {
    const point = normalizePingPoint(ping);
    if (!point.target_id || !point.ts) continue;
    const list = grouped.get(point.target_id) || [];
    list.push(point);
    grouped.set(point.target_id, list);
  }
  return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([targetId, list]) => {
    list.sort((a, b) => a.ts - b.ts);
    const t0 = Number(list[0]?.ts || 0);
    return {
      target_id: targetId,
      t0,
      dt: list.map(point => point.ts - t0),
      latency_ms: list.map(point => point.latency_ms),
      ok: list.map(point => Number(point.ok || 0)),
    };
  });
}

export function pingPointsFromPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload.series)) return decodeStoredPingSeries(payload.series);
  return (Array.isArray(payload.pings) ? payload.pings : []).map(ping => normalizePingPoint(ping));
}

export function proxyCheckPointsToSeries(checks) {
  const grouped = new Map();
  for (const check of checks || []) {
    const normalized = normalizeAgentProxyChecks([check])[0];
    if (!normalized?.target_id || !normalized.ts) continue;
    const list = grouped.get(normalized.target_id) || [];
    list.push(normalized);
    grouped.set(normalized.target_id, list);
  }
  return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([targetId, list]) => {
    list.sort((a, b) => a.ts - b.ts);
    const first = list[0];
    const t0 = Number(first.ts);
    return {
      target_id: targetId,
      name: first.name,
      protocol: first.protocol,
      t0,
      dt: list.map(check => check.ts - t0),
      latency_ms: list.map(check => check.latency_ms),
      handshake_ms: list.map(check => check.handshake_ms),
      first_byte_ms: list.map(check => check.first_byte_ms),
      total_ms: list.map(check => check.total_ms),
      ok: list.map(check => check.ok),
      stage: list.map(check => check.stage),
      error: list.map(check => check.error),
    };
  });
}

export function proxyCheckPointsFromPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload.checks)) return normalizeAgentProxyChecks(payload.checks);
  if (!Array.isArray(payload.series)) return [];
  const out = [];
  for (const series of payload.series) {
    const targetId = String(series?.target_id || '').trim();
    const name = String(series?.name || targetId).trim();
    const protocol = String(series?.protocol || '').trim().toLowerCase();
    const t0 = Number(series?.t0 || 0);
    const dt = Array.isArray(series?.dt) ? series.dt : [];
    if (!targetId || !protocol || !Number.isFinite(t0) || t0 <= 0) continue;
    for (let index = 0; index < dt.length; index += 1) {
      const ts = t0 + Number(dt[index] || 0);
      const check = normalizeAgentProxyChecks([{
        target_id: targetId,
        name,
        protocol,
        ts,
        latency_ms: series.latency_ms?.[index],
        handshake_ms: series.handshake_ms?.[index],
        first_byte_ms: series.first_byte_ms?.[index],
        total_ms: series.total_ms?.[index],
        ok: series.ok?.[index],
        stage: series.stage?.[index],
        error: series.error?.[index],
      }])[0];
      if (check) out.push(check);
    }
  }
  return out;
}

function proxyCheckKey(check) {
  return `${String(check?.target_id || '')}:${Number(check?.ts || 0)}`;
}

function decodeStoredPingSeries(seriesList) {
  const out = [];
  for (const series of seriesList || []) {
    const targetId = String(series?.target_id || '').trim();
    const t0 = Number(series?.t0 || 0);
    const dt = Array.isArray(series?.dt) ? series.dt : [];
    for (let i = 0; i < dt.length; i++) {
      out.push(normalizePingPoint({
        target_id: targetId,
        ts: t0 + Number(dt[i] || 0),
        latency_ms: series?.latency_ms?.[i],
        ok: series?.ok?.[i],
      }));
    }
  }
  return out;
}

function compactPingSeries(list, maxPoints) {
  if (list.length <= maxPoints) return list;
  const step = Math.ceil(list.length / maxPoints);
  const out = [];
  for (let i = 0; i < list.length; i += step) out.push(averagePingChunk(list.slice(i, i + step)));
  out[0] = list[0];
  out[out.length - 1] = list[list.length - 1];
  return out;
}

function averagePingChunk(chunk) {
  const okPoints = chunk.filter(p => Number(p.ok) === 1 && Number.isFinite(Number(p.latency_ms)));
  const failed = chunk.some(p => Number(p.ok) !== 1);
  return {
    target_id: chunk[0]?.target_id || '',
    ts: Math.round(avgNumber(chunk, 'ts')),
    latency_ms: okPoints.length ? Math.round(avgNumber(okPoints, 'latency_ms')) : null,
    ok: failed ? 0 : 1,
  };
}

function mapSamples(samples) {
  return samples.map(normalizeMetricPoint);
}

function limitSeries(points, maxPoints) {
  const list = (points || []).filter(p => Number(p?.ts || 0) > 0);
  const max = clamp(Number(maxPoints || 0), 1, 60);
  if (list.length <= max) return list;
  if (max === 1) return [list[list.length - 1]];
  const out = [];
  const last = list.length - 1;
  for (let i = 0; i < max; i++) out.push(list[Math.round((i * last) / (max - 1))]);
  return out;
}

function toPoint(state, ts = nowSec(), vpsInfo = null) {
  const info = vpsInfo && typeof vpsInfo === 'object' ? vpsInfo : parseJsonSafe(state?.vps_info);
  // The latest-state row is also the final history point when a report carries
  // no samples.  Keep the complete metric schema here; the previous sparse
  // object silently dropped load5/load15, process count, temperatures and GPU
  // utilization from the newest chart bucket.
  return normalizeMetricPoint({
    ts,
    cpu: state?.cpu_percent,
    mem: state?.memory?.percent ?? 0,
    disk: state?.disk?.percent ?? 0,
    load1: state?.load?.load1 ?? 0,
    load5: state?.load?.load5 ?? 0,
    load15: state?.load?.load15 ?? 0,
    process_count: state?.process_count,
    net_rx: state?.net?.rx_bytes_sec ?? 0,
    net_tx: state?.net?.tx_bytes_sec ?? 0,
    tcp_conns: state?.net?.tcp_conns ?? 0,
    udp_conns: state?.net?.udp_conns ?? 0,
    disk_read: state?.diskio?.read_bytes_sec ?? 0,
    disk_write: state?.diskio?.write_bytes_sec ?? 0,
    cpu_temp: info.cpu_temp_c ?? state?.cpu_temp,
    gpu_temp: info.gpu_temp_c ?? state?.gpu_temp,
    gpu_util: info.gpu_util ?? state?.gpu_util,
    motherboard_temp: info.motherboard_temp_c ?? state?.motherboard_temp,
    disk_temp: info.disk_temp_c ?? state?.disk_temp,
    chipset_temp: info.chipset_temp_c ?? state?.chipset_temp,
    temperature_sensors: info.temperature_sensors || state?.temperature_sensors,
  });
}

function parseJsonSafe(v) {
  if (!v) return {};
  if (typeof v === 'object') return v;
  try {
    const parsed = JSON.parse(v);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) { return {}; }
}

function normalizeOkInt(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0 || value == null) return 0;
  const text = String(value).trim().toLowerCase();
  return ['1', 'true', 'yes', 'ok', 'up'].includes(text) ? 1 : 0;
}

async function persistAgentMetrics(env, data, options = {}) {
  const { agentId, agentLabel, agentVersion, capabilities, agentProcess, metrics, state, vpsInfo, rawSamples, pings, proxyChecks, ts } = data;
  const rawPings = mapPings(pings, ts);
  const rawProxyChecks = normalizeAgentProxyChecks(proxyChecks, ts);
  const wssFast = options.wss === true;
  const d1PreviousState = wssFast
    ? null
    : await env.DB.prepare(`SELECT s.*,
        COALESCE((SELECT no_public_ip FROM targets WHERE id = ?), 0) AS no_public_ip
        FROM agent_metrics_state s WHERE s.agent_id = ?`)
      .bind(agentId, agentId).first().catch(() => null);
  const bufferedPreviousState = options.previousState && typeof options.previousState === 'object' && !Array.isArray(options.previousState)
    ? options.previousState
    : null;
  const previousState = bufferedPreviousState || d1PreviousState;
  const statePings = mergeStatePings(previousState?.pings ?? d1PreviousState?.pings, rawPings, env);
  const stateProxyChecks = mergeStateProxyChecks(previousState?.proxy_checks ?? d1PreviousState?.proxy_checks, rawProxyChecks);
  if (!wssFast && Number(d1PreviousState?.no_public_ip || 0) === 1) {
    await recordAgentAvailability(env, agentId, previousState?.updated_at || d1PreviousState?.updated_at, ts)
      .catch(err => console.error('recordAgentAvailability failed:', String(err?.message || err)));
  }
  const previousVpsInfo = parseJsonSafe(previousState?.vps_info);
  const previousCapabilities = parseJsonSafe(previousState?.capabilities);
  const previousAgentProcess = parseJsonSafe(previousState?.agent_process);
  const effectiveVpsInfo = vpsInfo || (Object.keys(previousVpsInfo).length ? previousVpsInfo : null);
  const effectiveCapabilities = capabilities || (Object.keys(previousCapabilities).length ? previousCapabilities : null);
  const effectiveAgentProcess = agentProcess || (Object.keys(previousAgentProcess).length ? previousAgentProcess : null);
  const updatedAt = new Date().toISOString();
  const hostname = String(metrics.hostname || previousState?.hostname || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 128);
  const latestState = {
    schema: 'nie-sla-agent-metrics-v1',
    agent_id: agentId,
    agent_label: agentLabel,
    agent_version: agentVersion || previousState?.agent_version || null,
    updated_at: updatedAt,
    hostname,
    ...state,
    vps_info: effectiveVpsInfo,
    pings: statePings,
    proxy_checks: stateProxyChecks,
    capabilities: effectiveCapabilities,
    agent_process: effectiveAgentProcess,
  };
  // Production keeps high-frequency current state in the TelemetryBuffer DO
  // and now mirrors the same mode to HTTP fallback reports. Writing D1 here
  // unconditionally made every Agent upload depend on D1's write quota.
  if (!options.skipStateD1 && !bufferedAgentStateEnabled(env)) await writeAgentMetricState(env, latestState);
  if (!wssFast && env.ARCHIVE) {
    try {
      await writeAgentLatestStateR2(env, latestState);
    } catch (error) {
      console.error('latest Agent state R2 mirror failed:', String(error?.message || error));
    }
  }

  const rawPoints = mapSamples(rawSamples);
  if (!rawPoints.length) rawPoints.push(toPoint(state, ts, vpsInfo));
  const temperatureSensors = normalizeTemperatureSensors(vpsInfo?.temperature_sensors);
  if (temperatureSensors.length) rawPoints[rawPoints.length - 1].temperature_sensors = temperatureSensors;
  let storageWarning = '';
  if (env.ARCHIVE && !wssFast) {
    try {
      await writeAgentTelemetryR2History(env, agentId, rawPoints, rawPings, rawProxyChecks);
    } catch (error) {
      console.error('telemetry history buffer failed; using D1 fallback:', String(error?.message || error));
      const persistedFallback = await persistAgentTelemetryD1Fallback(env, agentId, ts, rawPoints, rawPings);
      if (!persistedFallback) throw new Error('telemetry history temporarily unavailable');
      storageWarning = 'history_d1_fallback';
    }
  }

  if (rawPings.length > 0 && parseBoolean(env.AGENT_PINGS_TO_D1 ?? !env.ARCHIVE, !env.ARCHIVE)) await writePingHistory(env, agentId, rawPings, ts);

  if (parseBoolean(env.AGENT_METRICS_TO_D1 ?? !env.ARCHIVE, !env.ARCHIVE)) {
    const allPoints = limitSeries(rawPoints, Number(env.AGENT_METRICS_POINTS_PER_REPORT || 6));
    try {
      await env.DB.prepare(`INSERT OR REPLACE INTO agent_metrics_history (agent_id, ts, data) VALUES (?, ?, ?)`)
        .bind(agentId, ts, JSON.stringify(allPoints)).run();
    } catch (_) {}
    try { await env.DB.prepare(`DELETE FROM agent_metrics_history WHERE agent_id = ? AND ts < ?`).bind(agentId, ts - retentionSeconds(env, 'AGENT_METRICS_RETENTION_HOURS', 6, 1, 72)).run(); } catch (_) {}
  }
  if (wssFast) {
    return { latest_state: latestState, mapped_points: rawPoints, mapped_pings: rawPings, mapped_proxy_checks: rawProxyChecks };
  }
  return { latest_state: latestState, storage_warning: storageWarning };
}

export async function persistAgentTelemetryD1Fallback(env, agentId, ts, rawPoints, rawPings) {
  if (!env?.DB) return false;
  try {
    const bucketSec = agentD1FallbackBucketSec(env);
    const fallbackTs = Math.floor(Number(ts || 0) / bucketSec) * bucketSec;
    const points = limitSeries(rawPoints, Math.min(60, Number(env.AGENT_METRICS_POINTS_PER_REPORT || 6) || 6));
    const fallback = {
      schema: 'nie-sla-agent-metrics-fallback-v1',
      points,
      ...(rawPings.length ? { pings: { series: pingPointsToSeries(rawPings) } } : {}),
    };
    await env.DB.prepare(`INSERT OR REPLACE INTO agent_metrics_history (agent_id, ts, data) VALUES (?, ?, ?)`)
      .bind(agentId, fallbackTs, JSON.stringify(fallback)).run();
    try {
      await env.DB.prepare(`DELETE FROM agent_metrics_history WHERE agent_id = ? AND ts < ?`)
        .bind(agentId, fallbackTs - retentionSeconds(env, 'AGENT_METRICS_RETENTION_HOURS', 6, 1, 72)).run();
    } catch (_) {}
    return true;
  } catch (error) {
    console.error('D1 telemetry fallback failed:', String(error?.message || error));
    return false;
  }
}

export function agentD1FallbackBucketSec(env = {}) {
  return clamp(Number(env.AGENT_D1_FALLBACK_BUCKET_SEC || 900), 300, 3600);
}

async function writeAgentMetricState(env, state) {
  const agentId = sanitizeAgentId(state?.agent_id);
  if (!env.DB || !agentId) return;
  const agentLabel = String(state.agent_label || agentId).trim().slice(0, 64) || agentId;
  const agentVersion = String(state.agent_version || '').trim().slice(0, 32) || null;
  const updatedAt = String(state.updated_at || new Date().toISOString());
  const hostname = String(state.hostname || '').slice(0, 128);
  const writeState = () => env.DB.prepare(`
    INSERT INTO agent_metrics_state (agent_id, agent_label, agent_version, updated_at, hostname, cpu_percent, process_count, thread_count, memory, load, disk, net, diskio, stats, uptime_sec, vps_info, pings, proxy_checks, capabilities)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      agent_label=excluded.agent_label,
      agent_version=COALESCE(excluded.agent_version, agent_version),
      updated_at=excluded.updated_at, hostname=excluded.hostname,
      cpu_percent=excluded.cpu_percent, process_count=excluded.process_count, thread_count=excluded.thread_count, memory=excluded.memory, load=excluded.load,
      disk=excluded.disk, net=excluded.net, diskio=excluded.diskio,
      stats=excluded.stats, uptime_sec=excluded.uptime_sec,
      vps_info=CASE WHEN excluded.vps_info IS NOT NULL THEN excluded.vps_info ELSE vps_info END,
      pings=excluded.pings,
      proxy_checks=excluded.proxy_checks,
      capabilities=CASE WHEN excluded.capabilities IS NOT NULL THEN excluded.capabilities ELSE capabilities END
    WHERE CAST(strftime('%s', excluded.updated_at) AS INTEGER) - CAST(strftime('%s', agent_metrics_state.updated_at) AS INTEGER) >= 900
  `).bind(
    agentId, agentLabel, agentVersion, updatedAt,
    hostname, state.cpu_percent, state.process_count, state.thread_count,
    JSON.stringify(state.memory || {}), JSON.stringify(state.load || {}), JSON.stringify(state.disk || {}),
    JSON.stringify(state.net || {}), JSON.stringify(state.diskio || {}),
    state.stats ? JSON.stringify(state.stats) : null, state.uptime_sec,
    state.vps_info ? JSON.stringify(state.vps_info) : null,
    JSON.stringify(Array.isArray(state.pings) ? state.pings : []),
    JSON.stringify(Array.isArray(state.proxy_checks) ? state.proxy_checks : []),
    state.capabilities ? JSON.stringify(state.capabilities) : null,
  ).run();
  try {
    await writeState();
  } catch (err) {
    if (!isMissingAgentCapabilitiesColumn(err) && !isMissingAgentProxyChecksColumn(err)) throw err;
    if (isMissingAgentProxyChecksColumn(err)) await ensureAgentProxyChecksColumn(env);
    if (isMissingAgentCapabilitiesColumn(err)) await ensureAgentCapabilitiesColumn(env);
    await writeState();
  }
}

export async function persistAgentMetricsStateFallback(env, state) {
  if (!env.DB || !state || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: true, skipped: true };
  }
  await writeAgentMetricState(env, state);
  return { ok: true };
}

function mergeStatePings(previousSerialized, incoming, env, maxPerTarget = 60, maxTotal = 600) {
  const byKey = new Map();
  const cutoff = nowSec() - retentionSeconds(env, 'PING_HISTORY_RETENTION_HOURS', 6, 1, 168);
  const previous = parseJsonSafe(previousSerialized);
  if (Array.isArray(previous)) {
    for (const ping of previous) {
      const point = normalizePingPoint(ping);
      if (point.target_id && point.ts >= cutoff) byKey.set(pingKey(point), point);
    }
  }
  for (const ping of incoming || []) {
    const point = normalizePingPoint(ping);
    if (point.target_id && point.ts >= cutoff) byKey.set(pingKey(point), point);
  }
  const grouped = new Map();
  for (const point of byKey.values()) {
    const list = grouped.get(point.target_id) || [];
    list.push(point);
    grouped.set(point.target_id, list);
  }
  const out = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => a.ts - b.ts);
    out.push(...list.slice(-maxPerTarget));
  }
  return out.sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id)).slice(-maxTotal);
}

function mergeStateProxyChecks(previousSerialized, incoming, maxTotal = MAX_AGENT_PROXY_CHECKS_PER_REPORT) {
  const byTarget = new Map();
  const previous = parseJsonSafe(previousSerialized);
  for (const check of normalizeAgentProxyChecks(previous)) {
    const current = byTarget.get(check.target_id);
    if (!current || check.ts >= current.ts) byTarget.set(check.target_id, check);
  }
  for (const check of incoming || []) {
    const current = byTarget.get(check.target_id);
    if (!current || check.ts >= current.ts) byTarget.set(check.target_id, check);
  }
  return [...byTarget.values()]
    .sort((a, b) => b.ts - a.ts || a.target_id.localeCompare(b.target_id))
    .slice(0, maxTotal)
    .sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
}

function isMissingAgentProxyChecksColumn(err) {
  const message = String(err?.message || err || '').toLowerCase();
  return message.includes('no such column: proxy_checks') || message.includes('has no column named proxy_checks');
}

async function writePingHistory(env, agentId, pings, fallbackTs) {
  const statements = [];
  for (const p of pings) {
    const point = normalizePingPoint(p, fallbackTs);
    const tid = point.target_id;
    const pts = Math.floor(Number(point.ts || fallbackTs) / 60) * 60;
    if (!tid || !Number.isFinite(pts)) continue;
    statements.push(env.DB.prepare(`INSERT OR REPLACE INTO ping_history (target_id, agent_id, ts, latency_ms, ok) VALUES (?, ?, ?, ?, ?)`)
      .bind(tid, agentId, pts, point.latency_ms, point.ok));
  }
  if (!statements.length) return;
  if (typeof env.DB.batch === 'function') {
    for (let i = 0; i < statements.length; i += 50) await env.DB.batch(statements.slice(i, i + 50));
  } else {
    for (const stmt of statements) await stmt.run();
  }
  try { await env.DB.prepare(`DELETE FROM ping_history WHERE agent_id = ? AND ts < ?`).bind(agentId, fallbackTs - retentionSeconds(env, 'PING_HISTORY_RETENTION_HOURS', 6, 1, 72)).run(); } catch (_) {}
}

const MAX_REPORT_PING_TARGETS = 64;
const UNKNOWN_AGENT_CACHE_TTL_MS = 30 * 1000;
const UNKNOWN_AGENT_CACHE_MAX = 512;
// Guessed public agent IDs are cheap for an attacker but expensive for us: a
// history read fans out to R2 and a Durable Object.  Remember negative answers
// briefly so repeated guesses do not each become a real backend request.
const unknownAgentCache = new WeakMap();

function mapPings(pings, fallbackTs) {
  const byKey = new Map();
  const targets = new Set();
  for (const ping of pings || []) {
    const normalized = normalizePingPoint(ping, fallbackTs);
    if (!normalized.target_id || normalized.ts <= 0) continue;
    if (!targets.has(normalized.target_id)) {
      // Bound per-report cardinality: a misbehaving agent must not be able to
      // grow D1/R2 key space (and cost) with thousands of random target ids.
      if (targets.size >= MAX_REPORT_PING_TARGETS) continue;
      targets.add(normalized.target_id);
    }
    byKey.set(pingKey(normalized), normalized);
  }
  return [...byKey.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
}
