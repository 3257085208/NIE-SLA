import assert from 'node:assert/strict';
import { appendAgentR2HistoryPoints, appendR2HistoryPoints, readAgentR2History, readR2History } from '../src/storage.js';

// Regression coverage for ROLLUP-10: per-day agent/target R2 history is a
// read-modify-write JSON object. A lock lease that expires (or any two callers
// appending concurrently) used to let the later unconditional PUT drop the
// other writer's points. Appends now merge through the ETag CAS helper.
function conditionalArchive() {
  const objects = new Map();
  const calls = { get: 0, put: 0, conflicts: 0 };
  let version = 0;
  let gateReads = 0;
  let releaseGate = null;
  let gate = Promise.resolve();
  return {
    objects, calls,
    armReadRace(count = 2) {
      gateReads = count;
      gate = new Promise((resolve) => { releaseGate = resolve; });
    },
    async get(key) {
      calls.get += 1;
      const current = objects.get(key);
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
    async put(key, body, options = {}) {
      calls.put += 1;
      const current = objects.get(key);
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
      const etag = `history-${++version}`;
      objects.set(key, { bytes, etag });
      return { size: bytes.byteLength, etag };
    },
  };
}

const day = '2026-09-10';
const envBase = { TIMEZONE_OFFSET_MINUTES: '480', R2_HISTORY_POINTS_PER_DAY: '288' };
const target = { id: 'vps-a' };

{
  const archive = conditionalArchive();
  const env = { ...envBase, ARCHIVE: archive };
  archive.armReadRace(2);
  await Promise.all([
    appendAgentR2HistoryPoints(env, 'agent-a', target, day, [{ checked_at: 1790000060, ok: 1, latency_ms: 11, total: 1, ok_count: 1 }]),
    appendAgentR2HistoryPoints(env, 'agent-a', target, day, [{ checked_at: 1790000120, ok: 1, latency_ms: 22, total: 1, ok_count: 1 }]),
  ]);
  assert.ok(archive.calls.conflicts >= 1, 'second concurrent append must retry after ETag conflict');
  const points = await readAgentR2History(env, 'agent-a', 'vps-a', day);
  assert.deepEqual(points.map(point => point.checked_at), [1790000060, 1790000120], 'both concurrent agent history appends must survive');
  const stored = JSON.parse(new TextDecoder().decode(archive.objects.get(`agent-history/agent-a/${day}/vps-a.json`).bytes));
  assert.equal(stored.agent_id, 'agent-a');
  assert.equal(stored.source, 'external-agent');
}

{
  const archive = conditionalArchive();
  const env = { ...envBase, ARCHIVE: archive };
  archive.armReadRace(2);
  await Promise.all([
    appendR2HistoryPoints(env, target, day, [{ checked_at: 1790000180, ok: 1, latency_ms: 33, total: 1, ok_count: 1 }]),
    appendR2HistoryPoints(env, target, day, [{ checked_at: 1790000240, ok: 1, latency_ms: 44, total: 1, ok_count: 1 }]),
  ]);
  assert.ok(archive.calls.conflicts >= 1);
  const points = await readR2History(env, 'vps-a', day);
  assert.deepEqual(points.map(point => point.checked_at), [1790000180, 1790000240], 'both concurrent target history appends must survive');
}

console.log('storage history append CAS tests passed');
