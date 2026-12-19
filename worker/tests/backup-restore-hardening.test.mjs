import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { ensureV6Schema } from '../src/admin/schema.js';
import { exportBackup, restoreBackup, advanceRestoreJob } from '../src/admin/backup.js';
import { getOrCreateAgentToken, verifyAgentCredential } from '../src/agent-credentials.js';

globalThis.crypto ||= webcrypto;

const ADMIN_PASSWORD = 'Current-admin-password-for-hardening-tests-123!';
const BACKUP_PASSWORD = 'Backup-password-for-hardening-tests-123!';
const TOTP_KEY = 'totp-key-for-hardening-tests-1234567890abcdef';
const SNAPSHOT_KEY = 'snapshot-key-for-hardening-tests-1234567890ab';
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

let schemaStatements = null;

async function createEnv(extra = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const archive = mockArchive();
  const stats = { batchSizes: [] };
  const env = {
    DB: d1(sqlite, stats),
    ARCHIVE: archive,
    TIMEZONE_OFFSET_MINUTES: '480',
    ADMIN_PASSWORD,
    TOTP_ENCRYPTION_KEY: TOTP_KEY,
    BACKUP_SNAPSHOT_KEY: SNAPSHOT_KEY,
    ...extra,
  };
  if (!schemaStatements) {
    await ensureV6Schema(env);
    schemaStatements = sqlite.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all().map(row => row.sql);
  } else {
    for (const sql of schemaStatements) sqlite.exec(sql);
  }
  return { sqlite, env, archive, stats };
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function jsonRequest(value) {
  return new Request('https://example.test/api/backup/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
}

function insertTarget(sqlite, id, name, extra = {}) {
  const now = extra.now ?? nowSec();
  sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, target_host, target_port, url, created_at, updated_at, traffic_reset_day, location)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 1, ?)`)
    .run(
      id,
      name,
      extra.group_name || 'Default',
      extra.type || 'tcp',
      extra.no_public_ip ?? 1,
      extra.target_host ?? null,
      extra.target_port ?? null,
      extra.url ?? null,
      now,
      now,
      extra.location || '',
    );
}

async function seedPortableBackup() {
  const source = await createEnv({ TOTP_ENCRYPTION_KEY: 'old-' + TOTP_KEY });
  const now = nowSec();
  insertTarget(source.sqlite, 'origin-tcp', 'Origin TCP', { type: 'tcp', no_public_ip: 1, location: 'US', now });
  insertTarget(source.sqlite, 'origin-http', 'Origin HTTP', { type: 'http', no_public_ip: 0, target_host: 'origin.example.test', target_port: 443, url: 'https://origin.example.test', group_name: 'Web', now });
  source.sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES
    ('agent_ping_interval_sec', '15', ?),
    ('agent_auto_update', 'true', ?)`).run(now, now);
  const exported = await exportBackup(jsonRequest({}), source.env);
  return { source, backup: exported.backup, now };
}

async function submit(env, body) {
  const submitted = await restoreBackup(jsonRequest(body), env);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, 'queued');
  assert.match(submitted.job_id, /^[a-f0-9]{32}$/);
  return submitted;
}

async function driveToTerminal(env, jobId, limit = 5000) {
  let job = null;
  for (let step = 0; step < limit; step += 1) {
    job = await advanceRestoreJob(env, jobId);
    if (TERMINAL.has(job.status)) return job;
  }
  throw new Error('restore job did not reach terminal state');
}

async function driveToPhase(env, jobId, phase, limit = 5000) {
  let job = null;
  for (let step = 0; step < limit; step += 1) {
    job = await advanceRestoreJob(env, jobId);
    if (job.phase === phase || TERMINAL.has(job.status)) return job;
  }
  throw new Error(`restore job did not reach phase ${phase}`);
}

