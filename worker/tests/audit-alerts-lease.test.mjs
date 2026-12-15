import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runAlertChecks, updateAlertSettings } from '../src/alerts.js';
import { ensureV6Schema } from '../src/admin/schema.js';

globalThis.crypto ||= webcrypto;

const LEASE_KEY = 'alerts:run:lease';
const BACKOFF_KEY = 'alert_channel_backoff';
const PENDING_KEY = 'alert_pending_deliveries';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function readMeta(database, key) {
  const row = database.prepare('SELECT value FROM app_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function putMeta(database, key, value, updatedAt = nowSec()) {
  database.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(key, value, updatedAt);
}

function d1(db, hooks = {}) {
  return {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...params) { values = params; return this; },
        async run() {
          if (hooks.beforeRun) await hooks.beforeRun(sql, values);
          return db.prepare(sql).run(...values);
        },
        async all() {
          if (hooks.failAll && hooks.failAll(sql, values)) throw new Error('simulated D1 read failure');
          return { results: db.prepare(sql).all(...values) };
        },
        async first() {
          return db.prepare(sql).get(...values) || null;
        },
      };
      return statement;
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

// Simulates a simple test double that ignores the conditional WHERE clause on
// app_meta upserts, reports no changes metadata, and does not implement DELETE.
function naiveLeaseDb(db, leaseKey) {
  const real = d1(db);
  const leaseStore = new Map();
  return {
    prepare(sql) {
      let values = [];
      const actual = real.prepare(sql);
      const statement = {
        bind(...params) { values = params; actual.bind(...params); return this; },
        async run() {
          if (/INSERT INTO app_meta/i.test(sql) && values[0] === leaseKey) {
            leaseStore.set(leaseKey, { value: String(values[1]), updated_at: values[2] });
            return { success: true };
          }
          if (/DELETE FROM app_meta/i.test(sql) && values[0] === leaseKey) {
            return { success: true };
          }
          return actual.run();
        },
        async all() {
          if (/FROM app_meta/i.test(sql) && values[0] === leaseKey) {
            const row = leaseStore.get(leaseKey);
            return { results: row ? [row] : [] };
          }
          return actual.all();
        },
        async first() {
          if (/FROM app_meta/i.test(sql) && values[0] === leaseKey) {
            return leaseStore.get(leaseKey) || null;
          }
          return actual.first();
        },
      };
      return statement;
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

function insertDownTarget(database, id, name, checkedAt) {
  database.prepare(`INSERT INTO targets
    (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, created_at, updated_at)
    VALUES (?, ?, 'VPS', 'tcp', '8.8.8.8', 443, 5000, 300, 'auto', 1, ?, ?)`)
    .run(id, name, checkedAt, checkedAt);
  database.prepare(`INSERT INTO latest_status
    (target_id, checked_at, ok, current_outage_started_at, error)
    VALUES (?, ?, 0, ?, 'timeout')`)
    .run(id, checkedAt, checkedAt - 3600);
}

function jsonRequest(body) {
  return new Request('https://status.example/api/alerts/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function baseEnv(database, extra = {}) {
  return {
    TOTP_ENCRYPTION_KEY: 'audit-alerts-lease-test-key-32-bytes-min',
    RESEND_API_KEY: 're_lease_test',
    PUBLIC_SITE_NAME: 'Test Status',
    DB: d1(database),
    ...extra,
  };
}

const database = new DatabaseSync(':memory:');
const schemaEnv = baseEnv(database);
await ensureV6Schema(schemaEnv);

async function resetState({ targetId, targetName }) {
  for (const table of ['alert_state', 'latest_status', 'targets']) {
    database.prepare(`DELETE FROM ${table}`).run();
  }
  for (const key of [LEASE_KEY, BACKOFF_KEY, PENDING_KEY]) {
    database.prepare('DELETE FROM app_meta WHERE key = ?').run(key);
  }
  insertDownTarget(database, targetId, targetName, nowSec());
  await updateAlertSettings(jsonRequest({
    enabled: true,
    telegram_enabled: false,
    email_enabled: true,
    email_from: 'NIE-SLA <status@example.com>',
    email_to: 'owner@example.com',
  }), schemaEnv);
}

test('overlapping runAlertChecks calls are suppressed by the D1 lease across adapters', async (t) => {
  await resetState({ targetId: 'vps-lease', targetName: 'Lease VPS' });
  const envA = baseEnv(database);
  // A separate DB adapter object models a second isolate: the in-process guard
  // is keyed by adapter, so suppression here must come from the D1 lease row.
  const envB = baseEnv(database);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const entered = deferred();
  const release = deferred();
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    entered.resolve();
    await release.promise;
    return Response.json({ id: 'email-id' });
  };

  const firstRun = runAlertChecks(envA, { force: true });
  await entered.promise;

  const overlapping = await runAlertChecks(envB, { force: true });
  assert.equal(overlapping.ok, true);
  assert.equal(overlapping.skipped, true);
  assert.equal(overlapping.reason, 'alert_run_in_progress');
  assert.equal(calls.length, 1, 'the overlapping run must not send a duplicate notification');
  const leaseRow = database.prepare('SELECT value FROM app_meta WHERE key = ?').get(LEASE_KEY);
  assert.match(String(leaseRow?.value || ''), /^\d+:[0-9a-f-]+$/i, 'a bounded lease row must be held while the run is active');

  release.resolve();
  const first = await firstRun;
  assert.equal(first.skipped, undefined);
  assert.equal(first.sent, 1);
  assert.equal(first.queued, 1);
  assert.equal(calls.length, 1);
  assert.equal(database.prepare('SELECT value FROM app_meta WHERE key = ?').get(LEASE_KEY), undefined, 'the lease must be released after the run');

  const next = await runAlertChecks(envA, { force: true });
  assert.equal(next.skipped, undefined, 'a later run must not be blocked by the released lease');
  assert.equal(next.queued, 0);
  assert.equal(next.sent, 0);
  assert.equal(calls.length, 1, 'the committed alert must not be sent again');
});

test('a stale lease is taken over and a live lease from another owner still suppresses', async (t) => {
  await resetState({ targetId: 'vps-stale', targetName: 'Stale VPS' });
  const env = baseEnv(database);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ id: 'email-id' });
  };

  const staleExpiry = nowSec() - 300;
  putMeta(database, LEASE_KEY, `${staleExpiry}:stale-owner`, staleExpiry);
  const takenOver = await runAlertChecks(env, { force: true });
  assert.equal(takenOver.skipped, undefined, 'an expired lease must not block the run');
  assert.equal(takenOver.sent, 1);
  assert.equal(calls, 1);
  assert.equal(database.prepare('SELECT value FROM app_meta WHERE key = ?').get(LEASE_KEY), undefined, 'the takeover lease must be released after the run');

  const liveExpiry = nowSec() + 300;
  const liveValue = `${liveExpiry}:live-owner`;
  putMeta(database, LEASE_KEY, liveValue, nowSec());
  const suppressed = await runAlertChecks(env, { force: true });
  assert.equal(suppressed.ok, true);
  assert.equal(suppressed.skipped, true);
  assert.equal(suppressed.reason, 'alert_run_in_progress');
  assert.equal(calls, 1, 'a run holding a live lease must prevent notification sends');
  assert.equal(readMeta(database, LEASE_KEY), liveValue, 'a skipped run must not overwrite or release another owner’s live lease');
});

test('a second run taking over an expired lease cannot duplicate an alert already claimed by the first run', async (t) => {
  await resetState({ targetId: 'vps-claimed', targetName: 'Claimed VPS' });
  const envA = baseEnv(database);
  const envB = baseEnv(database);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const entered = deferred();
  const release = deferred();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    entered.resolve();
    await release.promise;
    return Response.json({ id: 'email-id' });
  };

  const firstRun = runAlertChecks(envA, { force: true });
  await entered.promise;
  const claimedState = database.prepare(`SELECT status, last_sent_at FROM alert_state WHERE target_id = ? AND rule_key = 'probe_down'`).get('vps-claimed');
  assert.equal(claimedState?.status, 'active', 'the alert state must be claimed before the network send');
  assert.ok(Number(claimedState?.last_sent_at) > 0);

  // Simulate the first run stalling past its TTL: its lease becomes stale and
  // a second run legitimately acquires a new one while the first is in flight.
  const staleExpiry = nowSec() - 60;
  putMeta(database, LEASE_KEY, `${staleExpiry}:stalled-owner`, staleExpiry);
  const second = await runAlertChecks(envB, { force: true });
  assert.equal(second.skipped, undefined);
  assert.equal(second.queued, 0, 'the claimed alert must not be queued again by the takeover run');
  assert.equal(second.sent, 0);
  assert.equal(calls, 1, 'the takeover run must not send a duplicate notification');

  release.resolve();
  const first = await firstRun;
  assert.equal(first.sent, 1);
  assert.equal(calls, 1);
});

