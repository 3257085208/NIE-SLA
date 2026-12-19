
import { nowSec, clamp, parseBoolean, sanitizeAgentId, retentionSeconds } from '../utils.js';
import { safeJson, requireAgentForId, requireAnyAgent, ApiError } from '../auth.js';
import { writeAgentTelemetryR2History, loadAgentPingsR2History, pingLossPointsToRuns, pingPointsFromPayload, pingPointsToSeries, summarizePingPointsByTarget } from '../metrics.js';
import { rateLimitByIp } from '../ratelimit.js';
import { getPingIntervalSec, pingConfigPayload } from '../ping-config.js';
import { normalizePingTarget, normalizeProbeProtocols, pingTargetProtocol } from '../ping-target-protocol.js';
import { bufferedAgentStateEnabled, newerAgentMetricRow } from '../agent-state.js';
import { readBufferedAgentLatestState, readBufferedAgentTelemetry } from '../telemetry-buffer.js';
import { PUBLIC_HISTORY_RAW_TIER_MAX_HOURS, PUBLIC_PING_ROLLUP_SEC, readPublicPingRollups, buildPingPublicRollup } from '../public-history-rollups.js';
import { getRetentionHours } from './retention.js';
import { isPublicTargetVisible } from '../public-target-visibility.js';

function normalizeOkInt(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0 || value == null) return 0;
  const text = String(value).trim().toLowerCase();
  return ['1', 'true', 'yes', 'ok', 'up'].includes(text) ? 1 : 0;
}

function normalizeEnabled(value, fallback) {
  if (value === undefined) return Number(fallback) ? 1 : 0;
  if (value === true || value === 1 || value === '1' || (typeof value === 'string' && value.trim().toLowerCase() === 'true')) return 1;
  if (value === false || value === 0 || value === '0' || (typeof value === 'string' && value.trim().toLowerCase() === 'false')) return 0;
  throw new ApiError(400, 'enabled 必须是布尔值或 true/false');
}

// Optional exact HTTP status match for Agent-side http(s) ping targets.
// undefined means "not provided" (update keeps the stored value); anything
// invalid or empty becomes null, which keeps the legacy 2xx/3xx default.
export function normalizePingExpectedStatus(value) {
  if (value === undefined) return undefined;
  const codes = String(value ?? '')
    .split(',')
    .map(part => Number(String(part).trim()))
    .filter(code => Number.isInteger(code) && code >= 100 && code <= 599);
  return [...new Set(codes)].join(',') || null;
}

const MAX_PING_HOURS_PER_BATCH = 25;
const MAX_PING_AGE_SEC = 7 * 86400;
const MAX_PING_FUTURE_SEC = 300;
// One anonymous batch request fans out to up to 50 agents; keep the window
// bounded so a single call cannot pull a full retention span for every agent.
const PINGS_BATCH_MAX_HOURS = 24;
const PINGS_PUBLIC_DEFAULT_MAX_POINTS_PER_TARGET = 720;
const PINGS_BATCH_MAX_POINTS_PER_TARGET = 240;
const MAX_PING_TARGETS = 500;



export async function getPingTargets(env, options = {}) {
  const enabledOnly = options.enabledOnly !== false;
  const protocols = normalizeProbeProtocols(options.protocols);
  const [rows, interval] = await Promise.all([
    env.DB.prepare(`SELECT * FROM ping_targets ${enabledOnly ? 'WHERE enabled = 1 ' : ''}ORDER BY name LIMIT ?`).bind(MAX_PING_TARGETS).all(),
    getPingIntervalSec(env),
  ]);
  const targets = (rows.results || [])
    .map(row => ({ ...row, protocol: pingTargetProtocol(row.target) }))
    .filter(row => !protocols.length || protocols.includes(row.protocol));
  return { ok: true, targets, ...pingConfigPayload(interval) };
}

