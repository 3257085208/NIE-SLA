import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { handleRequest } from '../src/routes.js';
import { ensureV6Schema } from '../src/admin/schema.js';
import { exportBackup } from '../src/admin/backup.js';
import { createAdminSession } from '../src/totp.js';

globalThis.crypto ||= webcrypto;

const ADMIN_PASSWORD = 'Route-admin-password-for-restore-tests-123!';

function d1(database) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() {
          const result = database.prepare(sql).run(...values);
          return { success: true, meta: { changes: Number(result.changes || 0) } };
        },
        async all() { return { results: database.prepare(sql).all(...values) }; },
        async first() { return database.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) {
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

const database = new DatabaseSync(':memory:');
const archive = mockArchive();
const env = {
  DB: d1(database),
  ARCHIVE: archive,
  RATE_LIMIT_D1: true,
  TIMEZONE_OFFSET_MINUTES: '480',
  ADMIN_USERNAME: 'owner',
  ADMIN_PASSWORD,
  TOTP_ENCRYPTION_KEY: 'route-totp-key-for-restore-tests-1234567890',
  BACKUP_SNAPSHOT_KEY: 'route-snapshot-key-for-restore-tests-123456',
};
await ensureV6Schema(env);
const session = await createAdminSession(env, { subject: 'test-owner' });
const adminHeaders = { 'x-admin-session': session.session_id, 'content-type': 'application/json' };

function adminRequest(path, { method = 'GET', ip = '198.51.100.10', body = null } = {}) {
  return new Request(`https://status.example${path}`, {
    method,
    headers: { ...adminHeaders, 'cf-connecting-ip': ip },
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
}

function anonRequest(path, { method = 'GET', ip = '198.51.100.20', body = null } = {}) {
  return new Request(`https://status.example${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
}

const now = Math.floor(Date.now() / 1000);
database.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
  VALUES ('origin-route', 'Origin Route', 'Default', 'tcp', 1, 1, ?, ?, 1)`).run(now, now);
const exported = await exportBackup(new Request('https://status.example/api/backup/export'), env);
const portableBackup = exported.backup;
assert.equal(portableBackup.portable.targets.length, 1);

// --- Authentication is required for status and cancellation routes -------
for (const [path, method] of [
  ['/api/backup/restore', 'POST'],
  ['/api/backup/restore/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'GET'],
  ['/api/backup/restore/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/cancel', 'POST'],
]) {
  await assert.rejects(
    handleRequest(anonRequest(path, { method, body: method === 'POST' ? { backup: portableBackup, confirm: 'RESTORE' } : null }), env),
    (error) => error?.status === 401,
    `${method} ${path} must require an admin session`,
  );
}

// --- POST validation is synchronous; rate limit stays 3 per 300s ----------
{
  const ip = '198.51.100.30';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(
      () => handleRequest(adminRequest('/api/backup/restore', { method: 'POST', ip, body: { backup: portableBackup, mode: 'merge' } }), env),
      (error) => error?.status === 400 && /RESTORE/.test(error.message),
    );
  }
  const limited = await handleRequest(adminRequest('/api/backup/restore', { method: 'POST', ip, body: { backup: portableBackup, mode: 'merge', confirm: 'RESTORE' } }), env);
  assert.equal(limited.status, 429, 'restore submission must be rate limited');
}

// --- Successful async merge flow through the real route handler -----------
{
  const ip = '198.51.100.40';
  database.prepare("UPDATE targets SET name = 'Changed Live' WHERE id = 'origin-route'").run();
  const submitResponse = await handleRequest(adminRequest('/api/backup/restore', {
    method: 'POST', ip, body: { backup: portableBackup, mode: 'merge', confirm: 'RESTORE' },
  }), env);
  assert.equal(submitResponse.status, 202, 'restore submission must return HTTP 202');
  const submitted = await submitResponse.json();
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, 'queued');
  assert.match(submitted.job_id, /^[a-f0-9]{32}$/);
  assert.equal(submitted.job.status, 'queued');
  assert.equal(database.prepare("SELECT name FROM targets WHERE id = 'origin-route'").get().name, 'Changed Live', 'POST must not mutate live data');
  assert.equal([...archive.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);

  let job = null;
  for (let step = 0; step < 2000; step += 1) {
    const response = await handleRequest(adminRequest(`/api/backup/restore/${submitted.job_id}`, { ip }), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    job = body.job;
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break;
  }
  assert.equal(job.status, 'succeeded');
  assert.equal(database.prepare("SELECT name FROM targets WHERE id = 'origin-route'").get().name, 'Origin Route');
  assert.equal(archive.objects.size, 0, 'job payload and runtime objects must be cleaned up at terminal state');

  await assert.rejects(
    () => handleRequest(adminRequest('/api/backup/restore/not-a-valid-job-id', { ip: '198.51.100.41' }), env),
    (error) => error?.status === 400,
  );
  await assert.rejects(
    () => handleRequest(adminRequest('/api/backup/restore/abcdefabcdefabcdefabcdefabcdefab', { ip: '198.51.100.42' }), env),
    (error) => error?.status === 404,
  );
}

// --- Cancellation route ----------------------------------------------------
{
  const ip = '198.51.100.50';
  const submitResponse = await handleRequest(adminRequest('/api/backup/restore', {
    method: 'POST', ip, body: { backup: portableBackup, mode: 'merge', confirm: 'RESTORE' },
  }), env);
  assert.equal(submitResponse.status, 202);
  const submitted = await submitResponse.json();
  database.prepare("UPDATE targets SET name = 'Should Stay' WHERE id = 'origin-route'").run();
  const cancelResponse = await handleRequest(adminRequest(`/api/backup/restore/${submitted.job_id}/cancel`, { method: 'POST', ip: '198.51.100.51' }), env);
  assert.equal(cancelResponse.status, 200);
  const cancelled = await cancelResponse.json();
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancel_accepted, true);
  let job = cancelled.job;
  for (let step = 0; step < 500 && !['succeeded', 'failed', 'cancelled'].includes(job.status); step += 1) {
    const response = await handleRequest(adminRequest(`/api/backup/restore/${submitted.job_id}`, { ip }), env);
    job = (await response.json()).job;
  }
  assert.equal(job.status, 'cancelled');
  assert.equal(database.prepare("SELECT name FROM targets WHERE id = 'origin-route'").get().name, 'Should Stay', 'cancelled job must not mutate live data');
  assert.equal(archive.objects.size, 0);
}

// --- Status/cancel rate limits --------------------------------------------
{
  const statusIp = '198.51.100.60';
  const cancelIp = '198.51.100.61';
  const insertRate = database.prepare('INSERT INTO rate_limits (key, ts) VALUES (?, ?)');
  database.exec('BEGIN');
  for (let index = 0; index < 600; index += 1) insertRate.run(`backup-restore-status:${statusIp}`, now);
  for (let index = 0; index < 20; index += 1) insertRate.run(`backup-restore-cancel:${cancelIp}`, now);
  database.exec('COMMIT');
  const statusLimited = await handleRequest(adminRequest('/api/backup/restore/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { ip: statusIp }), env);
  assert.equal(statusLimited.status, 429, 'restore status polling must be rate limited');
  const cancelLimited = await handleRequest(adminRequest('/api/backup/restore/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/cancel', { method: 'POST', ip: cancelIp }), env);
  assert.equal(cancelLimited.status, 429, 'restore cancellation must be rate limited');
  // Authentication is checked before the rate limit on both routes.
  await assert.rejects(
    () => handleRequest(anonRequest('/api/backup/restore/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { ip: statusIp }), env),
    (error) => error?.status === 401,
  );
  await assert.rejects(
    () => handleRequest(anonRequest('/api/backup/restore/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/cancel', { method: 'POST', ip: cancelIp }), env),
    (error) => error?.status === 401,
  );
}

// --- Replace mode revokes the admin session at terminal success -----------
{
  const ip = '198.51.100.70';
  const submitResponse = await handleRequest(adminRequest('/api/backup/restore', {
    method: 'POST', ip,
    body: { backup: portableBackup, mode: 'replace', confirm: 'RESTORE', current_password: ADMIN_PASSWORD },
  }), env);
  assert.equal(submitResponse.status, 202);
  const submitted = await submitResponse.json();
  let job = null;
  for (let step = 0; step < 2000; step += 1) {
    const response = await handleRequest(adminRequest(`/api/backup/restore/${submitted.job_id}`, { ip }), env);
    assert.equal(response.status, 200);
    job = (await response.json()).job;
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break;
  }
  assert.equal(job.status, 'succeeded');
  assert.equal(job.sessions_revoked, true);
  assert.deepEqual(job.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
  // The old session must be rejected on the next request.
  await assert.rejects(
    () => handleRequest(adminRequest(`/api/backup/restore/${submitted.job_id}`, { ip: '198.51.100.71' }), env),
    (error) => error?.status === 401,
    'replace restore must revoke the admin session at terminal success',
  );
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key IN ('totp_sessions', 'totp_session_id', 'totp_session_expires')").get().count, 0);
  assert.equal(archive.objects.size, 0);
}

console.log('backup restore async route tests passed');
