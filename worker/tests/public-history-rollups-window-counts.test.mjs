import assert from 'node:assert/strict';
import { nowSec } from '../src/utils.js';
import { storePublicMetricRollupHour, storePublicPingRollupHour, readPublicMetricRollups, readPublicPingRollups } from '../src/public-history-rollups.js';

// Regression coverage for ROLLUP-07: a sliding window that only partially
// covers its first/last UTC hour used to add the whole hour's raw_count and
// ping stats. New rollups persist per-bucket counters and the reader only adds
// the buckets that overlap the requested window, while legacy hour-only
// objects keep their previous fallback semantics.
function memoryArchive() {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        async arrayBuffer() { return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength); },
        async json() { return JSON.parse(entry.text); },
      };
    },
    async put(key, body) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      objects.set(String(key), { bytes, text: new TextDecoder().decode(bytes) });
    },
  };
}

const hour1 = Math.floor((nowSec() - 6 * 3600) / 3600) * 3600;
const hour2 = hour1 + 3600;
const archive = memoryArchive();
const env = { ARCHIVE: archive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };
const base = {
  mem: 40, disk: 50, load1: 1, load5: 0.5, load15: 0.25, process_count: 1,
  net_rx: 1, net_tx: 1, tcp_conns: 1, udp_conns: 1, disk_read: 0, disk_write: 0,
};
for (const hour of [hour1, hour2]) {
  await storePublicMetricRollupHour(env, 'vps-a', hour,
    Array.from({ length: 120 }, (_, i) => ({ ts: hour + i, cpu: 20, ...base })));
  await storePublicPingRollupHour(env, 'vps-a', hour, [
    { target_id: 'target-a', ts: hour + 60, latency_ms: 10, ok: 1 },
    { target_id: 'target-a', ts: hour + 120, latency_ms: 10, ok: 1 },
    { target_id: 'target-a', ts: hour + 180, latency_ms: 10, ok: 0 },
    { target_id: 'target-a', ts: hour + 240, latency_ms: 10, ok: 1 },
    { target_id: 'target-a', ts: hour + 360, latency_ms: 10, ok: 1 },
    { target_id: 'target-a', ts: hour + 420, latency_ms: 10, ok: 1 },
  ]);
}

// Metric window [hour1+60, hour2+59]: bucket hour1+0 is partially before the
// lookback (since-30=hour1+30), so hour1 buckets 30/60/90 plus hour2 buckets
// 0/30 overlap; 5 buckets x 30 samples = 150 (not 120+120=240).
const metricWindow = await readPublicMetricRollups(env, 'vps-a', hour1 + 60, hour2 + 59);
assert.equal(metricWindow.points.length, 5);
assert.equal(metricWindow.raw_count, 150, 'window raw_count must follow overlapping buckets, not full hours');

// Ping window [hour1+360, hour2+500] excludes hour1's first 300s bucket;
// remaining counts: hour1[300]=2 ok2, hour2[0]=4 ok3, hour2[300]=2 ok2.
const pingWindow = await readPublicPingRollups(env, 'vps-a', hour1 + 360, hour2 + 500);
assert.equal(pingWindow.points.length, 3);
assert.equal(pingWindow.raw_count, 8);
assert.deepEqual(pingWindow.stats.find(row => row.target_id === 'target-a'), {
  target_id: 'target-a', total: 8, ok: 7, lost: 1, loss_rate: 12.5,
});

// Legacy v1 entries without per-bucket counters keep working unchanged.
const legacyHour = hour2 + 3600;
const legacyDay = new Date(legacyHour * 1000).toISOString().slice(0, 10);
const legacyKey = `agent-metrics-v1/legacy-v1/public-rollups-v1/metrics/${legacyDay}.json`;
const legacyArchive = memoryArchive();
legacyArchive.objects.set(legacyKey, { bytes: new TextEncoder().encode(JSON.stringify({
  schema: 'nie-sla-public-metrics-rollup-v1',
  agent_id: 'legacy-v1',
  day: legacyDay,
  resolution_sec: 30,
  hours: {
    [String(legacyHour)]: {
      raw_count: 321,
      resolution_sec: 30,
      points: [{ ts: legacyHour, cpu: 1, mem: 2 }],
    },
  },
})), text: JSON.stringify({
  schema: 'nie-sla-public-metrics-rollup-v1',
  agent_id: 'legacy-v1',
  day: legacyDay,
  resolution_sec: 30,
  hours: {
    [String(legacyHour)]: {
      raw_count: 321,
      resolution_sec: 30,
      points: [{ ts: legacyHour, cpu: 1, mem: 2 }],
    },
  },
}) });
const legacyRead = await readPublicMetricRollups({ ARCHIVE: legacyArchive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' }, 'legacy-v1', legacyHour, legacyHour + 3599);
assert.equal(legacyRead.raw_count, 321, 'legacy rollup hour raw_count fallback must stay intact');

console.log('public history rollup window bucket count tests passed');
