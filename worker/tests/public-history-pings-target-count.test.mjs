import assert from 'node:assert/strict';
import { nowSec } from '../src/utils.js';
import { storePublicPingRollupHour } from '../src/public-history-rollups.js';
import { getAgentPings } from '../src/admin/ping-targets.js';

// Regression coverage for ROLLUP-06: the wide-window rollup path copied the
// day rollup's raw_count (all stored targets) into pings_raw_count while the
// point/stats arrays were filtered to currently enabled ping targets. A
// disabled target's samples inflated the public raw sample counter.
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

const archive = memoryArchive();
const env = {
  ARCHIVE: archive,
  AGENT_METRICS_R2_PREFIX: 'agent-metrics-v1',
  AGENT_METRICS_STATE_TO_D1: 'true',
  DB: {
    prepare(sql) {
      const query = {
        values: [],
        bind(...params) { this.values = params; return this; },
        async first() {
          if (/FROM targets WHERE id = \? AND enabled = 1 AND COALESCE\(no_public_ip, 0\) = 0/.test(sql)) return { ok: 1 };
          if (/SELECT enabled, no_public_ip FROM targets WHERE id = \?/.test(sql)) return { enabled: 1, no_public_ip: 0 };
          if (/SELECT updated_at FROM agent_metrics_state WHERE agent_id = \?/.test(sql)) return { updated_at: new Date().toISOString() };
          if (/SELECT \* FROM agent_metrics_state WHERE agent_id = \?/.test(sql)) return null;
          if (/FROM ping_targets/.test(sql)) return null;
          return null;
        },
        async all() {
          if (/FROM ping_targets/.test(sql)) return { results: [{ id: 'target-a', name: 'Target A', color: '#159754' }] };
          return { results: [] };
        },
        async run() { return { meta: { changes: 0 } }; },
      };
      return query;
    },
  },
};

const hour = Math.floor((nowSec() - 3 * 3600) / 3600) * 3600;
await storePublicPingRollupHour(env, 'vps-a', hour, [
  { target_id: 'target-a', ts: hour + 60, latency_ms: 10, ok: 1 },
  { target_id: 'target-a', ts: hour + 120, latency_ms: 12, ok: 1 },
  { target_id: 'target-b', ts: hour + 60, latency_ms: 30, ok: 0 },
  { target_id: 'target-b', ts: hour + 120, latency_ms: 31, ok: 1 },
  { target_id: 'target-b', ts: hour + 180, latency_ms: 32, ok: 1 },
]);

const body = await getAgentPings(env, new URL('https://status.example/api/agent/pings?agent_id=vps-a&hours=24&format=series'));
assert.equal(body.ok, true);
assert.equal(body.source, 'r2-ping-rollups');
assert.equal(body.pings_raw_count, 2, 'pings_raw_count must count only samples from enabled ping targets');
assert.deepEqual(body.ping_stats.map(({ target_id, total, ok, lost }) => ({ target_id, total, ok, lost })), [
  { target_id: 'target-a', total: 2, ok: 2, lost: 0 },
]);
assert.deepEqual(body.series.map(series => series.target_id), ['target-a']);

console.log('public ping rollup target count tests passed');
