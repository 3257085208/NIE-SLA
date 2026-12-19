import assert from 'node:assert/strict';
import { ProbeHistoryBuffer } from '../src/probe-history-buffer.js';
import { dayFromSec, dayStartSec, nowSec } from '../src/utils.js';

// Regression coverage for ROLLUP-09: archive survival confirmation issued
// HEAD followed by GET for the same object. verifyR2Json already performs the
// validating GET, so the confirmation path must cost one Class B read (and no
// Class A write) instead of two reads.
const envBase = { INTERNAL_CRON_SECRET: 'confirm-secret', TIMEZONE_OFFSET_MINUTES: '480', PROBE_HISTORY_R2_PREFIX: 'probe-history-confirm' };
const day = '2026-09-08';
const env = { ...envBase };
const currentDay = dayFromSec(nowSec(), env);
const key = `probe-history-confirm/vps-a/${day}.json`;
const calls = { get: 0, head: 0, put: 0 };
const archive = {
  objects: new Map([[key, JSON.stringify({
    schema: 'nie-sla-probe-history-day-v1',
    target_id: 'vps-a',
    day,
    points: [{ checked_at: dayStartSec(day, env) + 60, ok: 1, latency_ms: 10, total: 1, ok_count: 1 }],
  })]]),
  async get(objectKey) {
    calls.get += 1;
    const body = this.objects.get(objectKey);
    return body == null ? null : { size: new TextEncoder().encode(body).byteLength, async json() { return JSON.parse(body); } };
  },
  async head() { calls.head += 1; return { size: 1 }; },
  async put() { calls.put += 1; return { size: 1 }; },
};
const values = new Map();
const storage = {
  async get(objectKey) { return values.get(objectKey); },
  async put(objectKey, value) { values.set(objectKey, structuredClone(value)); },
  async delete(objectKey) { values.delete(objectKey); },
  async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER } = {}) {
    return new Map([...values].filter(([objectKey]) => objectKey.startsWith(prefix)).slice(0, limit));
  },
};
await storage.put('meta', { target_id: 'vps-a', schema: 'nie-sla-probe-history-day-v1' });
await storage.put(`day:${day}`, {
  target_id: 'vps-a',
  day,
  points: [{ checked_at: dayStartSec(day, env) + 60, ok: 1, latency_ms: 10, total: 1, ok_count: 1 }],
  archived_at: nowSec() - 7200,
  confirm_fails: 0,
});
const buffer = new ProbeHistoryBuffer({ storage }, { ...env, ARCHIVE: archive });
const result = await buffer.flushCompletedDays(currentDay);
assert.equal(result.ok, true);
assert.equal(result.flushed, 1, 'a confirmed old archive releases its hot DO row');
assert.equal(await storage.get(`day:${day}`), undefined);
assert.equal(calls.put, 0, 'confirmation must not rewrite the archive');
assert.equal(calls.get, 1, 'confirmation must issue exactly one validating GET');
assert.equal(calls.head, 0, 'confirmation must not pay a redundant HEAD before the GET');

console.log('probe history confirmation single-read tests passed');
