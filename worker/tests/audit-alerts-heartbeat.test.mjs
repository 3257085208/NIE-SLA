import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runAlertChecks, updateAlertSettings } from '../src/alerts.js';
import { ensureV6Schema } from '../src/admin/schema.js';

globalThis.crypto ||= webcrypto;

// Regression coverage for ALERT-04: when the telemetry Durable Object is
// bound but the fleet snapshot request fails, readFleetLatestSnapshot returned
// an empty snapshot indistinguishable from "no Agent ever reported". The
// offline rule then fell back to the D1 state mirror (throttled to >= 900s)
// and either raised false offline alerts for healthy Agents or silently
// resolved an active offline alert. A failed heartbeat read is "unknown", not
// a fresh report and not an absent Agent.

const now = Math.floor(Date.now() / 1000);
const iso = (secondsAgo) => new Date((now - secondsAgo) * 1000).toISOString();

function alertSettings() {
  return JSON.stringify({
    enabled: true,
    telegram_enabled: true,
    telegram_chat_id: '-100123',
    telegram_format: 'plain',
    offline_minutes: 10,
    repeat_minutes: 360,
    notify_online: true,
  });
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

function unavailableFleet(mode = 'http') {
  return {
    idFromName(name) { return { name }; },
    get() {
      return {
        async fetch() {
          if (mode === 'throw') throw new Error('simulated telemetry DO outage');
          return new Response('boom', { status: 500 });
        },
      };
    },
  };
}

const database = new DatabaseSync(':memory:');
const baseEnv = {
  TOTP_ENCRYPTION_KEY: 'audit-alerts-heartbeat-test-key-32-bytes',
  TELEGRAM_BOT_TOKEN: '123:test',
  TELEGRAM_CHAT_ID: '-100123',
  DB: d1(database),
};
await ensureV6Schema(baseEnv);
await updateAlertSettings(new Request('https://status.example/api/alerts/settings', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: alertSettings(),
}), baseEnv);

function reset({ metricAgo = null, alertState = [] } = {}) {
  for (const table of ['alert_state', 'agent_metrics_state', 'latest_status', 'targets']) {
    database.prepare(`DELETE FROM ${table}`).run();
  }
  database.prepare(`INSERT INTO targets
    (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, no_public_ip, created_at, updated_at)
    VALUES ('vps-a', 'Alpha', 'VPS', 'tcp', '8.8.8.8', 443, 5000, 300, 'auto', 1, 0, ?, ?)`).run(now, now);
  if (metricAgo != null) {
    database.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, cpu_percent) VALUES ('vps-a', ?, 1)`)
      .run(iso(metricAgo));
  }
  for (const row of alertState) {
    database.prepare(`INSERT INTO alert_state (target_id, rule_key, status, opened_at, resolved_at, last_sent_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?)`).run(row.target_id, row.rule_key, row.status, row.opened_at, row.last_sent_at, row.updated_at);
  }
}

function captureFetch(t) {
  const sent = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body) });
    return Response.json({ ok: true });
  };
  return sent;
}

test('a failed telemetry snapshot must not turn a throttled D1 mirror into a false offline alert', async (t) => {
  reset({ metricAgo: 1500 });
  const sent = captureFetch(t);
  const result = await runAlertChecks({ ...baseEnv, TELEMETRY_BUFFER: unavailableFleet('http') });
  assert.equal(result.queued, 0, 'heartbeat read failure is unknown, not offline');
  assert.equal(sent.length, 0, 'no false offline notification may be sent');
  const row = database.prepare(`SELECT status FROM alert_state WHERE target_id = 'vps-a' AND rule_key = 'agent_offline'`).get();
  assert.equal(row, undefined, 'no offline alert row may be opened while the heartbeat source is unavailable');
});

test('a failed telemetry snapshot must not silently resolve an active offline alert', async (t) => {
  reset({
    metricAgo: null,
    alertState: [{ target_id: 'vps-a', rule_key: 'agent_offline', status: 'active', opened_at: now - 1800, last_sent_at: now - 1800, updated_at: now - 1800 }],
  });
  const sent = captureFetch(t);
  const result = await runAlertChecks({ ...baseEnv, TELEMETRY_BUFFER: unavailableFleet('throw') });
  assert.equal(result.queued, 0);
  assert.equal(sent.length, 0, 'an unknown heartbeat must not emit a recovery or duplicate alert');
  const row = database.prepare(`SELECT status FROM alert_state WHERE target_id = 'vps-a' AND rule_key = 'agent_offline'`).get();
  assert.equal(row?.status, 'active', 'an active offline alert stays pending until a fresh heartbeat actually confirms recovery');
});
