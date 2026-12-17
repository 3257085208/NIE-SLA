import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { ensureV6Schema } from '../src/admin/schema.js';
import { parseJsonBytes } from '../src/r2-body.js';
import { cleanupFinishedAgentTasks, createAgentTask, createAgentTasks, claimAgentTask, completeAgentTask, listAgentTasks, cancelAgentTask, agentTaskCancelStatus, normalizeRunnerInstanceId, normalizeTaskResult } from '../src/admin/agent-tasks.js';
import { getGeoIpSettings, submitAgentLocation, updateGeoIpSettings, validateCustomGeoIpUrl } from '../src/admin/agent-location.js';
import { exportBackup, previewBackup, restoreBackup, getRestoreJobStatus } from '../src/admin/backup.js';
import { getOrCreateAgentToken, verifyAgentCredential } from '../src/agent-credentials.js';
import { migrateNqImageHostEncryption } from '../src/nq-image-host.js';
import { decryptSecretValue, ENCRYPTED_SECRET_PREFIX } from '../src/totp.js';
import { normalizeAgentCapabilities } from '../src/metrics.js';

globalThis.crypto ||= webcrypto;

assert.deepEqual(
  normalizeAgentCapabilities({
    protocol: 1,
    mode: 'compatibility',
    privileged: true,
    actions: ['nodequality', 'ip_unlock', 'shell'],
  }, 123),
  {
    protocol: 1,
    mode: 'compatibility',
    manager_version: null,
    privileged: false,
    actions: ['ip_unlock'],
    service_schema: 0,
    update_state: null,
    observed_at: 123,
  },
);

assert.deepEqual(
  normalizeAgentCapabilities({
    protocol: 1,
    mode: 'manager',
    privileged: true,
    manager_version: 'v1.1.26',
    service_schema: 4,
    update_state: 'current',
    actions: ['nodequality', 'ip_unlock', 'backroute', 'shell'],
  }, 456),
  {
    protocol: 1,
    mode: 'manager',
    manager_version: 'v1.1.26',
    privileged: true,
    actions: ['nodequality', 'ip_unlock', 'backroute'],
    service_schema: 4,
    update_state: 'current',
    observed_at: 456,
  },
  'manager heartbeat normalization must preserve the backroute capability',
);

async function driveRestore(targetEnv, body) {
  const submitted = await restoreBackup(jsonRequest(body), targetEnv);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, 'queued');
  assert.match(submitted.job_id, /^[a-f0-9]{32}$/);
  let job = submitted.job;
  let steps = 0;
  while (!['succeeded', 'failed', 'cancelled'].includes(job.status)) {
    steps += 1;
    if (steps > 3000) throw new Error('restore job did not reach a terminal state');
    job = (await getRestoreJobStatus(targetEnv, submitted.job_id)).job;
  }
  return { ...job, ok: job.status === 'succeeded' };
}

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
sqlite.exec(`CREATE TABLE agent_metrics_state (
  agent_id TEXT PRIMARY KEY,
  agent_label TEXT,
  updated_at TEXT,
  hostname TEXT,
  cpu_percent REAL,
  memory TEXT,
  load TEXT,
  disk TEXT,
  net TEXT,
  diskio TEXT,
  stats TEXT,
  uptime_sec INTEGER,
  vps_info TEXT,
  agent_version TEXT,
  process_count INTEGER,
  pings TEXT,
  thread_count INTEGER
)`);
sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, '1', ?)`)
  .run('schema:worker-v16-20260726-nodes-tasks-backup', Math.floor(Date.now() / 1000));
const d1Stats = { batchSizes: [] };
const env = {
  DB: d1(sqlite, d1Stats),
  ARCHIVE: {
    objects: new Map(),
    async put(key, value) { this.objects.set(key, value); },
    async get(key) {
      const value = this.objects.get(key);
      if (value == null) return null;
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
      return { arrayBuffer: async () => bytes, json: async () => parseJsonBytes(bytes), size: bytes.byteLength };
    },
    async head(key) {
      const value = this.objects.get(key);
      if (value == null) return null;
      return { size: typeof value === 'string' ? new TextEncoder().encode(value).byteLength : value.byteLength };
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
  },
  TOTP_ENCRYPTION_KEY: 'test-key-that-is-long-enough-for-encryption',
  TIMEZONE_OFFSET_MINUTES: '480',
  ADMIN_PASSWORD: 'Admin-password-for-backup-test-123!',
};
await ensureV6Schema(env);
assert.equal(
  sqlite.prepare(`SELECT COUNT(*) AS count FROM pragma_table_info('agent_metrics_state') WHERE name = 'capabilities'`).get().count,
  1,
);

const now = Math.floor(Date.now() / 1000);
sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
  VALUES (?, ?, 'Default', 'tcp', 1, 1, ?, ?, 1)`).run('vps-a', 'VPS A', now, now);
sqlite.prepare(`INSERT INTO nodes (id, legacy_target_id, name, group_name, enabled, created_at, updated_at)
  VALUES (?, ?, ?, 'Default', 1, ?, ?)`).run('vps-a', 'vps-a', 'VPS A', now, now);
sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
  VALUES (?, ?, 'Default', 'tcp', 1, 1, ?, ?, 1)`).run('vps-b', 'VPS B', now, now);
sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
  VALUES (?, ?, 'Default', 'tcp', 1, 1, ?, ?, 1)`).run('bitsflowcloud-lax-9929&cmin2', 'BitsFlow RAW ID', now, now);
