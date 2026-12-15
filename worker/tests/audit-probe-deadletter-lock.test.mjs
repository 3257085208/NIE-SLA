// Regression coverage for NIE-P2-14: dead-letter replay/drain must acquire the
// same write lock as alarm flushes so concurrent R2 read-modify-write cycles
// cannot overwrite each other and lose probe points.
import assert from 'node:assert/strict';
import { ProbeHistoryBuffer } from '../src/probe-history-buffer.js';
import { internalRequestHeaders } from '../src/auth.js';
import { dayFromSec, nowSec } from '../src/utils.js';

const day = '2026-09-10';
const base = 1_789_000_000; // 2026-09-10 in UTC+8
const flushPoint = { checked_at: base + 60, ok: 1, latency_ms: 11, total: 1, ok_count: 1 };
const deadPoint = { checked_at: base + 120, ok: 1, latency_ms: 22, total: 1, ok_count: 1 };
const existingPoint = { checked_at: base, ok: 1, latency_ms: 5, total: 1, ok_count: 1 };
const baseEnv = { INTERNAL_CRON_SECRET: 'test-secret', TIMEZONE_OFFSET_MINUTES: '480', PROBE_HISTORY_R2_PREFIX: 'probe-history-lock-test' };
const currentDay = dayFromSec(nowSec(), baseEnv);
assert.ok(day < currentDay, 'fixture day must be a completed day');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dayKey = (prefix, target = 'vps-a') => `${prefix}/${target}/${day}.json`;

// --- alarm flush racing an admin replay ---------------------------------------
// The alarm pauses inside mergeArchiveDay after reading the archive. Without
// the shared lock the replay runs against the same stale snapshot, writes only
// the dead-letter point, and the flush then overwrites it with only the hot-row
// point. With the lock the replay waits, and only one path replays the entry.
{
  const storage = memoryStorage();
  const archive = memoryArchive();
  const env = { ...baseEnv, ARCHIVE: archive, PROBE_HISTORY_R2_PREFIX: 'probe-history-race' };
  const buffer = new ProbeHistoryBuffer({ id: { name: 'probe-history-hub' }, storage }, env);
  await storage.put(`d:vps-a|${day}`, {
    schema: 'nie-sla-probe-history-day-v1',
    target_id: 'vps-a',
    day,
    points: [flushPoint],
    archived_at: 0,
    confirm_fails: 0,
  });
  await storage.put(`dl:vps-a|${day}`, {
    target_id: 'vps-a',
    day,
    points: [deadPoint],
    dead_letter: true,
    saved_at: '2026-09-11T00:00:00.000Z',
  });

  const gate = armReadGate(archive);
  const flushing = buffer.flushCompletedDays(currentDay);
  await gate.started;

  const headers = internalRequestHeaders(env);
  const replaying = buffer.fetch(new Request('https://nie-sla.internal/dead-letter/replay', {
    method: 'POST',
    headers,
    body: JSON.stringify({ day, target_id: 'vps-a' }),
  }));
  // Let an unlocked replay run to completion before the flush resumes. A
  // locked replay is still queued behind the flush at this point.
  await sleep(25);
  gate.release();

  const flushResult = await flushing;
  const replayResponse = await replaying;
  assert.equal(replayResponse.status, 200);
  const replayBody = await replayResponse.json();
  assert.equal(flushResult.ok, true);
  const flushedRow = await storage.get(`d:vps-a|${day}`);
  assert.ok(flushedRow?.archived_at, 'the completed hot day must still be archived and marked in flight');
  assert.equal(flushResult.replayed, 1, 'the flush drain must replay the dead-letter exactly once');
  assert.deepEqual(replayBody, { ok: true, day, replayed: false, reason: 'not_found' },
    'a replay that waited for the flush must observe the already-consumed dead-letter');
  assert.equal(await storage.get(`dl:vps-a|${day}`), undefined, 'the dead-letter is deleted only after the merge succeeds');
  const archived = JSON.parse(archive.objects.get(dayKey(env.PROBE_HISTORY_R2_PREFIX)));
  assert.deepEqual(archived.points.map((point) => [point.checked_at, point.last_latency_ms]),
    [[flushPoint.checked_at, 11], [deadPoint.checked_at, 22]],
    'archive must keep both the alarm-flushed points and the replayed dead-letter points');
}

