import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelemetryBuffer } from '../src/telemetry-buffer.js';

// A report that arrived just before the billing-period boundary can sit in the
// durable TelemetryBuffer queue until the next alarm. Draining it after the
// boundary must still book its delta into the period in which it was received
// (report.ts), not into whatever period is current at drain time.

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
    async batch(statements) { return Promise.all(statements.map(statement => statement.run())); },
  };
}

function memoryStorage() {
  const values = new Map();
  let alarm = null;
  const api = {
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER } = {}) {
      return new Map([...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit));
    },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async transaction(callback) { return callback(api); },
  };
  return api;
}

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE targets (
    id TEXT PRIMARY KEY, traffic_enabled INTEGER NOT NULL DEFAULT 0, traffic_quota_gb REAL NOT NULL DEFAULT 0,
    traffic_mode TEXT DEFAULT 'total', traffic_reset_day INTEGER NOT NULL DEFAULT 1, expires_at INTEGER, no_public_ip INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE agent_traffic_monthly (
    agent_id TEXT NOT NULL, month TEXT NOT NULL, rx_bytes INTEGER NOT NULL DEFAULT 0, tx_bytes INTEGER NOT NULL DEFAULT 0,
    last_rx_bytes INTEGER, last_tx_bytes INTEGER, active_day TEXT,
    day_rx_bytes INTEGER NOT NULL DEFAULT 0, day_tx_bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL, PRIMARY KEY (agent_id, month)
  );
  CREATE TABLE agent_traffic_daily (
    agent_id TEXT NOT NULL, day TEXT NOT NULL, rx_bytes INTEGER NOT NULL DEFAULT 0, tx_bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL, PRIMARY KEY (agent_id, day)
  );
  CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
`);
db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('boundary-vps', 1, 1)`).run();
const reportAt = Date.parse('2026-07-31T23:59:00Z') / 1000;
const seededAt = Date.parse('2026-07-31T23:00:00Z') / 1000;
db.prepare(`INSERT INTO agent_traffic_monthly
  (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at)
  VALUES ('boundary-vps', '2026-07-01', 100, 200, 1000, 2000, '2026-07-31', 40, 60, ?)`).run(seededAt);

const buffer = new TelemetryBuffer(
  { storage: memoryStorage() },
  { DB: d1(db), TIMEZONE_OFFSET_MINUTES: '0', INTERNAL_CRON_SECRET: 'test-secret' },
);
await buffer.stagePendingReport({
  agent_id: 'boundary-vps',
  ts: reportAt,
  state: null,
  net: { rx_bytes: 1100, tx_bytes: 2200 },
  points: [],
  pings: [],
  proxy_checks: [],
});

const originalDateNow = Date.now;
Date.now = () => Date.parse('2026-08-01T00:01:00Z');
try {
  assert.equal(await buffer.drainPendingReports(), 1);
} finally {
  Date.now = originalDateNow;
}

const july = { ...db.prepare(`SELECT rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes FROM agent_traffic_monthly WHERE agent_id = 'boundary-vps' AND month = '2026-07-01'`).get() };
assert.deepEqual(july, {
  rx_bytes: 200,
  tx_bytes: 400,
  last_rx_bytes: 1100,
  last_tx_bytes: 2200,
  active_day: '2026-07-31',
  day_rx_bytes: 140,
  day_tx_bytes: 260,
}, 'a queued July report drained in August must be booked into the July period');
assert.equal(
  db.prepare(`SELECT COUNT(*) AS count FROM agent_traffic_monthly WHERE agent_id = 'boundary-vps' AND month = '2026-08-01'`).get().count,
  0,
  'draining a pre-boundary report must not create or credit the August period',
);
assert.equal(
  db.prepare(`SELECT COUNT(*) AS count FROM agent_traffic_daily WHERE agent_id = 'boundary-vps'`).get().count,
  0,
  'same-day July report must not finalize the active day into the daily ledger',
);

console.log('traffic buffered drain period tests passed');
