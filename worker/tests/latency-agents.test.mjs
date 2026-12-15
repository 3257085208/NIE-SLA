import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureV6Schema } from '../src/admin/schema.js';
import { invalidateSharedConfig } from '../src/config-cache.js';
import { createLatencyAgent, deleteLatencyAgent, getLatencyAgentInstallCommand, getLatencyAgentInstallScript, getLatencyAgentTargets, getLatencyAgentUpdatePolicy, getPublicLatency, listLatencyAgents, submitLatencyAgentResults, updateLatencyAgent } from '../src/admin/latency-agents.js';

globalThis.crypto ||= webcrypto;

// Derive release pins from the files that actually ship instead of freezing a
// stale hash in the test: any future script/installer change must keep the
// Worker policy, Python SCRIPT_VERSION and install-latency.sh download URL in
// sync or this test fails.
const sha256File = (relative) => createHash('sha256').update(readFileSync(new URL(relative, import.meta.url))).digest('hex');
const latencyScriptSource = readFileSync(new URL('../../frontend/latency-agent.py', import.meta.url), 'utf8');
const latencyInstallerSource = readFileSync(new URL('../../frontend/install-latency.sh', import.meta.url), 'utf8');
const latencyScriptVersion = Number(latencyScriptSource.match(/^SCRIPT_VERSION = "(\d+)"$/m)?.[1]);
const latencyScriptSha256 = sha256File('../../frontend/latency-agent.py');
const latencyInstallerSha256 = sha256File('../../frontend/install-latency.sh');
assert.ok(Number.isInteger(latencyScriptVersion) && latencyScriptVersion > 0, 'latency-agent.py must declare SCRIPT_VERSION');
assert.match(latencyInstallerSource, new RegExp(`^LATENCY_SCRIPT_VERSION=${latencyScriptVersion}$`, 'm'), 'install-latency.sh must download the same script version');
assert.ok(latencyInstallerSource.includes(`latency-agent.py?v=\${LATENCY_SCRIPT_VERSION}`), 'install-latency.sh must use LATENCY_SCRIPT_VERSION in its download URL');

const database = new DatabaseSync(':memory:');
const env = {
  AGENT_TOKEN: 'test-agent-secret',
  TOTP_ENCRYPTION_KEY: 'latency-test-key-that-is-long-enough',
  PUBLIC_SITE_ORIGIN: 'https://status.example.test',
  PUBLIC_AGENT_API_BASE: 'https://api.example.test',
  DB: d1(database),
  ARCHIVE: memoryR2(),
};

await ensureV6Schema(env);

const now = Math.floor(Date.now() / 1000);
database.prepare(`INSERT INTO targets (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, no_public_ip, created_at, updated_at) VALUES (?, ?, 'VPS', 'tcp', ?, ?, 5000, 300, 'auto', 1, ?, ?, ?)`)
  .run('private-vps', 'Private VPS', null, null, 1, now - 3600, now);
database.prepare(`INSERT INTO targets (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, no_public_ip, created_at, updated_at) VALUES (?, ?, 'VPS', 'tcp', ?, ?, 5000, 300, 'auto', 1, ?, ?, ?)`)
  .run('public-vps', 'Public VPS', '203.0.113.10', 443, 0, now - 3600, now);

const privateRow = database.prepare(`SELECT no_public_ip, target_host, target_port FROM targets WHERE id = ?`).get('private-vps');
assert.equal(privateRow.no_public_ip, 1);
assert.equal(privateRow.target_host, null);
assert.equal(privateRow.target_port, null);

