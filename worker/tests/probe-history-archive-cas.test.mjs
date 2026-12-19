import assert from 'node:assert/strict';
import { ProbeHistoryBuffer, PROBE_HISTORY_HUB_INSTANCE } from '../src/probe-history-buffer.js';

// Regression coverage for ROLLUP-03: the shared hub and a legacy per-target
// instance (or a retried flush vs. migration) can merge the same target/day R2
// object concurrently. The unconditional R2 PUT used to let the late writer
// replace the archive with its stale snapshot, dropping the other writer's
// probe points. The archive merge is now an ETag conditional read-modify-write.
const day = '2026-09-10';
const base = 1_789_000_000;
const existing = { checked_at: base, ok: 1, latency_ms: 5, total: 1, ok_count: 1 };
const fromHub = { checked_at: base + 60, ok: 1, latency_ms: 11, total: 1, ok_count: 1 };
const fromLegacy = { checked_at: base + 120, ok: 1, latency_ms: 22, total: 1, ok_count: 1 };
const key = `probe-history-cas/vps-a/${day}.json`;

function conditionalArchive() {
  const objects = new Map();
  const calls = { get: 0, put: 0, conflicts: 0 };
  let version = 0;
  let gateReads = 0;
  let releaseGate = null;
  let gate = Promise.resolve();
  const archive = {
    objects, calls,
    armReadRace(count = 2) {
      gateReads = count;
      gate = new Promise((resolve) => { releaseGate = resolve; });
    },
    async get(objectKey) {
      calls.get += 1;
      const current = objects.get(objectKey);
      const snapshot = current ? { bytes: current.bytes, etag: current.etag } : null;
      if (gateReads > 0) {
        gateReads -= 1;
        if (gateReads === 0) releaseGate();
        await gate;
      }
      if (!snapshot) return null;
      return {
        size: snapshot.bytes.byteLength,
        etag: snapshot.etag,
        async arrayBuffer() { return snapshot.bytes.buffer.slice(snapshot.bytes.byteOffset, snapshot.bytes.byteOffset + snapshot.bytes.byteLength); },
        async json() { return JSON.parse(new TextDecoder().decode(snapshot.bytes)); },
      };
    },
    async put(objectKey, body, options = {}) {
      calls.put += 1;
      const current = objects.get(objectKey);
      const onlyIf = options?.onlyIf;
      if (onlyIf && typeof onlyIf === 'object') {
        if (onlyIf.etagMatches != null && (!current || current.etag !== onlyIf.etagMatches)) {
          calls.conflicts += 1;
          return null;
        }
        if (onlyIf.etagDoesNotMatch === '*' && current) {
          calls.conflicts += 1;
          return null;
        }
      }
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      const etag = `archive-${++version}`;
      objects.set(objectKey, { bytes, etag });
      return { size: bytes.byteLength, etag };
    },
  };
  return archive;
}

function memoryStorage() {
  const values = new Map();
  return {
    async get(objectKey) { return values.get(objectKey); },
    async put(objectKey, value) { values.set(objectKey, structuredClone(value)); },
    async delete(objectKey) { values.delete(objectKey); },
    async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER } = {}) {
      return new Map([...values].filter(([objectKey]) => objectKey.startsWith(prefix)).slice(0, limit));
    },
  };
}

const archive = conditionalArchive();
archive.objects.set(key, {
  bytes: new TextEncoder().encode(JSON.stringify({
    schema: 'nie-sla-probe-history-day-v1',
    target_id: 'vps-a',
    day,
    updated_at: '2026-09-09T00:00:00.000Z',
    points: [existing],
  })),
  etag: 'archive-initial',
});
const env = {
  ARCHIVE: archive,
  TIMEZONE_OFFSET_MINUTES: '480',
  PROBE_HISTORY_R2_PREFIX: 'probe-history-cas',
};
const hub = new ProbeHistoryBuffer({ storage: memoryStorage(), id: { name: PROBE_HISTORY_HUB_INSTANCE } }, env);
const legacy = new ProbeHistoryBuffer({ storage: memoryStorage() }, env);
archive.armReadRace(2);
await Promise.all([
  hub.mergeArchiveDay('vps-a', day, [fromHub]),
  legacy.mergeArchiveDay('vps-a', day, [fromLegacy]),
]);
assert.ok(archive.calls.conflicts >= 1, 'the stale archive writer must conflict on ETag and retry');
assert.equal(archive.calls.put, 3, 'initial race (one winner), one conflict, one merged retry');
const stored = JSON.parse(new TextDecoder().decode(archive.objects.get(key).bytes));
assert.deepEqual(stored.points.map(point => point.checked_at), [existing.checked_at, fromHub.checked_at, fromLegacy.checked_at],
  'both concurrent writers probe points and the pre-existing archive must survive');
assert.equal(stored.schema, 'nie-sla-probe-history-day-v1');
assert.equal(stored.target_id, 'vps-a');
assert.equal(stored.day, day);

console.log('probe history archive CAS tests passed');