export async function createPingTarget(request, env) {
  const body = await safeJson(request);
  const name = String(body?.name || '').trim().slice(0, 120);
  const rawTarget = String(body?.target || '').trim();
  if (!name || !rawTarget) return { ok: false, error: '名称和目标不能为空' };
  const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM ping_targets').first().catch(() => null);
  if (Number(count?.count || 0) >= MAX_PING_TARGETS) throw new ApiError(400, `Ping 目标最多 ${MAX_PING_TARGETS} 个`);
  const { target } = normalizePingTarget(rawTarget);
  const id = sanitizeAgentId(body?.id || name);
  const color = normalizeChartColor(body?.color, '#159754');
  if (body?.color !== undefined && !/^#[0-9a-f]{6}$/i.test(String(body.color).trim())) throw new ApiError(400, '颜色必须是 #RRGGBB 格式');
  const expectedStatus = normalizePingExpectedStatus(body?.expected_status) ?? null;
  const now = nowSec();
  await env.DB.prepare(`INSERT INTO ping_targets (id, name, target, color, expected_status, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, target=excluded.target, color=excluded.color, expected_status=excluded.expected_status, updated_at=excluded.updated_at`).bind(id, name, target, color, expectedStatus, now, now).run();
  return { ok: true, id };
}

export async function updatePingTarget(id, request, env) {
  const existing = await env.DB.prepare(`SELECT * FROM ping_targets WHERE id = ?`).bind(id).first();
  if (!existing) return { ok: false, error: 'Ping target not found' };
  const body = await safeJson(request);
  const name = body?.name !== undefined ? String(body.name || '').trim().slice(0, 120) : existing.name;
  const rawTarget = body?.target !== undefined ? String(body.target || '').trim() : existing.target;
  const { target } = normalizePingTarget(rawTarget);
  const color = body?.color !== undefined ? normalizeChartColor(body.color, '') : normalizeChartColor(existing.color, '#159754');
  if (!color) throw new ApiError(400, '颜色必须是 #RRGGBB 格式');
  const enabled = normalizeEnabled(body?.enabled, existing.enabled);
  const expectedStatus = body?.expected_status !== undefined
    ? normalizePingExpectedStatus(body.expected_status)
    : (existing.expected_status ?? null);
  await env.DB.prepare(`UPDATE ping_targets SET name = ?, target = ?, color = ?, expected_status = ?, enabled = ?, updated_at = ? WHERE id = ?`).bind(name, target, color, expectedStatus, enabled, nowSec(), id).run();
  return { ok: true, id };
}

export async function deletePingTarget(id, env) {
  await env.DB.prepare(`DELETE FROM ping_targets WHERE id = ?`).bind(id).run();
  await env.DB.prepare(`DELETE FROM ping_history WHERE target_id = ?`).bind(id).run();
  return { ok: true, id };
}



export async function submitAgentPings(request, env) {
  if (!env.DB) return { ok: false, error: '缺少 D1 的 DB 绑定' };
  // Throttle before credential lookup: an unauthenticated burst must not force
  // per-request D1 reads of agent credentials and enabled-target scans.
  if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) {
    throw new ApiError(429, '请求过于频繁，请稍后重试。');
  }
  const identity = await requireAnyAgent(request, env);
  const body = await safeJson(request);
  const agentId = sanitizeAgentId(body?.agent_id || '');
  if (!agentId) return { ok: false, error: '必须提供 agent_id' };
  if (identity?.type !== 'scoped' || sanitizeAgentId(identity.agent_id) !== agentId) {
    await requireAgentForId(request, env, agentId);
  }
  const pings = Array.isArray(body?.pings) ? body.pings : [];
  if (!pings.length) return { ok: false, error: 'pings 必须是非空数组' };
  if (pings.length > 100) return { ok: false, error: 'max 100 pings per batch' };

  const now = nowSec();
  const accepted = [];
  const stmts = [];
  let dropped = 0;
  for (const p of pings) {
    const targetId = String(p?.target_id || '').trim();
    const ts = Math.floor(Number(p?.ts || Math.floor(now)));
    const latency = p?.latency_ms == null ? null : Math.round(Number(p.latency_ms));
    const ok = p?.ok === undefined ? (Number.isFinite(latency) && latency >= 0 ? 1 : 0) : normalizeOkInt(p.ok);
    if (!targetId || !Number.isFinite(ts) || ts < now - MAX_PING_AGE_SEC || ts > now + MAX_PING_FUTURE_SEC) {
      dropped += 1;
      continue;
    }
    accepted.push({ target_id: targetId, ts, latency_ms: Number.isFinite(latency) && latency >= 0 ? latency : null, ok });
  }
  // A backlog replay spanning more buckets keeps only the newest buckets.
  // Rejecting the batch would make the Agent retry the same payload forever.
  const byHourDesc = [...new Set(accepted.map((p) => Math.floor(p.ts / 3600) * 3600))].sort((a, b) => b - a);
  if (byHourDesc.length > MAX_PING_HOURS_PER_BATCH) {
    const allowed = new Set(byHourDesc.slice(0, MAX_PING_HOURS_PER_BATCH));
    for (let i = accepted.length - 1; i >= 0; i -= 1) {
      if (!allowed.has(Math.floor(accepted[i].ts / 3600) * 3600)) {
        accepted.splice(i, 1);
        dropped += 1;
      }
    }
  }
  if (accepted.length && env.ARCHIVE) await writeAgentTelemetryR2History(env, agentId, [], accepted);
  if (accepted.length && parseBoolean(env.AGENT_PINGS_TO_D1 ?? !env.ARCHIVE, !env.ARCHIVE)) {
    for (const p of accepted) {
      const bucketTs = Math.floor(Number(p.ts || now) / 60) * 60;
      stmts.push(env.DB.prepare(
        `INSERT OR REPLACE INTO ping_history (target_id, agent_id, ts, latency_ms, ok) VALUES (?, ?, ?, ?, ?)`
      ).bind(p.target_id, agentId, bucketTs, p.latency_ms, p.ok));
    }
  }
  if (stmts.length) {
    for (let i = 0; i < stmts.length; i += 50) {
      await env.DB.batch(stmts.slice(i, i + 50));
    }
    await env.DB.prepare(`DELETE FROM ping_history WHERE agent_id = ? AND ts < ?`)
      .bind(agentId, now - retentionSeconds(env, 'PING_HISTORY_RETENTION_HOURS', 6, 1, 72)).run();
  }
  return { ok: true, stored: accepted.length, storage: env.ARCHIVE ? 'r2' : 'd1', d1_rows: stmts.length, dropped };
}

