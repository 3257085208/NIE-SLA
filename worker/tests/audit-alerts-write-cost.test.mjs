import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runAlertChecks, updateAlertSettings } from '../src/alerts.js';
import { ensureV6Schema } from '../src/admin/schema.js';

globalThis.crypto ||= webcrypto;

// Regression coverage for ALERT-05: every run renewed the D1 lease row right
// before the claim loop even when there was nothing to claim or send. With the
// per-minute cron that was one unconditional app_meta UPDATE (and local lease
// map write) per minute on an idle deployment. The renewal is only needed to
// fence the claims, so quiet runs must skip it; runs with claimed transitions
// must keep renewing before claiming.

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

const database = new DatabaseSync(':memory:');
const writes = [];
const env = {
  TOTP_ENCRYPTION_KEY: 'audit-alerts-write-cost-test-key-32-bytes',
  RESEND_API_KEY: 're_write_cost_test',
  DB: {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() { writes.push(sql.replace(/\s+/g, ' ').trim()); return database.prepare(sql).run(...values); },
        async all() { return { results: database.prepare(sql).all(...values) }; },
        async first() { return database.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  },
};
await ensureV6Schema(env);
await updateAlertSettings(new Request('https://status.example/api/alerts/settings', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    enabled: true,
    telegram_enabled: false,
    email_enabled: true,
    email_from: 'NIE-SLA <status@example.com>',
    email_to: 'owner@example.com',
  }),
}), env);

const LEASE_RENEW = /ON CONFLICT\(key\) DO UPDATE SET value=excluded\.value, updated_at=excluded\.updated_at\s+WHERE app_meta\.value = \?/i;
const LEASE_ACQUIRE = /ON CONFLICT\(key\) DO UPDATE SET value=excluded\.value, updated_at=excluded\.updated_at\s+WHERE CAST\(substr\(app_meta\.value/i;
const LEASE_RELEASE = /DELETE FROM app_meta WHERE key = \? AND value = \?/i;

test('an idle alert run does not renew the D1 lease when there is nothing to claim', async () => {
  writes.length = 0;
  const result = await runAlertChecks(env, { force: true });
  assert.equal(result.ok, true);
  assert.equal(result.queued, 0);
  assert.equal(writes.filter((sql) => LEASE_RENEW.test(sql)).length, 0, 'idle runs must not spend a D1 row write renewing the lease');
  assert.equal(writes.filter((sql) => LEASE_ACQUIRE.test(sql)).length, 1, 'the run still holds the lease while reading/collecting');
  assert.equal(writes.filter((sql) => LEASE_RELEASE.test(sql)).length, 1, 'the lease is still released afterwards');
});

test('a run with a claim still renews the lease before claiming', async (t) => {
  const now = nowSec();
  database.prepare(`INSERT INTO targets
    (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, created_at, updated_at)
    VALUES ('vps-write-cost', 'Write Cost VPS', 'VPS', 'tcp', '8.8.8.8', 443, 5000, 300, 'auto', 1, ?, ?)`).run(now, now);
  database.prepare(`INSERT INTO latest_status
    (target_id, checked_at, ok, current_outage_started_at, error)
    VALUES ('vps-write-cost', ?, 0, ?, 'timeout')`).run(now, now - 3600);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({ id: 'email-id' });
  writes.length = 0;
  const result = await runAlertChecks(env, { force: true });
  assert.equal(result.sent, 1);
  assert.equal(writes.filter((sql) => LEASE_RENEW.test(sql)).length, 1, 'claiming runs must renew the lease before the conditional state claim');
});
