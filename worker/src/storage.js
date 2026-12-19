import { clamp, nowSec, sanitizeId, sanitizeAgentId, dayFromSec, dayStartSec, normalizeHistoryPoint, publicCheckPoint, configuredAgents, agentSeriesEnabled, R2_STATE_SCHEMA, R2_HISTORY_SCHEMA, isMissedMonitorPoint } from './utils.js';
import { encodeJsonBody, decodeJsonBody, httpMetadataFor } from './r2-body.js';



export async function readR2Json(env, key, fallback) {
  const result = await readR2JsonResult(env, key);
  return result.ok ? (result.found ? result.value : fallback) : fallback;
}

// Archive objects are written by the Worker itself, but the S3-compatible
// surface means someone holding R2 keys could place an oversized object.
// Refuse absurd sizes before decoding them into memory.
const R2_JSON_MAX_BYTES = 32 * 1024 * 1024;

export async function readR2JsonResult(env, key) {
  if (!env.ARCHIVE) return { ok: false, error: 'missing_archive', key };
  let object;
  try { object = await env.ARCHIVE.get(key); } catch (error) {
    return { ok: false, error: String(error?.message || error), key };
  }
  if (!object) return { ok: true, found: false, value: null, key };
  const objectSize = Number(object.size || 0);
  if (objectSize > R2_JSON_MAX_BYTES) {
    return { ok: false, error: `r2_object_too_large:${objectSize}`, key };
  }
  try {
    const value = await decodeJsonBody(object);
    const etag = object.etag == null ? (object.httpEtag == null ? null : String(object.httpEtag)) : String(object.etag);
    // Keep the historical result shape for minimal bindings/test doubles that
    // do not expose an ETag. Real R2 objects always carry one, which enables
    // conditional read-modify-write in updateR2JsonWithCas.
    return {
      ok: true, found: true, value: value || null, key,
      ...(etag ? { etag } : {}),
    };
  } catch (error) {
    return { ok: false, error: String(error?.message || error), key };
  }
}

export async function readR2JsonStrict(env, key) {
  const result = await readR2JsonResult(env, key);
  if (!result.ok) throw new Error(`R2 read failed (${result.key || key}): ${result.error}`);
  return result.found ? result.value : null;
}

export async function verifyR2Json(env, key, validator = null) {
  const result = await readR2JsonResult(env, key);
  if (!result.ok) throw new Error(`R2 readback failed (${result.key || key}): ${result.error}`);
  if (!result.found) throw new Error(`R2 readback missing (${key})`);
  if (typeof validator === 'function' && !validator(result.value)) throw new Error(`R2 readback validation failed (${key})`);
  return result.value;
}

// R2 PUT is strongly consistent and already returns the persisted object
// size, so the old unconditional HEAD+GET readback only duplicated billing
// (2 Class B ops per write). Keep the PUT result size check, fall back to a
// HEAD only when the binding does not return a size, and read back every
// Nth write as a sampling tripwire (R2_WRITE_READBACK_EVERY, default 50; 0
// disables sampling).
let r2WriteReadbackCounter = 0;

