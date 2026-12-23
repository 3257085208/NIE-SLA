import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { scheduleFlushDue, saveCheck } from '../src/probe.js';

const NOW = 1_800_000_000;

test('schedule flush is throttled per target with a configurable window', () => {
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 60 }, NOW, {}), false);
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 1800 }, NOW, {}), false);
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 7200 }, NOW, {}), false);
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 21600 }, NOW, {}), true);
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 3600 }, NOW, { TARGET_SCHEDULE_FLUSH_SEC: 1800 }), true);
  assert.equal(scheduleFlushDue({}, NOW, {}), true);
  assert.equal(scheduleFlushDue({ last_checked_at: 0 }, NOW, {}), true);
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 60 }, NOW, { TARGET_SCHEDULE_FLUSH_SEC: 300 }), false);
  assert.equal(scheduleFlushDue({ last_checked_at: NOW - 360 }, NOW, { TARGET_SCHEDULE_FLUSH_SEC: 300 }), true);
});

test('selection no longer pre-filters on the stale next_probe_at mirror', async () => {
  const probeSource = await readFile(new URL('../src/probe.js', import.meta.url), 'utf8');
  const selection = probeSource.slice(probeSource.indexOf('export async function runDueTargets'), probeSource.indexOf('export function historyDueIntervalSec'));
  assert.doesNotMatch(selection, /next_probe_at <= \?/, 'the always-true next_probe_at pre-filter must stay out of the sweep query');
  assert.match(probeSource, /scheduleFlushDue\(/, 'probe writes must consult the schedule flush throttle');
});

test('throttled probes skip the targets schedule UPDATE entirely', async () => {
  const executed = [];
  const stmt = (sql) => {
    const handle = {
      sql,
      bind: (...args) => { executed.push({ sql: sql.slice(0, 60), args }); return handle; },
      run: async () => ({ meta: { changes: 1 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    };
    return handle;
  };
  const env = {
    DB: { prepare: stmt, batch: async (stmts) => stmts.map(() => ({ meta: { changes: 1 } })) },
    ARCHIVE: null,
    HISTORY_PROBE_HEALTHY_INTERVAL_SEC: 300,
  };
  const target = { id: 'vps-a', name: 'VPS A', type: 'tcp', target_host: 'vps-a.example.test', target_port: 443, interval_sec: 300, last_checked_at: NOW - 60, probe_region: 'auto' };
  const result = await saveCheck(env, target, NOW, { ok: true, latency_ms: 12, status_code: null, error: null, cf_colo: null }, null);
  assert.equal(result.storage, 'd1');
  const targetUpdates = executed.filter((item) => /UPDATE targets/i.test(item.sql));
  assert.equal(targetUpdates.length, 0, 'throttled probe must not write the targets schedule mirror');

  const staleTarget = { ...target, last_checked_at: NOW - 21600 };
  await saveCheck(env, staleTarget, NOW, { ok: true, latency_ms: 12, status_code: null, error: null, cf_colo: null }, null);
  const staleUpdates = executed.filter((item) => /UPDATE targets/i.test(item.sql));
  assert.equal(staleUpdates.length, 1, 'stale schedule mirror must be flushed once');
});

test('history probe due check aligns >=5m intervals to bucket boundaries', async () => {
  const { isHistoryProbeDue } = await import('../src/probe.js');
  // Checked at 17:40:42 -> next cron at 17:45:39 (3s early) must still be due.
  const prev = 1_800_000_042;
  assert.equal(isHistoryProbeDue(prev, prev + 297, 300), true);
  // Still inside the same 5-minute bucket -> not due yet.
  assert.equal(isHistoryProbeDue(prev, prev + 180, 300), false);
  // Short down-retry cadence stays exact-second based.
  assert.equal(isHistoryProbeDue(prev, prev + 119, 120), false);
  assert.equal(isHistoryProbeDue(prev, prev + 120, 120), true);
  // Never checked -> always due.
  assert.equal(isHistoryProbeDue(0, prev, 300), true);
});

test('runTargetBatch and runFastStatusTargets run region groups concurrently', async () => {
  const { runTargetBatch, runFastStatusTargets } = await import('../src/probe.js');

  const createBarrierEnv = () => {
    const active = new Map();
    let maxConcurrent = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const REGION_PROXY = {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (url, init) => {
          const body = JSON.parse(init.body);
          const region = body.targets[0].probe_region;
          active.set(region, true);
          if (active.size > maxConcurrent) maxConcurrent = active.size;
          if (active.size >= 2) release();
          await Promise.race([
            gate,
            new Promise((_, reject) => setTimeout(() => reject(new Error('region batch ran serially')), 500)),
          ]);
          const results = body.targets.map((target) => ({
            target_id: target.id,
            name: target.name,
            ok: true,
            latency_ms: 12,
            status_code: null,
            error: null,
            cf_colo: 'HKG',
            state_update: { target_id: target.id, checked_at: NOW, history_checked_at: NOW, ok: 1 },
          }));
          active.delete(region);
          return new Response(JSON.stringify({ ok: true, results }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }),
    };
    const r2Store = new Map();
    const ARCHIVE = {
      get: async (key) => {
        const val = r2Store.get(key);
        return val ? { text: async () => val, json: async () => JSON.parse(val) } : null;
      },
      put: async (key, val) => { r2Store.set(key, String(val)); },
    };
    const DB = {
      prepare: () => {
        const handle = {
          bind: () => handle,
          run: async () => ({ meta: { changes: 1 } }),
          first: async () => null,
          all: async () => ({ results: [] }),
        };
        return handle;
      },
    };
    return {
      env: {
        DB,
        ARCHIVE,
        REGION_PROXY,
        REGION_PROXY_BATCH_ENABLED: 'true',
        FAST_STATUS_ENABLED: 'true',
        INTERNAL_TOKEN: 'test-internal',
      },
      getMaxConcurrent: () => maxConcurrent,
      resetMax: () => { maxConcurrent = 0; },
    };
  };

  const targets = [
    { id: 't-apac', name: 'APAC', type: 'tcp', target_host: 'a.example.test', target_port: 443, interval_sec: 300, probe_region: 'apac' },
    { id: 't-weur', name: 'WEUR', type: 'tcp', target_host: 'b.example.test', target_port: 443, interval_sec: 300, probe_region: 'weur' },
  ];

  const batchCase = createBarrierEnv();
  const batchRes = await runTargetBatch(batchCase.env, targets, new Map());
  assert.equal(batchRes.length, 2);
  assert.deepEqual(batchRes.map((r) => r.target_id), ['t-apac', 't-weur']);
  assert.equal(batchCase.getMaxConcurrent(), 2, 'runTargetBatch must probe region groups in parallel');

  const fastCase = createBarrierEnv();
  const fastRes = await runFastStatusTargets(fastCase.env, { targetRows: targets, state: { targets: {} }, skipLease: true });
  assert.equal(fastRes.results.length, 2);
  assert.deepEqual(fastRes.results.map((r) => r.target_id), ['t-apac', 't-weur']);
  assert.equal(fastCase.getMaxConcurrent(), 2, 'runFastStatusTargets must probe region groups in parallel');
});