export async function getAgentPings(env, url, ctx = null) {
  if (!env.DB) return { ok: true, targets: [], pings: [] };
  env = { ...env, AGENT_PINGS_PUBLIC_MAX_HOURS: String(await getRetentionHours(env)) };
  const agentId = sanitizeAgentId(url.searchParams.get('agent_id') || '');
  const { hours, maxPerTarget } = resolvePublicPingQuery(url, env);
  // Unknown, disabled and no_public_ip targets are indistinguishable and fail
  // closed before any R2/D1 history read or Durable Object instantiation.
  if (!await isPublicTargetVisible(env, agentId)) {
    return { ok: false, notFound: true, error: '未找到公开目标' };
  }
  const bufferedState = bufferedAgentStateEnabled(env);
  const responseFormat = String(url.searchParams.get('format') || '').toLowerCase();
  const includeLoss = parseBoolean(url.searchParams.get('include_loss'), false);
  const requestedUntil = nowSec();
  const since = requestedUntil - hours * 3600;
  let until = requestedUntil;
  try {
    let latest = bufferedState ? await readBufferedAgentLatestState(env, agentId).catch(() => null) : null;
    if (!latest) {
      const row = await env.DB.prepare(`SELECT updated_at FROM agent_metrics_state WHERE agent_id = ?`).bind(agentId).first();
      latest = bufferedState ? row : newerAgentMetricRow(row, null);
    }
    const latestTs = Math.floor(new Date(latest?.updated_at || 0).getTime() / 1000);
    if (latestTs > 0) until = Math.min(requestedUntil, latestTs + 600);
  } catch (_) {}
  const targets = await env.DB.prepare(`SELECT id, name, color FROM ping_targets WHERE enabled = 1`).all();
  const enabledTargetIds = new Set((targets.results || []).map(t => String(t.id)));
  let rawPoints;
  let rawCount;
  let pingStats;
  let source;
  let rollupServed = false;
  if (env.ARCHIVE && hours > PUBLIC_HISTORY_RAW_TIER_MAX_HOURS) {
    // Wide public windows never iterate raw hourly objects. They consume the
    // 5-minute day rollups plus the bounded live buffer; exact raw counts stay
    // in the rollup stats so loss summaries remain accurate.
    rollupServed = true;
    const rollup = await readPublicPingRollups(env, agentId, since, until);
    const pointsByKey = new Map();
    for (const point of rollup.points) {
      const key = `${point.target_id}:${point.ts}`;
      if (enabledTargetIds.has(String(point.target_id))) pointsByKey.set(key, point);
    }
    const statMap = new Map();
    let rollupRawCount = 0;
    for (const stat of rollup.stats) {
      if (!enabledTargetIds.has(String(stat.target_id))) continue;
      const total = Number(stat.total || 0);
      statMap.set(stat.target_id, { target_id: stat.target_id, total, ok: Number(stat.ok || 0) });
      rollupRawCount += total;
    }
    // raw_count on the day rollup covers every stored target, including
    // targets that are now disabled/hidden. The public payload must count the
    // same enabled-target samples as the raw tier, so derive it from the
    // included target stats instead.
    rawCount = rollupRawCount;
    let buffered = { pings: [] };
    try { buffered = await readBufferedAgentTelemetry(env, agentId, since, until); } catch (_) {}
    const liveRaw = (buffered.pings || []).filter(ping => {
      const ts = Number(ping?.ts || 0);
      return ping?.target_id && enabledTargetIds.has(String(ping.target_id)) && ts >= since && ts <= until;
    });
    if (liveRaw.length) {
      const live = buildPingPublicRollup(liveRaw, PUBLIC_PING_ROLLUP_SEC);
      rawCount += live.raw_count;
      for (const point of live.points) {
        if (point.ts >= since - PUBLIC_PING_ROLLUP_SEC && point.ts <= until) {
          pointsByKey.set(`${point.target_id}:${point.ts}`, point);
        }
      }
      for (const stat of live.stats) {
        const current = statMap.get(stat.target_id) || { target_id: stat.target_id, total: 0, ok: 0 };
        current.total += stat.total;
        current.ok += stat.ok;
        statMap.set(stat.target_id, current);
      }
    }
    rawPoints = [...pointsByKey.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
    pingStats = [...statMap.values()].sort((a, b) => a.target_id.localeCompare(b.target_id)).map(item => ({
      ...item,
      lost: item.total - item.ok,
      loss_rate: item.total ? Number((((item.total - item.ok) / item.total) * 100).toFixed(4)) : null,
    }));
    source = rollup.days || liveRaw.length ? 'r2-ping-rollups' : 'r2-ping-rollup-empty';
  } else {
    const byKey = new Map();
    const r2 = await loadAgentPingsR2History(env, agentId, since, until, [], ctx);
    for (const p of r2.pings || []) if (enabledTargetIds.has(String(p.target_id))) byKey.set(`${p.target_id}:${p.ts}`, p);
    try {
      const pings = await env.DB.prepare(
        `SELECT target_id, ts, latency_ms, ok FROM ping_history WHERE agent_id = ? AND ts >= ? ORDER BY ts ASC`
      ).bind(agentId, since).all();
      for (const p of pings.results || []) if (enabledTargetIds.has(String(p.target_id))) byKey.set(`${p.target_id}:${p.ts}`, {
        target_id: p.target_id,
        ts: Number(p.ts),
        latency_ms: p.latency_ms == null ? null : Number(p.latency_ms),
        ok: Number(p.ok || 0),
      });
    } catch (_) {}
    if (!byKey.size) try {
      const fallbackRows = await env.DB.prepare(
        `SELECT ts, data FROM agent_metrics_history WHERE agent_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 10000`
      ).bind(agentId, since).all();
      for (const row of fallbackRows.results || []) {
        let data;
        try { data = JSON.parse(row.data); } catch (_) { continue; }
        for (const p of pingPointsFromPayload(data?.pings)) {
          const normalized = {
            target_id: String(p.target_id || ''),
            ts: Number(p.ts || row.ts || 0),
            latency_ms: p.latency_ms == null ? null : Number(p.latency_ms),
            ok: Number(p.ok || 0),
          };
          if (normalized.target_id && normalized.ts >= since && normalized.ts <= until && enabledTargetIds.has(normalized.target_id)) {
            byKey.set(`${normalized.target_id}:${normalized.ts}`, normalized);
          }
        }
      }
    } catch (_) {}
    rawPoints = [...byKey.values()].sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
    rawCount = rawPoints.length;
    pingStats = summarizePingPointsByTarget(rawPoints);
    source = r2.loaded ? 'r2+d1-fallback' : 'd1';
  }
  const pings = boundPublicPingPoints(rawPoints, maxPerTarget, since, until);
  const pingIntervalSec = await getPingIntervalSec(env);
  const downsampled = rawCount > pings.length || rollupServed;
  const payload = {
    ok: true,
    targets: targets.results || [],
    pings: responseFormat === 'series' ? [] : pings,
    ping_stats: pingStats,
    pings_raw_count: rawCount,
    pings_downsampled: downsampled,
    pings_raw: !downsampled,
    max_points_per_target: maxPerTarget,
    ping_interval_sec: pingIntervalSec,
    source,
  };
  if (responseFormat === 'series') payload.series = pingPointsToSeries(pings);
  if (includeLoss) {
    payload.loss_series = pingLossPointsToRuns(pings);
    payload.loss_events_raw_count = pingStats.reduce((sum, item) => sum + Number(item.lost || 0), 0);
  }
  return payload;
}

export async function getAgentPingsBatch(env, url, ctx = null) {
  if (!env.DB) return { ok: true, targets: [], agents: {} };
  env = { ...env, AGENT_PINGS_PUBLIC_MAX_HOURS: String(await getRetentionHours(env)) };
  const { hours, maxPerTarget } = resolvePublicPingQuery(url, env);
  const batchHours = Math.min(hours, PINGS_BATCH_MAX_HOURS);
  const batchMaxPoints = Math.min(maxPerTarget, PINGS_BATCH_MAX_POINTS_PER_TARGET);
  env = { ...env, AGENT_PINGS_PUBLIC_MAX_POINTS_PER_TARGET: String(batchMaxPoints) };
  const responseFormat = String(url.searchParams.get('format') || '').toLowerCase();
  const includeLoss = parseBoolean(url.searchParams.get('include_loss'), false);
  const raw = String(url.searchParams.get('agent_ids') || url.searchParams.get('agentIds') || '').trim();
  let ids = raw ? raw.split(',').map(s => sanitizeAgentId(String(s || '').trim())).filter(Boolean) : [];
  if (!ids.length) {
    const single = sanitizeAgentId(url.searchParams.get('agent_id') || '');
    if (single) ids = [single];
  }
  ids = [...new Set(ids)].slice(0, 50);
  if (!ids.length) return { ok: false, error: '必须提供 agent_ids（1-50 个）或 agent_id' };
  for (const id of ids) {
    if (!await isPublicTargetVisible(env, id)) return { ok: false, notFound: true, error: '未找到公开目标' };
  }
  if (ids.length === 1) {
    const singleUrl = new URL(url.toString());
    singleUrl.searchParams.set('agent_id', ids[0]);
    singleUrl.searchParams.delete('agent_ids');
    singleUrl.searchParams.delete('agentIds');
    const single = await getAgentPings(env, singleUrl, ctx);
    return { ok: true, targets: single.targets || [], ping_interval_sec: single.ping_interval_sec, agents: { [ids[0]]: single } };
  }
  const targets = await env.DB.prepare(`SELECT id, name, color FROM ping_targets WHERE enabled = 1`).all();
  const pingIntervalSec = await getPingIntervalSec(env);
  const concurrency = 12;
  const results = {};
  let idx = 0;
  async function worker() {
    while (idx < ids.length) {
      const my = idx++;
      const agentId = ids[my];
      const u = new URL(url.toString());
      u.searchParams.set('agent_id', agentId);
      u.searchParams.set('hours', String(batchHours));
      u.searchParams.delete('agent_ids');
      u.searchParams.delete('agentIds');
      try {
        results[agentId] = await getAgentPings(env, u, ctx);
      } catch (e) {
        results[agentId] = { ok: false, error: String(e?.message || e) };
      }
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, ids.length) }, () => worker());
  await Promise.all(workers);
  if (responseFormat === 'series') {
    for (const v of Object.values(results)) if (v?.ok) { if (Array.isArray(v.series) && v.series.length) continue; if (Array.isArray(v.pings) && v.pings.length) { v.series = pingPointsToSeries(v.pings); v.pings = []; } else if (!v.series) { v.series = []; } }
  }
  return { ok: true, targets: targets.results || [], ping_interval_sec: pingIntervalSec, hours: batchHours, max_per_target: batchMaxPoints, format: responseFormat || 'pings', include_loss: includeLoss, agents: results };
}

