import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDueTargets, runFastStatusTargets, runTargetBatch } from '../src/probe.js';
import { ensureV6Schema } from '../src/admin/schema.js';
import { dayFromSec, nowSec } from '../src/utils.js';

function makeDb() {
  const queries = [];
  return {
    queries,
    prepare(sql) { queries.push(sql); return { bind() { return this; }, async run() { return { meta: { changes: 1 } }; }, async first() { return null; }, async all() { return { results: [] }; } }; },
    async batch() { return []; },
  };
}

test('idle due-probe round skips every D1 query including the run lease', async () => {
  const now = nowSec();
  const db = makeDb();
  const target = { id: 'idle-a', name: 'Idle A', type: 'bogus', target_host: '127.0.0.1', target_port: 1, interval_sec: 300 };
  const env = { DB: db, PROBE_LATEST_STATUS_TO_D1: 'false' };
  const state = { targets: { 'idle-a': { history_checked_at: now } } };
  const result = await runDueTargets(env, { targetRows: [target], state });
  assert.equal(result.count, 0);
  assert.equal(db.queries.length, 0, 'no target due must not acquire/release the D1 probe lease');
});

test('fast-status scheduler reuses the round state instead of another R2 read', async () => {
  const now = nowSec();
  const db = makeDb();
  const target = { id: 'fresh-a', name: 'Fresh A', type: 'bogus', target_host: '127.0.0.1', target_port: 1, interval_sec: 300 };
  const env = { DB: db, ARCHIVE: { async get() { throw new Error('must reuse supplied state'); } }, FAST_STATUS_ENABLED: 'true', PROBE_LATEST_STATUS_TO_D1: 'false' };
  const state = { targets: { 'fresh-a': { checked_at: now, ok: 1 } } };
  const result = await runFastStatusTargets(env, { targetRows: [target], state });
  assert.equal(result.count, 0);
  assert.equal(db.queries.length, 0);
});

test('batch probe history collector avoids per-target hub requests and keeps bucket payload', async () => {
  const now = nowSec();
  const bucketAt = Math.floor(now / 300) * 300;
  const day = dayFromSec(bucketAt, {});
  const target = { id: 'batch-a', name: 'Batch A', type: 'bogus', target_host: '127.0.0.1', target_port: 1, interval_sec: 300 };
  const previous = { checked_at: bucketAt - 300, ok: 1, daily: { [day]: { total: 10, ok_count: 10, sum_latency_ms: 1000, updated_at: bucketAt - 300 } } };
  let hubCalls = 0;
  const env = {
    DB: { ...makeDb(), async batch() { return []; } },
    PROBE_HISTORY: { idFromName(x) { return x; }, get() { return { async fetch() { hubCalls += 1; throw new Error('no per-target hub request expected'); } }; } },
    PROBE_HISTORY_BUFFER: 'true',
    PROBE_LATEST_STATUS_TO_D1: 'false',
  };
  const appended = [];
  const updates = [];
  const results = await runTargetBatch(env, [target], new Map([['batch-a', previous]]), {
    historyAppend: async (targetId, writes) => appended.push({ target_id: targetId, writes }),
    stateSync: { add(items) { updates.push(...items); } },
  });
  assert.equal(results.length, 1);
  assert.equal(appended.length, 1, 'saveCheck must hand bucket writes to the round collector');
  assert.equal(appended[0].target_id, 'batch-a');
  assert.equal(appended[0].writes.length, 1);
  assert.equal(appended[0].writes[0].point.checked_at, bucketAt);
  assert.equal(updates.length, 1);
  assert.equal(hubCalls, 0, 'collected writes must not issue one ProbeHistory DO fetch per target');
});

test('cold schema check accepts the single bundle marker', async () => {
  let queries = 0;
  const env = { DB: { prepare() { queries += 1; return { bind() { return this; }, async first() { return { value: 'v40-20261220-traffic-reboot' }; } }; } } };
  const { ensureV6Schema: freshEnsure } = await import(`../src/admin/schema.js?quota-bundle=${Date.now()}`);
  await freshEnsure(env);
  assert.equal(queries, 1);
});
