import assert from 'node:assert/strict';
import { ProbeHistoryBuffer } from '../src/probe-history-buffer.js';
import { dayFromSec, nowSec } from '../src/utils.js';

// Regression coverage for ROLLUP-04: retrying an append whose points are
// already durable in DO storage and archived in R2 used to call
// rememberMemDay(), which made the next alarm rewrite the full R2 archive day
// and reset archived_at. Retries must be no-ops for R2/DO write cost.
const envBase = { TIMEZONE_OFFSET_MINUTES: '480', PROBE_HISTORY_R2_PREFIX: 'probe-history-retry' };
const now = nowSec();
const previousDay = dayFromSec(now - 86400, envBase);
const point = { checked_at: now - 86400 + 60, ok: 1, latency_ms: 20, total: 1, ok_count: 1 };

function memoryStorage() {
  const values = new Map();
  let alarm = null;
  return {
    values,
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER } = {}) {
      return new Map([...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit));
    },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
  };
}

function countingArchive() {
  const objects = new Map();
  let version = 0;
  const calls = { get: 0, put: 0, head: 0 };
  return {
    objects, calls,
    async get(key) {
      calls.get += 1;
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        etag: entry.etag,
        async arrayBuffer() { return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength); },
        async json() { return JSON.parse(new TextDecoder().decode(entry.bytes)); },
      };
    },
    async put(key, body, options = {}) {
      calls.put += 1;
      const current = objects.get(key);
      const onlyIf = options?.onlyIf;
      if (onlyIf && typeof onlyIf === 'object') {
        if (onlyIf.etagMatches != null && (!current || current.etag !== onlyIf.etagMatches)) return null;
        if (onlyIf.etagDoesNotMatch === '*' && current) return null;
      }
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      const etag = `retry-${++version}`;
      objects.set(key, { bytes, etag });
      return { size: bytes.byteLength, etag };
    },
    async head(key) {
      calls.head += 1;
      const entry = objects.get(key);
      return entry ? { size: entry.bytes.byteLength, etag: entry.etag } : null;
    },
  };
}

const storage = memoryStorage();
const archive = countingArchive();
const buffer = new ProbeHistoryBuffer({ storage }, { ...envBase, ARCHIVE: archive });
const write = { day: previousDay, point };

await buffer.append({ target_id: 'vps-a', writes: [write] });
assert.equal(buffer.memDays.size, 1);
await buffer.flushMemDays();
assert.equal(archive.calls.put, 1, 'first append archives the completed day once');
assert.equal(archive.calls.head, 0, 'server-confirmed PUT result must not pay an extra HEAD');
assert.equal(archive.calls.get, 1, 'initial CAS read only; no readback GET when the PUT result is confirmed');
const archivedRow = await storage.get(`day:${previousDay}`);
assert.ok(archivedRow?.archived_at, 'completed day carries archived_at confirmation');
const firstArchivedAt = archivedRow.archived_at;
const firstPutCount = archive.calls.put;

// Network retry of the exact same write: same point/timestamp/latency.
const retry = await buffer.append({ target_id: 'vps-a', writes: [write] });
assert.equal(retry.ok, true);
assert.equal(retry.days, 1);
assert.equal(buffer.memDays.size, 0, 'an already durable retry must not enqueue a synthetic memory flush');
await buffer.flushMemDays();
await buffer.alarm();
assert.equal(archive.calls.put, firstPutCount, 'retrying an archived append must not rewrite the R2 archive day');
const afterRetryRow = await storage.get(`day:${previousDay}`);
assert.equal(afterRetryRow.archived_at, firstArchivedAt, 'retry must not reset the archive confirmation window');
const archived = JSON.parse(new TextDecoder().decode(archive.objects.get(`probe-history-retry/vps-a/${previousDay}.json`).bytes));
assert.equal(archived.points.length, 1, 'retry keeps a single deduplicated point');

console.log('probe history retry idempotency tests passed');