export function resolvePublicPingQuery(url, env = {}) {
  const publicMaxHours = clamp(Number(env.AGENT_PINGS_PUBLIC_MAX_HOURS || env.AGENT_METRICS_PUBLIC_MAX_HOURS || 72), 1, 168);
  const hours = clamp(Math.floor(Number(url.searchParams.get('hours') || 24)), 1, publicMaxHours);
  const maxPerTarget = clamp(
    Number(env.AGENT_PINGS_PUBLIC_MAX_POINTS_PER_TARGET || PINGS_PUBLIC_DEFAULT_MAX_POINTS_PER_TARGET),
    60,
    2000,
  );
  // Anonymous reads are bounded per target. Raw forensic export requires an
  // authenticated admin path, not a public query parameter.
  return { hours, maxPerTarget, raw: false, publicMaxHours };
}

function boundPublicPingPoints(points, maxPerTarget, since, until) {
  const groups = new Map();
  for (const point of points || []) {
    const id = String(point?.target_id || '');
    if (!id) continue;
    const list = groups.get(id) || [];
    list.push(point);
    groups.set(id, list);
  }
  const out = [];
  const span = Math.max(1, Number(until) - Number(since));
  for (const list of groups.values()) {
    if (list.length <= maxPerTarget) { out.push(...list); continue; }
    const bucketSec = Math.max(1, Math.ceil(span / maxPerTarget));
    const buckets = new Map();
    for (const point of list) {
      const ts = Number(point.ts || 0);
      const key = Math.floor((ts - since) / bucketSec);
      const b = buckets.get(key) || { target_id: point.target_id, sumTs: 0, count: 0, okCount: 0, latencySum: 0, latencyCount: 0, first: point };
      b.sumTs += ts;
      b.count += 1;
      b.okCount += Number(point.ok) === 1 ? 1 : 0;
      if (point.latency_ms != null) { b.latencySum += Number(point.latency_ms); b.latencyCount += 1; }
      buckets.set(key, b);
    }
    for (const b of buckets.values()) {
      out.push({
        target_id: b.target_id,
        ts: Math.round(b.sumTs / b.count),
        latency_ms: b.latencyCount ? Math.round(b.latencySum / b.latencyCount) : null,
        ok: b.okCount === b.count ? 1 : 0,
      });
    }
  }
  return out.sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id));
}

function normalizeChartColor(value, fallback) {
  const color = String(value ?? '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(color) ? color : fallback;
}