sqlite.prepare(`INSERT INTO nodes (id, legacy_target_id, name, group_name, enabled, created_at, updated_at)
  VALUES (?, ?, ?, 'Default', 1, ?, ?)`).run('bitsflowcloud-lax-9929&cmin2', 'bitsflowcloud-lax-9929&cmin2', 'BitsFlow RAW ID', now, now);
const managerCapabilities = JSON.stringify({
  protocol: 1,
  mode: 'manager',
  privileged: true,
  actions: ['nodequality', 'ip_unlock', 'backroute'],
});
sqlite.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, capabilities) VALUES (?, ?, ?)`)
  .run('vps-a', new Date().toISOString(), managerCapabilities);
sqlite.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, capabilities) VALUES (?, ?, ?)`)
  .run('vps-b', new Date().toISOString(), managerCapabilities);
sqlite.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, capabilities) VALUES (?, ?, ?)`)
  .run('bitsflowcloud-lax-9929-cmin2', new Date().toISOString(), managerCapabilities);

const batch = await createAgentTasks(env, ['vps-a', 'vps-b', 'missing-agent', 'vps-a'], 'ip_unlock');
assert.equal(batch.requested, 3);
assert.equal(batch.created.length, 2);
assert.deepEqual(batch.created.map((task) => task.agent_id).sort(), ['vps-a', 'vps-b']);
assert.equal(batch.rejected.length, 1);
assert.equal(batch.rejected[0].agent_id, 'missing-agent');
await assert.rejects(
  () => createAgentTasks(env, [], 'ip_unlock'),
  error => error?.status === 400,
);
const bulkIds = [];
for (let index = 0; index < 10; index += 1) {
  const id = `bulk-${index}`;
  bulkIds.push(id);
  sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
    VALUES (?, ?, 'Default', 'tcp', 1, 1, ?, ?, 1)`).run(id, `Bulk ${index}`, now, now);
  sqlite.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, capabilities) VALUES (?, ?, ?)`)
    .run(id, new Date().toISOString(), managerCapabilities);
}
const largeBatch = await createAgentTasks(env, [...bulkIds, 'missing-bulk-agent'], 'ip_unlock');
assert.equal(largeBatch.requested, 11);
assert.equal(largeBatch.created.length, 10, 'bounded-concurrency bulk queueing must still create every valid VPS task');
assert.equal(largeBatch.rejected.length, 1);
assert.equal(largeBatch.rejected[0].agent_id, 'missing-bulk-agent');
for (const id of bulkIds) {
  const claim = await claimAgentTask(env, id);
  assert.equal(claim.task.action, 'ip_unlock');
  await completeAgentTask(jsonRequest({ status: 'failed', error: 'bulk cleanup' }), env, claim.task.id, id);
}
sqlite.prepare(`DELETE FROM agent_tasks WHERE agent_id LIKE 'bulk-%'`).run();
sqlite.prepare(`DELETE FROM targets WHERE id LIKE 'bulk-%'`).run();
const batchClaim = await claimAgentTask(env, 'vps-a');
await completeAgentTask(jsonRequest({ status: 'failed', error: 'batch cleanup' }), env, batchClaim.task.id, 'vps-a');
const batchClaimB = await claimAgentTask(env, 'vps-b');
await completeAgentTask(jsonRequest({ status: 'failed', error: 'batch cleanup' }), env, batchClaimB.task.id, 'vps-b');

const backrouteTask = await createAgentTask(jsonRequest({ agent_id: 'vps-b', action: 'backroute' }), env);
assert.equal(backrouteTask.task.action, 'backroute');
assert.equal(backrouteTask.task.action_label, '回程检测');
const backrouteClaim = await claimAgentTask(env, 'vps-b');
assert.equal(backrouteClaim.task.action, 'backroute');
assert.equal(backrouteClaim.task.timeout_sec, 900);
const backrouteCompleted = await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: { routes: ['电信(203.0.113.8): 经由 CN2 | 线路识别'] },
}), env, backrouteClaim.task.id, 'vps-b');
assert.equal(backrouteCompleted.task.status, 'succeeded');
assert.deepEqual(JSON.parse(sqlite.prepare(`SELECT backroute_data FROM targets WHERE id = ?`).get('vps-b').backroute_data), [
  { carrier: '电信', target: '203.0.113.8', line: 'CN2' },
]);

const structuredBackrouteTask = await createAgentTask(jsonRequest({ agent_id: 'vps-b', action: 'backroute' }), env);
assert.equal(structuredBackrouteTask.task.action, 'backroute');
const structuredBackrouteClaim = await claimAgentTask(env, 'vps-b');
await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: {
    routes: [
      { carrier: '电信', target: '219.141.136.12', line: '163', confidence: 'high', asns: [4134] },
      { carrier: '联通', target: '202.106.50.1', line: '9929', confidence: 'high', asns: [9929] },
      { carrier: '移动', target: '221.130.33.52', line: 'CMI', confidence: 'high', asns: [58453] },
    ],
    report: '电信(219.141.136.12): 线路 163\n联通(202.106.50.1): 线路 9929\n移动(221.130.33.52): 线路 CMI',
  },
}), env, structuredBackrouteClaim.task.id, 'vps-b');
assert.deepEqual(JSON.parse(sqlite.prepare(`SELECT backroute_data FROM targets WHERE id = ?`).get('vps-b').backroute_data), [
  { carrier: '电信', target: '219.141.136.12', line: '163', confidence: 'high', asns: [4134] },
  { carrier: '联通', target: '202.106.50.1', line: '9929', confidence: 'high', asns: [9929] },
  { carrier: '移动', target: '221.130.33.52', line: 'CMI', confidence: 'high', asns: [58453] },
]);
assert.equal(normalizeTaskResult('backroute', {
  routes: [{ carrier: '电信', target: '203.0.113.8', line: '电信' }],
}).routes[0].line, '未识别', 'a carrier name must never be stored as a line name');

const rawId = 'bitsflowcloud-lax-9929&cmin2';
const canonicalRawId = 'bitsflowcloud-lax-9929-cmin2';
const rawTask = await createAgentTask(jsonRequest({ agent_id: rawId, action: 'ip_unlock' }), env);
assert.equal(rawTask.task.agent_id, rawId, 'raw target IDs must be preserved on queued tasks');
const rawClaim = await claimAgentTask(env, canonicalRawId);
assert.equal(rawClaim.task.id, rawTask.task.id, 'canonical Agent IDs must claim raw-ID tasks');
await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }] },
}), env, rawClaim.task.id, canonicalRawId);
assert.match(sqlite.prepare(`SELECT unlock_data FROM targets WHERE id = ?`).get(rawId).unlock_data, /Netflix/);
const rawHistory = await listAgentTasks(env, new URL(`https://example.test/api/agent-tasks?agent_id=${encodeURIComponent(canonicalRawId)}`));
assert.equal(rawHistory.tasks[0].agent_id, rawId, 'history must keep the raw target ID visible to the admin table');