const targets = await getLatencyAgentTargets(env);
assert.deepEqual(targets.targets.map(target => target.id), ['public-vps']);
assert.deepEqual(await getLatencyAgentUpdatePolicy(env), {
  ok: true,
  auto_update: true,
  check_interval_sec: 3600,
  script_version: latencyScriptVersion,
  script_sha256: latencyScriptSha256,
});
database.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES ('agent_auto_update', 'false', ?)`).run(now);
// Public settings are read through a short TTL cache; the admin write path
// invalidates it, so mirror that here before asserting the new value.
await invalidateSharedConfig('public_settings:v1');
assert.equal((await getLatencyAgentUpdatePolicy(env)).auto_update, false);

const listed = await listLatencyAgents(env);
assert.equal(listed.builtin.id, 'cloudflare');
assert.equal(listed.builtin.color, '#159754');
const cfUpdate = await updateLatencyAgent('cloudflare', jsonRequest({ color: '#FFAA33' }), env);
assert.equal(cfUpdate.color, '#ffaa33');
assert.equal((await listLatencyAgents(env)).builtin.color, '#ffaa33');
assert.equal(database.prepare(`SELECT value FROM app_meta WHERE key = 'latency_cloudflare_color'`).get().value, '#ffaa33');
await assert.rejects(() => deleteLatencyAgent('cloudflare', env), /不可删除/);

const created = await createLatencyAgent(jsonRequest({ name: '东京 IIJ', color: '#3366CC' }), env);
assert.equal(created.ok, true);
assert.equal(database.prepare(`SELECT color FROM latency_agents WHERE id = ?`).get(created.id).color, '#3366cc');
const command = await getLatencyAgentInstallCommand(
  env,
  new URL(`https://api.example.test/api/latency-agent/install-command?node_id=${created.id}`),
  new Request('https://api.example.test', { headers: { origin: 'https://status.example.test' } }),
);
assert.match(command.linux_command, /\/api\/latency-agent\/install-script/);
assert.match(command.linux_command, /Authorization: Bearer nsi_[a-f0-9]{48}/);
assert.equal(command.credential_bound, true);
assert.equal(command.credential_type, 'one_time_latency_install_token');
assert.doesNotMatch(command.linux_command, /(?:NIE_SLA|NSTATUS)_LATENCY_TOKEN=|\bnst_[a-f0-9]{32,}\b/);
assert.doesNotMatch(command.linux_command, /(?:NIE_SLA|NSTATUS)_AGENT_ID=/);
assert.ok(command.linux_command.length < 380);
const installTicket = command.linux_command.match(/Bearer (nsi_[a-f0-9]{48})/)?.[1];
assert.ok(installTicket);
const installScript = await getLatencyAgentInstallScript(env, new Request('https://api.example.test/api/latency-agent/install-script', { headers: { authorization: `Bearer ${installTicket}` } }));
assert.equal(installScript.status, 200);
assert.equal(installScript.headers.get('content-type'), 'text/x-shellscript; charset=utf-8');
const installScriptText = await installScript.text();
assert.match(installScriptText, /NIE_SLA_LATENCY_TOKEN='nst_[a-f0-9]{48}(?:[a-f0-9]{16})?'/);
assert.ok(installScriptText.includes(`install-latency.sh?v=${latencyScriptVersion}`), 'installer wrapper must fetch the pinned script version');
assert.ok(installScriptText.includes(`NIE_SLA_LATENCY_SCRIPT_SHA256='${latencyScriptSha256}'`), 'wrapper must pass the actual script SHA-256');
assert.ok(installScriptText.includes(latencyInstallerSha256), 'wrapper must verify the actual install-latency.sh SHA-256');
await assert.rejects(
  () => getLatencyAgentInstallScript(env, new Request('https://api.example.test/api/latency-agent/install-script', { headers: { authorization: `Bearer ${installTicket}` } })),
  /无效|已使用/,
);

// Latency archives are grouped into 6-hour UTC segments while the API accepts
// timestamps only within [-900s, +300s] of now. Anchor the fixture inside both
// windows so `checkedAt - 30` always lands in the same archive segment.
const ARCHIVE_SEGMENT_SEC = 6 * 3600;
const fixtureNow = Math.floor(Date.now() / 1000);
const fixtureSegmentStart = Math.floor(fixtureNow / ARCHIVE_SEGMENT_SEC) * ARCHIVE_SEGMENT_SEC;
const checkedAt = Math.min(
  Math.max(fixtureNow, fixtureSegmentStart + 30),
  Math.min(fixtureNow + 300, fixtureSegmentStart + ARCHIVE_SEGMENT_SEC - 30),
);
const submitted = await submitLatencyAgentResults(jsonRequest({}), env, {
  node_id: created.id,
  results: [
    { target_id: 'public-vps', checked_at: checkedAt, latency_ms: 32, ok: true },
    { target_id: 'private-vps', latency_ms: 1, ok: true },
  ],
});
assert.equal(submitted.accepted, 1);
assert.equal(submitted.storage, 'r2');
assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM latency_results WHERE target_id = 'public-vps'`).get().count, 0);
assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM latency_results WHERE target_id = 'private-vps'`).get().count, 0);
assert.equal(env.ARCHIVE.objects.size, 1);
let archived = JSON.parse([...env.ARCHIVE.objects.values()][0].value);
assert.equal(archived.schema, 'nie-sla-latency-segment-v1');
assert.equal(archived.points.length, 1);
assert.equal(archived.points[0].latency_ms, 32);

