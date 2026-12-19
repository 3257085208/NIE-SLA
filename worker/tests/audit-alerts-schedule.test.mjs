import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runScheduledTasks } from '../src/index.js';
import { updateAlertSettings } from '../src/alerts.js';
import { ensureV6Schema } from '../src/admin/schema.js';

globalThis.crypto ||= webcrypto;

// Regression coverage for ALERT-01: scheduled alert evaluation used to be
// gated behind "a probe or fast-status target ran in this round". Deployments
// whose targets are all Agent-only (no_public_ip = 1) never run a Worker probe,
// so runAlertChecks was never called and Agent offline / metric / expiry /
// traffic alerts silently stopped working.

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

function putMeta(db, key, value) {
  db.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(key, String(value), nowSec());
}

test('scheduled cron evaluates alerts for Agent-only deployments even when no Worker probe ran', async (t) => {
  const database = new DatabaseSync(':memory:');
  const env = {
    TOTP_ENCRYPTION_KEY: 'audit-alerts-schedule-test-key-32-bytes',
    RESEND_API_KEY: 're_schedule_test',
    PUBLIC_SITE_NAME: 'Test Status',
    DB: d1(database),
  };
  await ensureV6Schema(env);
  const now = nowSec();
  database.prepare(`INSERT INTO targets
    (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, no_public_ip, created_at, updated_at)
    VALUES ('vps-private', 'Private VPS', 'VPS', 'tcp', '10.0.0.5', 22, 5000, 300, 'auto', 1, 1, ?, ?)`)
    .run(now, now);
  // The Agent stopped reporting 30 minutes ago. The D1 state mirror is the
  // only clock in this deployment because no telemetry DO binding is present.
  database.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, cpu_percent)
    VALUES ('vps-private', ?, 1)`).run(new Date((now - 1800) * 1000).toISOString());
  await updateAlertSettings(jsonRequest({
    enabled: true,
    telegram_enabled: false,
    email_enabled: true,
    email_from: 'NIE-SLA <status@example.com>',
    email_to: 'owner@example.com',
  }), env);
  // Hourly maintenance is not under test; mark this hour as already claimed so
  // the scheduled run only exercises the alert path.
  putMeta(database, 'maintenance:hourly', Math.floor(Date.now() / 3600000));

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return Response.json({ id: 'email-id' });
  };

  const results = await runScheduledTasks(env, '* * * * *');
  assert.equal(Number(results.probe?.count || 0), 0, 'Agent-only targets are not probed by the Worker');
  assert.equal(Number(results.fast_status?.count || 0), 0, 'Agent-only targets do not run fast-status probes');
  assert.equal(calls.length, 1, 'the scheduled run must still evaluate and deliver Agent offline alerts');
  assert.match(calls[0].url, /^https:\/\/api\.resend\.com\//);
  assert.match(calls[0].body.text, /VPS 离线：Private VPS \(vps-private\)/);
  assert.equal(results.alerts?.sent, 1);
  const state = database.prepare(`SELECT status FROM alert_state WHERE target_id = 'vps-private' AND rule_key = 'agent_offline'`).get();
  assert.equal(state?.status, 'active');
});
