import assert from 'node:assert/strict';
import { ProbeHistoryBuffer, PROBE_HISTORY_HUB_INSTANCE } from '../src/probe-history-buffer.js';
import { dayFromSec, dayStartSec, nowSec } from '../src/utils.js';

const now = nowSec();
const env = { INTERNAL_CRON_SECRET: 'hub-test-secret', TIMEZONE_OFFSET_MINUTES: '480', PROBE_HISTORY_R2_PREFIX: 'probe-history-hub-test' };
const currentDay = dayFromSec(now, env);

const storage = memoryStorage();
const archive = memoryR2();
const hub = new ProbeHistoryBuffer({ storage, id: { name: PROBE_HISTORY_HUB_INSTANCE } }, { ...env, ARCHIVE: archive });

// One batch append carries every due target; storage stays per target.
await hub.append({
  targets: [
    { target_id: 'vps-a', writes: [{ day: currentDay, point: { checked_at: now - 10, ok: 1, latency_ms: 11, total: 1, ok_count: 1 } }] },
    { target_id: 'vps-b', writes: [{ day: currentDay, point: { checked_at: now - 10, ok: 0, error: '连接失败', total: 1, ok_count: 0 } }] },
  ],
});
assert.equal(hub.memDays.size, 2, 'hub buffers one in-memory entry per target');
await hub.alarm();
const storageKeys = [...(await storage.list({ prefix: 'd:' })).keys()];
assert.equal(storageKeys.length, 2, 'hub persists one scoped key per target');
assert.ok(storageKeys.every(key => key.includes('|')), 'hub day keys embed the target id');
const readA = await hub.read({ targetId: 'vps-a', fromDay: currentDay, toDay: currentDay, since: now - 3600, until: now });
const readB = await hub.read({ targetId: 'vps-b', fromDay: currentDay, toDay: currentDay, since: now - 3600, until: now });
assert.deepEqual(readA.points.map(point => point.latency_ms), [11], 'a hub read must only return the requested target');
assert.deepEqual(readB.points.map(point => point.ok), [0]);
assert.equal((await hub.read({ fromDay: currentDay, toDay: currentDay, since: now - 3600, until: now })).points.length, 0, 'hub reads require an explicit target');

// A completed day archives one R2 object per target and releases the keys.
const previousDay = dayFromSec(now - 86400, env);
await hub.append({
  targets: [
    { target_id: 'vps-a', writes: [{ day: previousDay, point: { checked_at: now - 86400 + 60, ok: 1, latency_ms: 20, total: 1, ok_count: 1 } }] },
    { target_id: 'vps-b', writes: [{ day: previousDay, point: { checked_at: now - 86400 + 60, ok: 1, latency_ms: 30, total: 1, ok_count: 1 } }] },
  ],
});
await hub.alarm();
assert.equal(archive.puts, 2, 'each target archives its own completed-day object');
assert.match([...archive.objects.keys()].sort()[0], /probe-history-hub-test\/vps-a\//);
for (const key of [...(await storage.list({ prefix: 'd:' })).keys()]) {
  const value = await storage.get(key);
  await storage.put(key, { ...value, archived_at: nowSec() - 3600 });
}
await hub.alarm();
assert.equal((await storage.list({ prefix: 'd:' })).size, 4, 'archived hub days stay hot inside the public read window');
const stillReadable = await hub.read({ targetId: 'vps-a', fromDay: previousDay, toDay: currentDay, since: now - 3 * 86400, until: now });
assert.deepEqual(stillReadable.points.map(point => point.latency_ms), [20, 11], 'hub history reads merge archived and hot days per target');

// Migration: the first hub use imports the legacy per-target storage, then
// drops the legacy instance; later calls must not export again.
const migrationStorage = memoryStorage();
const migrationArchive = memoryR2();
const legacyStorage = memoryStorage();
const legacyBuffer = new ProbeHistoryBuffer({ storage: legacyStorage }, env);
await legacyBuffer.append({
  target_id: 'vps-old',
  writes: [{ day: currentDay, point: { checked_at: now - 30, ok: 1, latency_ms: 42, total: 1, ok_count: 1 } }],
});
await legacyStorage.put(`dead-letter:day:${previousDay}`, {
  target_id: 'vps-old', day: previousDay, points: [{ checked_at: now - 86400 + 90, ok: 0, error: '连接失败', total: 1, ok_count: 0 }], dead_letter: true, saved_at: '2026-09-16T00:00:00.000Z',
});
let exportCalls = 0;
const migrationHub = new ProbeHistoryBuffer(
  { storage: migrationStorage, id: { name: PROBE_HISTORY_HUB_INSTANCE } },
  {
    ...env,
    ARCHIVE: migrationArchive,
    PROBE_HISTORY: {
      idFromName(name) { return name; },
      get() {
        return {
          fetch(input, init) {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname === '/export') exportCalls += 1;
            return legacyBuffer.fetch(request);
          },
        };
      },
    },
  },
);
await migrationHub.append({
  target_id: 'vps-old',
  writes: [{ day: currentDay, point: { checked_at: now - 40, ok: 1, latency_ms: 43, total: 1, ok_count: 1 } }],
});
const migrated = await migrationHub.read({ targetId: 'vps-old', fromDay: currentDay, toDay: currentDay, since: now - 3600, until: now });
assert.deepEqual(migrated.points.map(point => point.latency_ms), [43, 42], 'legacy points must migrate into the hub before new appends read back');
assert.equal(exportCalls, 1, 'migration runs once per target');
assert.equal((await legacyStorage.list()).size, 0, 'the legacy per-target buffer is dropped after migration');
const migratedDead = await migrationHub.listDeadLetters('vps-old');
assert.equal(migratedDead.dead_letters.length, 1, 'legacy dead-letters migrate with the target buffer');
assert.equal(migratedDead.dead_letters[0].target_id, 'vps-old');
await migrationHub.append({
  target_id: 'vps-old',
  writes: [{ day: currentDay, point: { checked_at: now - 50, ok: 1, latency_ms: 44, total: 1, ok_count: 1 } }],
});
assert.equal(exportCalls, 1, 'a migrated target must not export again');

