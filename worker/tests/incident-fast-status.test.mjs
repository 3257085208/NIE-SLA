import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveCheck, buildFastStatusResult, runFastStatusTargets } from '../src/probe.js';
import { incidentWriteStatements } from '../src/admin/check-buckets.js';
import { commitR2StateSync } from '../src/probe.js';
import { createR2StateSyncSession, readR2State } from '../src/storage.js';
import { lastPersistedCheckAt } from '../src/utils.js';

// Fast status detects ok->down / down->ok between the 300s history probes.
// Its result becomes the authoritative R2 state `ok`, so the later history
// probe sees previous.ok already flipped and cannot infer the transition.
// The incident timeline must still record the outage exactly once.

function memoryDb() {
  const incidents = [];
  const appMeta = new Map();
  const buckets = new Map();
  const execute = (rawSql, args) => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO app_meta \(key, value, updated_at\) VALUES/.test(sql)) {
      const [key, value, updatedAt, expected] = args;
      const existing = appMeta.get(key);
      if (!existing || Number(existing.value) < Number(expected)) {
        appMeta.set(key, { value, updated_at: updatedAt });
        return 1;
      }
      return 0;
    }
    if (/^DELETE FROM app_meta WHERE key = \? AND value = \?/.test(sql)) {
      const [key, value] = args;
      if (appMeta.get(key)?.value === value) appMeta.delete(key);
      return 0;
    }
    if (/^INSERT OR IGNORE INTO incident_events \(id, target_id, started_at, last_checked_at, start_colo, last_error, created_at, updated_at, sort_at\) VALUES/.test(sql)) {
      const [id, targetId, startedAt, lastCheckedAt, startColo, lastError, createdAt, updatedAt, sortAt] = args;
      if (incidents.some(row => row.id === id)) return 0;
      incidents.push({ id, target_id: targetId, started_at: startedAt, last_checked_at: lastCheckedAt, start_colo: startColo, last_error: lastError, created_at: createdAt, updated_at: updatedAt, sort_at: sortAt, recovered_at: null, recover_colo: null });
      return 1;
    }
    if (/^UPDATE incident_events SET recovered_at = \?/.test(sql)) {
      const [recoveredAt, sortAt, lastCheckedAt, recoverColo, updatedAt, targetId] = args;
      let changes = 0;
      for (const row of incidents) {
        if (row.target_id !== targetId || row.recovered_at != null) continue;
        Object.assign(row, { recovered_at: recoveredAt, sort_at: sortAt, last_checked_at: lastCheckedAt, recover_colo: recoverColo, last_error: null, updated_at: updatedAt });
        changes += 1;
      }
      return changes;
    }
    if (/^INSERT OR IGNORE INTO incident_events .* WHERE NOT EXISTS/.test(sql)) {
      const [id, targetId, startedAt, lastCheckedAt, createdAt, updatedAt, sortAt, recoveredAt, recoverColo, guardTargetId, guardRecoveredAt] = args;
      if (incidents.some(row => row.id === id)) return 0;
      if (incidents.some(row => row.target_id === guardTargetId && row.recovered_at === guardRecoveredAt)) return 0;
      incidents.push({ id, target_id: targetId, started_at: startedAt, last_checked_at: lastCheckedAt, start_colo: null, last_error: null, created_at: createdAt, updated_at: updatedAt, sort_at: sortAt, recovered_at: recoveredAt, recover_colo: recoverColo });
      return 1;
    }
    if (/^UPDATE incident_events SET last_checked_at = \?/.test(sql)) {
      const [lastCheckedAt, lastError, updatedAt, targetId, cutoff, comparedError] = args;
      let changes = 0;
      for (const row of incidents) {
        if (row.target_id !== targetId || row.recovered_at != null) continue;
        if (!(row.last_checked_at == null || row.last_checked_at <= cutoff || row.last_error !== comparedError)) continue;
        Object.assign(row, { last_checked_at: lastCheckedAt, last_error: lastError, updated_at: updatedAt });
        changes += 1;
      }
      return changes;
    }
    if (/^INSERT INTO check_buckets/.test(sql)) {
      const [targetId, bucketAt, day, total, okCount, sumLatency] = args;
      buckets.set(`${targetId}|${bucketAt}`, { targetId, bucketAt: Number(bucketAt), day, total: Number(total), okCount: Number(okCount), sumLatency: Number(sumLatency) });
      return 1;
    }
    return 0;
  };
  return {
    incidents,
    prepare(sql) {
      let args = [];
      return {
        sql,
        args,
        bind(...values) { args = values; this.args = values; return this; },
        async run() { return { meta: { changes: execute(sql, this.args || args) } }; },
        async first() {
          if (/SELECT value FROM app_meta WHERE key = \?/.test(sql)) return appMeta.get((this.args || args)[0]) || null;
          if (/SUM\(CASE WHEN last_error/i.test(sql) && /FROM check_buckets/i.test(sql)) {
            // Durable bucket summary strictly before the cutoff; proves the
            // re-probe reads the replaced bucket boundary correctly.
            const [targetId, day, beforeAt] = this.args || args;
            let total = 0; let okCount = 0; let sumLatency = 0;
            for (const row of buckets.values()) {
              if (row.targetId !== targetId || row.day !== day || row.bucketAt >= Number(beforeAt)) continue;
              total += row.total; okCount += row.okCount; sumLatency += row.sumLatency;
            }
            return { total, ok_count: okCount, sum_latency_ms: sumLatency };
          }
          return null;
        },
        async all() { return { results: [] }; },
      };
    },
    async batch(statements) {
      return statements.map(statement => ({ meta: { changes: execute(statement.sql, statement.args || []) } }));
    },
  };
}