// Inside the 300s segment write window new points wait in pending_results
// instead of read-modify-writing the whole segment object.
const deferred = await submitLatencyAgentResults(jsonRequest({}), env, {
  node_id: created.id,
  results: [{ target_id: 'public-vps', checked_at: checkedAt - 30, latency_ms: 37, ok: true }],
});
assert.equal(deferred.storage, 'd1_pending');
assert.equal(deferred.pending, true);
archived = JSON.parse([...env.ARCHIVE.objects.values()][0].value);
assert.equal(archived.points.length, 1, 'a throttled submission must not rewrite the segment');
const pendingAfterSecond = JSON.parse(database.prepare(`SELECT pending_results FROM latency_agents WHERE id = ?`).get(created.id).pending_results);
assert.deepEqual(pendingAfterSecond.map(point => [point.checked_at, point.latency_ms]), [[checkedAt - 30, 37]]);

// The public chart reads the pending buffer, so the visible raw-second series
// is unchanged while the segment write is deferred.
const pendingHistory = await getPublicLatency(env, new URL('https://api.example.test/api/latency?target_id=public-vps&hours=24'));
assert.equal(pendingHistory.sources.length, 1, JSON.stringify(pendingHistory));
assert.equal(pendingHistory.sources[0].points.length, 2);
assert.equal(pendingHistory.sources[0].points.find(point => point.checked_at === checkedAt).latency_ms, 32);
assert.equal(pendingHistory.sources[0].points.find(point => point.checked_at === checkedAt - 30).latency_ms, 37);

await submitLatencyAgentResults(jsonRequest({}), env, {
  node_id: created.id,
  results: [{ target_id: 'public-vps', checked_at: checkedAt, latency_ms: 45, ok: true }],
});
archived = JSON.parse([...env.ARCHIVE.objects.values()][0].value);
assert.equal(archived.points.length, 1, 'the segment stays untouched inside the throttle window');
const pendingAfterThird = JSON.parse(database.prepare(`SELECT pending_results FROM latency_agents WHERE id = ?`).get(created.id).pending_results);
assert.equal(pendingAfterThird.length, 2, 'pending points must replace the same node/target/second');

// Once the window is due the whole pending batch is merged into one write.
const archiveKey = [...env.ARCHIVE.objects.keys()][0];
const stale = JSON.parse(env.ARCHIVE.objects.get(archiveKey).value);
stale.updated_at = Math.floor(Date.now() / 1000) - 400;
env.ARCHIVE.objects.set(archiveKey, { value: JSON.stringify(stale), options: {} });
const flushed = await submitLatencyAgentResults(jsonRequest({}), env, {
  node_id: created.id,
  results: [{ target_id: 'public-vps', checked_at: checkedAt, latency_ms: 45, ok: true }],
});
assert.equal(flushed.storage, 'r2');
archived = JSON.parse([...env.ARCHIVE.objects.values()][0].value);
assert.equal(archived.points.length, 2, 'the flush must merge every pending raw second');
assert.deepEqual(archived.points.map(point => point.checked_at), [checkedAt - 30, checkedAt]);
assert.equal(archived.points.find(point => point.checked_at === checkedAt).latency_ms, 45);
assert.equal(database.prepare(`SELECT pending_results FROM latency_agents WHERE id = ?`).get(created.id).pending_results, '[]');

