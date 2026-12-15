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

console.log('check bucket limit tests passed');
