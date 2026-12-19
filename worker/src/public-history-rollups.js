import { sanitizeAgentId, clamp } from './utils.js';
import { readR2JsonStrict, updateR2JsonWithCas } from './storage.js';

// Public history is served from bounded, pre-aggregated day objects. Raw hourly
// objects remain an internal/administrative source and are only consulted for
// the narrow live tier (a couple of hours) so a public request's work never
// scales with multi-day raw sample density.
export const PUBLIC_HISTORY_RAW_TIER_MAX_HOURS = 2;
export const PUBLIC_METRIC_ROLLUP_SEC = 30;
export const PUBLIC_PING_ROLLUP_SEC = 300;
export const PUBLIC_METRIC_ROLLUP_SCHEMA = 'nie-sla-public-metrics-rollup-v1';
export const PUBLIC_PING_ROLLUP_SCHEMA = 'nie-sla-public-pings-rollup-v1';

const HOUR_SEC = 3600;
const DAY_SEC = 86400;
const MAX_ROLLUP_DAYS = 15;
const METRIC_NUMERIC_KEYS = [
  'cpu', 'mem', 'disk', 'load1', 'load5', 'load15', 'process_count',
  'net_rx', 'net_tx', 'tcp_conns', 'udp_conns', 'disk_read', 'disk_write',
  'cpu_temp', 'gpu_temp', 'gpu_util', 'motherboard_temp', 'disk_temp', 'chipset_temp',
];
const OPTIONAL_TEMP_KEYS = new Set(['cpu_temp', 'gpu_temp', 'gpu_util', 'motherboard_temp', 'disk_temp', 'chipset_temp']);

function prefixBase(env) {
  return String(env?.AGENT_METRICS_R2_PREFIX || 'agent-metrics-v1').replace(/^\/+|\/+$/g, '');
}

function dayString(ts) {
  return new Date(Math.floor(Number(ts) / DAY_SEC) * DAY_SEC * 1000).toISOString().slice(0, 10);
}

function dayStartSec(day) {
  const ts = Math.floor(Date.parse(`${day}T00:00:00.000Z`) / 1000);
  return Number.isFinite(ts) ? ts : 0;
}

function rollupKey(env, kind, agentId, day) {
  return `${prefixBase(env)}/${agentId}/public-rollups-v1/${kind}/${day}.json`;
}

export function publicRollupDayFromKey(key) {
  const match = String(key || '').match(/\/public-rollups-v1\/(?:metrics|pings)\/(\d{4}-\d{2}-\d{2})\.json$/);
  return match ? match[1] : '';
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeSensorList(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 128).flatMap(sensor => {
    const id = String(sensor?.id || '').trim().slice(0, 64);
    const label = String(sensor?.label || '').trim().slice(0, 128);
    const raw = finiteNumber(sensor?.temp_c);
    if (!id || !label || raw == null) return [];
    const kind = String(sensor?.kind || '');
    return [{
      id, label,
      kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
      temp_c: raw,
    }];
  });
}

