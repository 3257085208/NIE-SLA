import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveCheck } from '../src/probe.js';
import { dayStartSec, lastPersistedCheckAt } from '../src/utils.js';

// One check bucket is one availability sample. A down target is re-probed
// every 120s (HISTORY_PROBE_DOWN_INTERVAL_SEC) while a bucket spans 300s, so
// several probes legitimately land in the same bucket. The bucket row is
// upserted (the newest probe replaces the previous one); the daily summary
// carried in the R2 state must follow the same bucket semantics and must not
// depend on whether this isolate happens to have a warm day-summary cache.

const TZ_ENV = { TIMEZONE_OFFSET_MINUTES: '480' };
const DAY = '2026-12-20';
const DAY_START = dayStartSec(DAY, TZ_ENV);

function probeEnv() {
  const buckets = new Map();
  const env = {
    PROBE_HISTORY_BUFFER: 'false',
    PROBE_LATEST_STATUS_TO_D1: 'true',
    TARGET_SCHEDULE_FLUSH_SEC: '21600',
    ...TZ_ENV,
    DB: {
      prepare(sql) {
        let args = [];
        return {
          sql,
          bind(...values) { args = values; this.args = values; return this; },
          async first() {
            if (/SUM\(CASE WHEN last_error/i.test(sql) && /FROM check_buckets/i.test(sql)) {
              const [targetId, day, beforeAt] = args;
              let total = 0; let okCount = 0; let sumLatency = 0;
              for (const row of buckets.values()) {
                if (row.targetId !== targetId || row.day !== day || row.bucketAt >= Number(beforeAt)) continue;
                total += row.total; okCount += row.okCount; sumLatency += row.sumLatency;
              }
              return { total, ok_count: okCount, sum_latency_ms: sumLatency };
            }
            return null;
          },
          async run() { return { meta: { changes: 1 } }; },
          async all() { return { results: [] }; },
        };
      },
      async batch(statements) {
        for (const statement of statements) {
          if (!/INSERT INTO check_buckets/i.test(statement.sql)) continue;
          const [targetId, bucketAt, day, total, okCount, sumLatency] = statement.args;
          buckets.set(`${targetId}|${bucketAt}`, { targetId, bucketAt: Number(bucketAt), day, total: Number(total), okCount: Number(okCount), sumLatency: Number(sumLatency) });
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      },
    },
  };
  return { env, buckets };
}

async function runSequence(targetId) {
  const { env, buckets } = probeEnv();
  const target = { id: targetId, name: targetId, type: 'tcp', probe_region: 'auto', interval_sec: 300, last_checked_at: 0 };
  // [offset from local 10:00, ok]
  const probes = [[0, 1], [120, 0], [240, 0], [300, 0], [600, 1]];
  const results = [];
  let state = null;
  for (const [offset, ok] of probes) {
    const checkedAt = DAY_START + 10 * 3600 + offset;
    // runDueTargets hands saveCheck a merged state whose checked_at is the
    // bucket-aligned history marker (lastPersistedCheckAt), while daily still
    // comes from the R2 state row written by the previous probe.
    const previous = state
      ? { ...state, checked_at: lastPersistedCheckAt(target, null, state.history_checked_at) }
      : null;
    const result = await saveCheck(env, target, checkedAt, {
      ok: Boolean(ok), latency_ms: ok ? 20 : null, status_code: ok ? 200 : null, error: ok ? null : '连接失败', cf_colo: 'HKG',
    }, previous);
    state = result.state_update;
    results.push({
      offset,
      daily: { total: result.state_update.daily[DAY].total, ok_count: result.state_update.daily[DAY].ok_count, sum_latency_ms: result.state_update.daily[DAY].sum_latency_ms },
      uptime_24h: result.uptime_24h,
      incident: result.incident,
    });
  }
  return { results, buckets: [...buckets.values()].map(row => ({ bucketAt: row.bucketAt, total: row.total, okCount: row.okCount })) };
}

test('same-bucket re-probes replace the bucket sample instead of inflating the daily SLA summary', async () => {
  const warm = await runSequence('vps-warm');
  // Bucket truth for the sequence above: 10:00 fail (ok probe replaced by the
  // 10:02 fail), 10:05 fail, 10:10 ok => 3 samples, 1 ok.
  assert.deepEqual(warm.buckets, [
    { bucketAt: DAY_START + 10 * 3600, total: 1, okCount: 0 },
    { bucketAt: DAY_START + 10 * 3600 + 300, total: 1, okCount: 0 },
    { bucketAt: DAY_START + 10 * 3600 + 600, total: 1, okCount: 1 },
  ]);
  assert.deepEqual(warm.results.map(row => row.daily), [
    { total: 1, ok_count: 1, sum_latency_ms: 20 },
    { total: 1, ok_count: 0, sum_latency_ms: 0 },
    { total: 1, ok_count: 0, sum_latency_ms: 0 },
    { total: 2, ok_count: 0, sum_latency_ms: 0 },
    { total: 3, ok_count: 1, sum_latency_ms: 20 },
  ], 'daily summary must count each 5-minute bucket exactly once');
  assert.equal(warm.results.at(-1).uptime_24h, Number(((1 / 3) * 100).toFixed(4)), 'uptime_24h must be derived from bucket samples, not probe attempts');
  assert.deepEqual(warm.results.map(row => row.incident), ['none', 'started', 'still_down', 'still_down', 'recovered']);

  // A fresh isolate (no warm day-summary cache) must compute the same numbers.
  const cold = await runSequence('vps-cold');
  assert.deepEqual(cold.results.map(row => row.daily), warm.results.map(row => row.daily), 'warm and cold isolates must agree on availability');
  assert.deepEqual(cold.results.map(row => row.uptime_24h), warm.results.map(row => row.uptime_24h));
});

test('consecutive distinct buckets keep using the incremental daily summary', async () => {
  const { env, buckets } = probeEnv();
  const target = { id: 'vps-distinct', name: 'distinct', type: 'tcp', probe_region: 'auto', interval_sec: 300, last_checked_at: 0 };
  let state = null;
  for (const [offset, ok, latency] of [[0, 1, 10], [300, 1, 30], [600, 0, null], [900, 1, 50]]) {
    const checkedAt = DAY_START + 10 * 3600 + offset;
    const previous = state
      ? { ...state, checked_at: lastPersistedCheckAt(target, null, state.history_checked_at) }
      : null;
    const result = await saveCheck(env, target, checkedAt, {
      ok: Boolean(ok), latency_ms: latency, status_code: ok ? 200 : null, error: ok ? null : '连接失败', cf_colo: 'HKG',
    }, previous);
    state = result.state_update;
  }
  assert.equal(buckets.size, 4);
  assert.deepEqual(
    { total: state.daily[DAY].total, ok_count: state.daily[DAY].ok_count, sum_latency_ms: state.daily[DAY].sum_latency_ms },
    { total: 4, ok_count: 3, sum_latency_ms: 90 },
  );
  assert.equal(state.uptime_24h, 75);
  assert.equal(state.avg_latency_24h, 30);
});