test('an already-collected alert is not sent when its conditional state claim loses to another run', async (t) => {
  await resetState({ targetId: 'vps-double-claim', targetName: 'Double Claim VPS' });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ id: 'email-id' });
  };

  const pausedAtClaim = deferred();
  const resumeClaim = deferred();
  let paused = false;
  // Run B collects its messages and then stalls right before executing its
  // alert_state claim, modelling a run whose lease expires between reading
  // state and claiming the transition.
  const envB = baseEnv(database, {
    DB: d1(database, {
      async beforeRun(sql) {
        if (!paused && /INSERT INTO alert_state/i.test(sql) && /ON CONFLICT\(target_id, rule_key\) DO UPDATE/i.test(sql)) {
          paused = true;
          pausedAtClaim.resolve();
          await resumeClaim.promise;
        }
      },
    }),
  });
  const envA = baseEnv(database);

  const runB = runAlertChecks(envB, { force: true });
  await pausedAtClaim.promise;
  const staleExpiry = nowSec() - 30;
  putMeta(database, LEASE_KEY, `${staleExpiry}:expired-b`, staleExpiry);

  const runA = await runAlertChecks(envA, { force: true });
  assert.equal(runA.sent, 1);
  assert.equal(calls, 1, 'the lease-takeover run must send exactly once');

  resumeClaim.resolve();
  const resultB = await runB;
  assert.equal(resultB.queued, 0, 'the losing conditional claim must not be batched');
  assert.equal(resultB.sent, 0);
  assert.equal(resultB.retried, 0);
  assert.equal(calls, 1, 'the stale run must not send a duplicate after losing the state claim');
});