// Aggregate one raw hour into the fixed low-resolution public projection.
// Input points are normalized by the caller; this function never mutates them.
export function buildMetricPublicRollup(points, resolutionSec = PUBLIC_METRIC_ROLLUP_SEC) {
  const resolution = Math.max(1, Math.floor(Number(resolutionSec) || PUBLIC_METRIC_ROLLUP_SEC));
  const buckets = new Map();
  const bucketCounts = {};
  let rawCount = 0;
  for (const point of Array.isArray(points) ? points : []) {
    const ts = Number(point?.ts || 0);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    rawCount += 1;
    const bucketStart = Math.floor(ts / resolution) * resolution;
    let bucket = buckets.get(bucketStart);
    if (!bucket) {
      bucket = { ts: bucketStart, count: 0, sums: {}, counts: {}, sensorSums: new Map() };
      buckets.set(bucketStart, bucket);
    }
    bucket.count += 1;
    for (const key of METRIC_NUMERIC_KEYS) {
      const value = finiteNumber(point?.[key]);
      if (value == null) continue;
      bucket.sums[key] = (bucket.sums[key] || 0) + value;
      bucket.counts[key] = (bucket.counts[key] || 0) + 1;
    }
    for (const sensor of normalizeSensorList(point?.temperature_sensors)) {
      let entry = bucket.sensorSums.get(sensor.id);
      if (!entry) {
        entry = { id: sensor.id, label: sensor.label, kind: sensor.kind, sum: 0, count: 0 };
        bucket.sensorSums.set(sensor.id, entry);
      }
      entry.sum += sensor.temp_c;
      entry.count += 1;
    }
  }
  const out = [];
  for (const bucket of [...buckets.values()].sort((a, b) => a.ts - b.ts)) {
    const point = { ts: bucket.ts };
    bucketCounts[String(bucket.ts)] = bucket.count;
    for (const key of METRIC_NUMERIC_KEYS) {
      if (bucket.sums[key] === undefined) {
        if (!OPTIONAL_TEMP_KEYS.has(key)) point[key] = 0;
        continue;
      }
      // Optional temperatures are only present on some samples; divide by the
      // number of samples that actually carried the field instead of the whole
      // bucket, otherwise missing sensor readings dilute the average to zero.
      point[key] = round2(bucket.sums[key] / bucket.counts[key]);
    }
    const sensors = [...bucket.sensorSums.values()].map(sensor => ({
      id: sensor.id,
      label: sensor.label,
      kind: sensor.kind,
      temp_c: round2(sensor.sum / sensor.count),
    }));
    if (sensors.length) point.temperature_sensors = sensors;
    out.push(point);
  }
  return { points: out, raw_count: rawCount, bucket_counts: bucketCounts, resolution_sec: resolution };
}

