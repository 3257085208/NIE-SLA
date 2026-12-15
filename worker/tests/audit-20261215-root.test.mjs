import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { publicUrl, publicHost, sanitizePublicAgentMetrics, findTargetIdCollision, findAgentIdAmbiguity } from '../src/utils.js';
import { json, corsPreflight, requireAgentResultIdentity } from '../src/auth.js';
import { withDeveloperApiHeaders } from '../src/developer-api.js';
import { shouldLogDebugOperation, allowDebugLogWrite } from '../src/admin/debug-logs.js';
import { isPublicTargetVisible, hiddenPublicTargetResponse } from '../src/public-target-visibility.js';
import { bumpStatusSnapshotGeneration } from '../src/status.js';
import { archiveDay } from '../src/admin/archive.js';
import { finishGitHubOAuth } from '../src/admin-auth.js';
import { StatusStream } from '../src/status-stream.js';
import { TelemetryBuffer } from '../src/telemetry-buffer.js';

const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8');
const routesSource = await read('../src/routes.js');
const statusSource = await read('../src/status.js');
const staticAssetsSource = await read('../src/static-assets.js');
const wranglerSource = await read('../../worker/wrangler.toml');
const headersSource = await read('../../frontend/_headers');
const onboardingSource = await read('../../frontend/js/admin/onboarding.js');

// --- NIE-P2-02: bracketed IPv6 URLs must be masked; parse failures stay opaque.
const maskedIPv6 = publicUrl('https://[2001:db8::1]:8443/x?token=1', { PUBLIC_MASK_IPS: 'true', PUBLIC_HIDE_PORTS: 'true' });
assert.equal(maskedIPv6, 'https://[2001:db8::**]');
assert.equal(maskedIPv6.includes('db8::1'), false);
assert.equal(publicUrl('https://[2001:db8::1]:8443/x', { PUBLIC_MASK_IPS: 'false', PUBLIC_HIDE_PORTS: 'false', PUBLIC_HIDE_URL_PATH: 'false' }), 'https://[2001:db8::1]:8443/x');
assert.equal(publicUrl('definitely not a url', {}), '[invalid-url]');
assert.equal(publicHost('[2001:db8::1]', true), '[2001:db8::**]');

// --- NIE-P2-01: detailed agent metrics keep hardware info but never identity/fingerprint fields.
const detailed = sanitizePublicAgentMetrics({
  agent_id: 'vps-a', cpu_percent: 12.5, hostname: 'secret-host', agent_process: { rss_bytes: 1234 },
  traffic: { rx_bytes: 9999 }, process_count: 5,
  net: { rx_bytes_sec: 1, tx_bytes_sec: 2, rx_bytes: 9999, tx_bytes: 8888 },
  vps_info: {
    cpu_model: 'CPU Model', os: 'Linux', kernel: '6.8.0-secret', hostname: 'secret-host',
    disk_list: [{ device: '/dev/secret-nvme', mount: '/secret/mount', total_gb: 100, used_gb: 50 }],
  },
}, { PUBLIC_STATUS_AGENT_DETAILS: 'true' });
assert.equal(detailed.hostname, undefined);
assert.equal('traffic' in detailed, false);
assert.equal('agent_process' in detailed, false);
assert.equal(detailed.process_count, 5, 'generic hardware load counters remain visible');
assert.equal(detailed.vps_info.cpu_model, 'CPU Model');
assert.equal('kernel' in detailed.vps_info, false);
assert.equal('hostname' in detailed.vps_info, false);
assert.deepEqual(detailed.vps_info.disk_list, [{ total_gb: 100, used_gb: 50 }]);
assert.equal(JSON.stringify(detailed).includes('secret-nvme'), false);
assert.equal(JSON.stringify(detailed).includes('secret/mount'), false);
assert.equal(detailed.net.rx_bytes, undefined);
assert.equal(detailed.net.tx_bytes, undefined);

// --- NIE-P3-04: no literal ACAO "null" when no origin is configured.
for (const response of [json({ ok: true }, 200, {}), corsPreflight({}), withDeveloperApiHeaders(new Response('{}'), new Request('https://api.example/'), {})]) {
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}
assert.equal(json({ ok: true }, 200, { ALLOWED_ORIGIN: 'https://allowed.example' }).headers.get('access-control-allow-origin'), 'https://allowed.example');

