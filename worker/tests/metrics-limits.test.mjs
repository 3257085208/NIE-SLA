import assert from 'node:assert/strict';
import { getAgentMetrics } from '../src/metrics.js';

// Unknown agent IDs must be rejected before R2/DO reads even when the caller
// asks for latest-only data.  A short negative cache keeps repeated guesses
// from issuing a fresh D1 lookup each time.
{
  let targetLookups = 0;
  let doCalls = 0;
  const env = {
    AGENT_METRICS_STATE_TO_D1: 'false',
    INTERNAL_CRON_SECRET: 'metrics-limits-secret',
    TELEMETRY_BUFFER: {
      idFromName() { return 'telemetry'; },
      get() { doCalls += 1; throw new Error('unknown agents must not instantiate the reader'); },
    },
    DB: {
      prepare(sql) {
        if (/FROM targets WHERE id/i.test(sql)) targetLookups += 1;
        const query = {
          bind() { return query; },
          async first() { return null; },
          async all() { return { results: [] }; },
          async run() { return { meta: { changes: 0 } }; },
        };
        return query;
      },
    },
  };
  const url = new URL('https://status.example/api/agent/metrics?agent_id=guessed-agent&history=0&hours=1');
  const first = await getAgentMetrics(env, url);
  const firstBody = await first.json();
  assert.equal(first.status, 404, 'unknown agents must be indistinguishable from hidden/disabled targets');
  assert.equal(firstBody.ok, false);
  assert.equal(doCalls, 0, 'latest-only unknown requests must not touch the Durable Object');
  const afterFirst = targetLookups;
  const second = await getAgentMetrics(env, url);
  assert.equal(second.status, 404);
  assert.equal(second.headers.get('cache-control').includes('no-store'), true);
  assert.equal(targetLookups, afterFirst, 'the short negative cache must absorb repeated guesses');
  assert.equal(doCalls, 0);
}

// The newest history point is built from the latest state.  It must retain the
// full metric schema instead of only the handful of fields toPoint used before.
{
  const updatedAt = new Date().toISOString();
  const state = {
    agent_id: 'vps-fields',
    agent_label: 'Fields VPS',
    agent_version: '1.2.3',
    updated_at: updatedAt,
    cpu_percent: 12,
    process_count: 42,
    thread_count: 84,
    memory: JSON.stringify({ total_mb: 4096, used_mb: 2048, percent: 50 }),
    load: JSON.stringify({ load1: 1.1, load5: 2.2, load15: 3.3 }),
    disk: JSON.stringify({ total_gb: 100, used_gb: 50, avail_gb: 50, percent: 50 }),
    net: JSON.stringify({ rx_bytes_sec: 10, tx_bytes_sec: 20, tcp_conns: 3, udp_conns: 4 }),
    diskio: JSON.stringify({ read_bytes_sec: 30, write_bytes_sec: 40 }),
    vps_info: JSON.stringify({
      cpu_temp_c: 55,
      gpu_temp_c: 60,
      gpu_util: 70,
      motherboard_temp_c: 41,
      disk_temp_c: 42,
      chipset_temp_c: 43,
      temperature_sensors: [{ id: 't1', label: 'CPU', kind: 'cpu', temp_c: 56 }],
    }),
  };
  const env = {
    AGENT_METRICS_STATE_TO_D1: 'true',
    DB: {
      prepare(sql) {
        const query = {
          bind() { return query; },
          async first() {
            if (/SELECT 1 AS ok FROM targets/i.test(sql)) return { ok: 1 };
            if (/SELECT \* FROM agent_metrics_state WHERE agent_id/i.test(sql)) return state;
            return null;
          },
          async all() { return { results: [] }; },
          async run() { return { meta: { changes: 0 } }; },
        };
        return query;
      },
    },
  };
  const response = await getAgentMetrics(env, new URL('https://status.example/api/agent/metrics?agent_id=vps-fields&hours=1'));
  const body = await response.json();
  assert.equal(body.history.length, 1);
  const point = body.history[0];
  assert.equal(point.load5, 2.2);
  assert.equal(point.load15, 3.3);
  assert.equal(point.process_count, 42);
  assert.equal(point.cpu_temp, 55);
  assert.equal(point.gpu_temp, 60);
  assert.equal(point.gpu_util, 70);
  assert.equal(point.motherboard_temp, 41);
  assert.equal(point.disk_temp, 42);
  assert.equal(point.chipset_temp, 43);
  assert.equal(point.temperature_sensors[0].temp_c, 56);
}

console.log('metrics limit tests passed');
