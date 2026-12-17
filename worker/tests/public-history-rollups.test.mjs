import assert from 'node:assert/strict';
import { nowSec } from '../src/utils.js';
import {
  buildMetricPublicRollup, buildPingPublicRollup, storePublicMetricRollupHour,
  storePublicPingRollupHour, readPublicMetricRollups, readPublicPingRollups,
  PUBLIC_METRIC_ROLLUP_SEC, PUBLIC_PING_ROLLUP_SEC,
} from '../src/public-history-rollups.js';
import { getAgentMetrics, backfillPublicHistoryRollups, metricPointsToColumns, pingPointsToSeries } from '../src/metrics.js';
import { getAgentPings } from '../src/admin/ping-targets.js';

function memoryArchive() {
  const objects = new Map();
  const gets = [];
  return {
    objects, gets,
    async get(key) {
      gets.push(String(key));
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        async arrayBuffer() { return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength); },
        async json() { return JSON.parse(entry.text); },
      };
    },
    async put(key, body) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      objects.set(String(key), { bytes, text: new TextDecoder().decode(bytes) });
    },
  };
}

const hourStart = Math.floor((nowSec() - 3600) / 3600) * 3600;

// 3600 one-second samples become exactly 120 fixed 30s buckets.
const metricRaw = Array.from({ length: 3600 }, (_, i) => ({
  ts: hourStart + i, cpu: 10 + (i % 2) * 10, mem: 40, disk: 50, load1: 1, load5: 0.5, load15: 0.25,
  process_count: 100 + i, net_rx: 1000, net_tx: 2000, tcp_conns: 20, udp_conns: 2,
  disk_read: 0, disk_write: 0,
  temperature_sensors: [{ id: 'cpu0', label: 'CPU', kind: 'cpu', temp_c: 50 + (i % 2) * 10 }],
}));
const metricRollup = buildMetricPublicRollup(metricRaw);
assert.equal(metricRollup.resolution_sec, PUBLIC_METRIC_ROLLUP_SEC);
assert.equal(metricRollup.raw_count, 3600);
assert.equal(metricRollup.points.length, 120);
assert.equal(metricRollup.points[0].cpu, 15);
assert.equal(metricRollup.points[0].temperature_sensors[0].temp_c, 55);
assert.ok(metricRollup.points.every(point => point.ts % PUBLIC_METRIC_ROLLUP_SEC === 0));

// 10-minute ping raw history becomes 12 five-minute buckets while exact totals survive.
const pingRaw = Array.from({ length: 10 }, (_, i) => ({
  target_id: i % 2 ? 'target-b' : 'target-a',
  ts: hourStart + 60 + i * 60,
  latency_ms: 20 + i,
  ok: i === 8 ? 0 : 1,
}));
const pingRollup = buildPingPublicRollup(pingRaw);
assert.equal(pingRollup.resolution_sec, PUBLIC_PING_ROLLUP_SEC);
assert.equal(pingRollup.raw_count, 10);
assert.equal(pingRollup.points.length, 5);
const statA = pingRollup.stats.find(row => row.target_id === 'target-a');
const statB = pingRollup.stats.find(row => row.target_id === 'target-b');
assert.deepEqual(statA, { target_id: 'target-a', total: 5, ok: 4 });
assert.deepEqual(statB, { target_id: 'target-b', total: 5, ok: 5 });
assert.equal(pingRollup.points.find(point => point.target_id === 'target-a' && point.ts === hourStart + 300).ok, 0, 'any loss marks the bucket as lossy');
assert.equal(pingRollup.points.find(point => point.target_id === 'target-b' && point.ts === hourStart + 300).ok, 1);

