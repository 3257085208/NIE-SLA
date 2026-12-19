import assert from 'node:assert/strict';
import { nowSec } from '../src/utils.js';
import { storePublicMetricRollupHour, storePublicPingRollupHour, readPublicMetricRollups, readPublicPingRollups } from '../src/public-history-rollups.js';

// Regression coverage for ROLLUP-05: raw_count and ping stats were computed
// from the whole raw array before filtering the stored points to the target
// hour, so stray out-of-hour samples inflated counts/loss stats of the hour
// they did not belong to.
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

const hour = Math.floor((nowSec() - 7200) / 3600) * 3600;
const archive = memoryArchive();
const env = { ARCHIVE: archive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };

const metricBase = {
  mem: 40, disk: 50, load1: 1, load5: 0.5, load15: 0.25, process_count: 1,
  net_rx: 1, net_tx: 1, tcp_conns: 1, udp_conns: 1, disk_read: 0, disk_write: 0,
};
const mixedMetrics = [
  { ts: hour - 60, cpu: 99, ...metricBase },
  { ts: hour + 1, cpu: 10, ...metricBase },
  { ts: hour + 2, cpu: 30, ...metricBase },
  { ts: hour + 3600, cpu: 88, ...metricBase },
  { ts: 'invalid', cpu: 77, ...metricBase },
];
const metricResult = await storePublicMetricRollupHour(env, 'vps-a', hour, mixedMetrics);
assert.equal(metricResult.raw_count, 2, 'only samples inside the target hour may be counted');
const metricRead = await readPublicMetricRollups(env, 'vps-a', hour, hour + 3599);
assert.equal(metricRead.raw_count, 2);
assert.equal(metricRead.points.length, 1);
assert.equal(metricRead.points[0].cpu, 20, 'out-of-hour cpu=99/88 must not leak into bucket averages');
const metricKey = [...archive.objects.keys()].find(key => key.includes('/metrics/'));
assert.equal(JSON.parse(archive.objects.get(metricKey).text).hours[String(hour)].raw_count, 2);

const mixedPings = [
  { target_id: 'target-a', ts: hour - 10, latency_ms: 5, ok: 0 },
  { target_id: 'target-a', ts: hour + 60, latency_ms: 10, ok: 1 },
  { target_id: 'target-b', ts: hour + 65, latency_ms: 20, ok: 1 },
  { target_id: 'target-c', ts: hour + 3600, latency_ms: 7, ok: 0 },
  { target_id: '', ts: hour + 70, latency_ms: 7, ok: 0 },
];
const pingResult = await storePublicPingRollupHour(env, 'vps-a', hour, mixedPings);
assert.equal(pingResult.raw_count, 2);
const pingRead = await readPublicPingRollups(env, 'vps-a', hour, hour + 3599);
assert.equal(pingRead.raw_count, 2);
assert.deepEqual(pingRead.stats.map(({ target_id, total, ok, lost }) => ({ target_id, total, ok, lost })), [
  { target_id: 'target-a', total: 1, ok: 1, lost: 0 },
  { target_id: 'target-b', total: 1, ok: 1, lost: 0 },
], 'out-of-hour losses must not be attributed to this hour');
assert.equal(pingRead.points.length, 2);

// A call containing only out-of-hour samples must not create an empty rollup hour.
const emptyArchive = memoryArchive();
const emptyEnv = { ARCHIVE: emptyArchive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };
const skippedMetric = await storePublicMetricRollupHour(emptyEnv, 'vps-a', hour, [mixedMetrics[0], mixedMetrics[3]]);
assert.deepEqual(skippedMetric, { ok: true, skipped: true, reason: 'empty_metrics' });
const skippedPing = await storePublicPingRollupHour(emptyEnv, 'vps-a', hour, [mixedPings[0], mixedPings[3]]);
assert.deepEqual(skippedPing, { ok: true, skipped: true, reason: 'empty_pings' });
assert.equal(emptyArchive.objects.size, 0);

console.log('public history rollup hour boundary tests passed');
