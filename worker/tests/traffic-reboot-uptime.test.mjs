import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { persistAgentTraffic, rebuildAgentTrafficPeriod } from '../src/metrics.js';

// A real OS reboot resets the Agent's cumulative NIC counters while uptime
// restarts near zero. The previous monotonic high-water baseline then hid all
// post-reboot traffic until the new counter climbed past the old boot's total.
// Uptime + report time separate a genuine reboot from late/replayed reports.

function d1(db) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() {
          const result = db.prepare(sql).run(...values);
          return { success: true, meta: { changes: Number(result.changes || 0) } };
        },
        async all() { return { results: db.prepare(sql).all(...values) }; },
        async first() { return db.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) { return Promise.all(statements.map(statement => statement.run())); },
  };
}

function createDatabase({ withUptimeColumns = true } = {}) {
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
      updated_at INTEGER NOT NULL${withUptimeColumns ? ', last_uptime_sec INTEGER, last_counter_at INTEGER' : ''},
      PRIMARY KEY (agent_id, month)
    );
    CREATE TABLE agent_traffic_daily (
      agent_id TEXT NOT NULL, day TEXT NOT NULL, rx_bytes INTEGER NOT NULL DEFAULT 0, tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, PRIMARY KEY (agent_id, day)
    );
    CREATE TABLE agent_metrics_state (agent_id TEXT PRIMARY KEY, net TEXT, updated_at TEXT);
  `);
  return db;
}

function rowOf(db, agentId, month = '2026-09-01') {
  const row = db.prepare(`SELECT * FROM agent_traffic_monthly WHERE agent_id = ? AND month = ?`).get(agentId, month);
  return row ? { ...row } : null;
}

const t0 = Date.parse('2026-09-10T00:00:00Z') / 1000;
const envFor = (db) => ({ DB: d1(db), TIMEZONE_OFFSET_MINUTES: '0' });

// 1. Genuine reboot resets the baseline without losing later traffic; retries
//    and an old-boot replay after the reset stay idempotent and are rejected.
{
  const db = createDatabase();
  db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('reboot-vps', 1, 1)`).run();
  const env = envFor(db);
  const send = (ts, uptime, rx, tx) => persistAgentTraffic(env, 'reboot-vps', {
    net: { rx_bytes: rx, tx_bytes: tx }, uptime_sec: uptime,
  }, ts);

  await send(t0, 100_000, 1_000_000, 2_000_000);
  let row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 0, 'first report adopts the initial counter without crediting boot-lifetime traffic');
  assert.equal(row.last_rx_bytes, 1_000_000);
  assert.equal(row.last_tx_bytes, 2_000_000);
  assert.equal(row.last_uptime_sec, 100_000);
  assert.equal(row.last_counter_at, t0);

  await send(t0 + 3000, 103_000, 1_500_000, 2_200_000);
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 500_000);
  assert.equal(row.tx_bytes, 200_000);
  assert.equal(row.last_uptime_sec, 103_000);
  assert.equal(row.last_counter_at, t0 + 3000);

  // Delayed same-boot report: lower uptime and lower raw counter, but the same
  // boot epoch. It is neither a reboot nor new traffic.
  const delayed = await send(t0 + 1000, 101_000, 1_200_000, 2_100_000);
  assert.equal(delayed, undefined);
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 500_000, 'delayed same-boot report must not be treated as a reboot');
  assert.equal(row.last_rx_bytes, 1_500_000, 'replay protection keeps the high-water baseline');
  assert.equal(row.last_uptime_sec, 103_000, 'delayed report must not move boot metadata backwards');

  await send(t0 + 3300, 103_300, 1_600_000, 2_250_000);
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 600_000, 'growth after the delayed report is counted exactly once');
  assert.equal(row.tx_bytes, 250_000);
  assert.equal(row.last_rx_bytes, 1_600_000);
  assert.equal(row.last_tx_bytes, 2_250_000);

  // Reboot: uptime drops from 103300s to 30s, boot epoch advances by the old
  // uptime, and both new counters are below the old baseline.
  await send(t0 + 3600, 30, 5_000, 2_000);
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 600_000, 'the first report after reboot adopts the new baseline without crediting lifetime bytes');
  assert.equal(row.tx_bytes, 250_000);
  assert.equal(row.last_rx_bytes, 5_000, 'reboot baseline must follow the restarted counter down');
  assert.equal(row.last_tx_bytes, 2_000);
  assert.equal(row.last_uptime_sec, 30);
  assert.equal(row.last_counter_at, t0 + 3600);

  // Retrying the reboot report (same counters, a little later) is idempotent.
  await send(t0 + 3610, 40, 5_000, 2_000);
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 600_000);
  assert.equal(row.tx_bytes, 250_000);
  assert.equal(row.last_rx_bytes, 5_000);
  assert.equal(row.last_uptime_sec, 30, 'throttled idempotent retry keeps the adopted boot metadata');

  // A delayed/retried pre-reboot report that surfaces after the reset carries
  // the previous boot epoch and must not be credited as traffic on the new boot.
  const stale = await send(t0 + 3700, 103_390, 1_600_000, 2_250_000);
  assert.deepEqual(stale, { persisted: false, reason: 'stale_boot_replay' });
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 600_000);
  assert.equal(row.tx_bytes, 250_000);
  assert.equal(row.last_rx_bytes, 5_000);
  assert.equal(row.last_uptime_sec, 30);
  assert.equal(row.last_counter_at, t0 + 3600);

  // Real traffic after reboot is now counted from the low baseline instead of
  // being swallowed until it exceeds the previous boot's 1.6m bytes. The
  // regular 30-minute D1 throttle still applies to same-day writes.
  await send(t0 + 5610, 2040, 8_000, 3_500);
  row = rowOf(db, 'reboot-vps');
  assert.equal(row.rx_bytes, 603_000);
  assert.equal(row.tx_bytes, 251_500);
  assert.equal(row.last_rx_bytes, 8_000);
  assert.equal(row.last_tx_bytes, 3_500);
  assert.equal(row.last_uptime_sec, 2040);
  assert.equal(row.last_counter_at, t0 + 5610);
}

