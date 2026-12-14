import assert from 'node:assert/strict';
import { ProbeHistoryBuffer } from '../src/probe-history-buffer.js';
import { dayFromSec, dayStartSec, nowSec } from '../src/utils.js';

const now = nowSec();
const currentDay = dayFromSec(now, { TIMEZONE_OFFSET_MINUTES: '480' });
const previousDay = dayFromSec(now - 86400, { TIMEZONE_OFFSET_MINUTES: '480' });
const storage = memoryStorage();
const archive = memoryR2();
const env = { ARCHIVE: archive, TIMEZONE_OFFSET_MINUTES: '480', PROBE_HISTORY_R2_PREFIX: 'probe-history-test' };
const buffer = new ProbeHistoryBuffer({ storage }, env);

await buffer.append({
  target_id: 'vps-a',
  writes: [
    { day: currentDay, point: { checked_at: now - 20, ok: 1, latency_ms: 20, total: 1, ok_count: 1, probe_region: 'auto' } },
    { day: currentDay, point: { checked_at: now - 20, ok: 1, latency_ms: 22, total: 1, ok_count: 1, probe_region: 'auto' } },
  ],
});

const current = await buffer.read({ fromDay: currentDay, toDay: currentDay, since: now - 3600, until: now });
assert.equal(current.points.length, 1, 'same bucket retries must replace the previous point');
assert.equal(current.points[0].latency_ms, 22);

await buffer.append({
  target_id: 'vps-a',
  writes: [{ day: previousDay, point: { checked_at: now - 86400 + 60, ok: 0, error: '连接失败', total: 1, ok_count: 0 } }],
});
await buffer.alarm();
assert.equal(archive.puts, 1, 'completed days must use one R2 object');
const pendingDay = await storage.get(`day:${previousDay}`);
assert.ok(pendingDay?.archived_at, 'archived days must await survival confirmation before release');
await storage.put(`day:${previousDay}`, { ...pendingDay, archived_at: nowSec() - 3600 });
await buffer.alarm();
assert.ok(await storage.get(`day:${previousDay}`), 'days inside the read window must stay hot for the public history');
assert.equal((await storage.list({ prefix: 'day:' })).size, 2, 'the current day plus the read-window day remain hot');

const history = await buffer.read({ fromDay: previousDay, toDay: currentDay, since: now - 2 * 86400, until: now });
assert.deepEqual(history.points.map(point => point.checked_at), [now - 86400 + 60, now - 20]);
assert.equal(history.points[0].missed, false);

const summary = await buffer.summary(currentDay, now);
assert.deepEqual(summary, { ok: true, day: currentDay, total: 1, ok_count: 1, sum_latency_ms: 22 });

const corruptStorage = memoryStorage();
const corruptArchive = memoryR2();
corruptArchive.objects.set(`probe-history-test/vps-corrupt/${previousDay}.json`, '{bad-json');
const corruptBuffer = new ProbeHistoryBuffer({ storage: corruptStorage }, { ...env, ARCHIVE: corruptArchive });
await corruptBuffer.append({
  target_id: 'vps-corrupt',
  writes: [{ day: previousDay, point: { checked_at: now - 86400 + 120, ok: 1, latency_ms: 10 } }],
});
// A corrupt archive object must not break the alarm chain: the alarm resolves
// without throwing, the corrupt history is never overwritten, and the failing
// day is moved to durable dead-letter storage instead of being dropped.
await corruptBuffer.alarm();
assert.equal(corruptArchive.puts, 0, 'corrupt history must not be overwritten');
await corruptBuffer.alarm();
await corruptBuffer.alarm();
assert.equal(corruptArchive.puts, 0, 'corrupt history must never be overwritten by retries');
await corruptBuffer.alarm();
assert.equal(corruptBuffer.memDays.size, 0, 'a permanently failing day must leave memory after durable dead-letter handoff');
const deadLetter = await corruptStorage.get(`dead-letter:day:${previousDay}`);
assert.equal(deadLetter?.dead_letter, true, 'a permanently failing day must be retained durably');
assert.equal(deadLetter?.points?.length, 1, 'dead-letter storage must retain the failed point');
const recovered = await corruptBuffer.read({ fromDay: previousDay, toDay: previousDay, since: now - 2 * 86400, until: now });
assert.equal(recovered.points.length, 1, 'dead-letter points must remain readable while the archive is corrupt');

// --- hub migration and dead-letter drain regressions (v1.1.80) ----------------
const unavailableLegacy = {
  idFromName: (name) => name,
  get: () => ({ async fetch() { return new Response('legacy unavailable', { status: 503 }); } }),
};
const failedMigrationStorage = memoryStorage();
const failedMigrationHub = new ProbeHistoryBuffer(
  { id: { name: 'probe-history-hub' }, storage: failedMigrationStorage },
  { ...env, PROBE_HISTORY: unavailableLegacy },
);
await failedMigrationHub.ensureLegacyBufferMigrated('vps-a');
assert.equal(
  await failedMigrationStorage.get('migrated:vps-a'),
  undefined,
  'a failed legacy export must not be recorded as migrated',
);

