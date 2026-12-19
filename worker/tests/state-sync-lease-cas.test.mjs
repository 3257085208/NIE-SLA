import assert from 'node:assert/strict';
import { mergeR2StateUpdates, readR2State } from '../src/storage.js';

// Regression coverage for ROLLUP-02: a scheduler round that stalls past the D1
// lock TTL must not overwrite target updates committed by the next round after
// the lease expired. The R2 state object is protected by an ETag conditional
// PUT, so the stale writer conflicts and re-merges against the fresh object.
function mockEnv() {
  const meta = new Map();
  const objects = new Map();
  let version = 0;
  let nextPause = false;
  let enteredResolve = null;
  let releaseResolve = null;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  const objectFor = (entry) => entry == null ? null : {
    size: entry.bytes.byteLength,
    etag: entry.etag,
    async arrayBuffer() { return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength); },
    async json() { return JSON.parse(new TextDecoder().decode(entry.bytes)); },
  };
  return {
    meta, objects,
    archiveCalls: { get: 0, put: 0, conflicts: 0 },
    armPause() { nextPause = true; },
    entered,
    release: () => releaseResolve(),
    DB: {
      prepare(sql) {
        return {
          bind(...args) { this.args = args; return this; },
          async run() {
            if (/INSERT INTO app_meta/.test(sql)) {
              const existing = meta.get(this.args[0]);
              if (existing && /ON CONFLICT/.test(sql)) {
                const expiry = Number(String(existing).split(':')[0]);
                const now = Number(this.args[2]);
                if (!(expiry < now)) return { meta: { changes: 0 } };
              }
              meta.set(this.args[0], this.args[1]);
              return { meta: { changes: 1 } };
            }
            if (/DELETE FROM app_meta/.test(sql)) {
              if (meta.get(this.args[0]) === this.args[1]) meta.delete(this.args[0]);
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (/SELECT value FROM app_meta/.test(sql)) return meta.has(this.args[0]) ? { value: meta.get(this.args[0]) } : null;
            return null;
          },
          async all() { return { results: [] }; },
        };
      },
    },
    ARCHIVE: {
      async get(key) {
        this.calls.get += 1;
        const snapshot = objects.get(key);
        const entry = snapshot ? { bytes: snapshot.bytes, etag: snapshot.etag } : null;
        if (nextPause) {
          nextPause = false;
          enteredResolve();
          await release;
        }
        return objectFor(entry);
      },
      calls: { get: 0, put: 0, conflicts: 0 },
      async put(key, body, options = {}) {
        this.calls.put += 1;
        const current = objects.get(key);
        const onlyIf = options?.onlyIf;
        if (onlyIf && typeof onlyIf === 'object') {
          if (onlyIf.etagMatches != null && (!current || current.etag !== onlyIf.etagMatches)) {
            this.calls.conflicts += 1;
            return null;
          }
          if (onlyIf.etagDoesNotMatch === '*' && current) {
            this.calls.conflicts += 1;
            return null;
          }
        }
        const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
        const etag = `state-${++version}`;
        objects.set(key, { bytes, etag });
        return { size: bytes.byteLength, etag };
      },
    },
  };
}

const env = mockEnv();
await mergeR2StateUpdates(env, [{ target_id: 't0', checked_at: 100, history_checked_at: 100, ok: 1 }]);
env.armPause();
const staleRound = mergeR2StateUpdates(env, [{ target_id: 't-stale', checked_at: 700, ok: 1 }]);
await env.entered;
// The first round's lease expires while it is stalled on the R2 read.
env.meta.set('r2_state_lock', '1:expired-token');
const freshRound = await mergeR2StateUpdates(env, [{ target_id: 't-fresh', checked_at: 800, ok: 1 }]);
assert.equal(freshRound.ok, true);
assert.equal((await readR2State(env)).targets['t-fresh'].checked_at, 800);
env.release();
const staleOutcome = await staleRound;
assert.equal(staleOutcome.ok, true, 'the stale writer must retry against the fresh ETag and merge');
assert.ok(env.ARCHIVE.calls.conflicts >= 1, 'the stale unconditional overwrite must be rejected by R2');
const finalState = await readR2State(env);
assert.equal(finalState.targets['t-fresh']?.checked_at, 800, 'the newer round target must not be lost');
assert.equal(finalState.targets['t-stale']?.checked_at, 700, 'the stale round target must still be merged after retry');
assert.equal(finalState.targets.t0?.checked_at, 100, 'existing targets must be preserved');
assert.equal(env.meta.has('r2_state_lock'), false, 'locks must still be released after CAS retries');

console.log('state sync lease CAS tests passed');