const latest = JSON.parse(database.prepare(`SELECT latest_results FROM latency_agents WHERE id = ?`).get(created.id).latest_results);
// latest_results is a correctness-bearing display cache: every accepted
// report updates it immediately even though last_seen_at remains throttled.
assert.equal(latest[0].latency_ms, 45);
database.prepare(`UPDATE latency_agents SET last_seen_at = last_seen_at - 400 WHERE id = ?`).run(created.id);
await submitLatencyAgentResults(jsonRequest({}), env, {
  node_id: created.id,
  results: [{ target_id: 'public-vps', checked_at: checkedAt, latency_ms: 45, ok: true }],
});
const refreshed = JSON.parse(database.prepare(`SELECT latest_results FROM latency_agents WHERE id = ?`).get(created.id).latest_results);
assert.equal(refreshed[0].latency_ms, 45, 'node row must refresh after the throttle window');
const publicHistory = await getPublicLatency(env, new URL('https://api.example.test/api/latency?target_id=public-vps&hours=24'));
assert.equal(publicHistory.sources.length, 1, JSON.stringify(publicHistory));
assert.equal(publicHistory.sources[0].points.length, 2);
assert.equal(publicHistory.sources[0].points.find(point => point.checked_at === checkedAt).latency_ms, 45);
assert.equal(publicHistory.sources[0].points.find(point => point.checked_at === checkedAt - 30).latency_ms, 37);

const nativeReadHistory = await getPublicLatency({ ...env, ARCHIVE_NATIVE: env.ARCHIVE, ARCHIVE: memoryR2() }, new URL('https://api.example.test/api/latency?target_id=public-vps&hours=24'));
assert.equal(nativeReadHistory.sources.length, 1, 'public Latency history must prefer the native R2 read plane');
assert.equal(nativeReadHistory.sources[0].points.length, 2);

env.LATENCY_ARCHIVE_FLUSH_MIN_SEC = '45';
const directArchiveKey = [...env.ARCHIVE.objects.keys()][0];
const directArchive = JSON.parse(env.ARCHIVE.objects.get(directArchiveKey).value);
directArchive.updated_at = Math.floor(Date.now() / 1000) - 60;
env.ARCHIVE.objects.set(directArchiveKey, { value: JSON.stringify(directArchive), options: {} });
const directR2 = await submitLatencyAgentResults(jsonRequest({}), env, {
  node_id: created.id,
  results: [{ target_id: 'public-vps', checked_at: checkedAt + 1, latency_ms: 46, ok: true }],
});
assert.equal(directR2.storage, 'r2', 'a 45-second archive window must accept the next one-minute report directly');
assert.equal(directR2.pending, undefined);
assert.equal(database.prepare(`SELECT pending_results FROM latency_agents WHERE id = ?`).get(created.id).pending_results, '[]');
assert.equal(JSON.parse(env.ARCHIVE.objects.get(directArchiveKey).value).points.length, 3);

const corruptLatencyArchive = memoryR2();
const archivedKey = [...env.ARCHIVE.objects.keys()][0];
corruptLatencyArchive.objects.set(archivedKey, { value: '{not-json', options: {} });
const fallbackSubmission = await submitLatencyAgentResults(jsonRequest({}), { ...env, ARCHIVE: corruptLatencyArchive }, {
  node_id: created.id,
  results: [{ target_id: 'public-vps', checked_at: checkedAt + 60, latency_ms: 51, ok: true }],
});
assert.equal(fallbackSubmission.storage, 'd1_fallback', 'corrupt latency archive must fall back without overwriting it');
assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM latency_results WHERE node_id = ? AND target_id = 'public-vps'`).get(created.id).count, 1);

database.prepare(`INSERT INTO targets (id, name, group_name, type, target_host, target_port, timeout_ms, interval_sec, probe_region, enabled, no_public_ip, created_at, updated_at) VALUES (?, ?, 'VPS', 'tcp', ?, ?, 5000, 300, 'auto', 1, 0, ?, ?)`)
  .run('second-public-vps', 'Second public VPS', '198.51.100.20', 443, now, now);
const sameBucketSubmission = await submitLatencyAgentResults(jsonRequest({}), { ...env, ARCHIVE: corruptLatencyArchive }, {
  node_id: created.id,
  results: [
    { target_id: 'public-vps', checked_at: checkedAt + 60, latency_ms: 52, ok: true },
    { target_id: 'second-public-vps', checked_at: checkedAt + 60, latency_ms: 61, ok: true },
  ],
});
assert.equal(sameBucketSubmission.storage, 'd1_fallback');
assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM latency_results WHERE node_id = ? AND target_id = 'second-public-vps'`).get(created.id).count, 1, 'one existing target in a fallback bucket must not suppress another target');