// --- NIE-P2-05 / P3-11: random auth/totp paths never write debug logs; per-client sampling caps real ones; production cleanup is on.
assert.equal(shouldLogDebugOperation('/api/auth/audit-nonexistent-123', 'POST'), false);
assert.equal(shouldLogDebugOperation('/api/auth/audit-nonexistent-123', 'POST', true), false);
assert.equal(shouldLogDebugOperation('/api/totp/audit-random', 'POST'), false);
assert.equal(shouldLogDebugOperation('/api/auth/login', 'POST'), true);
assert.equal(shouldLogDebugOperation('/api/totp/verify', 'POST'), true);
const sampleEnv = { DEBUG_LOG_MAX_PER_CLIENT: '2', DEBUG_LOG_MAX_GLOBAL: '100', DEBUG_LOG_WINDOW_SEC: '60' };
const sampleRequest = new Request('https://status.example/api/auth/login', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.55' } });
const uniquePath = `/api/auth/sample-audit-${Date.now()}-${Math.random()}`;
assert.equal(allowDebugLogWrite(sampleRequest, uniquePath, sampleEnv), true);
assert.equal(allowDebugLogWrite(sampleRequest, uniquePath, sampleEnv), true);
assert.equal(allowDebugLogWrite(sampleRequest, uniquePath, sampleEnv), false, 'per-client/route sampling caps D1 writes');
assert.match(wranglerSource, /DEBUG_LOG_CLEANUP_OFF = "false"/);
assert.match(routesSource, /allowDebugLogWrite\(request, path, env\)/);

// --- NIE-P3-10: archive day is validated before any storage access.
{
  const result = await archiveDay({ ARCHIVE: {} }, '../../etc/passwd');
  assert.equal(result.ok, false);
  assert.match(result.error, /YYYY-MM-DD/);
}

// --- NIE-P2-10 / P2-15 / P1-01..03: source-level invariants + generation CAS behavior.
assert.doesNotMatch(statusSource, /isAdminRequest\(request, env\)|validateAdminSession/);
assert.match(statusSource, /bumpStatusSnapshotGeneration/);
assert.match(statusSource, /stale_generation_after_write/);
assert.match(statusSource, /activeTargetIds\.has\(String\(summary\.target_id\)\)/);
assert.match(routesSource, /allowPublicChecksRequest\(request, env\)/);
assert.match(routesSource, /allowPublicMetricsRequest\(request, env\)/);
assert.match(routesSource, /allowPublicPingsRequest\(request, env\)/);
assert.doesNotMatch(routesSource, /\bhasBearer\b/, 'forged Bearer headers must not choose the durable D1 rate-limit branch');
assert.match(routesSource, /diagnostics.*=== '1'[\s\S]{0,180}withAdmin\(request, env\)/);
assert.match(onboardingSource, /\/api\/health\?diagnostics=1/);

const genDb = new DatabaseSync(':memory:');
genDb.exec('CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
const genEnv = { DB: { prepare(sql) { let values = []; return { bind(...params) { values = params; return this; }, async first() { return genDb.prepare(sql).get(...values) || null; }, async run() { genDb.prepare(sql).run(...values); return { meta: { changes: 1 } }; } }; } } };
assert.equal(await bumpStatusSnapshotGeneration(genEnv), '1');
assert.equal(await bumpStatusSnapshotGeneration(genEnv), '2');
assert.equal(genDb.prepare('SELECT value FROM app_meta').get().value, '2');

// --- NIE-P2-17 / P1-01..03 visibility helper fails closed.
{
  const visibleDb = (row, fail = false) => ({ prepare() { return { bind() { return this; }, async first() { if (fail) throw new Error('db down'); return row; } }; } });
  assert.equal(await isPublicTargetVisible({ DB: visibleDb({ enabled: 1, no_public_ip: 0 }) }, 'vps-a'), true);
  assert.equal(await isPublicTargetVisible({ DB: visibleDb({ enabled: 0, no_public_ip: 0 }) }, 'vps-a'), false);
  assert.equal(await isPublicTargetVisible({ DB: visibleDb({ enabled: 1, no_public_ip: 1 }) }, 'vps-a'), false);
  assert.equal(await isPublicTargetVisible({ DB: visibleDb(null) }, 'vps-a'), false);
  assert.equal(await isPublicTargetVisible({ DB: visibleDb(null, true) }, 'vps-a'), false, 'visibility errors fail closed');
  const hidden = hiddenPublicTargetResponse({});
  assert.equal(hidden.status, 404);
  assert.match(hidden.headers.get('cache-control'), /no-store/);
}

// --- NIE-P2-07: target write collision helper + task ambiguity helper.
{
  const rows = [{ id: 'My VPS' }, { id: 'my-vps' }, { id: 'other' }];
  const env = { DB: { prepare() { return { async all() { return { results: rows }; } }; } } };
  assert.equal((await findTargetIdCollision(env, ['My VPS'])).existing, 'my-vps');
  assert.equal((await findAgentIdAmbiguity(env, 'my-vps')).ids.length, 2);
  const uniqueTarget = { DB: { prepare() { return { async all() { return { results: [{ id: 'My VPS' }] }; } }; } } };
  assert.deepEqual(await findTargetIdCollision(uniqueTarget, ['My VPS']), null, 'updating the same raw target is allowed');
  assert.equal((await findTargetIdCollision(uniqueTarget, ['my-vps'])).existing, 'My VPS', 'a new distinct raw ID with the same canonical form is rejected');
  const unique = { DB: { prepare() { return { async all() { return { results: [{ id: 'raw&id' }] }; } }; } } };
  assert.deepEqual(await findAgentIdAmbiguity(unique, 'raw-id'), null, 'a unique canonical alias remains unambiguous');
}

// --- NIE-P2-03: unauthenticated OAuth callback errors never redirect to ADMIN_PATH.
{
  const env = {
    GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 'secret', GITHUB_OAUTH_ALLOWED_USERS: 'owner',
    PUBLIC_SITE_ORIGIN: 'https://status.example', ADMIN_PATH: '/console-secret-path', DB: {},
  };
  const response = await finishGitHubOAuth(new Request('https://status.example/api/auth/github/callback'), env);
  assert.equal(response.status, 302);
  const location = response.headers.get('location');
  assert.match(location, /^https:\/\/status\.example\/#github_error=/);
  assert.equal(location.includes('console-secret-path'), false);
}

// --- NIE-P2-06: probe result identity is derived from the credential.
{
  const env = { PROBE_AGENT_TOKEN: 'probe-secret', PROBE_AGENT_ID: 'probe-node-1' };
  const identity = await requireAgentResultIdentity(new Request('https://status.example/api/agent/results', { method: 'POST', headers: { authorization: 'Bearer probe-secret' } }), env);
  assert.deepEqual(identity, { type: 'probe', agent_id: 'probe-node-1' });
  await assert.rejects(() => requireAgentResultIdentity(new Request('https://status.example/api/agent/results', { method: 'POST', headers: { authorization: 'Bearer wrong' } }), env), /未授权/);
}

// --- NIE-P2-11: public status WebSocket message flood closes the connection.
{
  const sent = [];
  let closed = null;
  const socket = { send(value) { sent.push(JSON.parse(value)); }, close(code, reason) { closed = { code, reason }; } };
  const stream = new StatusStream({ getWebSockets() { return [socket]; } }, { STATUS_STREAM_MAX_MESSAGES_PER_WINDOW: '5', STATUS_STREAM_MESSAGE_WINDOW_SEC: '10' });
  for (let i = 0; i < 5; i += 1) stream.webSocketMessage(socket, JSON.stringify({ type: 'ping' }));
  assert.equal(sent.length, 5);
  stream.webSocketMessage(socket, JSON.stringify({ type: 'ping' }));
  assert.equal(sent.length, 5, 'messages beyond the per-connection budget are not answered');
  assert.equal(closed?.code, 1008);
}

// --- NIE-P2-08: telemetry WS ping/duplicate frames consume the per-agent budget before any branch.
{
  const buffer = new TelemetryBuffer({ storage: {} }, { AGENT_WS_BURST_LIMIT: '2', AGENT_WS_BURST_WINDOW_SEC: '60' });
  const sent = [];
  const socket = { deserializeAttachment() { return { agent_id: 'vps-rate-test', lifecycle_epoch: 1 }; }, send(data) { sent.push(JSON.parse(data)); } };
  await buffer.webSocketMessage(socket, JSON.stringify({ type: 'ping' }));
  await buffer.webSocketMessage(socket, JSON.stringify({ type: 'ping' }));
  await buffer.webSocketMessage(socket, JSON.stringify({ type: 'ping' }));
  assert.equal(sent.filter(item => item.type === 'pong').length, 2);
  assert.equal(sent.at(-1).code, 'rate_limited', 'the third control frame is charged before the ping branch');
}

// --- NIE-P3-01/02/03/12 and backup hardening source/config invariants.
assert.match(headersSource, /Strict-Transport-Security: max-age=31536000; includeSubDomains/);
assert.match(staticAssetsSource, /PRIVATE_STATIC_PATHS = new Set\(\['\/release-build-id\.txt', '\/build-provenance\.json', '\/update-manifest\.json'\]\)/);
assert.match(staticAssetsSource, /keyPrefix: 'admin-path-probe'/);
assert.equal(wranglerSource.includes('!/release-build-id.txt'), false);
const backupSource = await read('../src/admin/backup.js');
assert.match(backupSource, /allow_sensitive_restore/);
assert.match(backupSource, /verifyCurrentAdminPassword/);
assert.match(backupSource, /MAX_RESTORE_TOTAL_ROWS/);

console.log('security audit 2026-12-15 root regression tests passed');