// --- two concurrent replays of the same dead-letter ---------------------------
// Without the lock both callers read the entry before either deletes it, both
// report replayed:true and both write the archive. With the lock the second
// caller waits, re-reads inside the lock and returns a structured no-op.
{
  const storage = memoryStorage();
  const archive = memoryArchive();
  const env = { ...baseEnv, ARCHIVE: archive, PROBE_HISTORY_R2_PREFIX: 'probe-history-dup' };
  const buffer = new ProbeHistoryBuffer({ id: { name: 'probe-history-hub' }, storage }, env);
  archive.objects.set(dayKey(env.PROBE_HISTORY_R2_PREFIX), JSON.stringify({
    schema: 'nie-sla-probe-history-day-v1',
    target_id: 'vps-a',
    day,
    points: [existingPoint],
  }));
  await storage.put(`dl:vps-a|${day}`, {
    target_id: 'vps-a',
    day,
    points: [deadPoint],
    dead_letter: true,
    saved_at: '2026-09-11T00:00:00.000Z',
  });

  const gate = armReadGate(archive);
  const first = buffer.replayDeadLetter(day, 'vps-a');
  await gate.started;
  const second = buffer.replayDeadLetter(day, 'vps-a');
  await sleep(25);
  gate.release();
  const results = await Promise.all([first, second]);

  assert.deepEqual(results, [
    { ok: true, day, replayed: true, points: 1 },
    { ok: true, day, replayed: false, reason: 'not_found' },
  ], 'only the lock holder may replay and delete the dead-letter');
  assert.equal(archive.puts, 1, 'a contended replay must not issue a duplicate archive write');
  assert.equal(await storage.get(`dl:vps-a|${day}`), undefined);
  const archived = JSON.parse(archive.objects.get(dayKey(env.PROBE_HISTORY_R2_PREFIX)));
  assert.deepEqual(archived.points.map((point) => point.checked_at),
    [existingPoint.checked_at, deadPoint.checked_at],
    'replay must merge into the existing archive day, not replace it');
}

// --- a failed merge keeps the dead-letter and releases the lock ---------------
{
  const storage = memoryStorage();
  const archive = memoryArchive();
  const env = { ...baseEnv, ARCHIVE: archive, PROBE_HISTORY_R2_PREFIX: 'probe-history-fail' };
  const buffer = new ProbeHistoryBuffer({ id: { name: 'probe-history-hub' }, storage }, env);
  await storage.put(`dl:vps-a|${day}`, {
    target_id: 'vps-a',
    day,
    points: [deadPoint],
    dead_letter: true,
    saved_at: '2026-09-11T00:00:00.000Z',
  });
  const headers = internalRequestHeaders(env);
  archive.fail = true;
  const failed = await buffer.fetch(new Request('https://nie-sla.internal/dead-letter/replay', {
    method: 'POST',
    headers,
    body: JSON.stringify({ day, target_id: 'vps-a' }),
  }));
  assert.equal(failed.status, 503, 'a failed merge must surface as a retryable server error');
  assert.deepEqual(await failed.json(), { ok: false, error: 'dead-letter 重放失败，原记录仍保留' });
  assert.ok(await storage.get(`dl:vps-a|${day}`), 'failed replay must retain the source dead-letter');

  archive.fail = false;
  const retried = await buffer.replayDeadLetter(day, 'vps-a');
  assert.deepEqual(retried, { ok: true, day, replayed: true, points: 1 },
    'the write lock must be released after a failed merge so a retry can proceed');
  assert.equal(await storage.get(`dl:vps-a|${day}`), undefined);
  assert.deepEqual(JSON.parse(archive.objects.get(dayKey(env.PROBE_HISTORY_R2_PREFIX))).points.map((point) => point.checked_at),
    [deadPoint.checked_at]);
}

console.log('audit probe dead-letter lock tests passed');

function armReadGate(archive) {
  let markStarted;
  let release;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  archive.pendingGate = { markStarted, released };
  return { started, release: () => release() };
}

function memoryStorage() {
  const values = new Map();
  return {
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER } = {}) {
      return new Map([...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit));
    },
  };
}

function memoryArchive() {
  return {
    puts: 0,
    fail: false,
    pendingGate: null,
    objects: new Map(),
    async get(key) {
      // Snapshot the object before waiting: the gate simulates a slow R2 read
      // whose result becomes stale while another writer commits.
      const value = this.objects.get(key);
      const gate = this.pendingGate;
      if (gate) {
        this.pendingGate = null;
        gate.markStarted();
        await gate.released;
      }
      if (value == null) return null;
      return { json: async () => JSON.parse(value), size: new TextEncoder().encode(value).byteLength };
    },
    async head(key) {
      const value = this.objects.get(key);
      return value == null ? null : { size: new TextEncoder().encode(value).byteLength };
    },
    async put(key, value) {
      if (this.fail) throw new Error('injected archive failure');
      this.puts += 1;
      this.objects.set(key, typeof value === 'string' ? value : new TextDecoder().decode(value));
    },
  };
}
