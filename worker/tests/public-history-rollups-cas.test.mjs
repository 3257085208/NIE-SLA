import assert from 'node:assert/strict';
import { nowSec } from '../src/utils.js';
import { storePublicMetricRollupHour, storePublicPingRollupHour, readPublicMetricRollups, readPublicPingRollups } from '../src/public-history-rollups.js';

// Regression coverage for ROLLUP-01: two hourly rollups for the same agent/day
// used to read the same (empty) day object and issue unconditional PUTs, so the
// later PUT silently erased the hour committed by the other writer. The mock
// enforces the R2 conditional-write contract (null on failed condition, ETag
// changes on every successful PUT) and forces both first reads to race.
function conditionalArchive() {
  const objects = new Map();
  const calls = { get: 0, put: 0, conflicts: 0 };
  let version = 0;
  let gateReads = 0;
  let releaseGate = null;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const archive = {
    objects,
    calls,
    armReadRace(count = 2) { gateReads = count; },
    async get(key) {
      calls.get += 1;
      const entry = objects.get(key);
      const snapshot = entry ? { bytes: entry.bytes, etag: entry.etag } : null;
      if (gateReads > 0) {
        gateReads -= 1;
        if (gateReads === 0) releaseGate();
        await gate;
      }
      if (!snapshot) return null;
      return {
        size: snapshot.bytes.byteLength,
        etag: snapshot.etag,
        async arrayBuffer() {
          return snapshot.bytes.buffer.slice(snapshot.bytes.byteOffset, snapshot.bytes.byteOffset + snapshot.bytes.byteLength);
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(snapshot.bytes));
        },
      };
    },
    async put(key, body, options = {}) {
      calls.put += 1;
      const current = objects.get(key);
      const onlyIf = options?.onlyIf;
      if (onlyIf && typeof onlyIf === 'object') {
        if (onlyIf.etagMatches != null && (!current || current.etag !== onlyIf.etagMatches)) {
          calls.conflicts += 1;
          return null;
        }
        if (onlyIf.etagDoesNotMatch === '*' && current) {
          calls.conflicts += 1;
          return null;
        }
      }
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      const etag = `etag-${++version}`;
      objects.set(key, { bytes, etag });
      return { size: bytes.byteLength, etag };
    },
    async head(key) {
      const entry = objects.get(key);
      return entry ? { size: entry.bytes.byteLength, etag: entry.etag } : null;
    },
  };
  return archive;
}

const HOUR = 3600;
const dayStart = Math.floor((nowSec() - 3 * HOUR) / (24 * HOUR)) * 24 * HOUR;
const hour1 = dayStart + 10 * HOUR;
const hour2 = dayStart + 11 * HOUR;
const metricPoints = (hour) => Array.from({ length: 60 }, (_, i) => ({
  ts: hour + i, cpu: 10 + i, mem: 40, disk: 50, load1: 1, load5: 0.5, load15: 0.25,
  process_count: 1, net_rx: 1, net_tx: 1, tcp_conns: 1, udp_conns: 1, disk_read: 0, disk_write: 0,
}));
const pingPoints = (hour) => [
  { target_id: 'target-a', ts: hour + 60, latency_ms: 10, ok: 1 },
  { target_id: 'target-a', ts: hour + 120, latency_ms: 12, ok: 1 },
];

{
  const archive = conditionalArchive();
  const env = { ARCHIVE: archive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };
  archive.armReadRace(2);
  await Promise.all([
    storePublicMetricRollupHour(env, 'vps-a', hour1, metricPoints(hour1)),
    storePublicMetricRollupHour(env, 'vps-a', hour2, metricPoints(hour2)),
  ]);
  assert.ok(archive.calls.conflicts >= 1, 'the racing writer must lose the ETag condition and retry');
  const read = await readPublicMetricRollups(env, 'vps-a', hour1, hour2 + HOUR - 1);
  assert.equal(read.points.length, 4, 'both concurrently written hours (2 fixed 30s buckets each) must survive in the same day object');
  assert.equal(read.raw_count, 120);
  assert.deepEqual([...new Set(read.points.map(point => Math.floor(point.ts / HOUR)))].sort(), [hour1 / HOUR, hour2 / HOUR]);
}

{
  // Ping rollups share the same day-merge path; verify the conditional merge
  // also merges hours instead of replacing the whole `hours` map.
  const archive = conditionalArchive();
  const env = { ARCHIVE: archive, AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1' };
  archive.armReadRace(2);
  await Promise.all([
    storePublicPingRollupHour(env, 'vps-a', hour1, pingPoints(hour1)),
    storePublicPingRollupHour(env, 'vps-a', hour2, pingPoints(hour2)),
  ]);
  assert.ok(archive.calls.conflicts >= 1);
  const read = await readPublicPingRollups(env, 'vps-a', hour1, hour2 + HOUR - 1);
  assert.equal(read.points.length, 2, 'both ping hours must survive');
  assert.equal(read.raw_count, 4);
  assert.deepEqual(read.stats.find(row => row.target_id === 'target-a'), {
    target_id: 'target-a', total: 4, ok: 4, lost: 0, loss_rate: 0,
  });
}

console.log('public history rollup CAS tests passed');