{
  const archive = memoryArchive();
  const env = { ARCHIVE: archive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };
  await storePublicMetricRollupHour(env, 'vps-a', hourStart, metricRaw);
  await storePublicPingRollupHour(env, 'vps-a', hourStart, pingRaw);
  assert.ok([...archive.objects.keys()].some(key => key.endsWith(`/public-rollups-v1/metrics/${new Date(hourStart * 1000).toISOString().slice(0, 10)}.json`)));
  assert.ok([...archive.objects.keys()].some(key => key.endsWith(`/public-rollups-v1/pings/${new Date(hourStart * 1000).toISOString().slice(0, 10)}.json`)));
  archive.gets.length = 0;

  const metrics = await readPublicMetricRollups(env, 'vps-a', hourStart, hourStart + 3599);
  assert.equal(metrics.points.length, 120);
  assert.equal(metrics.raw_count, 3600);
  assert.ok(archive.gets.length === 1 && /public-rollups-v1\/metrics\//.test(archive.gets[0]), 'metrics public reader only reads rollup objects');
  archive.gets.length = 0;

  const pings = await readPublicPingRollups(env, 'vps-a', hourStart, hourStart + 3599);
  assert.equal(pings.points.length, 5);
  assert.equal(pings.raw_count, 10);
  assert.deepEqual(pings.stats.find(row => row.target_id === 'target-a'), {
    target_id: 'target-a', total: 5, ok: 4, lost: 1, loss_rate: 20,
  });
  assert.ok(archive.gets.length === 1 && /public-rollups-v1\/pings\//.test(archive.gets[0]), 'ping public reader only reads rollup objects');
}

function metricDb(latest, targets = ['vps-a'], pingTargets = ['target-a', 'target-b']) {
  return {
    prepare(sql) {
      const query = {
        values: [],
        bind(...params) { this.values = params; return this; },
        async first() {
          if (/FROM targets WHERE id = \? AND enabled = 1 AND COALESCE\(no_public_ip, 0\) = 0/.test(sql)) return { ok: 1 };
          if (/SELECT enabled, no_public_ip FROM targets WHERE id = \?/.test(sql)) return { enabled: 1, no_public_ip: 0 };
          if (/SELECT \* FROM agent_metrics_state WHERE agent_id = \?/.test(sql)) return latest;
          if (/SELECT traffic_enabled/.test(sql)) return { traffic_enabled: 0, traffic_quota_gb: 0, traffic_mode: 'total', traffic_reset_day: 1, expires_at: null };
          if (/FROM targets WHERE id = \?/i.test(sql)) return { id: this.values[0], name: 'VPS A', type: 'tcp', enabled: 1, no_public_ip: 0 };
          if (/FROM ping_targets/.test(sql)) return null;
          return null;
        },
        async all() {
          if (/FROM ping_targets/.test(sql)) return { results: pingTargets.map(id => ({ id, name: id, color: '#159754' })) };
          if (/FROM targets/.test(sql)) return { results: targets.map(id => ({ id, traffic_enabled: 0, traffic_quota_gb: 0, traffic_mode: 'total', traffic_reset_day: 1, expires_at: null })) };
          return { results: [] };
        },
        async run() { return { meta: { changes: 0 } }; },
      };
      return query;
    },
  };
}

{
  const archive = memoryArchive();
  const env = {
    ARCHIVE: archive,
    AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1',
    AGENT_METRICS_STATE_TO_D1: 'true',
    DB: metricDb({
      agent_id: 'vps-a', updated_at: new Date().toISOString(), cpu_percent: 12,
      memory: JSON.stringify({ percent: 40 }), disk: JSON.stringify({ percent: 50 }),
      load: JSON.stringify({ load1: 1, load5: 0.5, load15: 0.25 }), net: JSON.stringify({ rx_bytes_sec: 1, tx_bytes_sec: 2 }),
    }),
  };
  await storePublicMetricRollupHour(env, 'vps-a', hourStart, metricRaw);
  await storePublicPingRollupHour(env, 'vps-a', hourStart, pingRaw);
  // Plant raw hourly objects that must never be read by a 24h public query.
  const day = new Date(hourStart * 1000).toISOString().slice(0, 10);
  const hh = new Date(hourStart * 1000).toISOString().slice(11, 13);
  await archive.put(`agent-metrics-v1/vps-a/${day}/${hh}/telemetry.json`, JSON.stringify({ schema: 'nie-sla-agent-telemetry-hour-v1', metrics: {}, pings: {} }));
  archive.gets.length = 0;

  const metricsResponse = await getAgentMetrics(env, new URL('https://status.example/api/agent/metrics?agent_id=vps-a&hours=24&max_points=1200'));
  const metricsBody = await metricsResponse.json();
  assert.equal(metricsResponse.status, 200);
  assert.equal(metricsBody.source, 'r2-rollups');
  assert.ok(metricsBody.history.length > 0 && metricsBody.history.length <= 1200);
  assert.equal(metricsBody.history_raw_count, 3601, '3600 rolled-up raw samples plus the live latest-state overlay');
  assert.equal(metricsBody.history_downsampled, true);
  assert.equal(archive.gets.some(key => key.endsWith('/telemetry.json') || key.endsWith('/metrics.json')), false, '24h metrics must not read raw hourly objects');
  archive.gets.length = 0;

  const pingsBody = await getAgentPings(env, new URL('https://status.example/api/agent/pings?agent_id=vps-a&hours=24&format=series'));
  assert.equal(pingsBody.ok, true);
  assert.equal(pingsBody.source, 'r2-ping-rollups');
  assert.equal(pingsBody.pings_raw, false);
  assert.equal(pingsBody.pings_downsampled, true);
  assert.equal(pingsBody.pings_raw_count, 10);
  assert.equal(pingsBody.series.find(series => series.target_id === 'target-a').dt.length, 2);
  assert.equal(pingsBody.ping_stats.find(row => row.target_id === 'target-a').lost, 1);
  assert.equal(archive.gets.some(key => key.endsWith('/telemetry.json') || key.endsWith('/pings.json')), false, '24h pings must not read raw hourly objects');
}

{
  // Legacy raw hours can be projected once by an authenticated admin job.
  const archive = memoryArchive();
  const env = { ARCHIVE: archive, DB: {}, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };
  const day = new Date(hourStart * 1000).toISOString().slice(0, 10);
  const hh = new Date(hourStart * 1000).toISOString().slice(11, 13);
  await archive.put(`agent-metrics-v1/legacy-a/${day}/${hh}/telemetry.json`, JSON.stringify({
    schema: 'nie-sla-agent-telemetry-hour-v1',
    metrics: { schema: 'nie-sla-agent-metrics-hour-v2', series: metricPointsToColumns(metricRaw.slice(0, 120)) },
    pings: { schema: 'nie-sla-agent-pings-hour-v2', series: pingPointsToSeries(pingRaw) },
  }));
  const backfill = await backfillPublicHistoryRollups(env, { agent_id: 'legacy-a', since: hourStart, until: hourStart + 3599 });
  assert.equal(backfill.ok, true);
  assert.equal(backfill.hours, 1);
  assert.equal(backfill.metric_points, 120);
  assert.equal((await readPublicMetricRollups(env, 'legacy-a', hourStart, hourStart + 3599)).points.length, 4);
  assert.equal((await readPublicPingRollups(env, 'legacy-a', hourStart, hourStart + 3599)).points.length, 5);
}

console.log('public history rollup architecture tests passed');