function d1(database, stats = null) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() {
          const result = database.prepare(sql).run(...values);
          return { meta: { changes: Number(result.changes || 0) } };
        },
        async all() { return { results: database.prepare(sql).all(...values) }; },
        async first() { return database.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) {
      if (stats) stats.batchSizes.push(statements.length);
      database.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        database.exec('COMMIT');
        return results;
      } catch (error) {
        try { database.exec('ROLLBACK'); } catch (_) {}
        throw error;
      }
    },
  };
}

function gatedBatchDb(baseDb, onBatch) {
  return {
    prepare(sql) { return baseDb.prepare(sql); },
    async batch(statements) { return await onBatch(statements, () => baseDb.batch(statements)); },
  };
}

function mockArchive() {
  return {
    objects: new Map(),
    async put(key, value) {
      this.objects.set(key, value);
      const size = typeof value === 'string' ? new TextEncoder().encode(value).byteLength : value.byteLength;
      return { size };
    },
    async get(key) {
      const value = this.objects.get(key);
      if (value == null) return null;
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
      return { arrayBuffer: async () => bytes, size: bytes.byteLength };
    },
    async head(key) {
      const value = this.objects.get(key);
      if (value == null) return null;
      const size = typeof value === 'string' ? new TextEncoder().encode(value).byteLength : value.byteLength;
      return { size };
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix));
      const offset = cursor ? Number(cursor) || 0 : 0;
      const pageKeys = keys.slice(offset, offset + limit);
      return {
        objects: pageKeys.map(key => ({ key })),
        truncated: offset + pageKeys.length < keys.length,
        cursor: offset + pageKeys.length < keys.length ? String(offset + pageKeys.length) : undefined,
      };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function countR2Prefix(archive, prefix) {
  return [...archive.objects.keys()].filter(key => key.startsWith(prefix)).length;
}

function toBase64(bytes) { return Buffer.from(bytes).toString('base64'); }

async function encryptBackupPayload(value, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { algorithm: 'PBKDF2-SHA256+A256GCM', iterations: 100_000, salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) };
}

async function sensitiveArchive(portableBackup, sensitive, password) {
  const archive = structuredClone(portableBackup);
  archive.sensitive = await encryptBackupPayload(sensitive, password);
  archive.sensitive.compatibility = 'legacy-format';
  return archive;
}