// Aggregate ping samples for one raw hour. Every target keeps exact raw
// total/ok counters for loss statistics while the chart only receives buckets.
export function buildPingPublicRollup(pings, resolutionSec = PUBLIC_PING_ROLLUP_SEC) {
  const resolution = Math.max(1, Math.floor(Number(resolutionSec) || PUBLIC_PING_ROLLUP_SEC));
  const buckets = new Map();
  const bucketStats = {};
  const stats = new Map();
  let rawCount = 0;
  for (const ping of Array.isArray(pings) ? pings : []) {
    const targetId = String(ping?.target_id || '').trim().slice(0, 128);
    const ts = Number(ping?.ts || 0);
    if (!targetId || !Number.isFinite(ts) || ts <= 0) continue;
    rawCount += 1;
    const stat = stats.get(targetId) || { total: 0, ok: 0 };
    stat.total += 1;
    if (Number(ping.ok) === 1) stat.ok += 1;
    stats.set(targetId, stat);
    const bucketStart = Math.floor(ts / resolution) * resolution;
    const key = `${targetId}|${bucketStart}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        target_id: targetId, ts: bucketStart, count: 0, ok_count: 0,
        latency_sum: 0, latency_count: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (Number(ping.ok) === 1) bucket.ok_count += 1;
    const latency = finiteNumber(ping?.latency_ms);
    if (latency != null && latency >= 0) {
      bucket.latency_sum += latency;
      bucket.latency_count += 1;
    }
  }
  const points = [...buckets.values()]
    .sort((a, b) => a.ts - b.ts || a.target_id.localeCompare(b.target_id))
    .map(bucket => {
      bucketStats[`${bucket.target_id}|${bucket.ts}`] = [bucket.count, bucket.ok_count];
      return {
        target_id: bucket.target_id,
        ts: bucket.ts,
        latency_ms: bucket.latency_count ? Math.round(bucket.latency_sum / bucket.latency_count) : null,
        ok: bucket.ok_count === bucket.count ? 1 : 0,
      };
    });
  return {
    points,
    raw_count: rawCount,
    bucket_stats: bucketStats,
    stats: [...stats.entries()].map(([target_id, stat]) => ({ target_id, ...stat }))
      .sort((a, b) => a.target_id.localeCompare(b.target_id)),
    resolution_sec: resolution,
  };
}

async function readRollupHourObject(env, key, schema, agentId) {
  let value;
  try {
    value = await readR2JsonStrict(env, key);
  } catch (error) {
    throw new Error(`public rollup read failed (${key}): ${String(error?.message || error)}`);
  }
  return validateRollupHourObject(value, key, schema, agentId);
}

function validateRollupHourObject(value, key, schema, agentId) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.schema !== schema || String(value.agent_id || '') !== agentId
    || !value.hours || typeof value.hours !== 'object' || Array.isArray(value.hours)) {
    throw new Error(`public rollup object is invalid (${key})`);
  }
  return value;
}

async function mergeRollupHour(env, kind, schema, agentId, hourStart, entry) {
  if (!env?.ARCHIVE) return { ok: true, skipped: true, reason: 'missing_r2' };
  const hour = Math.floor(Number(hourStart) / HOUR_SEC) * HOUR_SEC;
  if (!Number.isFinite(hour) || hour < 0) throw new Error('public rollup hour is invalid');
  const day = dayString(hour);
  const key = rollupKey(env, kind, agentId, day);
  // Different hours of one agent/day share this object, and hourly rollups are
  // written by the telemetry DO, the direct R2 fallback and admin backfill
  // concurrently. Re-read and retry on an ETag conflict so a stale snapshot
  // can never erase an hour that another writer committed after our read.
  await updateR2JsonWithCas(env, key, (current) => {
    const existing = validateRollupHourObject(current, key, schema, agentId);
    const hours = { ...(existing?.hours || {}), [String(hour)]: entry };
    // Drop impossible far-future hours from corrupted input and keep each day
    // bounded to its 24 canonical slots.
    for (const slot of Object.keys(hours)) {
      if (!/^\d{10}$/.test(slot) || dayString(Number(slot)) !== day) delete hours[slot];
    }
    return {
      value: {
        schema,
        agent_id: agentId,
        day,
        resolution_sec: entry.resolution_sec,
        updated_at: new Date().toISOString(),
        hours,
      },
    };
  }, { metadata: { schema, agent_id: agentId, day } });
  return { ok: true, key, day };
}

export async function storePublicMetricRollupHour(env, agentIdValue, hourStart, rawPoints) {
  const agentId = sanitizeAgentId(agentIdValue);
  if (!agentId || !env?.ARCHIVE) return { ok: true, skipped: true };
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return { ok: true, skipped: true, reason: 'empty_metrics' };
  const hour = Math.floor(Number(hourStart) / HOUR_SEC) * HOUR_SEC;
  if (!Number.isFinite(hour) || hour < 0) throw new Error('public rollup hour is invalid');
  // Filter before aggregation so raw_count and bucket averages only describe
  // the target hour. Points outside the hour used to inflate raw_count (and
  // ping stats) even though their buckets were dropped afterwards.
  const hourPoints = rawPoints.filter(point => {
    const ts = Number(point?.ts || 0);
    return Number.isFinite(ts) && ts >= hour && ts < hour + HOUR_SEC;
  });
  if (!hourPoints.length) return { ok: true, skipped: true, reason: 'empty_metrics' };
  const rollup = buildMetricPublicRollup(hourPoints);
  await mergeRollupHour(env, 'metrics', PUBLIC_METRIC_ROLLUP_SCHEMA, agentId, hour, {
    raw_count: rollup.raw_count,
    bucket_counts: rollup.bucket_counts,
    resolution_sec: rollup.resolution_sec,
    points: rollup.points,
  });
  return { ok: true, key: rollupKey(env, 'metrics', agentId, dayString(hour)), raw_count: rollup.raw_count };
}

export async function storePublicPingRollupHour(env, agentIdValue, hourStart, rawPings) {
  const agentId = sanitizeAgentId(agentIdValue);
  if (!agentId || !env?.ARCHIVE) return { ok: true, skipped: true };
  if (!Array.isArray(rawPings) || rawPings.length === 0) return { ok: true, skipped: true, reason: 'empty_pings' };
  const hour = Math.floor(Number(hourStart) / HOUR_SEC) * HOUR_SEC;
  if (!Number.isFinite(hour) || hour < 0) throw new Error('public rollup hour is invalid');
  const hourPings = rawPings.filter(ping => {
    const targetId = String(ping?.target_id || '').trim().slice(0, 128);
    const ts = Number(ping?.ts || 0);
    return Boolean(targetId) && Number.isFinite(ts) && ts >= hour && ts < hour + HOUR_SEC;
  });
  if (!hourPings.length) return { ok: true, skipped: true, reason: 'empty_pings' };
  const rollup = buildPingPublicRollup(hourPings);
  await mergeRollupHour(env, 'pings', PUBLIC_PING_ROLLUP_SCHEMA, agentId, hour, {
    raw_count: rollup.raw_count,
    bucket_stats: rollup.bucket_stats,
    resolution_sec: rollup.resolution_sec,
    points: rollup.points,
    stats: rollup.stats,
  });
  return { ok: true, key: rollupKey(env, 'pings', agentId, dayString(hour)), raw_count: rollup.raw_count };
}

function boundedDays(since, until) {
  const start = Math.floor(Number(since) / DAY_SEC) * DAY_SEC;
  const end = Math.floor(Number(until) / DAY_SEC) * DAY_SEC;
  const days = [];
  for (let ts = start; ts <= end && days.length < MAX_ROLLUP_DAYS; ts += DAY_SEC) days.push(dayString(ts));
  return days;
}

function hourOverlapsWindow(hour, since, until) {
  const start = Number(hour);
  return Number.isFinite(start) && start + HOUR_SEC > since && start <= until;
}

// Return only bounded rollup points/counters covering the requested window.
// Missing days simply produce no data (legacy raw history is never scanned by
// an anonymous request); corrupt objects fail closed for that day with a
// warning rather than falling back to raw objects.
export async function readPublicMetricRollups(env, agentIdValue, since, until) {
  const agentId = sanitizeAgentId(agentIdValue);
  const result = { points: [], raw_count: 0, days: 0, warnings: [] };
  if (!agentId || !env?.ARCHIVE) return result;
  for (const day of boundedDays(since, until)) {
    const key = rollupKey(env, 'metrics', agentId, day);
    let object;
    try {
      object = await readRollupHourObject(env, key, PUBLIC_METRIC_ROLLUP_SCHEMA, agentId);
    } catch (error) {
      result.warnings.push(`metrics rollup ${day} unavailable`);
      continue;
    }
    if (!object) continue;
    result.days += 1;
    for (const [hourKey, entry] of Object.entries(object.hours)) {
      if (!hourOverlapsWindow(hourKey, since, until)) continue;
      if (!entry || !Array.isArray(entry.points)) continue;
      const included = [];
      for (const point of entry.points) {
        const ts = Number(point?.ts || 0);
        if (ts >= since - PUBLIC_METRIC_ROLLUP_SEC && ts <= until) {
          result.points.push(point);
          included.push(point);
        }
      }
      const bucketCounts = entry.bucket_counts && typeof entry.bucket_counts === 'object' && !Array.isArray(entry.bucket_counts)
        ? entry.bucket_counts : null;
      const bucketTotal = bucketCounts
        ? included.reduce((sum, point) => sum + Math.max(0, Number(bucketCounts[String(Number(point?.ts || 0))] ?? NaN)), 0)
        : NaN;
      if (bucketCounts && included.every(point => Number.isFinite(Number(bucketCounts[String(Number(point?.ts || 0))]))) && Number.isFinite(bucketTotal)) {
        // New rollups store per-bucket sample counts so the boundary buckets
        // of a sliding window are not charged the whole first/last hour.
        result.raw_count += bucketTotal;
      } else {
        // Legacy v1 entries only carry an hour-wide raw_count.
        result.raw_count += Math.max(0, Number(entry.raw_count || 0));
      }
    }
  }
  result.points.sort((a, b) => Number(a.ts) - Number(b.ts));
  return result;
}

export async function readPublicPingRollups(env, agentIdValue, since, until) {
  const agentId = sanitizeAgentId(agentIdValue);
  const result = { points: [], stats: new Map(), raw_count: 0, days: 0, warnings: [] };
  if (!agentId || !env?.ARCHIVE) return result;
  for (const day of boundedDays(since, until)) {
    const key = rollupKey(env, 'pings', agentId, day);
    let object;
    try {
      object = await readRollupHourObject(env, key, PUBLIC_PING_ROLLUP_SCHEMA, agentId);
    } catch (error) {
      result.warnings.push(`pings rollup ${day} unavailable`);
      continue;
    }
    if (!object) continue;
    result.days += 1;
    for (const [hourKey, entry] of Object.entries(object.hours)) {
      if (!hourOverlapsWindow(hourKey, since, until)) continue;
      if (!entry || !Array.isArray(entry.points) || !Array.isArray(entry.stats)) continue;
      const included = [];
      for (const point of entry.points) {
        const ts = Number(point?.ts || 0);
        if (ts >= since - PUBLIC_PING_ROLLUP_SEC && ts <= until) {
          result.points.push(point);
          included.push(point);
        }
      }
      const bucketStats = entry.bucket_stats && typeof entry.bucket_stats === 'object' && !Array.isArray(entry.bucket_stats)
        ? entry.bucket_stats : null;
      const resolvedBuckets = bucketStats ? included.map((point) => {
        const targetId = String(point?.target_id || '').trim();
        const raw = targetId ? bucketStats[`${targetId}|${Number(point?.ts || 0)}`] : null;
        if (!targetId || !Array.isArray(raw) || raw.length < 2) return null;
        const count = Number(raw[0]);
        const ok = Number(raw[1]);
        if (!Number.isFinite(count) || count < 0 || !Number.isFinite(ok)) return null;
        return { targetId, count, ok: clamp(ok, 0, count) };
      }) : null;
      if (resolvedBuckets && resolvedBuckets.every(Boolean)) {
        // New rollups store per-bucket counts/ok counts so sliding-window
        // loss stats only cover the buckets that overlap the window.
        for (const bucket of resolvedBuckets) {
          const current = result.stats.get(bucket.targetId) || { target_id: bucket.targetId, total: 0, ok: 0 };
          current.total += bucket.count;
          current.ok += bucket.ok;
          result.stats.set(bucket.targetId, current);
          result.raw_count += bucket.count;
        }
      } else {
        // Legacy v1 entries only carry hour-wide stats/raw_count.
        result.raw_count += Math.max(0, Number(entry.raw_count || 0));
        for (const stat of entry.stats) {
          const targetId = String(stat?.target_id || '').trim();
          if (!targetId) continue;
          const current = result.stats.get(targetId) || { target_id: targetId, total: 0, ok: 0 };
          current.total += Math.max(0, Number(stat.total || 0));
          current.ok += clamp(Number(stat.ok || 0), 0, current.total);
          result.stats.set(targetId, current);
        }
      }
    }
  }
  result.points.sort((a, b) => Number(a.ts) - Number(b.ts) || String(a.target_id).localeCompare(String(b.target_id)));
  result.stats = [...result.stats.values()]
    .sort((a, b) => a.target_id.localeCompare(b.target_id))
    .map(item => ({
      ...item,
      lost: item.total - item.ok,
      loss_rate: item.total ? Number((((item.total - item.ok) / item.total) * 100).toFixed(4)) : null,
    }));
  return result;
}