// Lock contention must not downgrade accepted points into a temporary D1
// bucket that never reaches the archive. The busy request stages raw points in
// D1 and the next successful lock holder promotes them into the 6h archive.
{
  const raceDatabase = database;
  const raceArchive = memoryR2();
  let putStartedResolve;
  const putStarted = new Promise((resolve) => { putStartedResolve = resolve; });
  let releasePut;
  const putGate = new Promise((resolve) => { releasePut = resolve; });
  const realPut = raceArchive.put.bind(raceArchive);
  let firstPut = true;
  raceArchive.put = async (...args) => {
    if (firstPut) {
      firstPut = false;
      putStartedResolve();
      await putGate;
    }
    return realPut(...args);
  };
  const raceEnv = {
    DB: d1(raceDatabase),
    ARCHIVE: raceArchive,
    PUBLIC_SITE_ORIGIN: 'https://status.example.test',
    PUBLIC_AGENT_API_BASE: 'https://api.example.test',
    LATENCY_ARCHIVE_FLUSH_MIN_SEC: '45',
  };
  const raceNode = await createLatencyAgent(jsonRequest({ name: 'Race Node' }), raceEnv);
  const first = submitLatencyAgentResults(jsonRequest({}), raceEnv, { node_id: raceNode.id, results: [{ target_id: 'public-vps', checked_at: checkedAt, latency_ms: 31, ok: true }] });
  await putStarted;
  const second = submitLatencyAgentResults(jsonRequest({}), raceEnv, { node_id: raceNode.id, results: [{ target_id: 'public-vps', checked_at: checkedAt + 1, latency_ms: 99, ok: true }] });
  await new Promise((resolve) => setTimeout(resolve, 700));
  releasePut();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.storage, 'r2');
  assert.equal(secondResult.storage, 'd1_pending', 'lock contention must report durable pending staging');
  assert.equal(secondResult.pending, true);
  const staged = raceDatabase.prepare(`SELECT checked_at, latency_ms FROM latency_results WHERE node_id = ?`).all(raceNode.id);
  assert.deepEqual(staged.map(row => ({ checked_at: row.checked_at, latency_ms: row.latency_ms })), [{ checked_at: checkedAt + 1, latency_ms: 99 }], 'busy fallback must preserve the raw second-level point');
  const segmentKey = [...raceArchive.objects.keys()][0];
  const segment = JSON.parse(raceArchive.objects.get(segmentKey).value);
  segment.updated_at = Math.floor(Date.now() / 1000) - 60;
  raceArchive.objects.set(segmentKey, { value: JSON.stringify(segment), options: {} });
  const third = await submitLatencyAgentResults(jsonRequest({}), raceEnv, { node_id: raceNode.id, results: [{ target_id: 'public-vps', checked_at: checkedAt + 2, latency_ms: 77, ok: true }] });
  assert.equal(third.storage, 'r2');
  const archivedRace = JSON.parse(raceArchive.objects.get(segmentKey).value);
  assert.deepEqual(archivedRace.points.map(point => [point.checked_at, point.latency_ms]), [[checkedAt, 31], [checkedAt + 1, 99], [checkedAt + 2, 77]], 'staged points must be promoted into the archive by the next successful flush');
  assert.equal(raceDatabase.prepare(`SELECT COUNT(*) AS count FROM latency_results WHERE node_id = ?`).get(raceNode.id).count, 0, 'promoted staging rows must be removed after archival');
}

console.log('external Latency agent tests passed');

function jsonRequest(body) {
  return new Request('https://api.example.test', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
}

function d1(db) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() { return db.prepare(sql).run(...values); },
        async all() { return { results: db.prepare(sql).all(...values) }; },
        async first() { return db.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

function memoryR2() {
  return {
    objects: new Map(),
    async put(key, value, options = {}) { this.objects.set(key, { value: String(value), options }); },
    async get(key) {
      const object = this.objects.get(key);
      if (!object) return null;
      return {
        async json() { return JSON.parse(object.value); },
        async text() { return object.value; },
      };
    },
    async list({ prefix = '' } = {}) {
      return { objects: [...this.objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })), truncated: false };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
    },
  };
}