const created = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'ip_unlock' }), env);
assert.equal(created.task.status, 'queued');
await assert.rejects(
  () => createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'nodequality' }), env),
  error => error?.status === 409,
);
await assert.rejects(
  () => createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'bash -lc whoami' }), env),
  error => error?.status === 400,
);

const claimed = await claimAgentTask(env, 'vps-a');
assert.equal(claimed.task.action, 'ip_unlock');
assert.equal(claimed.task.timeout_sec, 600);
assert.equal(claimed.poll_after_sec, 600);
const completed = await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: {
    services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }],
    report: 'IP 质量体检报告：117.55.*.*\r\n五、流媒体解锁检测\u001b[31m彩色\u001b[0m\n',
  },
  output_excerpt: 'IPv4 解锁测试完成',
  agent_version: 'v1.0.21',
}), env, claimed.task.id, 'vps-a');
assert.equal(completed.task.status, 'succeeded');
assert.equal(JSON.parse(sqlite.prepare(`SELECT unlock_data FROM targets WHERE id = ?`).get('vps-a').unlock_data).services[0].name, 'Netflix');
const storedTaskResult = typeof completed.task.result === 'string'
  ? JSON.parse(completed.task.result)
  : completed.task.result;
const storedReport = storedTaskResult.report;
assert.equal(storedReport, 'IP 质量体检报告：117.55.*.*\n五、流媒体解锁检测\u001b[31m彩色\u001b[0m');
const longReport = 'x'.repeat(70 * 1024);
assert.equal(normalizeTaskResult('ip_unlock', { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }], report: longReport }).report.length, 64 * 1024, 'IP unlock reports must be capped at 64 KiB on the Worker');
assert.equal(normalizeTaskResult('ip_unlock', { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }], report: '\r\u0000ok\u001b[31mred\u001b[0m' }).report, 'ok\u001b[31mred\u001b[0m', 'IP unlock reports must drop control characters while keeping ANSI SGR colors');
const adReport = 'IP 质量体检报告：117.55.*.*\n五、流媒体解锁检测\n========================================================================\n今日IP检测量：1；总检测量：2。感谢使用xy系列脚本！\nTERM environment variable not set.\nSPONSORSPONSORSPONSOR\nIPWOIPWOIPWO https://www.ipwo.net/\n';
const trimmedAdReport = normalizeTaskResult('ip_unlock', { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }], report: adReport }).report;
assert.equal(trimmedAdReport, 'IP 质量体检报告：117.55.*.*\n五、流媒体解锁检测\n========================================================================\n今日IP检测量：1；总检测量：2。感谢使用xy系列脚本！\n');
assert.doesNotMatch(trimmedAdReport, /SPONSOR|IPWO|TERM environment/, 'IP unlock reports must strip sponsor advertisements after the report footer');
const fallbackAdReport = normalizeTaskResult('ip_unlock', { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }], report: 'IP 质量体检报告\n五、流媒体解锁检测\nNEWSPONSORBANNER\nhttps://example.com/ad\n' }).report;
assert.equal(fallbackAdReport, 'IP 质量体检报告\n五、流媒体解锁检测\n');
const ansiAdReport = '\u001b[36mIP 质量体检报告：117.55.*.*\u001b[0m\n\u001b[36m今日IP检测量：1；总检测量：2。感谢使用xy系列脚本！\u001b[0m\nTERM environment variable not set.\nSPONSORSPONSORSPONSOR\n';
const trimmedAnsiAdReport = normalizeTaskResult('ip_unlock', { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }], report: ansiAdReport }).report;
assert.match(trimmedAnsiAdReport, /今日IP检测量/, 'ANSI-colored report tails must still be detected');
assert.doesNotMatch(trimmedAnsiAdReport, /SPONSOR|TERM environment/, 'ANSI-colored ad footers must still be stripped');


