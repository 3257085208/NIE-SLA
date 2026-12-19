import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runAlertChecks, updateAlertSettings } from '../src/alerts.js';
import { ensureV6Schema } from '../src/admin/schema.js';

globalThis.crypto ||= webcrypto;

// Regression coverage for ALERT-02: pending-delivery retries ignored the
// per-channel backoff and computed the next retry from `attempts` instead of
// the channel failure count. A failing channel with several queued payloads
// was therefore retried multiple times in one cron run, and later retries
// fired one exponential step earlier than the recorded channel backoff.

const BACKOFF_KEY = 'alert_channel_backoff';
const PENDING_KEY = 'alert_pending_deliveries';

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function d1(db) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() { return db.prepare(sql).run(...values); },
        async all() { return { results: db.prepare(sql).all(...values) }; },
        async first() { return db.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

function jsonRequest(body) {
  return new Request('https://status.example/api/alerts/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function writeMeta(db, key, value) {
  const updatedAt = nowSec();
  db.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(key, value, updatedAt);
}

function readMeta(db, key) {
  return db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key)?.value ?? null;
}

function pendingEntry(text, overrides = {}) {
  const now = nowSec();
  return {
    channel: 'email',
    text,
    title: 'NIE-SLA 报警汇总（1 条）',
    target: 'vps-retry',
    status: 'active',
    alertCount: 1,
    attempts: 0,
    next_at: now - 10,
    created_at: now - 20,
    ...overrides,
  };
}

const database = new DatabaseSync(':memory:');
const env = {
  TOTP_ENCRYPTION_KEY: 'audit-alerts-backoff-test-key-32-bytes',
  RESEND_API_KEY: 're_backoff_test',
  DB: d1(database),
};
await ensureV6Schema(env);
await updateAlertSettings(jsonRequest({
  enabled: true,
  telegram_enabled: false,
  email_enabled: true,
  email_from: 'NIE-SLA <status@example.com>',
  email_to: 'owner@example.com',
}), env);

async function setup() {
  database.prepare('DELETE FROM app_meta WHERE key IN (?, ?)').run(BACKOFF_KEY, PENDING_KEY);
  return { db: database, env };
}

test('pending retries respect the channel backoff across queued entries instead of hammering the failing channel', async (t) => {
  const { db, env } = await setup();
  const now = nowSec();
  writeMeta(db, PENDING_KEY, JSON.stringify([
    pendingEntry('first queued alert'),
    pendingEntry('second queued alert'),
  ]));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('down', { status: 500 });
  };

  const result = await runAlertChecks(env, { force: true });
  assert.equal(calls, 1, 'a failing channel must not be retried again for another queued entry in the same run');
  assert.equal(result.retried_deliveries, 0);
  const backoff = JSON.parse(readMeta(db, BACKOFF_KEY));
  assert.equal(backoff.email.failures, 1);
  assert.equal(backoff.email.next_at, now + 300);
  const pending = JSON.parse(readMeta(db, PENDING_KEY));
  assert.equal(pending.length, 2, 'the second queued delivery must stay queued, not be attempted or dropped');
  const attempted = pending.find((entry) => entry.text === 'first queued alert');
  const deferred = pending.find((entry) => entry.text === 'second queued alert');
  assert.equal(attempted.attempts, 1);
  assert.equal(attempted.next_at, backoff.email.next_at, 'the failed entry must wait for the recorded channel backoff');
  assert.equal(deferred.attempts, 0, 'the deferred entry must not consume a retry attempt');
  assert.equal(deferred.next_at, now - 10, 'the deferred entry keeps its original schedule until the channel is due again');
});

test('a due pending entry never bypasses an active channel backoff window', async (t) => {
  const { db, env } = await setup();
  const now = nowSec();
  writeMeta(db, BACKOFF_KEY, JSON.stringify({
    email: { failures: 3, next_at: now + 900, error: 'still down', updated_at: now - 60 },
  }));
  writeMeta(db, PENDING_KEY, JSON.stringify([pendingEntry('due entry behind active backoff')]));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('down', { status: 500 });
  };

  const result = await runAlertChecks(env, { force: true });
  assert.equal(calls, 0, 'an entry whose own next_at elapsed early must still wait for the channel backoff');
  assert.equal(result.retried_deliveries, 0);
  const pending = JSON.parse(readMeta(db, PENDING_KEY));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 0);
  assert.equal(JSON.parse(readMeta(db, BACKOFF_KEY)).email.failures, 3, 'the existing backoff must stay intact');
});

test('a failed retry schedules the next attempt with the same exponential backoff as the channel state', async (t) => {
  const { db, env } = await setup();
  const now = nowSec();
  writeMeta(db, BACKOFF_KEY, JSON.stringify({
    email: { failures: 1, next_at: now - 1, error: 'initial failure', updated_at: now - 300 },
  }));
  writeMeta(db, PENDING_KEY, JSON.stringify([pendingEntry('retry me')]));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('still down', { status: 500 });
  };

  await runAlertChecks(env, { force: true });
  assert.equal(calls, 1);
  const backoff = JSON.parse(readMeta(db, BACKOFF_KEY));
  assert.equal(backoff.email.failures, 2);
  assert.equal(backoff.email.next_at, now + 600, 'the second consecutive failure must wait 600s');
  const pending = JSON.parse(readMeta(db, PENDING_KEY));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 1);
  assert.equal(pending[0].next_at, backoff.email.next_at, 'the queued entry must not fire one exponential step before the channel backoff');
});