function memoryArchive() {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      const bytes = objects.get(key);
      if (bytes == null) return null;
      return { size: bytes.byteLength, async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
    },
    async put(key, body) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : (body instanceof Uint8Array ? body : new Uint8Array(body));
      objects.set(String(key), bytes);
      return { size: bytes.byteLength };
    },
    async delete(key) { objects.delete(String(key)); },
  };
}

const TZ_ENV = { TIMEZONE_OFFSET_MINUTES: '480' };
const OK = { ok: true, latency_ms: 25, status_code: 200, error: null, cf_colo: 'HKG' };
const FAIL = { ok: false, latency_ms: null, status_code: null, error: 'Unexpected HTTP 500', cf_colo: 'HKG' };

function probeEnv() {
  const db = memoryDb();
  const archive = memoryArchive();
  return {
    db,
    archive,
    env: {
      ...TZ_ENV,
      DB: db,
      ARCHIVE: archive,
      PROBE_HISTORY_BUFFER: 'false',
      PROBE_LATEST_STATUS_TO_D1: 'false',
      TARGET_SCHEDULE_FLUSH_SEC: '21600',
      FAST_STATUS_ENABLED: 'true',
      FAST_STATUS_INTERVAL_SEC: '300',
      FAST_STATUS_DOWN_INTERVAL_SEC: '120',
      INTERNAL_CRON_SECRET: 'incident-fast-status-secret',
      R2_WRITE_READBACK_EVERY: '0',
    },
  };
}

const aligned = (target, state) => ({ ...state, checked_at: lastPersistedCheckAt(target, null, state.history_checked_at) });

test('outage detected by fast status is recorded once and closed by the history probe', async () => {
  const { env, db } = probeEnv();
  const target = { id: 'vps-fast', name: 'Fast', type: 'http', url: 'https://example.com/health', method: 'GET', expected_status: '', timeout_ms: 3000, interval_sec: 300, probe_region: 'auto', enabled: 1, no_public_ip: 0, last_checked_at: 0 };
  const now = Math.floor(Date.now() / 1000);
  const first = await saveCheck(env, target, now - 600, OK, null);
  assert.equal(first.incident, 'none');
  const initialState = { schema: 'nie-sla-r2-state-v1', updated_at: new Date().toISOString(), targets: { [target.id]: first.state_update } };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 500 });
  let fastOut;
  try {
    const stateSync = createR2StateSyncSession();
    fastOut = await runFastStatusTargets(env, { skipLease: true, targetRows: [target], state: initialState, stateSync });
    assert.equal(fastOut.count, 1);
    assert.equal('incident_write' in fastOut.results[0], false, 'internal incident wiring must not leak into the public fast-status result');
    await commitR2StateSync(env, stateSync);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const fastState = (await readR2State(env)).targets[target.id];
  assert.equal(Number(fastState.ok), 0);
  assert.equal(db.incidents.length, 1, 'fast status ok->down must persist an incident row');
  assert.equal(db.incidents[0].started_at, fastState.current_outage_started_at);
  assert.equal(db.incidents[0].recovered_at, null);

  // The next history probe fails too: it must not start a second incident.
  const failAt = fastState.checked_at + 300;
  const second = await saveCheck(env, target, failAt, FAIL, aligned(target, fastState));
  assert.equal(second.incident, 'still_down');
  assert.equal(db.incidents.length, 1, 'history still_down must reuse the fast-status incident');
  assert.equal(db.incidents[0].started_at, fastState.current_outage_started_at);

  // Recovery observed by the history probe closes the same row.
  const recoverAt = failAt + 300;
  const third = await saveCheck(env, target, recoverAt, OK, aligned(target, second.state_update));
  assert.equal(third.incident, 'recovered');
  assert.equal(db.incidents.length, 1);
  assert.equal(db.incidents[0].recovered_at, recoverAt);
  assert.equal(db.incidents[0].last_error, null);
});