const readyLegacy = {
  idFromName: (name) => name,
  get: () => ({
    async fetch(url) {
      if (String(url).endsWith('/export')) {
        return Response.json({
          days: [{ day: previousDay, points: [{ checked_at: now - 86400 + 120, ok: 1, latency_ms: 9 }] }],
          dead_letters: [],
        });
      }
      return Response.json({ ok: true });
    },
  }),
};
const readyMigrationStorage = memoryStorage();
const readyMigrationHub = new ProbeHistoryBuffer(
  { id: { name: 'probe-history-hub' }, storage: readyMigrationStorage },
  { ...env, PROBE_HISTORY: readyLegacy },
);
await readyMigrationHub.ensureLegacyBufferMigrated('vps-b');
assert.ok(await readyMigrationStorage.get('migrated:vps-b'), 'a successful legacy export must be recorded as migrated');
const migratedPoints = readyMigrationHub.memDays.get(`vps-b|${previousDay}`) || [];
assert.equal(migratedPoints.length, 1, 'migrated points must land in the hub buffer');
assert.equal(migratedPoints[0].last_latency_ms, 9);

const drainStorage = memoryStorage();
await drainStorage.put(`dl:vps-a|${previousDay}`, { target_id: 'vps-a', day: previousDay, points: [{ checked_at: now - 86400 + 60, ok: 1, latency_ms: 5 }], dead_letter: true });
await drainStorage.put(`dl:vps-b|${previousDay}`, { target_id: 'vps-b', day: previousDay, points: [{ checked_at: now - 86400 + 90, ok: 1, latency_ms: 6 }], dead_letter: true });
const drainHub = new ProbeHistoryBuffer(
  { id: { name: 'probe-history-hub' }, storage: drainStorage },
  { ...env, ARCHIVE: memoryR2() },
);
const drainResult = await drainHub.flushCompletedDays(currentDay);
assert.equal(drainResult.replayed, 2, 'maintenance must replay hub dead letters from every target');
assert.equal(drainResult.dead_letters_pending, false, 'a fully drained backlog must report no pending dead letters');
assert.equal((await drainStorage.list({ prefix: 'dl:' })).size, 0, 'replayed hub dead letters must be removed');

// A day that was already persisted as a hot row before rollover must be merged
// with late buffered points after rollover, not overwritten by the new points.
// Both the hot row and the archive retain the complete deduplicated day, and a
// successful archive refresh resets confirmation metadata.
const mergeStorage = memoryStorage();
const mergeArchive = memoryR2();
const mergeEnv = { ...env, ARCHIVE: mergeArchive, PROBE_HISTORY_R2_PREFIX: 'probe-history-merge-test' };
const mergeBuffer = new ProbeHistoryBuffer({ storage: mergeStorage }, mergeEnv);
const prevStart = dayStartSec(previousDay, env);
const staleArchivedAt = nowSec() - 7200;
await mergeStorage.put(`day:${previousDay}`, {
  schema: 'nie-sla-probe-history-day-v1',
  target_id: 'vps-merge',
  day: previousDay,
  points: [
    { checked_at: prevStart + 60, ok: 1, latency_ms: 10, total: 1, ok_count: 1 },
    { checked_at: prevStart + 120, ok: 1, latency_ms: 11, total: 1, ok_count: 1 },
  ],
  archived_at: staleArchivedAt,
  confirm_fails: 6,
});
await mergeBuffer.append({
  target_id: 'vps-merge',
  writes: [
    { day: previousDay, point: { checked_at: prevStart + 120, ok: 1, latency_ms: 22, total: 1, ok_count: 1 } },
    { day: previousDay, point: { checked_at: prevStart + 180, ok: 1, latency_ms: 30, total: 1, ok_count: 1 } },
  ],
});
const mergeBefore = nowSec();
await mergeBuffer.flushMemDays();
const expectedMerged = [[prevStart + 60, 10], [prevStart + 120, 22], [prevStart + 180, 30]];
assert.equal(mergeBuffer.memDays.size, 0, 'flushed cross-day points must leave the memory queue');
assert.equal(mergeArchive.puts, 1, 'the completed day is archived once');
const mergeArchiveKey = `probe-history-merge-test/vps-merge/${previousDay}.json`;
const archivedDay = JSON.parse(mergeArchive.objects.get(mergeArchiveKey));
assert.equal(archivedDay.target_id, 'vps-merge');
assert.equal(archivedDay.day, previousDay);
assert.deepEqual(archivedDay.points.map(point => [point.checked_at, point.last_latency_ms]), expectedMerged,
  'archive must contain existing hot points merged with late buffered points');
const mergedRow = await mergeStorage.get(`day:${previousDay}`);
assert.deepEqual(mergedRow.points.map(point => [point.checked_at, point.last_latency_ms]), expectedMerged,
  'flushMemDays must merge the existing storage row instead of replacing its points');
assert.equal(mergedRow.target_id, 'vps-merge');
assert.equal(mergedRow.day, previousDay);
assert.ok(mergedRow.archived_at > staleArchivedAt && mergedRow.archived_at >= mergeBefore && mergedRow.archived_at <= nowSec(),
  'a cross-day archive write must stamp a fresh archived_at');
assert.equal(mergedRow.confirm_fails, 0, 'a successful cross-day archive must reset confirm_fails');
const mergedHistory = await mergeBuffer.read({
  fromDay: previousDay, toDay: previousDay, since: prevStart, until: prevStart + 86_399,
});
assert.deepEqual(mergedHistory.points.map(point => [point.checked_at, point.latency_ms]), expectedMerged,
  'read-back must expose the full merged day');

console.log('probe history buffer tests passed');

function memoryStorage() {
  const values = new Map();
  let alarm = null;
  return {
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async deleteAll() { values.clear(); alarm = null; },
    async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER } = {}) {
      return new Map([...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit));
    },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
  };
}

function memoryR2() {
  return {
    objects: new Map(),
    puts: 0,
    async get(key) {
      const body = this.objects.get(key);
      return body == null ? null : { async json() { return JSON.parse(body); } };
    },
    async put(key, body) {
      this.puts += 1;
      this.objects.set(key, String(body));
    },
  };
}
