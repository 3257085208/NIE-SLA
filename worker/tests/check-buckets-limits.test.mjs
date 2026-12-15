import assert from 'node:assert/strict';
import { getCheckBucketSummaries, writeProbeBucketsToD1 } from '../src/admin/check-buckets.js';

const day = new Date().toISOString().slice(0, 10);

// The shared ProbeHistory hub must be read in bounded shards, not with one
// Promise.all per enabled target.
{
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const env = {
    DB: {
      prepare() {
        const query = {
          bind() { return query; },
          async all() { return { results: [] }; },
          async first() { return null; },
        };
        return query;
      },
    },
    PROBE_HISTORY: {
      idFromName(name) { return name; },
      get() {
        return {
          async fetch() {
            calls += 1;
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active -= 1;
            return Response.json({ ok: true, points: [] });
          },
        };
      },
    },
    CHECK_BUCKET_SUMMARY_CONCURRENCY: '3',
  };
  const targetIds = Array.from({ length: 20 }, (_, index) => `vps-${index}`);
  const rows = await getCheckBucketSummaries(env, day, { targetIds });
  assert.deepEqual(rows, []);
  assert.equal(calls, 20, 'every requested target must still be read exactly once');
  assert.ok(maxActive <= 3, `ProbeHistory reads must stay within the concurrency shard (saw ${maxActive})`);
}

// The durable D1 fallback receives the whole region batch.  It must be split
// below D1's statement/batch limit instead of issuing one unbounded batch.
{
  const batchSizes = [];
  const env = {
    DB: {
      prepare() { return { bind() { return this; } }; },
      async batch(statements) { batchSizes.push(statements.length); return statements.map(() => ({ success: true })); },
    },
    PROBE_D1_WRITE_BATCH_SIZE: '50',
  };
  const entries = [{
    target_id: 'vps-a',
    writes: Array.from({ length: 120 }, (_, index) => ({ day, point: { checked_at: 1700000000 + index, ok: 1 } })),
  }];
  const result = await writeProbeBucketsToD1(env, entries);
  assert.equal(result.ok, true);
  assert.equal(result.writes, 120);
  assert.equal(result.batches, 3);
  assert.deepEqual(batchSizes, [50, 50, 20]);
  assert.ok(batchSizes.every((size) => size <= 50), 'no D1 batch may exceed the configured safe size');
}

// A probe bucket present in both a durable D1 fallback and the ProbeHistory
// hub (e.g. ambiguous append followed by retry) must be counted once.
{
  const bucketAt = Math.floor(Date.now() / 1000);
  const targetId = 'vps-dedupe';
  const queries = [];
  const env = {
    DB: {
      prepare(sql) {
        let params = [];
        return {
          bind(...values) { params = values; return this; },
          async all() {
            queries.push({ sql, params });
            if (/FROM check_bucket_days/i.test(sql)) return { results: [] };
            if (/FROM check_buckets\s+WHERE target_id = \? AND day = \?/i.test(sql)) {
              return { results: [{ bucket_at: bucketAt, total: 1, ok_count: 1, sum_latency_ms: 20 }] };
            }
            if (/FROM check_buckets/i.test(sql) && /GROUP BY target_id, day/i.test(sql)) {
              return { results: [{ target_id: targetId, day, total: 1, ok_count: 1, sum_latency_ms: 20 }] };
            }
            return { results: [] };
          },
          async first() { return null; },
          async run() { return { meta: { changes: 0 } }; },
        };
      },
    },
    PROBE_HISTORY: {
      idFromName(name) { return name; },
      get() {
        return {
          async fetch() {
            return Response.json({ ok: true, points: [{ checked_at: bucketAt, total: 1, ok_count: 1, sum_latency_ms: 20, latency_ms: 20, ok: 1, last_ok: 1 }] });
          },
        };
      },
    },
    PROBE_HISTORY_BUFFER: 'true',
    PROBE_LATEST_STATUS_TO_D1: 'true',
  };
  const rows = await getCheckBucketSummaries(env, day, { targetIds: [targetId] });
  assert.deepEqual(rows, [{ target_id: targetId, day, total: 1, ok_count: 1, sum_latency_ms: 20 }], 'the same bucket must not be double-counted when D1 and ProbeHistory both contain it');
  assert.ok(queries.some(query => /FROM check_buckets\s+WHERE target_id = \? AND day = \?/i.test(query.sql)), 'overlap correction must inspect D1 bucket_at values');
}

console.log('check bucket limit tests passed');