// 2. Missing uptime evidence (legacy Agent) must never trigger a guessed reset.
{
  const db = createDatabase();
  db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('legacy-vps', 1, 1)`).run();
  const env = envFor(db);
  await persistAgentTraffic(env, 'legacy-vps', { net: { rx_bytes: 1_000_000, tx_bytes: 2_000_000 }, uptime_sec: 100_000 }, t0);
  await persistAgentTraffic(env, 'legacy-vps', { net: { rx_bytes: 1_500_000, tx_bytes: 2_200_000 }, uptime_sec: 103_000 }, t0 + 3000);
  await persistAgentTraffic(env, 'legacy-vps', { net: { rx_bytes: 100, tx_bytes: 50 } }, t0 + 7200);
  const row = rowOf(db, 'legacy-vps');
  assert.equal(row.rx_bytes, 500_000);
  assert.equal(row.tx_bytes, 200_000);
  assert.equal(row.last_rx_bytes, 1_500_000, 'without uptime evidence a lower counter keeps the replay-safe high-water baseline');
  assert.equal(row.last_uptime_sec, 103_000, 'missing uptime must not erase stored boot metadata');
}

// 3. A pre-migration table without the metadata columns keeps working through
//    the legacy SQL path (no schema error, no guessed reset).
{
  const db = createDatabase({ withUptimeColumns: false });
  db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('old-schema-vps', 1, 1)`).run();
  const env = envFor(db);
  await persistAgentTraffic(env, 'old-schema-vps', { net: { rx_bytes: 1000, tx_bytes: 2000 }, uptime_sec: 100_000 }, t0);
  await persistAgentTraffic(env, 'old-schema-vps', { net: { rx_bytes: 2500, tx_bytes: 4000 }, uptime_sec: 103_600 }, t0 + 3600);
  const row = rowOf(db, 'old-schema-vps');
  assert.equal(row.rx_bytes, 1_500);
  assert.equal(row.tx_bytes, 2_000);
  assert.equal('last_uptime_sec' in row, false);
}

// 4. Period rebuild carries boot metadata so a reboot right after an admin
//    reset-day change is still detected.
{
  const db = createDatabase();
  db.prepare(`INSERT INTO targets (id, traffic_enabled, traffic_reset_day) VALUES ('rebuild-vps', 1, 1)`).run();
  const env = envFor(db);
  await persistAgentTraffic(env, 'rebuild-vps', { net: { rx_bytes: 1000, tx_bytes: 2000 }, uptime_sec: 1000 }, t0);
  await persistAgentTraffic(env, 'rebuild-vps', { net: { rx_bytes: 1500, tx_bytes: 2300 }, uptime_sec: 3000 }, t0 + 2000);
  db.prepare(`UPDATE targets SET traffic_reset_day = 2 WHERE id = 'rebuild-vps'`).run();
  const target = { ...db.prepare(`SELECT * FROM targets WHERE id = 'rebuild-vps'`).get() };
  await rebuildAgentTrafficPeriod(env, 'rebuild-vps', target, t0 + 2100);
  const rebuilt = rowOf(db, 'rebuild-vps', '2026-09-02');
  assert.equal(rebuilt.rx_bytes, 500);
  assert.equal(rebuilt.last_rx_bytes, 1500);
  assert.equal(rebuilt.last_uptime_sec, 3000, 'rebuild must carry boot evidence into the rebuilt period row');
  assert.equal(rebuilt.last_counter_at, t0 + 2000);

  await persistAgentTraffic(env, 'rebuild-vps', { net: { rx_bytes: 100, tx_bytes: 50 }, uptime_sec: 20 }, t0 + 2400);
  let row = rowOf(db, 'rebuild-vps', '2026-09-02');
  assert.equal(row.rx_bytes, 500);
  assert.equal(row.last_rx_bytes, 100, 'reboot after a period rebuild still resets the baseline');
  assert.equal(row.last_uptime_sec, 20);

  await persistAgentTraffic(env, 'rebuild-vps', { net: { rx_bytes: 500, tx_bytes: 250 }, uptime_sec: 2120 }, t0 + 4500);
  row = rowOf(db, 'rebuild-vps', '2026-09-02');
  assert.equal(row.rx_bytes, 900);
  assert.equal(row.tx_bytes, 500);
}

console.log('traffic uptime reboot tests passed');