function r2WriteReadbackEvery(env) {
  const raw = env?.R2_WRITE_READBACK_EVERY;
  const value = raw === undefined || raw === null || raw === '' ? 50 : Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function r2BodyBytes(body) {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return new Uint8Array(0);
}

async function sha256HexBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Conditional R2 writes are the only way a Worker can safely read-modify-write
// a shared JSON object: two isolated invocations can both read the same object
// and only one conditional PUT may win. Native R2 returns null when the
// condition fails; the S3 facade mirrors that by returning null on 412.
export async function writeR2Json(env, key, value, metadata = {}, options = {}) {
  if (!env.ARCHIVE) throw new Error('缺少 R2 的 ARCHIVE 绑定');
  const { body, bytes, encoding } = await encodeJsonBody(value);
  const sha256 = await sha256HexBytes(r2BodyBytes(body));
  const onlyIf = options && options.onlyIf ? options.onlyIf : null;
  const putOptions = { httpMetadata: httpMetadataFor(encoding), customMetadata: metadata, sha256 };
  if (onlyIf) putOptions.onlyIf = onlyIf;
  try {
    const result = await env.ARCHIVE.put(key, body, putOptions);
    if (result === null && onlyIf) return { ok: false, conflict: true, key };
    let putSize = Number(result?.size);
    let serverConfirmed = result != null && Number.isFinite(putSize);
    if (!Number.isFinite(putSize) && typeof env.ARCHIVE.head === 'function') {
      const verify = await env.ARCHIVE.head(key);
      if (!verify) throw new Error(`R2 write did not persist (${key})`);
      putSize = Number(verify.size);
      serverConfirmed = false;
    }
    if (Number.isFinite(putSize) && putSize !== bytes) {
      throw new Error(`R2 write size mismatch (${key} expected ${bytes}, got ${putSize})`);
    }
    const every = r2WriteReadbackEvery(env);
    r2WriteReadbackCounter += 1;
    const sampled = every > 0 && r2WriteReadbackCounter % every === 0;
    if (sampled) await verifyR2Json(env, key);
    console.log(`r2-put: key=${key} bodyBytes=${bytes} encoding=${encoding || 'none'} putSize=${Number.isFinite(putSize) ? putSize : 'none'} readback=${sampled ? 'ok' : 'skipped'}`);
    return {
      ok: true,
      key,
      bytes,
      encoding: encoding || null,
      etag: result?.etag == null ? (result?.httpEtag == null ? null : String(result.httpEtag)) : String(result.etag),
      serverConfirmed,
      size: Number.isFinite(putSize) ? putSize : null,
    };
  } catch (error) {
    console.error(`r2-put-failed: key=${key} bodyBytes=${bytes}:`, String(error?.message || error));
    throw error;
  }
}

// Bounded optimistic read-modify-write for shared R2 JSON objects. `reduce`
// receives the current value (or null) and returns `{ value }` to write or
// `{ skip: true }` when the read already satisfies the operation. Objects
// written before this helper still carry an ETag from R2/S3; minimal test
// doubles without ETags keep the historical unconditional behaviour.
export async function updateR2JsonWithCas(env, key, reduce, { metadata = {}, maxAttempts = 8 } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await readR2JsonResult(env, key);
    if (!current.ok) throw new Error(`R2 read failed (${current.key || key}): ${current.error}`);
    const decision = await reduce(current.found ? current.value : null);
    if (decision == null || decision.skip) {
      return { ok: true, changed: false, value: current.found ? current.value : null, etag: current.etag || null };
    }
    const onlyIf = current.found
      ? (current.etag ? { etagMatches: current.etag } : null)
      : { etagDoesNotMatch: '*' };
    const written = await writeR2Json(env, key, decision.value, metadata, { onlyIf });
    if (written?.conflict) {
      if (attempt + 1 < maxAttempts) await new Promise(resolve => setTimeout(resolve, 5 + attempt * 10));
      continue;
    }
    return { ok: true, changed: true, value: decision.value, etag: written?.etag || null, write: written || null };
  }
  throw new Error(`R2 conditional update conflict (${key})`);
}



function r2StateKey(env) { return String(env.R2_STATE_KEY || 'state/status.json').replace(/^\/+/, ''); }

export async function readR2State(env) {
  const result = await readR2JsonResult(env, r2StateKey(env));
  if (!result.ok) throw new Error(`R2 state read failed (${result.key}): ${result.error}`);
  return normalizeR2State(result.found ? result.value : null);
}

function normalizeR2State(value) {
  const state = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { schema: state.schema || R2_STATE_SCHEMA, updated_at: state.updated_at || null, targets: state.targets && typeof state.targets === 'object' ? state.targets : {} };
}

export async function writeR2State(env, state) {
  await writeR2Json(env, r2StateKey(env), state, { schema: R2_STATE_SCHEMA });
}