const nq = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'nodequality' }), env);
const nqClaim = await claimAgentTask(env, 'vps-a');
assert.equal(nqClaim.task.id, nq.task.id);
assert.equal(nq.task.expires_at - nq.task.requested_at, 7 * 24 * 60 * 60 + 900, 'NQ queue expiry must stay at 7 days even with the legacy timeout shim');
assert.equal(nqClaim.task.timeout_sec, 3600);
assert.deepEqual(nqClaim.task.options, { hardware: 'f', ip: 'y', net: 'y', route: 'y', accelerator: 'auto' });
await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: {
    report_url: 'https://nodequality.com/r/example123',
    report: {
      tabs: [
        { id: 'basic', title: '基本信息', content: 'CPU: Test' },
        { id: 'ip', title: 'IP质量', content: '五、流媒体及AI服务解锁检测\n服务商： TikTok Netflix\n状态： 解锁 失败\n地区： [TW] []\n方式： DNS DNS' },
        { id: 'network', title: '网络质量', content: 'Network: Test' },
        { id: 'route', title: '回程路由', content: 'Route: Test' },
      ],
    },
  },
}), env, nq.task.id, 'vps-a');
const storedNq = sqlite.prepare(`SELECT nq_url, nq_report, nq_unlock_data, nq_unlock_updated_at FROM targets WHERE id = ?`).get('vps-a');
assert.equal(storedNq.nq_url, 'https://nodequality.com/r/example123');
assert.deepEqual(JSON.parse(storedNq.nq_report).tabs.map((tab) => tab.id), ['basic', 'ip', 'network', 'route']);
assert.equal(JSON.parse(storedNq.nq_unlock_data).source, 'NQ');
assert.deepEqual(JSON.parse(storedNq.nq_unlock_data).services.map((service) => [service.id, service.status]), [['tiktok', '解锁'], ['netflix', '失败']]);
assert.ok(Number(storedNq.nq_unlock_updated_at) > 0);
assert.equal((await listAgentTasks(env, new URL('https://example.test/api/agent-tasks?agent_id=vps-a'))).tasks.length, 3);

const nqCustom = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'nodequality', options: { hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'eo' } }), env);
const nqCustomClaim = await claimAgentTask(env, 'vps-a');
assert.equal(nqCustomClaim.task.id, nqCustom.task.id);
assert.equal(nqCustomClaim.task.timeout_sec, 3600);
assert.deepEqual(nqCustomClaim.task.options, { hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'auto' });
await completeAgentTask(jsonRequest({ status: 'failed', error: 'custom options cleanup' }), env, nqCustomClaim.task.id, 'vps-a');
const nqWithoutReport = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'nodequality' }), env);
await claimAgentTask(env, 'vps-a');
const nqWithoutReportResult = await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: { report_url: 'https://nodequality.com/r/missingReport123' },
}), env, nqWithoutReport.task.id, 'vps-a');
const missingReportPayload = nqWithoutReportResult.task.result;
assert.equal(missingReportPayload.report_saved, false);
assert.equal(missingReportPayload.image_upload.uploaded, 0);
assert.match(missingReportPayload.image_upload.errors[0], /未返回可保存/);

const failedTask = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'ip_unlock' }), env);
await claimAgentTask(env, 'vps-a');
const failed = await completeAgentTask(jsonRequest({ status: 'failed', error: 'script failed' }), env, failedTask.task.id, 'vps-a');
assert.equal(failed.task.status, 'failed');
assert.throws(() => normalizeTaskResult('nodequality', { report_url: 'https://example.com/report' }), /nodequality\.com/i);
assert.throws(() => normalizeTaskResult('nodequality', { report_url: 'https://run.nodequality.com/' }), /报告ID/i);
assert.throws(() => normalizeTaskResult('nodequality', { report_url: 'https://api.nodequality.com/api/v1/record' }), /报告ID/i);
assert.throws(() => normalizeTaskResult('nodequality', { report_url: 'https://nodequality.com/' }), /报告ID/i);

const filteredTask = await createAgentTask(jsonRequest({ agent_id: 'vps-b', action: 'nodequality' }), env);
assert.equal((await claimAgentTask(env, 'vps-b', 'ip_unlock')).task, null);
assert.equal((await claimAgentTask(env, 'vps-b')).task.id, filteredTask.task.id);
await assert.rejects(
  () => claimAgentTask(env, 'vps-b', 'shell'),
  error => error?.status === 400,
);

assert.equal(normalizeRunnerInstanceId('abc-123_def:~@!<>'), 'abc-123_def:');
assert.equal(normalizeRunnerInstanceId('x'.repeat(200)).length, 128);
assert.equal(normalizeRunnerInstanceId('   '), '');

sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
  VALUES (?, ?, 'Default', 'tcp', 1, 1, ?, ?, 1)`).run('vps-owner', 'VPS Owner', now, now);
sqlite.prepare(`INSERT INTO agent_metrics_state (agent_id, updated_at, capabilities) VALUES (?, ?, ?)`)
  .run('vps-owner', new Date().toISOString(), managerCapabilities);

const ownerTask = await createAgentTask(jsonRequest({ agent_id: 'vps-owner', action: 'ip_unlock' }), env);
const ownerClaim = await claimAgentTask(env, 'vps-owner', '', 'runner-A');
assert.equal(ownerClaim.task.id, ownerTask.task.id);
let ownerRow = sqlite.prepare(`SELECT status, runner_instance_id, runner_heartbeat_at FROM agent_tasks WHERE id = ?`).get(ownerTask.task.id);
assert.equal(ownerRow.runner_instance_id, 'runner-A');
assert.ok(Number(ownerRow.runner_heartbeat_at) > 0);
const orphanRecovery = await claimAgentTask(env, 'vps-owner', '', 'runner-B');
assert.equal(orphanRecovery.task, null);
ownerRow = sqlite.prepare(`SELECT status, error FROM agent_tasks WHERE id = ?`).get(ownerTask.task.id);
assert.equal(ownerRow.status, 'failed');
assert.equal(ownerRow.error, 'Agent Manager 重启导致任务中断，请重新运行');

const ownerTask2 = await createAgentTask(jsonRequest({ agent_id: 'vps-owner', action: 'ip_unlock' }), env);
const ownerClaim2 = await claimAgentTask(env, 'vps-owner', '', 'runner-B');
assert.equal(ownerClaim2.task.id, ownerTask2.task.id);
await completeAgentTask(jsonRequest({ status: 'failed', error: 'owner cleanup' }), env, ownerTask2.task.id, 'vps-owner');

const heartbeatTask = await createAgentTask(jsonRequest({ agent_id: 'vps-owner', action: 'ip_unlock' }), env);
const heartbeatClaim = await claimAgentTask(env, 'vps-owner', '', 'runner-B');
sqlite.prepare(`UPDATE agent_tasks SET runner_heartbeat_at = ? WHERE id = ?`).run(now - 120, heartbeatClaim.task.id);
await agentTaskCancelStatus(env, 'vps-owner', heartbeatClaim.task.id);
const heartbeatRow = sqlite.prepare(`SELECT runner_heartbeat_at FROM agent_tasks WHERE id = ?`).get(heartbeatClaim.task.id);
assert.ok(Number(heartbeatRow.runner_heartbeat_at) > now - 60);
await completeAgentTask(jsonRequest({ status: 'failed', error: 'heartbeat cleanup' }), env, heartbeatClaim.task.id, 'vps-owner');

const staleOwnerTask = await createAgentTask(jsonRequest({ agent_id: 'vps-owner', action: 'ip_unlock' }), env);
const staleOwnerClaim = await claimAgentTask(env, 'vps-owner', '', 'runner-C');
sqlite.prepare(`UPDATE agent_tasks SET runner_heartbeat_at = ? WHERE id = ?`).run(now - 31 * 60, staleOwnerClaim.task.id);
const staleOwnerList = await listAgentTasks(env, new URL('https://example.test/api/agent-tasks?agent_id=vps-owner'));
const staleOwnerRow = staleOwnerList.tasks.find((task) => task.id === staleOwnerClaim.task.id);
assert.equal(staleOwnerRow.status, 'failed');
assert.match(staleOwnerRow.error, /心跳超时/);

const legacyOwnerTask = await createAgentTask(jsonRequest({ agent_id: 'vps-owner', action: 'ip_unlock' }), env);
const legacyOwnerClaim = await claimAgentTask(env, 'vps-owner');
assert.equal(legacyOwnerClaim.task.id, legacyOwnerTask.task.id);
assert.equal(sqlite.prepare(`SELECT runner_instance_id FROM agent_tasks WHERE id = ?`).get(legacyOwnerTask.task.id).runner_instance_id, null);
const legacyRecovery = await claimAgentTask(env, 'vps-owner', '', 'runner-D');
assert.equal(legacyRecovery.task, null);
assert.equal(sqlite.prepare(`SELECT status FROM agent_tasks WHERE id = ?`).get(legacyOwnerTask.task.id).status, 'running');
await completeAgentTask(jsonRequest({ status: 'failed', error: 'legacy cleanup' }), env, legacyOwnerTask.task.id, 'vps-owner');

const queuedCancel = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'ip_unlock' }), env);
const queuedCancelled = await cancelAgentTask(env, queuedCancel.task.id);
assert.equal(queuedCancelled.task.status, 'cancelled');
await assert.rejects(
  () => cancelAgentTask(env, queuedCancel.task.id),
  error => error?.status === 409,
);

const runningCancel = await cancelAgentTask(env, filteredTask.task.id);
assert.equal(runningCancel.task.status, 'running');
assert.ok(Number(runningCancel.task.cancel_requested_at || 0) > 0);
assert.equal((await agentTaskCancelStatus(env, 'vps-b', filteredTask.task.id)).cancelled, true);
const cancelledComplete = await completeAgentTask(jsonRequest({ status: 'failed', error: 'killed by admin' }), env, filteredTask.task.id, 'vps-b');
assert.equal(cancelledComplete.task.status, 'cancelled');
assert.equal(cancelledComplete.task.error, '任务已被管理员强制停止');
const runningSucceededCancel = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'ip_unlock' }), env);
const runningSucceededClaim = await claimAgentTask(env, 'vps-a');
await cancelAgentTask(env, runningSucceededClaim.task.id);
const cancelledSucceededComplete = await completeAgentTask(jsonRequest({ status: 'succeeded', result: { services: [{ id: 'netflix', name: 'Netflix', status: '解锁', region: '[US]', method: '原生' }] } }), env, runningSucceededClaim.task.id, 'vps-a');
assert.equal(cancelledSucceededComplete.task.status, 'cancelled');
assert.equal(cancelledSucceededComplete.task.error, '任务已被管理员强制停止');

const staleCancel = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'ip_unlock' }), env);
const staleClaim = await claimAgentTask(env, 'vps-a');
await cancelAgentTask(env, staleClaim.task.id);
sqlite.prepare(`UPDATE agent_tasks SET expires_at = ? WHERE id = ?`).run(Math.floor(Date.now() / 1000) - 1, staleClaim.task.id);
const staleList = await listAgentTasks(env, new URL('https://example.test/api/agent-tasks?agent_id=vps-a'));
const staleRow = staleList.tasks.find((task) => task.id === staleClaim.task.id);
assert.equal(staleRow.status, 'cancelled');
assert.equal(staleRow.error, '任务已被管理员强制停止');

sqlite.prepare(`UPDATE targets SET backroute_data = NULL, backroute_updated_at = NULL WHERE id = ?`).run('vps-a');
const raceTask = await createAgentTask(jsonRequest({ agent_id: 'vps-a', action: 'backroute' }), env);
const raceClaim = await claimAgentTask(env, 'vps-a');
assert.equal(raceClaim.task.id, raceTask.task.id);
let raceInjected = false;
const raceEnv = {
  ...env,
  DB: {
    prepare(sql) {
      let statement = env.DB.prepare(sql);
      return {
        bind(...params) {
          statement = statement.bind(...params);
          return this;
        },
        async run() {
          if (!raceInjected && sql.includes('UPDATE agent_tasks SET status')) {
            raceInjected = true;
            const cancelAt = Math.floor(Date.now() / 1000);
            sqlite.prepare(`UPDATE agent_tasks SET cancel_requested_at = ?, expires_at = MIN(expires_at, ?) WHERE id = ? AND status = 'running'`)
              .run(cancelAt, cancelAt + 300, raceTask.task.id);
          }
          return statement.run();
        },
        async all() { return statement.all(); },
        async first() { return statement.first(); },
      };
    },
    async batch(statements) { return env.DB.batch(statements); },
  },
};
const raceCompleted = await completeAgentTask(jsonRequest({
  status: 'succeeded',
  result: { routes: ['电信(203.0.113.8): 经由 CN2 | 线路识别'] },
}), raceEnv, raceTask.task.id, 'vps-a');
assert.equal(raceInjected, true);
assert.equal(raceCompleted.task.status, 'running', 'a cancellation racing with completion must win the task CAS');
assert.ok(Number(raceCompleted.task.cancel_requested_at) > 0);
assert.equal(sqlite.prepare(`SELECT backroute_data FROM targets WHERE id = ?`).get('vps-a').backroute_data, null, 'stale completion must not update target backroute data');
await completeAgentTask(jsonRequest({ status: 'failed', error: 'race cleanup' }), env, raceTask.task.id, 'vps-a');

assert.equal((await getGeoIpSettings(env)).provider, 'ip_sb');
await updateGeoIpSettings(jsonRequest({ provider: 'ipip_net' }), env);
assert.equal((await getGeoIpSettings(env)).provider, 'ipip_net');
assert.throws(() => validateCustomGeoIpUrl('http://127.0.0.1/geo'), /HTTPS/);
assert.throws(() => validateCustomGeoIpUrl('https://169.254.169.254/latest/meta-data'), /内网/);
assert.equal(validateCustomGeoIpUrl('https://geo.example.test/lookup'), 'https://geo.example.test/lookup');

await submitAgentLocation(jsonRequest({
  provider: 'ipip_net',
  ipv4: '203.0.113.8',
  ipv6: '2001:db8::8',
  country_code: 'US',
  country: 'United States',
  city: 'Los Angeles',
}), env, 'vps-a');
const location = sqlite.prepare(`SELECT location, city, location_source FROM targets WHERE id = ?`).get('vps-a');
assert.equal(location.location, 'US');
assert.equal(location.city, 'Los Angeles');
assert.equal(location.location_source, 'ipip_net');
assert.equal(sqlite.prepare(`SELECT country_code FROM nodes WHERE id = ?`).get('vps-a').country_code, 'US');

await submitAgentLocation(jsonRequest({
  provider: 'ip_sb',
  ipv4: '203.0.113.9',
  country_code: 'DE',
  country: 'Germany',
  city: 'Berlin',
}), env, 'bitsflowcloud-lax-9929-cmin2');
const rawLocation = sqlite.prepare(`SELECT location, city, location_source FROM targets WHERE id = ?`).get('bitsflowcloud-lax-9929&cmin2');
assert.equal(rawLocation.location, 'DE');
assert.equal(rawLocation.city, 'Berlin');
assert.equal(rawLocation.location_source, 'ip_sb');
assert.equal(sqlite.prepare(`SELECT country_code FROM nodes WHERE id = ?`).get('bitsflowcloud-lax-9929&cmin2').country_code, 'DE');

const originalAgentToken = await getOrCreateAgentToken(env, 'agent', 'vps-a');
const originalNqToken = 'nq-private-image-token-for-backup';
const encryptedNqToken = await encryptNqTokenForTest(originalNqToken, env.TOTP_ENCRYPTION_KEY);
sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?), (?, ?, ?)`)
  .run(
    'nq_image_host_settings', JSON.stringify({ endpoint: 'https://private-image-host.example/upload', upload_channel: 'cfr2', folder: 'legacy/path' }), now,
    'nq_image_host_token', encryptedNqToken, now,
  );
sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)`)
  .run('cf_usage_api_token', 'cf-usage-secret-token', now);
const portable = await exportBackup(new Request('https://example.test/api/backup/export'), env);
assert.equal(portable.backup.portable.targets.length, 4);
assert.equal('sensitive' in portable.backup, false);
assert.equal(JSON.stringify(portable.backup).includes('private-image-host.example'), false);
assert.equal(JSON.stringify(portable.backup).includes('cf-usage-secret-token'), false);
assert.equal(portable.backup.portable.app_meta.some((row) => row.key.startsWith('nq_image_host_')), false);
assert.equal(portable.backup.portable.app_meta.some((row) => row.key === 'cf_usage_api_token'), false);
portable.backup.portable.targets[0].unknown_future_column = 'ignored';
assert.equal((await driveRestore(env, { backup: portable.backup, mode: 'merge', confirm: 'RESTORE' })).ok, true);
const bulkBackup = structuredClone(portable.backup);
const targetTemplate = bulkBackup.portable.targets[0];
bulkBackup.portable.targets = Array.from({ length: 120 }, (_, index) => ({
  ...targetTemplate,
  id: `restore-bulk-${index}`,
  name: `Restore Bulk ${index}`,
  sort_order: index,
}));
bulkBackup.portable.app_meta = Array.from({ length: 80 }, (_, index) => ({
  key: `themes:config:bulk-theme-${index}`,
  value: String(index),
  updated_at: now,
}));
const batchesBeforeBulkRestore = d1Stats.batchSizes.length;
assert.equal((await driveRestore(env, { backup: bulkBackup, mode: 'replace', confirm: 'RESTORE', current_password: env.ADMIN_PASSWORD })).ok, true);
const bulkBatchSizes = d1Stats.batchSizes.slice(batchesBeforeBulkRestore);
assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM targets WHERE id LIKE 'restore-bulk-%'`).get().count, 120);
assert.ok(bulkBatchSizes.filter(size => size === 50).length >= 3, 'large restores must use bounded D1 batches');
assert.ok(bulkBatchSizes.every(size => size <= 50), 'D1 restore batches must stay within the configured bound');
assert.equal((await driveRestore(env, { backup: portable.backup, mode: 'replace', confirm: 'RESTORE', current_password: env.ADMIN_PASSWORD })).ok, true);
env.ARCHIVE.objects.clear();
await assert.rejects(
  () => exportBackup(new Request('https://example.test/api/backup/export'), {
    DB: { prepare() { return { all: async () => { throw new Error('simulated backup read failure'); } }; } },
  }),
  /simulated backup read failure/,
);
const protectedBackup = await exportBackup(jsonRequest({ include_secrets: true, password: 'Backup-password-123!' }), env);
assert.equal(protectedBackup.backup.sensitive.algorithm, 'PBKDF2-SHA256+A256GCM');
assert.equal(protectedBackup.backup.sensitive.iterations, 100_000);
assert.equal(JSON.stringify(protectedBackup.backup).includes('private-image-host.example'), false);
const preview = await previewBackup(jsonRequest({ backup: protectedBackup.backup, password: 'Backup-password-123!' }));
assert.equal(preview.preview.counts.targets, 4);
assert.equal(preview.preview.sensitive_counts.agent_tokens, 1);
assert.equal(preview.preview.sensitive_counts.agent_credentials, 0);
assert.equal(preview.preview.agent_connections_preserved, true);
assert.equal(preview.preview.sensitive_counts.app_meta, 3);
await assert.rejects(
  () => previewBackup(jsonRequest({ backup: protectedBackup.backup, password: 'wrong-password' })),
  error => error?.status === 400,
);
const unsupportedKdfBackup = structuredClone(protectedBackup.backup);
unsupportedKdfBackup.sensitive.iterations = 310_000;
await assert.rejects(
  () => previewBackup(jsonRequest({ backup: unsupportedKdfBackup, password: 'Backup-password-123!' })),
  error => error?.status === 400 && /PBKDF2|Cloudflare/.test(error.message),
);
sqlite.prepare(`UPDATE targets SET name = 'Changed' WHERE id = 'vps-a'`).run();
sqlite.prepare(`DELETE FROM agent_credentials`).run();
sqlite.prepare(`DELETE FROM app_meta WHERE key LIKE 'nq_image_host_%'`).run();
const restoredEnv = { ...env, TOTP_ENCRYPTION_KEY: 'new-deployment-key-that-is-long-enough' };
const restored = await driveRestore(restoredEnv, {
  backup: protectedBackup.backup,
  password: 'Backup-password-123!',
  mode: 'merge',
  confirm: 'RESTORE',
  allow_sensitive_restore: true,
  current_password: env.ADMIN_PASSWORD,
});
assert.equal(restored.ok, true);
assert.equal(restored.status, 'succeeded');
assert.equal(sqlite.prepare(`SELECT name FROM targets WHERE id = 'vps-a'`).get().name, 'VPS A');
assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM nodes WHERE id = 'vps-a'`).get().count, 1);
assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM app_meta WHERE key LIKE 'nq_image_host_%'`).get().count, 2);
assert.equal(restored.restored.agent_tokens, 1);
assert.equal(restored.restored.sensitive_meta, 3);
assert.equal(await getOrCreateAgentToken(restoredEnv, 'agent', 'vps-a'), originalAgentToken);
assert.equal(await verifyAgentCredential(restoredEnv, 'agent', 'vps-a', originalAgentToken), true);
{
  const nqRow = sqlite.prepare(`SELECT value FROM app_meta WHERE key = 'nq_image_host_token'`).get();
  assert.match(nqRow.value, /^enc:v1:/);
  assert.notEqual(nqRow.value, encryptedNqToken, 'restored NQ ciphertext must be re-encrypted for the new deployment');
  assert.deepEqual(await migrateNqImageHostEncryption(restoredEnv), { total: 1, migrated: 0 }, 'restored NQ token must decrypt under the new primary key');
  const usageRow = sqlite.prepare(`SELECT value FROM app_meta WHERE key = 'cf_usage_api_token'`).get();
  assert.match(usageRow.value, /^enc:v1:/, 'legacy plaintext Cloudflare usage token must be encrypted during protected restore');
  assert.equal(usageRow.value.includes('cf-usage-secret-token'), false);
  const decryptedUsage = await decryptSecretValue(usageRow.value.slice(ENCRYPTED_SECRET_PREFIX.length), restoredEnv);
  assert.equal(decryptedUsage.secret, 'cf-usage-secret-token');
  assert.equal(decryptedUsage.needsMigration, false);
}
assert.equal([...env.ARCHIVE.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false, 'no full pre-restore snapshot may be written');
assert.equal(env.ARCHIVE.objects.size, 0, 'restore job payload must be removed at terminal state');

const replaced = await driveRestore(restoredEnv, {
  backup: protectedBackup.backup,
  password: 'Backup-password-123!',
  mode: 'replace',
  confirm: 'RESTORE',
  allow_sensitive_restore: true,
  current_password: env.ADMIN_PASSWORD,
});
assert.equal(replaced.ok, true);
assert.equal(replaced.status, 'succeeded');
assert.deepEqual(replaced.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
assert.equal([...env.ARCHIVE.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false);
assert.equal(env.ARCHIVE.objects.size, 0);

// --- agent_tasks retention cleanup (Bug fix: unbounded table growth) ---
{
  const schemaSource = await readFile(new URL('../src/admin/schema.js', import.meta.url), 'utf8');
  const adminSource = await readFile(new URL('../src/admin.js', import.meta.url), 'utf8');
  const indexSource = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(schemaSource, /CREATE INDEX IF NOT EXISTS idx_agent_tasks_status_expires ON agent_tasks\(status, expires_at\)/, 'expireStaleTasks predicate (status, expires_at) must be index-backed');
  assert.match(schemaSource, /schema:worker-v29-agent-task-retention/, 'the retention index migration must carry its own schema marker');
  assert.match(adminSource, /cleanupFinishedAgentTasks/, 'admin.js must re-export the retention cleanup');
  assert.match(indexSource, /agent_task_cleanup/, 'hourly maintenance must run the agent task retention cleanup');

  const now2 = Math.floor(Date.now() / 1000);
  const stale = now2 - 31 * 86400;
  const fresh = now2 - 86400;
  const insertTask = sqlite.prepare(`INSERT INTO agent_tasks (id, agent_id, action, status, requested_at, claimed_at, finished_at, expires_at)
    VALUES (?, ?, 'ip_unlock', ?, ?, ?, ?, ?)`);
  const terminalStatuses = ['succeeded', 'failed', 'expired', 'cancelled'];
  for (let index = 0; index < 1200; index += 1) {
    insertTask.run(`retention-old-${index}`, `retention-agent-${index % 7}`, terminalStatuses[index % 4], stale - index, stale - index, stale, stale + 600);
  }
  insertTask.run('retention-keep-fresh-succeeded', 'retention-keep-1', 'succeeded', fresh, fresh, fresh, fresh + 600);
  insertTask.run('retention-keep-old-queued', 'retention-keep-2', 'queued', stale, null, null, stale + 600);
  insertTask.run('retention-keep-old-running', 'retention-keep-3', 'running', stale, stale, null, stale + 600);

  const batchChanges = [];
  const baseDb = env.DB;
  const spyingDb = {
    prepare(sql) {
      const statement = baseDb.prepare(sql);
      return {
        bind(...params) { statement.bind(...params); return this; },
        async run() {
          const result = await statement.run();
          if (sql.includes('DELETE FROM agent_tasks WHERE rowid IN')) batchChanges.push(Number(result?.meta?.changes || 0));
          return result;
        },
        all: (...args) => statement.all(...args),
        first: (...args) => statement.first(...args),
      };
    },
    batch(statements) { return baseDb.batch(statements); },
  };
  const summary = await cleanupFinishedAgentTasks({ ...env, DB: spyingDb });
  assert.equal(summary.ok, true);
  assert.equal(summary.retention_days, 30);
  assert.equal(summary.deleted, 1200, 'terminal tasks finished more than 30 days ago must be deleted');
  assert.deepEqual(batchChanges, [500, 500, 200], 'cleanup must delete in bounded 500-row batches and stop under the limit');
  assert.equal(summary.truncated, false);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM agent_tasks WHERE id LIKE 'retention-old-%'`).get().count, 0);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM agent_tasks WHERE id LIKE 'retention-keep-%'`).get().count, 3, 'fresh terminal, old queued, and old running tasks must survive retention cleanup');
  assert.equal(sqlite.prepare(`SELECT status FROM agent_tasks WHERE id = 'retention-keep-old-queued'`).get().status, 'queued');

  const idle = await cleanupFinishedAgentTasks(env);
  assert.equal(idle.ok, true);
  assert.equal(idle.deleted, 0, 'a second cleanup pass must find nothing left to delete');
  assert.deepEqual(idle.truncated, false);

  const missingDb = await cleanupFinishedAgentTasks({});
  assert.equal(missingDb.skipped, true, 'cleanup must be a no-op without a DB binding');
}

console.log('Agent task, GeoIP, and backup tests passed');

function jsonRequest(value) {
  return new Request('https://example.test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
}

async function encryptNqTokenForTest(token, material) {
  const keyBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({
    name: 'AES-GCM',
    iv,
    additionalData: new TextEncoder().encode('NIE-SLA:nq-image-host-token:v1'),
  }, key, new TextEncoder().encode(token)));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return ENCRYPTED_SECRET_PREFIX + Buffer.from(combined).toString('base64');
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