test('fast status records and closes an outage that both starts and recovers between history probes', async () => {
  const { env, db } = probeEnv();
  const target = { id: 'vps-blip', name: 'Blip', type: 'http', url: 'https://example.com/health', method: 'GET', expected_status: '', timeout_ms: 3000, interval_sec: 300, probe_region: 'auto', enabled: 1, no_public_ip: 0, last_checked_at: 0 };
  const base = 1_800_000_000;
  const healthy = { ...OK, target_id: target.id, checked_at: base - 300, history_checked_at: base - 300, ok: 1 };
  const down = buildFastStatusResult(target, healthy, { ...FAIL }, base);
  const up = buildFastStatusResult(target, down.state_update, { ...OK, latency_ms: 12 }, base + 120);
  assert.equal(down.incident_write?.action, 'started');
  assert.equal(up.incident_write?.action, 'recovered');
  await db.batch(incidentWriteStatements(env, target.id, down.incident_write, down.state_update.checked_at));
  assert.equal(db.incidents.length, 1);
  assert.equal(db.incidents[0].started_at, base);
  assert.equal(db.incidents[0].recovered_at, null);
  await db.batch(incidentWriteStatements(env, target.id, up.incident_write, up.state_update.checked_at));
  assert.equal(db.incidents.length, 1, 'closing an outage whose start row exists must not add a second row');
  assert.equal(db.incidents[0].started_at, base);
  assert.equal(db.incidents[0].recovered_at, base + 120);
});

test('fast-status recovery closes an incident started by an earlier history probe', async () => {
  const { env, db } = probeEnv();
  const target = { id: 'vps-mixed', name: 'Mixed', type: 'http', url: 'https://example.com/health', method: 'GET', expected_status: '', timeout_ms: 3000, interval_sec: 300, probe_region: 'auto', enabled: 1, no_public_ip: 0, last_checked_at: 0 };
  const base = 1_800_000_000;
  const healthy = await saveCheck(env, target, base - 600, OK, null);
  const failed = await saveCheck(env, target, base, FAIL, aligned(target, healthy.state_update));
  assert.equal(failed.incident, 'started');
  assert.equal(db.incidents.length, 1);
  assert.equal(db.incidents[0].started_at, base);

  const recovered = buildFastStatusResult(target, failed.state_update, { ...OK, latency_ms: 12 }, base + 120);
  assert.equal(recovered.incident_write?.action, 'recovered');
  await db.batch(incidentWriteStatements(env, target.id, recovered.incident_write, recovered.state_update.checked_at));
  assert.equal(db.incidents.length, 1, 'fast recovery must close the existing row, not duplicate it');
  assert.equal(db.incidents[0].recovered_at, base + 120);

  // The following history probe already sees previous.ok=1 and must stay a no-op.
  const later = await saveCheck(env, target, base + 600, OK, aligned(target, recovered.state_update));
  assert.equal(later.incident, 'none');
  assert.equal(db.incidents.length, 1);
  assert.equal(db.incidents[0].recovered_at, base + 120);
});

test('history recovery still closes the incident when its opening row is missing', async () => {
  const { env, db } = probeEnv();
  const target = { id: 'vps-orphan', name: 'Orphan', type: 'http', url: 'https://example.com/health', method: 'GET', expected_status: '', timeout_ms: 3000, interval_sec: 300, probe_region: 'auto', enabled: 1, no_public_ip: 0, last_checked_at: 0 };
  const base = 1_800_000_000;
  const orphanPrevious = { target_id: target.id, checked_at: base, history_checked_at: base, ok: 0, current_outage_started_at: base, last_fail_at: base, status_changed_at: base };
  const recovered = await saveCheck(env, target, base + 300, OK, aligned(target, orphanPrevious));
  assert.equal(recovered.incident, 'recovered');
  assert.equal(db.incidents.length, 1);
  assert.equal(db.incidents[0].started_at, base);
  assert.equal(db.incidents[0].recovered_at, base + 300);
});