export async function removeTargetFromR2State(env, targetId) {
  if (!env.ARCHIVE) return;
  const lock = await acquireR2Lock(env, r2LockTtlSec(env));
  if (env.DB && !lock) throw new Error('R2 状态正在写入，请重试删除操作');
  try {
    await updateR2JsonWithCas(env, r2StateKey(env), (current) => {
      const state = normalizeR2State(current);
      if (!state.targets?.[targetId]) return { skip: true };
      const targets = { ...state.targets };
      delete targets[targetId];
      return {
        value: {
          schema: R2_STATE_SCHEMA,
          updated_at: new Date().toISOString(),
          targets,
        },
      };
    }, { metadata: { schema: R2_STATE_SCHEMA } });
  } finally {
    await releaseR2Lock(env, lock);
  }
}

function r2LockTtlSec(env) {
  return clamp(Number(env?.R2_LOCK_TTL_SEC || 30), 15, 120);
}

async function acquireR2Lock(env, timeoutSec = null, attempts = 12) {
  if (!timeoutSec) timeoutSec = r2LockTtlSec(env);
  if (!env.DB) return null;
  const lockKey = 'r2_state_lock';

  for (let attempt = 0; attempt < attempts; attempt++) {
    const now = nowSec();
    const token = `${now + timeoutSec}:${crypto.randomUUID()}`;
    try {
      const result = await env.DB.prepare(
        `INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
         WHERE CAST(app_meta.value AS INTEGER) < ?`
      ).bind(lockKey, token, now, now).run();
      const changes = Number(result?.meta?.changes);
      if (Number.isFinite(changes)) {
        if (changes > 0) return { key: lockKey, token };
        if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 20 + Math.floor(Math.random() * 40)));
        continue;
      }
      // Minimal test doubles may not expose D1 changes metadata.
      const row = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`).bind(lockKey).first();
      if (row?.value === token) return { key: lockKey, token };
    } catch (e) {
      console.error('acquireR2Lock error:', e);
      return null;
    }
    if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 20 + Math.floor(Math.random() * 40)));
  }
  return null;
}

async function releaseR2Lock(env, lock) {
  if (!env.DB || !lock) return;
  try {
    await env.DB.prepare(`DELETE FROM app_meta WHERE key = ? AND value = ?`).bind(lock.key, lock.token).run();
  } catch (e) {
    console.error('releaseR2Lock error:', e);
  }
}

export async function acquireAgentHistoryLock(env, agentId, ttlSec = 90) {
  if (!env.DB) return null;
  const key = `agent_history_lock:${sanitizeAgentId(agentId)}`;
  const now = nowSec();
  const token = `${now + ttlSec}:${crypto.randomUUID()}`;
  await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    WHERE CAST(substr(app_meta.value, 1, instr(app_meta.value, ':') - 1) AS INTEGER) < ?`)
    .bind(key, token, now, now).run();
  const row = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`).bind(key).first();
  return row?.value === token ? { key, token } : null;
}

export async function releaseAgentHistoryLock(env, lock) {
  if (!env.DB || !lock) return;
  await env.DB.prepare(`DELETE FROM app_meta WHERE key = ? AND value = ?`).bind(lock.key, lock.token).run().catch(() => {});
}

function applyR2StateUpdate(targets, update) {
  const previous = targets[update.target_id];
  if (!previous || Number(update.checked_at || 0) >= Number(previous.checked_at || 0)) targets[update.target_id] = update;
  const current = targets[update.target_id];
  const historyCheckedAt = Math.max(Number(update.history_checked_at || 0), Number(previous?.history_checked_at || 0));
  if (historyCheckedAt > 0) current.history_checked_at = historyCheckedAt;
}

export async function mergeR2StateUpdates(env, updates) {
  if (!updates.length) return { ok: true, skipped: true };

  const lock = await acquireR2Lock(env, r2LockTtlSec(env));
  if (!lock) {
    console.warn('Failed to acquire R2 lock, skipping state update to prevent race condition');
    return { ok: false, error: 'lock_failed', skipped: true };
  }

  try {
    // The D1 lock is a best-effort lease: an invocation that stalls past its
    // TTL (cold start, R2 latency, retry) can still be writing when another
    // round legitimately acquires the expired lock. The conditional R2 PUT
    // turns that stale write into a conflict/retry instead of overwriting the
    // newer round's target updates with our old snapshot.
    await updateR2JsonWithCas(env, r2StateKey(env), (current) => {
      const state = normalizeR2State(current);
      state.schema = R2_STATE_SCHEMA;
      state.updated_at = new Date().toISOString();
      state.targets ||= {};
      for (const update of updates) {
        if (!update?.target_id) continue;
        applyR2StateUpdate(state.targets, update);
      }
      return { value: state };
    }, { metadata: { schema: R2_STATE_SCHEMA } });
    return { ok: true, count: updates.length };
  } finally {
    await releaseR2Lock(env, lock);
  }
}

// One scheduled round runs the history scheduler and the fast-status
// scheduler back to back; both used to call mergeR2StateUpdates, which paid
// the app_meta lock (INSERT+SELECT+DELETE) and one R2 state rewrite twice per
// minute. Collect both batches here, fold them into the scheduling view
// in memory, and merge once per round. Update order and the lock semantics
// are unchanged, and the final R2 payload is identical to two sequential
// merges.
export function createR2StateSyncSession() {
  const updates = [];
  const overlay = Object.create(null);
  return {
    get updates() { return updates; },
    get size() { return updates.length; },
    add(list) {
      for (const update of list || []) {
        if (!update?.target_id) continue;
        updates.push(update);
        applyR2StateUpdate(overlay, update);
      }
      return updates.length;
    },
    // Make this round's buffered updates visible to a later scheduler before
    // the single durable merge (fast status must see freshly probed history
    // targets so they are not probed twice in one round).
    applyOverlay(state) {
      if (!state?.targets || typeof state.targets !== 'object') return state;
      for (const update of Object.values(overlay)) applyR2StateUpdate(state.targets, update);
      return state;
    },
  };
}



function r2HistoryKey(targetId, day, env) {
  return `${String(env.R2_HISTORY_PREFIX || 'history').replace(/^\/+|\/+$/g, '')}/${day}/${sanitizeId(targetId)}.json`;
}

export async function readR2History(env, targetId, day) {
  const payload = await readR2Json(env, r2HistoryKey(targetId, day, env), null);
  if (!payload) return [];
  const points = Array.isArray(payload.points) ? payload.points : Array.isArray(payload.records) ? payload.records : [];
  return points.map(normalizeHistoryPoint).filter(p => Number(p.checked_at) > 0);
}

export async function writeR2History(env, target, day, points) {
  await writeR2Json(env, r2HistoryKey(target.id, day, env), { schema: R2_HISTORY_SCHEMA, target_id: target.id, day, updated_at: new Date().toISOString(), points }, { schema: R2_HISTORY_SCHEMA, target_id: String(target.id), day });
}

export async function appendR2HistoryPoints(env, target, day, newPoints) {
  const key = r2HistoryKey(target.id, day, env);
  const outcome = await updateR2JsonWithCas(env, key, (payload) => {
    const points = payload ? (Array.isArray(payload.points) ? payload.points : Array.isArray(payload.records) ? payload.records : []).map(normalizeHistoryPoint).filter(p => Number(p.checked_at) > 0) : [];
    const byBucket = new Map(points.map(p => [Number(p.checked_at), p]));
    for (const point of newPoints || []) { if (point) byBucket.set(Number(point.checked_at), normalizeHistoryPoint(point)); }
    const retentionPoints = clamp(Number(env.R2_HISTORY_POINTS_PER_DAY || 288), 24, 2000);
    const merged = [...byBucket.values()].sort((a, b) => Number(a.checked_at) - Number(b.checked_at)).slice(-retentionPoints);
    return { value: { schema: R2_HISTORY_SCHEMA, target_id: target.id, day, updated_at: new Date().toISOString(), points: merged } };
  }, { metadata: { schema: R2_HISTORY_SCHEMA, target_id: String(target.id), day } });
  return outcome.value?.points || [];
}

export async function getR2HistoryRange(env, targetId, days) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) { const day = dayFromSec(nowSec() - i * 86400, env); out.push(...await readR2History(env, targetId, day)); }
  return out.sort((a, b) => Number(a.checked_at) - Number(b.checked_at));
}



function agentR2HistoryKey(agentId, targetId, day, env) {
  return `${String(env.AGENT_R2_HISTORY_PREFIX || 'agent-history').replace(/^\/+|\/+$/g, '')}/${sanitizeAgentId(agentId)}/${day}/${sanitizeId(targetId)}.json`;
}

function agentR2StateKey(agentId, env) {
  return `${String(env.AGENT_R2_STATE_PREFIX || 'agent-state').replace(/^\/+|\/+$/g, '')}/${sanitizeAgentId(agentId)}.json`;
}

export async function readAgentR2History(env, agentId, targetId, day) {
  const payload = await readR2Json(env, agentR2HistoryKey(agentId, targetId, day, env), null);
  if (!payload) return [];
  const points = Array.isArray(payload.points) ? payload.points : Array.isArray(payload.records) ? payload.records : [];
  return points.map(normalizeHistoryPoint).filter(p => Number(p.checked_at) > 0);
}

export async function writeAgentR2History(env, agentId, target, day, points) {
  await writeR2Json(env, agentR2HistoryKey(agentId, target.id, day, env), { schema: R2_HISTORY_SCHEMA, source: 'external-agent', agent_id: sanitizeAgentId(agentId), target_id: target.id, day, updated_at: new Date().toISOString(), points }, { schema: R2_HISTORY_SCHEMA, source: 'external-agent', agent_id: sanitizeAgentId(agentId), target_id: String(target.id), day });
}

export async function appendAgentR2HistoryPoints(env, agentId, target, day, newPoints) {
  const key = agentR2HistoryKey(agentId, target.id, day, env);
  const id = sanitizeAgentId(agentId);
  const outcome = await updateR2JsonWithCas(env, key, (payload) => {
    const points = payload ? (Array.isArray(payload.points) ? payload.points : Array.isArray(payload.records) ? payload.records : []).map(normalizeHistoryPoint).filter(p => Number(p.checked_at) > 0) : [];
    const byBucket = new Map(points.map(p => [Number(p.checked_at), p]));
    for (const point of newPoints || []) { if (point) byBucket.set(Number(point.checked_at), normalizeHistoryPoint(point)); }
    const retentionPoints = clamp(Number(env.R2_HISTORY_POINTS_PER_DAY || 288), 24, 2000);
    const merged = [...byBucket.values()].sort((a, b) => Number(a.checked_at) - Number(b.checked_at)).slice(-retentionPoints);
    return { value: { schema: R2_HISTORY_SCHEMA, source: 'external-agent', agent_id: id, target_id: target.id, day, updated_at: new Date().toISOString(), points: merged } };
  }, { metadata: { schema: R2_HISTORY_SCHEMA, source: 'external-agent', agent_id: id, target_id: String(target.id), day } });
  return outcome.value?.points || [];
}

export async function getAgentR2HistoryRange(env, agentId, targetId, days) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) { const day = dayFromSec(nowSec() - i * 86400, env); out.push(...await readAgentR2History(env, agentId, targetId, day)); }
  return out.sort((a, b) => Number(a.checked_at) - Number(b.checked_at));
}

export async function writeAgentState(env, agentId, state) {
  if (!env.ARCHIVE) return;
  await writeR2Json(env, agentR2StateKey(agentId, env), { schema: 'nie-sla-agent-state-v1', updated_at: new Date().toISOString(), ...state }, { schema: 'nie-sla-agent-state-v1', agent_id: sanitizeAgentId(agentId) });
}

export async function getAgentSeriesForTarget(env, targetId, days, since, limit) {
  if (!env.ARCHIVE || !agentSeriesEnabled(env)) return [];
  const agents = configuredAgents(env);
  const out = [];
  for (const agent of agents) {
    const allPoints = await getAgentR2HistoryRange(env, agent.id, targetId, days);
    const checks = allPoints.filter(p => Number(p.checked_at) >= since).sort((a, b) => Number(b.checked_at) - Number(a.checked_at)).slice(0, limit).map(publicCheckPoint);
    const daily = dailyPointsFromChecks(allPoints, env);
    out.push({ id: agent.id, label: agent.label, color: agent.color, checks, daily_points: daily, source: 'agent-r2-5-minute-buckets' });
  }
  return out;
}

export async function deleteTargetR2Data(env, targetId) {
  if (!env.ARCHIVE) return { deleted: 0, updated_agent_states: 0, warnings: [] };
  const id = sanitizeId(targetId);
  const warnings = [];
  let deleted = 0;
  const historyPrefix = `${String(env.R2_HISTORY_PREFIX || 'history').replace(/^\/+|\/+$/g, '')}/`;
  const agentHistoryPrefix = `${String(env.AGENT_R2_HISTORY_PREFIX || 'agent-history').replace(/^\/+|\/+$/g, '')}/`;
  for (const prefix of [historyPrefix, agentHistoryPrefix]) {
    let cursor;
    try {
      do {
        const page = await env.ARCHIVE.list({ prefix, cursor, limit: 1000 });
        const keys = (page.objects || []).filter(item => String(item.key).endsWith(`/${id}.json`)).map(item => item.key);
        for (let offset = 0; offset < keys.length; offset += 100) await env.ARCHIVE.delete(keys.slice(offset, offset + 100));
        deleted += keys.length;
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    } catch (error) {
      warnings.push(`history cleanup failed for ${prefix}: ${String(error?.message || error)}`);
    }
  }
  let updatedAgentStates = 0;
  const statePrefix = `${String(env.AGENT_R2_STATE_PREFIX || 'agent-state').replace(/^\/+|\/+$/g, '')}/`;
  try {
    let cursor;
    do {
      const page = await env.ARCHIVE.list({ prefix: statePrefix, cursor, limit: 1000 });
      for (const object of page.objects || []) {
        try {
          const data = await readR2JsonStrict(env, object.key);
          if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
          const copy = JSON.parse(JSON.stringify(data));
          let changed = false;
          if (copy[id] && typeof copy[id] === 'object') { delete copy[id]; changed = true; }
          for (const sectionName of ['targets', 'daily', 'series', 'latest']) {
            const section = copy[sectionName];
            if (section && typeof section === 'object' && !Array.isArray(section) && Object.prototype.hasOwnProperty.call(section, id)) {
              delete section[id];
              changed = true;
            }
          }
          if (changed) { await writeR2Json(env, object.key, copy); updatedAgentStates++; }
        } catch (error) {
          warnings.push(`agent-state cleanup failed for ${object.key}: ${String(error?.message || error)}`);
        }
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  } catch (error) {
    warnings.push(`agent-state list failed: ${String(error?.message || error)}`);
  }
  return { deleted, updated_agent_states: updatedAgentStates, warnings };
}

export async function getStatusSnapshotGeneratedAt(env, key) {
  try { const object = await env.ARCHIVE.get(key); if (!object) return 0; const payload = await decodeJsonBody(object); const generatedAt = Math.floor(new Date(payload?.generated_at || payload?.now || 0).getTime() / 1000); return Number.isFinite(generatedAt) ? generatedAt : 0; } catch (_) { return 0; }
}



export function getSummaryRowsFromState(state, startDay) {
  const rows = [];
  const targets = state?.targets && typeof state.targets === 'object' ? state.targets : {};
  for (const [targetId, status] of Object.entries(targets)) {
    const daily = status?.daily && typeof status.daily === 'object' ? status.daily : {};
    for (const [day, row] of Object.entries(daily)) {
      if (String(day) < String(startDay)) continue;
      rows.push({ target_id: targetId, day, total: Number(row.total || 0), ok_count: Number(row.ok_count || 0), sum_latency_ms: Number(row.sum_latency_ms || 0) });
    }
  }
  return rows.sort((a, b) => a.day.localeCompare(b.day) || a.target_id.localeCompare(b.target_id));
}

export function summaryRowsFromChecks(targetId, points, env) {
  const byDay = new Map();
  for (const point of points || []) {
    if (isMissedMonitorPoint(point)) continue;
    const day = dayFromSec(Number(point.checked_at || 0), env);
    if (!day) continue;
    const entry = byDay.get(day) || { target_id: targetId, day, total: 0, ok_count: 0, sum_latency_ms: 0 };
    const pointTotal = point.total == null ? 1 : Math.max(0, Number(point.total || 0));
    const pointOk = point.ok_count == null ? Number(point.ok ? 1 : 0) : Math.max(0, Number(point.ok_count || 0));
    const latency = Number(point.latency_ms);
    entry.total += pointTotal; entry.ok_count += pointOk;
    if (pointOk && Number.isFinite(latency)) entry.sum_latency_ms += latency * pointOk;
    byDay.set(day, entry);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export function dailyPointsFromChecks(points, env) {
  return summaryRowsFromChecks('', points, env).map(row => {
    const total = Number(row.total || 0), ok = Number(row.ok_count || 0);
    const avg = ok ? Math.round(Number(row.sum_latency_ms || 0) / ok) : null;
    return { checked_at: dayStartSec(row.day, env) + 43200, day: row.day, ok: total && ok > 0 ? 1 : 0, latency_ms: avg, status_code: null, error: null, uptime_pct: total ? Number(((ok / total) * 100).toFixed(4)) : null, total, ok_count: ok, probe_region: null, cf_colo: null, summary: true };
  });
}


export function setDailySummary(existingDaily, day, summary) {
  const daily = existingDaily && typeof existingDaily === 'object' ? { ...existingDaily } : {};
  daily[day] = summary;
  const keys = Object.keys(daily).sort();
  for (const oldDay of keys.slice(0, Math.max(0, keys.length - 90))) delete daily[oldDay];
  return daily;
}

export function cachedDailySummaryBefore(previous, day, beforeAt) {
  const summary = previous?.daily?.[day];
  const previousAt = Number(previous?.checked_at || 0);
  const summaryAt = Number(summary?.updated_at || 0);
  const cutoff = Number(beforeAt || 0);
  if (!summary || !previousAt || !cutoff) return null;
  if (previousAt >= cutoff || summaryAt < previousAt) return null;
  return {
    total: Number(summary.total || 0),
    ok_count: Number(summary.ok_count || 0),
    sum_latency_ms: Number(summary.sum_latency_ms || 0),
  };
}

export function dailySummaryFromPoints(points) {
  const rows = Array.isArray(points) ? points : [];
  let total = 0, okCount = 0, sumLatency = 0, latest = null;
  for (const point of rows) {
    if (isMissedMonitorPoint(point)) continue;
    const pointTotal = point.total == null ? 1 : Math.max(0, Number(point.total || 0));
    total += pointTotal;
    const pointOk = point.ok_count == null ? Number(point.ok ? 1 : 0) : Math.max(0, Number(point.ok_count || 0));
    okCount += pointOk;
    const latency = Number(point.latency_ms);
    if (pointOk && Number.isFinite(latency)) sumLatency += latency * pointOk;
    if (!latest || Number(point.checked_at || 0) >= Number(latest.checked_at || 0)) latest = point;
  }
  const latestLatency = latest?.latency_ms == null ? null : Number(latest.latency_ms);
  return { total, ok_count: okCount, sum_latency_ms: sumLatency, last_ok: Number(latest?.ok ? 1 : 0), last_latency_ms: Number.isFinite(latestLatency) ? latestLatency : null, last_status_code: latest?.status_code == null ? null : Number(latest.status_code), last_error: latest?.error || null, updated_at: Number(latest?.checked_at || nowSec()) };
}

export function statsFromDailySummaries(daily, endDay, days) {
  const keys = Object.keys(daily || {}).filter(day => day <= endDay).sort().slice(-days);
  let total = 0, ok = 0, sumLatency = 0;
  for (const day of keys) { const row = daily[day] || {}; total += Number(row.total || 0); ok += Number(row.ok_count || 0); sumLatency += Number(row.sum_latency_ms || 0); }
  return { uptime: total ? Number(((ok / total) * 100).toFixed(4)) : null, avgLatency: ok ? Math.round(sumLatency / ok) : null };
}