async function main() {
  // -------------------------------------------------------------------------
  // BACKUP-01 (P0): a worker whose apply lease expired and was reclaimed must
  // not be able to commit live-table mutations without the job transition.
  // The atomic apply batch has to be fenced by the current lease owner so a
  // stale worker rolls back instead of replacing live tables while the new
  // lease owner then fails and reports "online data unchanged".
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env } = await createEnv();
    insertTarget(sqlite, 'old-target', 'Old Target', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').run('totp_sessions', 'old-session', nowSec());
    const submitted = await submit(env, { backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD });
    const ready = await driveToPhase(env, submitted.job_id, 'ready_to_apply');
    assert.equal(ready.phase, 'ready_to_apply');

    const bReachedApply = deferred();
    const releaseBApply = deferred();
    let staleLeaseSeenByB = false;
    const envA = {
      ...env,
      DB: gatedBatchDb(env.DB, async (statements, run) => {
        // Worker A stalls long enough for its 30s lease to expire. Worker B
        // claims the same applying phase, then pauses before executing its own
        // apply batch so the stale worker A resumes first.
        sqlite.prepare('UPDATE restore_jobs SET lease_expires_at = 1 WHERE id = ?').run(submitted.job_id);
        const promiseB = advanceRestoreJob(envB, submitted.job_id);
        await bReachedApply.promise;
        let staleResult;
        try { staleResult = await run(); } catch (error) { staleResult = { error }; }
        // The stale batch must be rolled back as a whole: the job is still
        // owned by worker B and no live table may have been swapped yet.
        assert.ok(staleResult.error, 'stale lease apply batch must be aborted by the fence');
        assert.match(String(staleResult.error?.message || ''), /CHECK constraint failed/i);
        assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'old-target'").get()?.name, 'Old Target', 'stale apply batch must roll back live-table swaps');
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'origin-tcp'").get().count, 0, 'stale apply batch must not insert backup rows');
        assert.equal(sqlite.prepare('SELECT lease_owner FROM restore_jobs WHERE id = ?').get(submitted.job_id).lease_owner?.length, 32, 'new lease owner must remain in control');
        releaseBApply.resolve();
        await promiseB;
        return staleResult;
      }),
    };
    const envB = {
      ...env,
      DB: gatedBatchDb(env.DB, async (statements, run) => {
        staleLeaseSeenByB = true;
        bReachedApply.resolve();
        await releaseBApply.promise;
        return await run();
      }),
    };

    // Worker A claimed applying with token A, then stalls inside its batch.
    // Worker A may either return a fresh job row or surface an error object;
    // what matters is that its stale batch must not mutate live data.
    await advanceRestoreJob(envA, submitted.job_id).catch(() => null);
    assert.equal(staleLeaseSeenByB, true);
    const finished = await driveToTerminal(envB, submitted.job_id);
    assert.equal(finished.status, 'succeeded', `job must finish successfully after lease takeover, got ${finished.status}: ${finished.error || ''}`);
    assert.equal(finished.phase, 'done');
    assert.equal(finished.applied, true);
    assert.equal(finished.error, undefined);
    // The backup was applied exactly once and the job state matches live data.
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'old-target'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key = 'totp_sessions'").get().count, 0, 'replace restore must revoke sessions on success');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
    assert.equal([...env.ARCHIVE.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 0);
  }

  // -------------------------------------------------------------------------
  // BACKUP-02 (P1): agent_credentials has a secondary UNIQUE(token_hash).
  // Merge apply used INSERT OR REPLACE, which silently DELETEs the conflicting
  // live credential (or the earlier restored row) when a backup token belongs
  // to another subject, while the job reports success and counts both rows.
  // Duplicate tokens inside one archive must also be rejected up front.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableBackup();
    const duplicateToken = 'nst_' + '1'.repeat(64);
    const duplicateArchive = await sensitiveArchive(backup, {
      agent_tokens: [
        { subject_type: 'agent', subject_id: 'agent-a', token: duplicateToken },
        { subject_type: 'agent', subject_id: 'agent-b', token: duplicateToken },
      ],
    }, BACKUP_PASSWORD);
    const duplicateTarget = await createEnv();
    await assert.rejects(
      () => restoreBackup(jsonRequest({
        backup: duplicateArchive,
        password: BACKUP_PASSWORD,
        mode: 'merge',
        confirm: 'RESTORE',
        allow_sensitive_restore: true,
        current_password: ADMIN_PASSWORD,
      }), duplicateTarget.env),
      error => error?.status === 400 && /重复|Token/.test(error.message),
      'one token assigned to two subjects must be rejected before queueing',
    );
    assert.equal(duplicateTarget.sqlite.prepare('SELECT COUNT(*) AS count FROM restore_jobs').get().count, 0);
    assert.equal(duplicateTarget.archive.objects.size, 0);
  }
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env, archive } = await createEnv();
    insertTarget(sqlite, 'victim', 'Victim Agent', { type: 'tcp', no_public_ip: 1 });
    const victimToken = await getOrCreateAgentToken(env, 'agent', 'victim');
    assert.equal(await verifyAgentCredential(env, 'agent', 'victim', victimToken), true);
    const collidingArchive = await sensitiveArchive(backup, {
      agent_tokens: [
        { subject_type: 'agent', subject_id: 'new-agent', token: victimToken },
      ],
    }, BACKUP_PASSWORD);
    const submitted = await submit(env, {
      backup: collidingArchive,
      password: BACKUP_PASSWORD,
      mode: 'merge',
      confirm: 'RESTORE',
      allow_sensitive_restore: true,
      current_password: ADMIN_PASSWORD,
    });
    const job = await driveToTerminal(env, submitted.job_id);
    assert.equal(job.status, 'failed', `token_hash collision must fail the atomic merge, got ${job.status}`);
    assert.equal(job.applied, false);
    assert.match(String(job.error || ''), /应用恢复数据失败/);
    // The live victim credential must never be deleted or reassigned.
    assert.equal(await verifyAgentCredential(env, 'agent', 'victim', victimToken), true, 'existing victim credential must survive the failed merge');
    const credentialRows = sqlite.prepare('SELECT subject_type, subject_id, token_hash FROM agent_credentials ORDER BY subject_id').all();
    assert.deepEqual(credentialRows.map(row => row.subject_id), ['victim']);
    // Portable writes in the same batch rolled back too.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id LIKE 'origin-%'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'victim'").get()?.name, 'Victim Agent');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 0);
  }

  // -------------------------------------------------------------------------
  // BACKUP-03 (P1): durable restore jobs only advanced when an admin client
  // polled the status endpoint or cancelled. Closing the tab / losing the
  // response left the job, its encrypted R2 payload and shadow tables dormant
  // forever. The scheduled maintenance runner must drain orphaned jobs using
  // the same lease/CAS loop with a bounded number of steps per run.
  // -------------------------------------------------------------------------
  {
    const backupModule = await import('../src/admin/backup.js');
    assert.equal(typeof backupModule.drainRestoreJobs, 'function', 'backup module must expose a background drain for orphaned restore jobs');
    const indexSource = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.match(indexSource, /results\.restore_jobs = await measure\('restore_jobs', \(\) => drainRestoreJobs\(env, \{ maxSteps: \d+, maxMs: \d+ \}\)\)/, 'scheduled maintenance must invoke the bounded restore-job drain');
    const { backup } = await seedPortableBackup();
    const { sqlite, env, archive } = await createEnv();
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    const first = await advanceRestoreJob(env, submitted.job_id);
    assert.equal(first.status, 'running');
    assert.equal(first.phase, 'staging');
    assert.ok(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count > 0);
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 1);

    // A live owner's unexpired lease must never be stolen by the background drain.
    sqlite.prepare('UPDATE restore_jobs SET lease_owner = ?, lease_expires_at = ? WHERE id = ?')
      .run('a'.repeat(32), nowSec() + 30, submitted.job_id);
    const skipped = await backupModule.drainRestoreJobs(env, { maxSteps: 5000, maxMs: 120000 });
    assert.equal(skipped.advanced, 0, 'background drain must respect an unexpired lease');
    assert.equal(skipped.skipped_reason, 'no_runnable_job');

    // Simulate a crashed/lost polling client: the lease eventually expires and
    // nobody is calling the status endpoint. Scheduled maintenance alone must
    // carry the job to a terminal state and clean up its artifacts.
    sqlite.prepare('UPDATE restore_jobs SET lease_owner = NULL, lease_expires_at = 1 WHERE id = ?').run(submitted.job_id);
    const drained = await backupModule.drainRestoreJobs(env, { maxSteps: 5000, maxMs: 120000 });
    assert.ok(drained.advanced > 0, 'background drain must advance an orphaned restore job');
    const finalRow = sqlite.prepare('SELECT * FROM restore_jobs WHERE id = ?').get(submitted.job_id);
    assert.equal(finalRow.status, 'succeeded');
    assert.equal(finalRow.phase, 'done');
    assert.equal(finalRow.payload_key, null);
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'live-keep'").get()?.name, 'Live Keep');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 0, 'drain must delete the encrypted payload at terminal state');
  }

  // -------------------------------------------------------------------------
  // BACKUP-04 (P1): there was no exclusion between restore jobs. Sequential
  // or simultaneous submissions were both queued, staged and applied against
  // the same live tables; both could report succeeded while the final state was
  // a last-writer-wins mix of different backups. Only one active job may exist.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env, archive } = await createEnv();
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    const first = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    await assert.rejects(
      () => restoreBackup(jsonRequest({ backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD }), env),
      error => error?.status === 409 && /恢复任务/.test(error.message),
      'a second restore submission while one is active must be rejected',
    );
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM restore_jobs').get().count, 1);
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 1, 'rejected submission must delete its own encrypted payload');
    const firstDone = await driveToTerminal(env, first.job_id);
    assert.equal(firstDone.status, 'succeeded');
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 0);

    // Simultaneous submissions race on the same atomic guard; exactly one wins.
    const racer = await createEnv();
    insertTarget(racer.sqlite, 'racer-live', 'Racer Live', { type: 'tcp', no_public_ip: 1 });
    const results = await Promise.allSettled([
      restoreBackup(jsonRequest({ backup, mode: 'merge', confirm: 'RESTORE' }), racer.env),
      restoreBackup(jsonRequest({ backup, mode: 'merge', confirm: 'RESTORE' }), racer.env),
    ]);
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one concurrent submission may be accepted');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.status, 409);
    assert.equal(racer.sqlite.prepare('SELECT COUNT(*) AS count FROM restore_jobs').get().count, 1);
    assert.equal([...racer.archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 1, 'losing concurrent submission must clean up its R2 payload');
    const active = racer.sqlite.prepare('SELECT id FROM restore_jobs').get().id;
    assert.equal(active, fulfilled[0].value.job_id);
    const done = await driveToTerminal(racer.env, active);
    assert.equal(done.status, 'succeeded');
    assert.equal(racer.sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
    assert.equal(racer.sqlite.prepare("SELECT name FROM targets WHERE id = 'racer-live'").get()?.name, 'Racer Live');
    assert.equal([...racer.archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 0);
    // After terminal state a new restore is accepted again.
    const next = await submit(racer.env, { backup, mode: 'merge', confirm: 'RESTORE' });
    assert.equal((await driveToTerminal(racer.env, next.job_id)).status, 'succeeded');
  }

  // -------------------------------------------------------------------------
  // BACKUP-05 (P2): replace-mode runtime R2 cleanup only knew five hard-coded
  // prefixes. It never cleared probe-history-v1/ (written by
  // probe-history-buffer with PROBE_HISTORY_R2_PREFIX) and ignored operator
  // overrides for the history/agent-history/agent-state prefixes, so stale
  // runtime history survived a replace restore.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env, archive } = await createEnv();
    insertTarget(sqlite, 'old-target', 'Old Target', { type: 'tcp', no_public_ip: 1 });
    archive.objects.set('probe-history-v1/old-target/2026-01-01.json', 'x');
    archive.objects.set('probe-history-v1/old-target/2026-01-02.json', 'x');
    archive.objects.set('keep/unrelated.json', '{"keep":true}');
    const submitted = await submit(env, { backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD });
    const job = await driveToTerminal(env, submitted.job_id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
    assert.equal(countR2Prefix(archive, 'probe-history-v1/'), 0, 'replace restore must clear probe-history-v1/ runtime history');
    assert.equal(archive.objects.has('keep/unrelated.json'), true);
  }
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env, archive } = await createEnv({
      R2_HISTORY_PREFIX: 'custom-hist',
      AGENT_R2_HISTORY_PREFIX: 'custom-agent-hist',
      AGENT_R2_STATE_PREFIX: 'custom-agent-state',
      PROBE_HISTORY_R2_PREFIX: 'custom-probe-history',
      AGENT_METRICS_R2_PREFIX: 'custom-agent-metrics',
    });
    insertTarget(sqlite, 'old-target', 'Old Target', { type: 'tcp', no_public_ip: 1 });
    for (const key of [
      'custom-hist/2026-01-01/old-target.json',
      'custom-agent-hist/a/2026-01-01/old-target.json',
      'custom-agent-state/a.json',
      'custom-probe-history/old-target/2026-01-01.json',
      'custom-agent-metrics/a/2026-01-01.json',
      // Defaults are not runtime prefixes when the deployment overrides them.
      'history/default-must-stay.json',
      'agent-metrics-v1/default-must-stay.json',
      'keep/me.json',
    ]) archive.objects.set(key, 'x');
    const submitted = await submit(env, { backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD });
    const job = await driveToTerminal(env, submitted.job_id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
    for (const prefix of ['custom-hist/', 'custom-agent-hist/', 'custom-agent-state/', 'custom-probe-history/', 'custom-agent-metrics/']) {
      assert.equal(countR2Prefix(archive, prefix), 0, `replace restore must clear configured runtime prefix ${prefix}`);
    }
    assert.equal(archive.objects.has('history/default-must-stay.json'), true, 'non-configured default prefix must not be touched');
    assert.equal(archive.objects.has('agent-metrics-v1/default-must-stay.json'), true, 'non-configured default metrics prefix must not be touched');
    assert.equal(archive.objects.has('keep/me.json'), true);
  }

  // -------------------------------------------------------------------------
  // BACKUP-06 (P2): replace-mode runtime D1 cleanup omitted three runtime-only
  // tables that are not part of the portable backup: check_bucket_days (daily
  // uptime aggregates), latency_results (latency history) and agent_contacts
  // (manager heartbeat metadata). Old-deployment history therefore survived a
  // replace restore and mixed with the restored instance.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env } = await createEnv();
    insertTarget(sqlite, 'old-target', 'Old Target', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare('INSERT INTO check_bucket_days (day, target_id, total, ok_count, sum_latency_ms, updated_at) VALUES (?, ?, 1, 1, 10, 1)').run('2026-01-01', 'old-target');
    sqlite.prepare('INSERT INTO latency_results (node_id, target_id, checked_at, latency_ms, ok, error) VALUES (?, ?, ?, ?, 1, NULL)').run('old-latency', 'old-target', 1700000000, 12);
    sqlite.prepare('INSERT INTO agent_contacts (agent_id, manager_seen_at, manager_version, updated_at) VALUES (?, 1, ?, 1)').run('old-target', 'v1');
    const submitted = await submit(env, { backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD });
    const job = await driveToTerminal(env, submitted.job_id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM check_bucket_days').get().count, 0, 'replace restore must clear check_bucket_days');
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM latency_results').get().count, 0, 'replace restore must clear latency_results');
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM agent_contacts').get().count, 0, 'replace restore must clear agent_contacts');
  }

  // -------------------------------------------------------------------------
  // BACKUP-07 (P2): cleanup marked a shadow table as dropped even when DROP
  // TABLE threw (non-"no such table"). The job then finalized successfully
  // with a warning while the restore_stage_* table was leaked permanently.
  // Transient failures must be retried; only bounded exhaustion may give up.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableBackup();
    const { sqlite, env, archive } = await createEnv();
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    const atCleanup = await driveToPhase(env, submitted.job_id, 'finalizing');
    assert.equal(atCleanup.phase, 'finalizing');
    assert.ok(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count > 0);
    let injected = false;
    const flakyEnv = {
      ...env,
      DB: {
        prepare(sql) {
          const inner = env.DB.prepare(sql);
          return {
            bind(...params) { inner.bind(...params); return this; },
            async run() {
              if (!injected && /^DROP TABLE IF EXISTS "restore_stage_/.test(sql)) {
                injected = true;
                throw new Error('injected transient stage drop failure');
              }
              return await inner.run();
            },
            async all() { return await inner.all(); },
            async first() { return await inner.first(); },
          };
        },
        async batch(statements) { return await env.DB.batch(statements); },
      },
    };
    const finished = await driveToTerminal(flakyEnv, submitted.job_id);
    assert.equal(injected, true);
    assert.equal(finished.status, 'succeeded');
    assert.deepEqual(finished.cleanup_warnings || [], [], 'a transient drop failure that later succeeds must not leak a cleanup warning');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0, 'failed DROP TABLE must be retried until the shadow table is gone');
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 0);
  }

  console.log('backup restore hardening tests passed');
}

await main();