test('channel backoff and pending retries merge with concurrent state writes instead of clobbering them', async (t) => {
  await resetState({ targetId: 'vps-queue', targetName: 'Queue VPS' });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const entered = deferred();
  const release = deferred();
  globalThis.fetch = async (url) => {
    entered.resolve();
    await release.promise;
    return new Response('down', { status: 500 });
  };

  const otherPending = {
    channel: 'webhook',
    text: 'other queued payload',
    title: 'other',
    target: 'vps-other',
    status: 'active',
    alertCount: 1,
    attempts: 0,
    next_at: nowSec() + 600,
    created_at: nowSec(),
  };
  const otherBackoff = {
    failures: 2,
    next_at: nowSec() + 600,
    error: 'other channel down',
    updated_at: nowSec(),
  };
  const injected = new Set();
  const env = baseEnv(database, {
    DB: d1(database, {
      // Force a real CAS conflict right before each state write: another
      // writer adds its own pending entry/backoff after our snapshot read.
      async beforeRun(sql, values) {
        if (!/WHERE app_meta\.value = \?/i.test(sql)) return;
        const key = values[0];
        if (key === PENDING_KEY && !injected.has(key)) {
          injected.add(key);
          const raw = readMeta(database, PENDING_KEY);
          const queue = raw ? JSON.parse(raw) : [];
          queue.push(otherPending);
          putMeta(database, PENDING_KEY, JSON.stringify(queue));
        }
        if (key === BACKOFF_KEY && !injected.has(key)) {
          injected.add(key);
          const raw = readMeta(database, BACKOFF_KEY);
          const state = raw ? JSON.parse(raw) : {};
          state.webhook = otherBackoff;
          putMeta(database, BACKOFF_KEY, JSON.stringify(state));
        }
      },
    }),
  });

  const run = runAlertChecks(env, { force: true });
  await entered.promise;
  // Ensure the run is operating with a snapshot taken before the concurrent
  // write; the injected write happens at the first CAS below.
  assert.equal(readMeta(database, PENDING_KEY), null);
  release.resolve();
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.queued, 1);
  assert.equal(result.retried, 1, 'failed delivery must be queued and state advanced');
  assert.equal(result.sent, 0);
  assert.deepEqual([...injected].sort(), [BACKOFF_KEY, PENDING_KEY].sort(), 'both state writes must have hit the CAS conflict path');

  const pending = JSON.parse(readMeta(database, PENDING_KEY));
  assert.equal(pending.length, 2, 'the concurrently queued delivery must survive alongside ours');
  const preserved = pending.find((entry) => entry.channel === 'webhook');
  assert.equal(preserved?.text, 'other queued payload');
  assert.equal(preserved?.next_at, otherPending.next_at);
  const ours = pending.find((entry) => entry.channel === 'email');
  assert.ok(ours, 'our failed email delivery must still be queued for retry');
  assert.match(ours.text, /VPS 探测异常：Queue VPS \(vps-queue\)/);
  assert.equal(ours.attempts, 0);
  assert.ok(ours.next_at > nowSec(), 'our queued entry keeps its backoff window');

  const backoff = JSON.parse(readMeta(database, BACKOFF_KEY));
  assert.equal(backoff.webhook?.failures, 2, 'the concurrently written backoff must not be lost');
  assert.equal(backoff.webhook?.next_at, otherBackoff.next_at);
  assert.equal(backoff.email?.failures, 1, 'our failed channel must be recorded in backoff');
  assert.ok(backoff.email?.next_at > nowSec());
});

