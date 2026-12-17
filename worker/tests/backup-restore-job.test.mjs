import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensureV6Schema } from '../src/admin/schema.js';
import { exportBackup, restoreBackup, getRestoreJobStatus, cancelRestoreJob, advanceRestoreJob } from '../src/admin/backup.js';
import { getOrCreateAgentToken, verifyAgentCredential, encryptScopedSecret, decryptScopedSecret } from '../src/agent-credentials.js';
import { parseJsonBytes } from '../src/r2-body.js';

globalThis.crypto ||= webcrypto;

const ADMIN_PASSWORD = 'Current-admin-password-for-job-tests-123!';
const BACKUP_PASSWORD = 'Backup-password-for-job-tests-123!';
const OLD_TOTP_KEY = 'old-totp-key-for-restore-job-tests-1234567890';
const NEW_TOTP_KEY = 'new-totp-key-for-restore-job-tests-1234567890';
const SNAPSHOT_KEY = 'snapshot-key-for-restore-job-tests-1234567890';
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
    TOTP_ENCRYPTION_KEY: NEW_TOTP_KEY,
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

function jsonRequest(value) {
  return new Request('https://example.test/api/backup/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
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

async function seedPortableSource() {
  const source = await createEnv({ TOTP_ENCRYPTION_KEY: OLD_TOTP_KEY });
  const { sqlite } = source;
  const now = nowSec();
  insertTarget(sqlite, 'origin-tcp', 'Origin TCP', { type: 'tcp', no_public_ip: 1, location: 'US', now });
  insertTarget(sqlite, 'origin-http', 'Origin HTTP', { type: 'http', no_public_ip: 0, target_host: 'origin.example.test', target_port: 443, url: 'https://origin.example.test', group_name: 'Web', now });
  sqlite.prepare(`INSERT INTO ping_targets (id, name, target, color, expected_status, enabled, created_at, updated_at)
    VALUES ('origin-ping', 'Origin Ping', 'https://origin.example.test/health', '#159754', '200', 1, ?, ?)`).run(now, now);
  sqlite.prepare(`INSERT INTO latency_agents (id, name, color, enabled, created_at, updated_at)
    VALUES ('origin-latency', 'Origin Latency', '#2e7dd7', 1, ?, ?)`).run(now, now);
  sqlite.prepare(`INSERT INTO proxy_targets (id, agent_id, name, protocol, server, port, transport, sni, ws_path, ws_host, enabled, timeout_ms, created_at, updated_at)
    VALUES ('origin-proxy', 'origin-tcp', 'Origin Proxy', 'socks5', '203.0.113.50', 1080, 'tcp', '', '/', '', 1, 5000, ?, ?)`).run(now, now);
  sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES
    ('agent_ping_interval_sec', '15', ?),
    ('agent_auto_update', 'true', ?),
    ('turnstile_site_key', 'origin-site-key', ?)`).run(now, now, now);
  const exported = await exportBackup(jsonRequest({}), source.env);
  return { source, backup: exported.backup, now };
}

async function driveToTerminal(env, jobId, limit = 5000) {
  let job = null;
  const phases = new Set();
  for (let step = 0; step < limit; step += 1) {
    job = await advanceRestoreJob(env, jobId);
    phases.add(job.phase);
    if (TERMINAL.has(job.status)) return { job, phases, steps: step + 1 };
  }
  throw new Error('restore job did not reach terminal state');
}

async function submit(env, body) {
  const submitted = await restoreBackup(jsonRequest(body), env);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, 'queued');
  assert.match(submitted.job_id, /^[a-f0-9]{32}$/);
  return submitted;
}

async function readArchiveJson(archive, key) {
  const raw = archive.objects.get(key);
  assert.notEqual(raw, undefined, `R2 object ${key} must exist`);
  return await parseJsonBytes(typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(raw));
}

async function main() {
  // -------------------------------------------------------------------------
  // 1. Async queue: POST validates/queues only; no live mutation, no snapshot,
  //    payload is encrypted at rest and holds no plaintext secrets.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES ('agent_auto_update', 'false', ?), ('admin_path', '/live-admin', ?)`).run(nowSec(), nowSec());
    archive.objects.set('history/live.json', '{"keep":true}');
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    assert.equal(submitted.job.status, 'queued');
    assert.equal(submitted.job.phase, 'queued');
    const jobRow = sqlite.prepare('SELECT * FROM restore_jobs WHERE id = ?').get(submitted.job_id);
    assert.equal(jobRow.status, 'queued');
    assert.equal(jobRow.phase, 'queued');
    assert.match(jobRow.payload_key, /^restore-jobs\/[a-f0-9]{32}\.json$/);
    // No live mutation inside POST.
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'live-keep'").get()?.name, 'Live Keep');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'origin-tcp'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM nodes WHERE id = 'origin-tcp'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'false');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
    // No full pre-restore snapshot is written for a normal restore.
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);
    assert.equal([...archive.objects.keys()].filter(key => key.startsWith('restore-jobs/')).length, 1);
    assert.equal(archive.objects.has('history/live.json'), true, 'merge submission must not clear runtime R2 history');
    // The persisted job payload is an encrypted envelope without plaintext rows.
    const envelope = await readArchiveJson(archive, jobRow.payload_key);
    assert.equal(envelope.schema, 'nie-sla-internal-restore-job-v1');
    assert.equal(envelope.job_id, submitted.job_id);
    assert.equal(envelope.algorithm, 'A256GCM');
    assert.equal(typeof envelope.ciphertext, 'string');
    assert.equal('rows' in envelope, false);
    const envelopeJson = JSON.stringify(envelope);
    for (const marker of ['Origin TCP', 'origin.example.test', 'agent_auto_update', 'origin-proxy']) {
      assert.equal(envelopeJson.includes(marker), false, `job payload envelope leaked plaintext marker ${marker}`);
    }
    const d1Json = JSON.stringify(jobRow);
    for (const marker of ['Origin TCP', 'origin.example.test', 'origin-proxy']) {
      assert.equal(d1Json.includes(marker), false, `restore_jobs row leaked plaintext marker ${marker}`);
    }
  }

  // -------------------------------------------------------------------------
  // 1b. Synchronous rejections preserve the old contract and never queue a job.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    const jobCount = () => sqlite.prepare('SELECT COUNT(*) AS count FROM restore_jobs').get().count;
    // Missing confirmation word.
    await assert.rejects(
      () => restoreBackup(jsonRequest({ backup, mode: 'merge' }), env),
      error => error?.status === 400 && /RESTORE/.test(error.message),
    );
    // Invalid archive envelope and table shapes.
    await assert.rejects(() => restoreBackup(jsonRequest({ backup: { schema: 'other' }, confirm: 'RESTORE' }), env), error => error?.status === 400);
    const nonArray = structuredClone(backup);
    nonArray.portable.targets = { id: 'x' };
    await assert.rejects(() => restoreBackup(jsonRequest({ backup: nonArray, confirm: 'RESTORE' }), env), error => error?.status === 400);
    const badRow = structuredClone(backup);
    badRow.portable.targets = [null];
    await assert.rejects(() => restoreBackup(jsonRequest({ backup: badRow, confirm: 'RESTORE' }), env), error => error?.status === 400);
    // Non-scalar known-column value is rejected upfront (row shape validation).
    const badCell = structuredClone(backup);
    badCell.portable.targets[0].name = { nested: true };
    await assert.rejects(() => restoreBackup(jsonRequest({ backup: badCell, confirm: 'RESTORE' }), env), error => error?.status === 400 && /类型无效/.test(error.message));
    // Missing primary key.
    const noKey = structuredClone(backup);
    delete noKey.portable.targets[0].id;
    await assert.rejects(() => restoreBackup(jsonRequest({ backup: noKey, confirm: 'RESTORE' }), env), error => error?.status === 400 && /主键字段/.test(error.message));
    // Row caps.
    const tooManyRows = structuredClone(backup);
    tooManyRows.portable.ping_targets = Array.from({ length: 10_001 }, (_, index) => ({ id: `p-${index}`, name: 'x', target: 'https://example.test' }));
    await assert.rejects(() => restoreBackup(jsonRequest({ backup: tooManyRows, confirm: 'RESTORE' }), env), error => error?.status === 413);
    // Replace mode and privileged restore require the current admin password.
    await assert.rejects(() => restoreBackup(jsonRequest({ backup, mode: 'replace', confirm: 'RESTORE' }), env), error => error?.status === 403);
    await assert.rejects(() => restoreBackup(jsonRequest({ backup, mode: 'replace', confirm: 'RESTORE', current_password: 'wrong-password' }), env), error => error?.status === 403);
    assert.equal(jobCount(), 0, 'rejected requests must not queue a restore job');
    assert.equal(archive.objects.size, 0, 'rejected requests must not persist a job payload');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id LIKE 'origin-%'").get().count, 0);
    // Unknown future columns remain ignored for forward compatibility.
    const withUnknown = structuredClone(backup);
    withUnknown.portable.targets[0].unknown_future_column = 'ignored';
    const submitted = await submit(env, { backup: withUnknown, mode: 'merge', confirm: 'RESTORE' });
    const finished = await driveToTerminal(env, submitted.job_id);
    assert.equal(finished.job.status, 'succeeded');
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
  }

  // -------------------------------------------------------------------------
  // 2. Stepwise resume + merge semantics (scoped app_meta keys, rebuild
  //    compatibility tables, preserve unrelated live rows). A step never
  //    mutates live tables before the atomic apply.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES
      ('agent_auto_update', 'false', ?), ('admin_path', '/live-admin', ?), ('runtime_marker', 'keep', ?)`).run(nowSec(), nowSec(), nowSec());
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    const first = await advanceRestoreJob(env, submitted.job_id);
    assert.equal(first.status, 'running');
    assert.equal(first.phase, 'staging');
    assert.equal(first.progress.tables_done, 0);
    // Staging only created a shadow table; live tables are untouched.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id LIKE 'origin-%'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'false');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 1);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);
    let appliedSeen = false;
    let steps = 1;
    for (; steps < 500; steps += 1) {
      const job = await advanceRestoreJob(env, submitted.job_id);
      if (job.progress?.applied) appliedSeen = true;
      if (TERMINAL.has(job.status)) {
        var terminalJob = job;
        break;
      }
      if (!appliedSeen) {
        assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get(), undefined, 'live targets must not change before the atomic apply');
      }
    }
    assert.equal(terminalJob.status, 'succeeded');
    assert.equal(appliedSeen, true);
    assert.ok(steps > 5, 'restore must execute across multiple bounded advance steps');
    assert.deepEqual(terminalJob.restored, {
      targets: 2, ping_targets: 1, latency_agents: 1, proxy_targets: 1, app_meta: 3,
    });
    assert.equal(terminalJob.sessions_revoked, undefined);
    assert.equal(terminalJob.runtime_cleanup, undefined);
    assert.equal(terminalJob.privileged_restore, undefined);
    // Merge: existing unrelated row survives; backup rows are upserted.
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'live-keep'").get()?.name, 'Live Keep');
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-http'").get()?.name, 'Origin HTTP');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM ping_targets WHERE id = 'origin-ping'").get().count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM latency_agents WHERE id = 'origin-latency'").get().count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM proxy_targets WHERE id = 'origin-proxy'").get().count, 1);
    // app_meta scoped keys: backup keys replaced; unrelated existing keys preserved.
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'true');
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_ping_interval_sec'").get()?.value, '15');
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'admin_path'").get()?.value, '/live-admin');
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'runtime_marker'").get()?.value, 'keep');
    // Compatibility tables rebuilt from the merged targets.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM nodes WHERE id IN ('live-keep', 'origin-tcp', 'origin-http')").get().count, 2);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM checks WHERE id IN ('live-keep', 'origin-tcp', 'origin-http')").get().count, 1);
    // Terminal cleanup: no staged tables, no job payload, no snapshot.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('restore-jobs/')), false, 'job payload must be deleted at terminal state');
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);
    assert.equal(archive.objects.has('history/live.json'), false, 'only replace mode clears runtime history');
    const finalRow = sqlite.prepare('SELECT * FROM restore_jobs WHERE id = ?').get(submitted.job_id);
    assert.equal(finalRow.status, 'succeeded');
    assert.equal(finalRow.phase, 'done');
    assert.equal(finalRow.payload_key, null);
    assert.ok(finalRow.finished_at > 0);
  }

  // -------------------------------------------------------------------------
  // 3. Replace mode: shadow swap, index/constraint preservation, bounded
  //    runtime cleanup, no pre-restore snapshot.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'old-target', 'Old Target', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare(`INSERT INTO nodes (id, legacy_target_id, name, group_name, enabled, created_at, updated_at) VALUES ('old-target', 'old-target', 'Old Target', 'Default', 1, 1, 1)`).run();
    sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES
      ('agent_auto_update', 'false', ?), ('admin_path', '/live-admin', ?), ('runtime_marker', 'keep-me', ?), ('totp_sessions', '[]', ?)`).run(nowSec(), nowSec(), nowSec(), nowSec());
    const targetIndexNamesBefore = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'targets' AND sql IS NOT NULL ORDER BY name").all().map(row => row.name);
    // Runtime D1 rows: one large table to observe bounded deletes.
    const insertPing = sqlite.prepare('INSERT INTO ping_history (target_id, agent_id, ts, latency_ms, ok) VALUES (?, ?, ?, ?, 1)');
    sqlite.exec('BEGIN');
    for (let index = 0; index < 5000; index += 1) insertPing.run('old-target', 'agent-a', 1_700_000_000 + index, 10);
    sqlite.exec('COMMIT');
    sqlite.prepare('INSERT INTO latest_status (target_id, checked_at, ok) VALUES (?, ?, 1)').run('old-target', nowSec());
    // Runtime R2 objects (bounded deletion expected) plus one unrelated key.
    archive.objects.set('state/status.json', '{"runtime":true}');
    archive.objects.set('status/status.json', '{"runtime":true}');
    for (let index = 0; index < 230; index += 1) archive.objects.set(`history/day-${String(index).padStart(3, '0')}.json`, 'x');
    for (let index = 0; index < 3; index += 1) archive.objects.set(`agent-history/a-${index}.json`, 'x');
    archive.objects.set('agent-metrics-v1/2026/01.json', 'x');
    archive.objects.set('keep/me.json', '{"keep":true}');

    const submitted = await submit(env, { backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD });
    let job = null;
    let applied = false;
    let maxHistoryDeletedPerStep = 0;
    let maxRuntimeRowsDeletedPerStep = 0;
    let sawRuntimeCleanup = false;
    for (let step = 0; step < 5000; step += 1) {
      const historyBefore = countPrefix(archive, 'history/');
      const pingBefore = sqlite.prepare('SELECT COUNT(*) AS count FROM ping_history').get().count;
      job = await advanceRestoreJob(env, submitted.job_id);
      const historyAfter = countPrefix(archive, 'history/');
      const pingAfter = sqlite.prepare('SELECT COUNT(*) AS count FROM ping_history').get().count;
      if (job.phase === 'runtime_cleanup' || sawRuntimeCleanup) {
        sawRuntimeCleanup = true;
        if (job.phase === 'runtime_cleanup') {
          maxHistoryDeletedPerStep = Math.max(maxHistoryDeletedPerStep, historyBefore - historyAfter);
          maxRuntimeRowsDeletedPerStep = Math.max(maxRuntimeRowsDeletedPerStep, pingBefore - pingAfter);
        }
      }
      if (!applied && job.progress?.applied) {
        applied = true;
        // Live tables are swapped atomically when the job reports applied.
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'old-target'").get().count, 0);
        assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM nodes WHERE id = 'old-target'").get().count, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM nodes WHERE id = 'origin-tcp'").get().count, 1);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM checks WHERE id = 'origin-http'").get().count, 1);
        const targetIndexNamesAfter = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'targets' AND sql IS NOT NULL ORDER BY name").all().map(row => row.name);
        assert.deepEqual(targetIndexNamesAfter, targetIndexNamesBefore, 'replace table swap must recreate all live indexes');
        const targetSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'targets'").get().sql;
        assert.match(targetSql, /CHECK \(type IN \('tcp', 'http'\)\)/, 'swapped table must retain the live table constraints');
        // app_meta scoped keys only: unrelated runtime/sensitive keys survive apply.
        assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'admin_path'").get()?.value, '/live-admin');
        assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'runtime_marker'").get()?.value, 'keep-me');
        assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'true');
        // Runtime cleanup happens after apply, bounded steps.
        assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM ping_history').get().count, 5000, 'runtime cleanup must not run inside the apply step');
      }
      if (TERMINAL.has(job.status)) break;
    }
    assert.equal(job.status, 'succeeded');
    assert.equal(job.phase, 'done');
    assert.equal(job.sessions_revoked, true);
    assert.deepEqual(job.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
    assert.equal(sawRuntimeCleanup, true);
    assert.ok(maxHistoryDeletedPerStep > 0 && maxHistoryDeletedPerStep <= 100, `history cleanup per step must be bounded (saw ${maxHistoryDeletedPerStep})`);
    assert.ok(maxRuntimeRowsDeletedPerStep > 0 && maxRuntimeRowsDeletedPerStep <= 2000, `runtime row cleanup per step must be bounded (saw ${maxRuntimeRowsDeletedPerStep})`);
    // All runtime D1 rows and R2 prefixes cleared; unrelated R2 key survives.
    for (const table of ['latest_status', 'ping_history']) {
      assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0, `runtime table ${table} must be cleared`);
    }
    assert.equal(countPrefix(archive, 'history/'), 0);
    assert.equal(countPrefix(archive, 'agent-history/'), 0);
    assert.equal(countPrefix(archive, 'agent-metrics-v1/'), 0);
    assert.equal(archive.objects.has('state/status.json'), false);
    assert.equal(archive.objects.has('status/status.json'), false);
    assert.equal(archive.objects.has('keep/me.json'), true);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('restore-jobs/')), false);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);
    // Replace revokes admin sessions atomically at terminal success.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key = 'totp_sessions'").get().count, 0);
  }

  // -------------------------------------------------------------------------
  // 4. Cancellation before apply: job ends cancelled, live state untouched,
  //    shadow tables and payload removed. Cancellation after the atomic apply
  //    is reported as too late and the job finishes normally.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES ('agent_auto_update', 'false', ?)`).run(nowSec());
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    const first = await advanceRestoreJob(env, submitted.job_id);
    assert.equal(first.phase, 'staging');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 1);
    const cancelled = await cancelRestoreJob(env, submitted.job_id);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancel_accepted, true);
    assert.equal(cancelled.job.cancel_requested, true);
    let terminal = null;
    for (let step = 0; step < 200; step += 1) {
      const status = await getRestoreJobStatus(env, submitted.job_id);
      terminal = status.job;
      if (TERMINAL.has(terminal.status)) break;
    }
    assert.equal(terminal.status, 'cancelled');
    assert.equal(terminal.phase, 'done');
    assert.equal(terminal.cancelled, true);
    // No live mutation occurred.
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'live-keep'").get()?.name, 'Live Keep');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id LIKE 'origin-%'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'false');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('restore-jobs/')), false);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key = 'agent_ping_interval_sec'").get().count, 0);
    const cancelledRow = sqlite.prepare('SELECT * FROM restore_jobs WHERE id = ?').get(submitted.job_id);
    assert.equal(cancelledRow.status, 'cancelled');
    assert.equal(cancelledRow.payload_key, null);
  }
  {
    // Cancel a job that is still queued: cleanup and terminal cancellation in one step.
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    const cancelled = await cancelRestoreJob(env, submitted.job_id);
    assert.equal(cancelled.cancel_accepted, true);
    assert.equal(cancelled.job.cancel_requested, true);
    let terminal = null;
    for (let step = 0; step < 200; step += 1) {
      const status = await getRestoreJobStatus(env, submitted.job_id);
      terminal = status.job;
      if (TERMINAL.has(terminal.status)) break;
    }
    assert.equal(terminal.status, 'cancelled');
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('restore-jobs/')), false);
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'live-keep'").get()?.name, 'Live Keep');
  }
  {
    // Cancel after the atomic apply: too late, job completes.
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env } = target;
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    const submitted = await submit(env, { backup, mode: 'merge', confirm: 'RESTORE' });
    let job = null;
    for (let step = 0; step < 500; step += 1) {
      job = await advanceRestoreJob(env, submitted.job_id);
      if (job.progress?.applied || TERMINAL.has(job.status)) break;
    }
    assert.equal(job.progress.applied, true);
    assert.equal(job.status, 'running');
    const late = await cancelRestoreJob(env, submitted.job_id);
    assert.equal(late.cancel_accepted, false);
    assert.equal(late.too_late, true);
    assert.equal(late.job.cancel_requested, false);
    const finished = await driveToTerminal(env, submitted.job_id);
    assert.equal(finished.job.status, 'succeeded');
    assert.equal(sqlite.prepare("SELECT name FROM targets WHERE id = 'origin-tcp'").get()?.name, 'Origin TCP');
  }

  // -------------------------------------------------------------------------
  // 5. Failed atomic apply rolls back live tables, compatibility tables,
  //    app_meta and sessions; no runtime cleanup runs; job fails and cleans up.
  // -------------------------------------------------------------------------
  {
    const { backup } = await seedPortableSource();
    const target = await createEnv();
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'old-target', 'Old Target', { type: 'tcp', no_public_ip: 1 });
    sqlite.prepare(`INSERT INTO nodes (id, legacy_target_id, name, group_name, enabled, created_at, updated_at) VALUES ('old-target', 'old-target', 'Old Target', 'Default', 1, 1, 1)`).run();
    sqlite.prepare(`INSERT INTO checks (id, legacy_target_id, node_id, name, group_name, type, target_host, target_port, enabled, created_at, updated_at) VALUES ('old-target', 'old-target', 'old-target', 'Old Target', 'Default', 'tcp', NULL, NULL, 1, 1, 1)`).run();
    sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES ('agent_auto_update', 'false', ?), ('admin_path', '/old-admin', ?), ('totp_sessions', 'old-session', ?)`).run(nowSec(), nowSec(), nowSec());
    sqlite.prepare('INSERT INTO latest_status (target_id, checked_at, ok) VALUES (?, ?, 1)').run('old-target', nowSec());
    archive.objects.set('history/keep.json', 'x');
    const faultyEnv = { ...env, DB: faultDb(env.DB, sql => /RENAME TO "proxy_targets"/.test(sql)) };
    const submitted = await submit(faultyEnv, { backup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD });
    let job = null;
    for (let step = 0; step < 5000; step += 1) {
      job = await advanceRestoreJob(faultyEnv, submitted.job_id);
      if (TERMINAL.has(job.status)) break;
    }
    assert.equal(job.status, 'failed');
    assert.equal(job.phase, 'done');
    assert.match(job.error, /应用恢复数据失败/);
    assert.match(job.error, /线上数据未改变/);
    assert.match(job.error, /injected restore apply failure/);
    assert.equal(job.applied, false);
    // Everything in the failed transaction rolled back, including the targets
    // table swap that executed before the injected failure.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'old-target'").get().count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id LIKE 'origin-%'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM nodes WHERE id = 'old-target'").get().count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM nodes WHERE id LIKE 'origin-%'").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM checks WHERE id = 'old-target'").get().count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM checks WHERE id LIKE 'origin-%'").get().count, 0);
    const targetIndexes = sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND tbl_name = 'targets' AND sql IS NOT NULL").get().count;
    assert.ok(targetIndexes >= 7, 'rolled back targets indexes must be intact');
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'false');
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'admin_path'").get()?.value, '/old-admin');
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'totp_sessions'").get()?.value, 'old-session');
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM latest_status').get().count, 1, 'runtime cleanup must not run after a failed apply');
    assert.equal(archive.objects.has('history/keep.json'), true);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('restore-jobs/')), false, 'failed job payload must be cleaned up');
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore_stage_%'").get().count, 0);
  }

  // -------------------------------------------------------------------------
  // 6. Protected restore: R2 job payload and D1 job row never contain
  //    plaintext secrets or passwords; re-wrapped credentials work.
  // -------------------------------------------------------------------------
  {
    const source = await createEnv({ TOTP_ENCRYPTION_KEY: OLD_TOTP_KEY });
    const { sqlite: sourceSqlite, env: sourceEnv } = source;
    const now = nowSec();
    insertTarget(sourceSqlite, 'cred-agent', 'Cred Agent', { type: 'tcp', no_public_ip: 1, now });
    const agentToken = await getOrCreateAgentToken(sourceEnv, 'agent', 'cred-agent');
    const proxyPlaintext = JSON.stringify({ uuid: '11111111-1111-4111-8111-111111111111', password: 'proxy-secret-marker-123' });
    const proxyCiphertext = await encryptScopedSecret(proxyPlaintext, sourceEnv, 'proxy:cred-agent:proxy-cred');
    sourceSqlite.prepare('INSERT INTO proxy_targets (id, agent_id, name, protocol, server, port, transport, sni, ws_path, ws_host, enabled, timeout_ms, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 5000, ?, ?)')
      .run('proxy-cred', 'cred-agent', 'Cred Proxy', 'socks5', '203.0.113.77', 1080, 'tcp', '', '/', '', now, now);
    sourceSqlite.prepare('INSERT INTO proxy_target_secrets (target_id, agent_id, secret_ciphertext, updated_at) VALUES (?, ?, ?, ?)')
      .run('proxy-cred', 'cred-agent', proxyCiphertext, now);
    const alertSettings = JSON.stringify({ enabled: true, webhook_url: 'https://hooks.example.test/alert-secret-marker-456' });
    sourceSqlite.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').run('alert_settings', alertSettings, now);
    const protectedBackup = (await exportBackup(jsonRequest({ include_secrets: true, password: BACKUP_PASSWORD }), sourceEnv)).backup;
    assert.match(agentToken, /^nst_/);

    const target = await createEnv({ TOTP_ENCRYPTION_KEY: NEW_TOTP_KEY });
    const { sqlite, env, archive } = target;
    insertTarget(sqlite, 'live-keep', 'Live Keep', { type: 'tcp', no_public_ip: 1 });
    const submitted = await submit(env, {
      backup: protectedBackup,
      password: BACKUP_PASSWORD,
      mode: 'merge',
      confirm: 'RESTORE',
      allow_sensitive_restore: true,
      current_password: ADMIN_PASSWORD,
    });
    const row = sqlite.prepare('SELECT * FROM restore_jobs WHERE id = ?').get(submitted.job_id);
    const envelope = await readArchiveJson(archive, row.payload_key);
    const markers = [agentToken, 'proxy-secret-marker-123', 'alert-secret-marker-456', BACKUP_PASSWORD, ADMIN_PASSWORD];
    const envelopeJson = JSON.stringify(envelope);
    const rowJson = JSON.stringify(row);
    for (const marker of markers) {
      assert.equal(envelopeJson.includes(marker), false, `R2 job envelope leaked secret marker: ${marker}`);
      assert.equal(rowJson.includes(marker), false, `D1 restore_jobs row leaked secret marker: ${marker}`);
    }
    assert.equal(JSON.stringify([...archive.objects.values()]).includes(agentToken), false);
    const finished = await driveToTerminal(env, submitted.job_id);
    assert.equal(finished.job.status, 'succeeded');
    assert.equal(finished.job.privileged_restore, true);
    assert.equal(finished.job.sessions_revoked, true);
    assert.equal(finished.job.restored.agent_tokens, 1);
    assert.equal(finished.job.restored.proxy_target_secrets, 1);
    assert.equal(finished.job.restored.sensitive_meta, 1);
    assert.equal(await verifyAgentCredential(env, 'agent', 'cred-agent', agentToken), true);
    const proxyRow = sqlite.prepare("SELECT secret_ciphertext FROM proxy_target_secrets WHERE target_id = 'proxy-cred'").get();
    const decryptedProxy = await decryptScopedSecret(proxyRow.secret_ciphertext, env, 'proxy:cred-agent:proxy-cred');
    assert.equal(decryptedProxy.value, proxyPlaintext);
    assert.equal(decryptedProxy.needsMigration, false);
    assert.equal(sqlite.prepare("SELECT value FROM app_meta WHERE key = 'alert_settings'").get()?.value, alertSettings);
    assert.equal([...archive.objects.keys()].some(key => key.startsWith('restore-jobs/')), false);
    // Sessions were revoked atomically with the terminal transition.
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key = 'totp_sessions'").get().count, 0);
  }

  // -------------------------------------------------------------------------
  // 7. Schema: legacy-schema early-return path (bundle marker v38 + all old
  //    migration markers) receives restore_jobs and the bumped bundle marker.
  // -------------------------------------------------------------------------
  {
    const database = new DatabaseSync(':memory:');
    database.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    const markers = [
      'schema:worker-v26-20260810-quota',
      'schema:worker-v27-next-probe',
      'schema:worker-v28-probe-buffer',
      'schema:worker-v29-agent-task-retention',
      'schema:worker-v30-backroute-task',
      'schema:worker-v31-agent-contacts',
      'schema:worker-v32-proxy-targets',
      'schema:worker-v33-proxy-links',
      'schema:worker-v34-latency-pending',
      'schema:worker-v35-ping-expected-status',
      'schema:worker-v36-incident-sort',
      'schema:worker-v37-incident-sort-key',
    ];
    const insert = database.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, 1)`);
    for (const marker of markers) insert.run(marker, '1');
    insert.run('schema:worker-bundle', 'v38-20261215');
    const legacyD1 = {
      prepare(sql) {
        let values = [];
        return {
          bind(...params) { values = params; return this; },
          async run() { return database.prepare(sql).run(...values); },
          async all() { return { results: database.prepare(sql).all(...values) }; },
          async first() { return database.prepare(sql).get(...values) || null; },
        };
      },
    };
    const { ensureV6Schema: ensureLegacySchema } = await import('../src/admin/schema.js?legacy-restore-jobs');
    await ensureLegacySchema({ DB: legacyD1 });
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'restore_jobs'").get().count, 1, 'legacy early-return path must create restore_jobs');
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_restore_jobs_status'").get().count, 1);
    assert.equal(database.prepare("SELECT value FROM app_meta WHERE key = 'schema:worker-v38-restore-jobs'").get()?.value, '1');
    assert.match(database.prepare("SELECT value FROM app_meta WHERE key = 'schema:worker-bundle'").get()?.value || '', /^v39-/);
  }

  console.log('async backup restore job tests passed');
}

function countPrefix(archive, prefix) {
  return [...archive.objects.keys()].filter(key => key.startsWith(prefix)).length;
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

function faultDb(base, predicate) {
  return {
    prepare(sql) {
      const statement = base.prepare(sql);
      return {
        bind(...params) { statement.bind(...params); return this; },
        async run() {
          if (predicate(sql)) throw new Error('injected restore apply failure');
          return await statement.run();
        },
        async all() { return await statement.all(); },
        async first() { return await statement.first(); },
      };
    },
    async batch(statements) { return await base.batch(statements); },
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

await main();
