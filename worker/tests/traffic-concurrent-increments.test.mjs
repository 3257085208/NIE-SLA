import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { persistAgentTraffic } from '../src/metrics.js';

// Two reports can read the same pre-update row and then race their D1 batch.
// The CAS loser must re-read and apply the remaining cumulative delta instead
// of returning silently; identical concurrent retries must stay idempotent.

function yieldingD1(db) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() { const result = db.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes || 0) } }; },
        async all() {
          const result = db.prepare(sql).all(...values);
          await new Promise(resolve => setTimeout(resolve, 0));
          return { results: result };
        },
        async first() {
          const result = db.prepare(sql).get(...values) || null;
          await new Promise(resolve => setTimeout(resolve, 0));
          return result;
        },
      };
    },
    async batch(statements) {
      await new Promise(resolve => setTimeout(resolve, 0));
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

function createDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE targets (
      id TEXT PRIMARY KEY, traffic_enabled INTEGER NOT NULL DEFAULT 0, traffic_quota_gb REAL NOT NULL DEFAULT 0,
      traffic_mode TEXT DEFAULT 'total', traffic_reset_day INTEGER NOT NULL DEFAULT 1, expires_at INTEGER
    );
    CREATE TABLE agent_traffic_monthly (
      agent_id TEXT NOT NULL, month TEXT NOT NULL, rx_bytes INTEGER NOT NULL DEFAULT 0, tx_bytes INTEGER NOT NULL DEFAULT 0,
      last_rx_bytes INTEGER, last_tx_bytes INTEGER, active_day TEXT,
      day_rx_bytes INTEGER NOT NULL DEFAULT 0, day_tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, last_uptime_sec INTEGER, last_counter_at INTEGER,
      PRIMARY KEY (agent_id, month)
    );
    CREATE TABLE agent_traffic_daily (
      agent_id TEXT NOT NULL, day TEXT NOT NULL, rx_bytes INTEGER NOT NULL DEFAULT 0, tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, PRIMARY KEY (agent_id, day)
    );
  `);
  return db;
}

const ts = Date.parse('2026-07-20T12:00:00Z') / 1000;
const envFor = (db) => ({ DB: yieldingD1(db), TIMEZONE_OFFSET_MINUTES: '0' });

// 1. Same-period concurrent reports with different cumulative counters.
{
  const db = createDatabase();
  db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('race-vps', 1, 1)`).run();
  db.prepare(`INSERT INTO agent_traffic_monthly
    (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at)
    VALUES ('race-vps', '2026-07-01', 100, 200, 1000, 2000, '2026-07-20', 100, 200, ?)`).run(ts - 5000);
  const env = envFor(db);

  await Promise.all([
    persistAgentTraffic(env, 'race-vps', { net: { rx_bytes: 1100, tx_bytes: 2200 } }, ts),
    persistAgentTraffic(env, 'race-vps', { net: { rx_bytes: 1250, tx_bytes: 2400 } }, ts),
  ]);
  let row = { ...db.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = 'race-vps' AND month = '2026-07-01'`).get() };
  assert.equal(row.rx_bytes, 350, 'concurrent lower and higher reports must both land in the period total');
  assert.equal(row.tx_bytes, 600);
  assert.equal(row.last_rx_bytes, 1250, 'the highest observed counter wins the baseline');
  assert.equal(row.last_tx_bytes, 2400);
  assert.equal(row.day_rx_bytes, 350, 'active-day accumulator follows the same increments');
  assert.equal(row.day_tx_bytes, 600);

  // 2. Concurrent duplicate retries of the same report remain idempotent.
  await Promise.all([
    persistAgentTraffic(env, 'race-vps', { net: { rx_bytes: 1500, tx_bytes: 2600 } }, ts + 2000),
    persistAgentTraffic(env, 'race-vps', { net: { rx_bytes: 1500, tx_bytes: 2600 } }, ts + 2000),
  ]);
  row = { ...db.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = 'race-vps' AND month = '2026-07-01'`).get() };
  assert.equal(row.rx_bytes, 600, 'duplicate concurrent requests must add their delta exactly once');
  assert.equal(row.tx_bytes, 800);
  assert.equal(row.last_rx_bytes, 1500);
  assert.equal(row.last_tx_bytes, 2600);
}

// 3. Concurrent first reports of a new period race the row INSERT itself.
{
  const db = createDatabase();
  db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('new-period-vps', 1, 1)`).run();
  db.prepare(`INSERT INTO agent_traffic_monthly
    (agent_id, month, rx_bytes, tx_bytes, last_rx_bytes, last_tx_bytes, active_day, day_rx_bytes, day_tx_bytes, updated_at)
    VALUES ('new-period-vps', '2026-06-01', 100, 200, 1000, 2000, '2026-06-30', 100, 200, ?)`).run(ts - 5000);
  const env = envFor(db);

  await Promise.all([
    persistAgentTraffic(env, 'new-period-vps', { net: { rx_bytes: 1100, tx_bytes: 2200 } }, ts),
    persistAgentTraffic(env, 'new-period-vps', { net: { rx_bytes: 1300, tx_bytes: 2400 } }, ts),
  ]);
  const row = { ...db.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = 'new-period-vps' AND month = '2026-07-01'`).get() };
  assert.equal(row.rx_bytes, 300, 'a losing new-period INSERT must retry and add its remaining delta');
  assert.equal(row.tx_bytes, 400);
  assert.equal(row.last_rx_bytes, 1300);
  assert.equal(row.last_tx_bytes, 2400);
  assert.equal(row.active_day, '2026-07-20');
  assert.equal(row.day_rx_bytes, 300);
  assert.equal(row.day_tx_bytes, 400);
  const old = { ...db.prepare(`SELECT rx_bytes, tx_bytes FROM agent_traffic_monthly WHERE agent_id = 'new-period-vps' AND month = '2026-06-01'`).get() };
  assert.deepEqual(old, { rx_bytes: 100, tx_bytes: 200 }, 'the previous period row stays untouched');
  const daily = { ...db.prepare(`SELECT rx_bytes, tx_bytes FROM agent_traffic_daily WHERE agent_id = 'new-period-vps' AND day = '2026-06-30'`).get() };
  assert.deepEqual(daily, { rx_bytes: 100, tx_bytes: 200 }, 'the previous active day is finalized into the daily ledger');
}

console.log('traffic concurrent increment tests passed');