// Late buffered points for a completed day must merge with the hot row that
// each target already persisted, both in DO storage and in that target's R2
// archive, and refresh the archive confirmation metadata.
const mergeStorage = memoryStorage();
const mergeArchive = memoryR2();
const mergeHub = new ProbeHistoryBuffer(
  { storage: mergeStorage, id: { name: PROBE_HISTORY_HUB_INSTANCE } },
  { ...env, ARCHIVE: mergeArchive },
);
const prevStart = dayStartSec(previousDay, env);
const staleArchivedAt = nowSec() - 7200;
await mergeStorage.put(`d:vps-a|${previousDay}`, {
  target_id: 'vps-a',
  day: previousDay,
  points: [{ checked_at: prevStart + 60, ok: 1, latency_ms: 11, total: 1, ok_count: 1 }],
  archived_at: staleArchivedAt,
  confirm_fails: 2,
});
await mergeStorage.put(`d:vps-b|${previousDay}`, {
  target_id: 'vps-b',
  day: previousDay,
  points: [{ checked_at: prevStart + 75, ok: 1, latency_ms: 13, total: 1, ok_count: 1 }],
  archived_at: staleArchivedAt,
  confirm_fails: 5,
});
await mergeHub.append({
  targets: [
    { target_id: 'vps-a', writes: [{ day: previousDay, point: { checked_at: prevStart + 120, ok: 1, latency_ms: 22, total: 1, ok_count: 1 } }] },
    { target_id: 'vps-b', writes: [{ day: previousDay, point: { checked_at: prevStart + 135, ok: 1, latency_ms: 33, total: 1, ok_count: 1 } }] },
  ],
});
const mergeBefore = nowSec();
await mergeHub.flushMemDays();
assert.equal(mergeHub.memDays.size, 0, 'merged hub mem days must be released after flush');
assert.equal(mergeArchive.puts, 2, 'each target archives once with its full merged day');
for (const [target, expected] of [
  ['vps-a', [[prevStart + 60, 11], [prevStart + 120, 22]]],
  ['vps-b', [[prevStart + 75, 13], [prevStart + 135, 33]]],
]) {
  const row = await mergeStorage.get(`d:${target}|${previousDay}`);
  assert.deepEqual(row.points.map(point => [point.checked_at, point.last_latency_ms]), expected,
    `hub flush must merge existing storage points for ${target}`);
  assert.ok(row.archived_at >= mergeBefore && row.archived_at <= nowSec(), `hub flush must stamp a fresh archived_at for ${target}`);
  assert.equal(row.confirm_fails, 0, `hub flush must clear confirm_fails for ${target}`);
  assert.equal(row.target_id, target);
  assert.equal(row.day, previousDay);
  const archived = JSON.parse(mergeArchive.objects.get(`probe-history-hub-test/${target}/${previousDay}.json`));
  assert.equal(archived.target_id, target);
  assert.equal(archived.day, previousDay);
  assert.deepEqual(archived.points.map(point => [point.checked_at, point.last_latency_ms]), expected,
    `hub archive must contain the complete merged day for ${target}`);
}
const mergedRead = await mergeHub.read({
  targetId: 'vps-a', fromDay: previousDay, toDay: previousDay, since: prevStart, until: prevStart + 86_399,
});
assert.deepEqual(mergedRead.points.map(point => [point.checked_at, point.latency_ms]), [[prevStart + 60, 11], [prevStart + 120, 22]]);