test('a run that throws releases its lease so the next check can run', async (t) => {
  await resetState({ targetId: 'vps-error', targetName: 'Error VPS' });
  const normalEnv = baseEnv(database);
  const failingEnv = baseEnv(database, {
    DB: d1(database, {
      failAll(sql) { return /FROM targets/i.test(sql); },
    }),
  });
  await assert.rejects(() => runAlertChecks(failingEnv, { force: true }), /simulated D1 read failure/);
  assert.equal(database.prepare('SELECT value FROM app_meta WHERE key = ?').get(LEASE_KEY), undefined, 'the lease must be released in finally after a failure');

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({ id: 'email-id' });
  const recovered = await runAlertChecks(normalEnv, { force: true });
  assert.equal(recovered.skipped, undefined);
  assert.equal(recovered.sent, 1);
});

test('lease acquisition degrades safely for a DB double without conditional upsert support', async () => {
  await resetState({ targetId: 'vps-naive', targetName: 'Naive VPS' });
  const env = baseEnv(database, { DB: naiveLeaseDb(database, LEASE_KEY) });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ id: 'email-id' });
  };
  try {
    const first = await runAlertChecks(env, { force: true });
    assert.equal(first.skipped, undefined, 'a mock without ON CONFLICT/DELETE support must not deadlock the run');
    assert.equal(first.sent, 1);
    assert.equal(calls, 1);

    const second = await runAlertChecks(env, { force: true });
    assert.equal(second.skipped, undefined, 'a no-op lease release in a simple mock must not block the next run');
    assert.equal(second.queued, 0);
    assert.equal(second.sent, 0);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