// Archive retry accounting is per target, not per day: failures, successful
// writes and dead-letter cleanup for one target must never advance or erase
// another target's state for the same day.
const attemptStorage = memoryStorage();
const attemptArchive = memoryR2();
const attemptDay = previousDay;
const attemptHub = new ProbeHistoryBuffer(
  { storage: attemptStorage, id: { name: PROBE_HISTORY_HUB_INSTANCE } },
  { ...env, ARCHIVE: attemptArchive },
);
await attemptStorage.put(`d:vps-a|${attemptDay}`, {
  target_id: 'vps-a',
  day: attemptDay,
  points: [{ checked_at: prevStart + 200, ok: 1, latency_ms: 20, total: 1, ok_count: 1 }],
});
await attemptStorage.put(`d:vps-b|${attemptDay}`, {
  target_id: 'vps-b',
  day: attemptDay,
  points: [{ checked_at: prevStart + 220, ok: 1, latency_ms: 21, total: 1, ok_count: 1 }],
});
const attemptKeyA = `vps-a|${attemptDay}`;
const attemptKeyB = `vps-b|${attemptDay}`;
attemptArchive.failTargets.add('vps-a');
attemptArchive.failTargets.add('vps-b');
const bothFailOnce = await attemptHub.flushCompletedDays(currentDay);
assert.equal(bothFailOnce.confirm_pending, true);
assert.equal(attemptHub.archiveAttempts.get(attemptKeyA), 1, 'the first failed archive attempt is tracked under target A + day');
assert.equal(attemptHub.archiveAttempts.get(attemptKeyB), 1, 'target B gets its own first failed archive attempt');
assert.equal(attemptHub.archiveAttempts.has(attemptDay), false, 'archive attempts must never be keyed by day alone');
assert.ok(await attemptStorage.get(`d:vps-a|${attemptDay}`));
assert.ok(await attemptStorage.get(`d:vps-b|${attemptDay}`));

// A recovers and archives successfully; B still fails. A's success cleanup
// must leave B's attempt count intact so B only reaches two failures.
attemptArchive.failTargets.delete('vps-a');
const secondRound = await attemptHub.flushCompletedDays(currentDay);
assert.equal(secondRound.confirm_pending, true);
assert.equal(attemptHub.archiveAttempts.has(attemptKeyA), false, 'a successful archive clears only its own attempt counter');
assert.equal(attemptHub.archiveAttempts.get(attemptKeyB), 2, 'target A success must not erase target B failure count');
assert.equal(attemptHub.archiveAttempts.size, 1);
const rowA = await attemptStorage.get(`d:vps-a|${attemptDay}`);
const rowB = await attemptStorage.get(`d:vps-b|${attemptDay}`);
assert.ok(rowA?.archived_at, 'target A records its successful archive confirmation');
assert.equal(rowA.confirm_fails, 0);
assert.ok(rowB, 'target B remains hot after only two of its own failures');
assert.ok(!rowB.archived_at, 'failed target B must not look archived');
assert.equal(await attemptStorage.get(`dl:vps-b|${attemptDay}`), undefined, 'target B must not be dead-lettered early by target A failures');

// B also recovers on its third own failure budget; success clears its key.
attemptArchive.failTargets.clear();
await attemptHub.flushCompletedDays(currentDay);
const recoveredB = await attemptStorage.get(`d:vps-b|${attemptDay}`);
assert.ok(recoveredB?.archived_at, 'recovered target B archives successfully');
assert.equal(recoveredB.confirm_fails, 0);
assert.equal(attemptHub.archiveAttempts.size, 0, 'successful archive attempts clear their full attempt keys');
assert.equal((await attemptStorage.list({ prefix: 'dl:' })).size, 0, 'no dead letters are created when every target recovers in time');

console.log('probe history hub tests passed');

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
    failTargets: new Set(),
    async get(key) {
      const body = this.objects.get(key);
      return body == null ? null : { async json() { return JSON.parse(body); } };
    },
    async put(key, body) {
      this.puts += 1;
      for (const target of this.failTargets) {
        if (String(key).includes(`/${target}/`)) throw new Error('injected archive outage');
      }
      this.objects.set(key, String(body));
    },
    async head(key) {
      const body = this.objects.get(key);
      return body == null ? null : { size: new TextEncoder().encode(body).byteLength };
    },
  };
}
