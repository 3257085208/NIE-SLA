import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolvePublicMetricsQuery, defaultMetricsMaxPointsForHours } from '../src/metrics.js';
import { isPrivateHost, assertPublicHttpUrl, buildOpenMissedPoints, fetchPublicHttpWithValidatedRedirects, fetchPublicHttpsWithValidatedRedirects } from '../src/utils.js';
import { resolveCorsOrigin, internalRequestAuthorized, internalRequestHeaders } from '../src/auth.js';
import { getDeveloperApiManifest, resolveDeveloperApiOrigin, withDeveloperApiHeaders } from '../src/developer-api.js';

const routesSource = await readFile(new URL('../src/routes.js', import.meta.url), 'utf8');
const schemaSource = await readFile(new URL('../src/admin/schema.js', import.meta.url), 'utf8');
const statusSource = await readFile(new URL('../src/status.js', import.meta.url), 'utf8');
const probeSource = await readFile(new URL('../src/probe.js', import.meta.url), 'utf8');
const indexSource = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
const metricsSource = await readFile(new URL('../src/metrics.js', import.meta.url), 'utf8');
const wranglerSource = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
const adminAuthSource = await readFile(new URL('../src/admin-auth.js', import.meta.url), 'utf8');
const credentialPolicySource = await readFile(new URL('../src/credential-policy.js', import.meta.url), 'utf8');
const resetAdminSource = await readFile(new URL('../scripts/reset-admin.mjs', import.meta.url), 'utf8');
const telemetrySource = await readFile(new URL('../src/telemetry-buffer.js', import.meta.url), 'utf8');
const agentTasksSource = await readFile(new URL('../src/admin/agent-tasks.js', import.meta.url), 'utf8');
const settingsSource = await readFile(new URL('../src/admin/settings.js', import.meta.url), 'utf8');
const deadLetterSource = await readFile(new URL('../src/admin/probe-history-dead-letter.js', import.meta.url), 'utf8');
const staticAssetsSource = await readFile(new URL('../src/static-assets.js', import.meta.url), 'utf8');
const themesSource = await readFile(new URL('../src/themes.js', import.meta.url), 'utf8');
const ratelimitSource = await readFile(new URL('../src/ratelimit.js', import.meta.url), 'utf8');
const targetsSource = await readFile(new URL('../src/admin/targets.js', import.meta.url), 'utf8');
const utilsSource = await readFile(new URL('../src/utils.js', import.meta.url), 'utf8');
assert.match(
  routesSource,
  /\/api\/settings\/geoip[\s\S]{0,300}withAdmin\(request, env\)[\s\S]{0,300}'cache-control': 'no-store'/,
  'GeoIP settings must require an admin session and must not be cached',
);
assert.match(routesSource, /\/api\/backup\/restore[\s\S]{0,300}withAdmin\(request, env\)[\s\S]{0,300}ensureV6Schema\(env\)/, 'restore must require an admin session and an initialized schema');
assert.match(routesSource, /\/api\/backup\/preview[\s\S]{0,500}rateLimitD1\(env, `backup-preview:/, 'backup preview must be rate limited');
assert.match(routesSource, /\/api\/backup\/restore[\s\S]{0,500}rateLimitD1\(env, `backup-restore:/, 'backup restore must be rate limited');
assert.match(routesSource, /if \(adminTaskCancelMatch && m === 'POST'\) \{ await withAdmin\(request, env\);[\s\S]{0,200}cancelAgentTask/, 'admin force-stop must require an admin session');
assert.match(routesSource, /if \(agentTaskCancelStatusMatch && m === 'GET'\) \{ await ensureV6Schema\(env\);[\s\S]{0,260}requireAgentForId[\s\S]{0,200}agentTaskCancelStatus/, 'Agent cancel-status must require Agent credentials');
assert.equal((routesSource.match(/path === '\/api\/agent\/tasks' && m === 'GET'/g) || []).length, 1, 'agent task claim route must be declared exactly once');
assert.match(routesSource, /\/api\/agent\/tasks' && m === 'GET'[\s\S]{0,600}runner_instance_id/, 'agent task claim route must accept runner_instance_id');
assert.match(schemaSource, /schema:worker-v26-20260810-quota/, 'schema marker must advance for task owner tracking');
assert.match(schemaSource, /schema:worker-v28-probe-buffer/, 'probe buffer migration must be tracked');
assert.match(schemaSource, /schema:worker-v37-incident-sort-key/, 'incident sort key migration must be tracked');
assert.match(schemaSource, /idx_incident_sort_key/, 'incident list must use a stored indexed sort key');
assert.match(schemaSource, /ALTER TABLE agent_tasks ADD COLUMN cancel_requested_at INTEGER/, 'running tasks must store a cancellation request timestamp');
assert.match(schemaSource, /ALTER TABLE agent_tasks ADD COLUMN runner_instance_id TEXT/, 'running tasks must track the Agent Manager runner instance');
assert.match(schemaSource, /ALTER TABLE agent_tasks ADD COLUMN runner_heartbeat_at INTEGER/, 'running tasks must track Manager heartbeats');
assert.match(schemaSource, /ALTER TABLE targets ADD COLUMN nq_unlock_data TEXT/, 'targets must store NQ-derived unlock data separately');
assert.match(routesSource, /\/api\/themes\/manage[\s\S]{0,1800}withAdmin\(request, env\)[\s\S]{0,300}listManagedThemes/, 'theme management must require an admin session');
assert.match(routesSource, /\/api\/themes\/upload[\s\S]{0,1800}withAdmin\(request, env\)[\s\S]{0,300}uploadTheme/, 'theme uploads must require an admin session');
assert.doesNotMatch(routesSource, /\/api\/(?:extensions|plugins)(?:['/])/, 'plugin and generic extension routes must stay disabled');
assert.match(statusSource, /getStatusFresh\(env, url\)[\s\S]{0,240}await ensureV6Schema\(env\)/, 'the first public page view must initialize a fresh D1 database');
assert.match(statusSource, /async function getChecks\(env, url\)\s*\{\s*await ensureV6Schema\(env\)/, 'direct checks reads must initialize a fresh D1 database');
const dueTargetsSource = probeSource.slice(probeSource.indexOf('export async function runDueTargets'), probeSource.indexOf('export async function runFastStatusTargets'));
assert.match(dueTargetsSource, /lastPersistedCheckAt\(target, d1Latest\.get\(String\(target\.id\)\), state\.targets\?\.\[String\(target\.id\)\]\?\.history_checked_at\)/, 'history scheduling must use persisted five-minute checks including the dedicated history marker');
assert.doesNotMatch(dueTargetsSource, /state\.targets\?\.\[String\(target\.id\)\]\?\.checked_at/, 'the fast-status checked_at must never gate five-minute history checks');
assert.match(dueTargetsSource, /buildHistoryPreviousStateMap\(allTargets, state, d1Latest\)/, 'missed-history backfill must use persisted five-minute checks');
assert.doesNotMatch(dueTargetsSource, /previousById\.get\(target\.id\)\?\.checked_at/, 'one-minute R2 status must not postpone five-minute history checks');
assert.match(indexSource, /scheduled\(controller, env, ctx\)[\s\S]{0,160}dispatchScheduledTasks/, 'cron triggers must delegate work outside the 10ms scheduled CPU budget');
assert.match(indexSource, /resolveScheduledRunnerMode[\s\S]{0,300}SCHEDULED_RUNNER_DO/, 'the high-duration DO runner must be opt-in');
assert.match(wranglerSource, /SCHEDULED_RUNNER_DO = "false"/, 'production must keep cron off the scheduled-runner DO');
assert.match(indexSource, /signInternalSchedule[\s\S]{0,500}HMAC[\s\S]{0,100}SHA-256/, 'delegated cron requests must be HMAC authenticated');
assert.doesNotMatch(indexSource, /historyProbeCount > 0[\s\S]{0,180}history_probe_completed/, 'a history probe must not suppress the independent fast-status scheduler');
assert.match(indexSource, /results\.fast_status = await measure\('fast_status', \(\) => runFastStatusTargets/, 'fast status must run on its own cadence even when history probes complete');
const scheduledTasksSource = indexSource.slice(indexSource.indexOf('export async function runScheduledTasks'), indexSource.indexOf('async function dispatchScheduledTasks'));
assert.match(scheduledTasksSource, /results\.followups = \{[\s\S]{0,700}claimHourlyMaintenanceSlot/, 'hourly maintenance must still run when no target is due');
assert.doesNotMatch(probeSource, /FROM latest_status[\s\S]{0,240}\.all\(\)\.catch\(\(\) => \(\{ results: \[\] \}\)\)/, 'latest probe state read failures must not be treated as an empty database');
assert.match(probeSource, /stateSyncWarning = 'r2_state_sync_failed'/, 'D1 probe success with an R2 sync failure must return a warning');
assert.match(probeSource, /groupTargetsByRegion/, 'region probes must be grouped by region before dispatch');
assert.match(probeSource, /fetchPublicHttpWithValidatedRedirects/, 'HTTP probes must validate every redirect hop');
assert.match(probeSource, /batch-probe-and-save/, 'history probes must support one Durable Object per region');
assert.match(probeSource, /batch-current-status/, 'fast status must support one Durable Object per region');
assert.match(indexSource, /batchProbeAndSave/, 'ProbeRegion must handle history batches');
assert.match(indexSource, /batchProbeCurrentStatus/, 'ProbeRegion must handle fast status batches');
assert.match(indexSource, /if \(!internalRequestAuthorized\(request, this\.env\)\)/, 'ProbeRegion must require the internal request secret');
assert.match(probeSource, /headers: internalRequestHeaders\(env\)/, 'region probe calls must carry the internal request secret');
assert.match(routesSource, /\/debug-colo[\s\S]{0,400}internalRequestHeaders\(env\)/, 'debug-colo must pass the internal request secret to the Durable Object');
assert.match(telemetrySource, /internalRequestAuthorized\(request, this\.env\)/, 'TelemetryBuffer must require the internal request secret');
assert.match(routesSource, /\/api\/agent\/metrics\/ws/, 'Agent metrics WebSocket route must be explicit');
assert.match(routesSource, /\/api\/status\/ws/, 'public status WebSocket route must be explicit');
assert.match(telemetrySource, /acceptWebSocket\(server/, 'Agent metrics WebSocket must use Durable Object Hibernation API');
assert.match(indexSource, /export \{ StatusStream \} from '\.\/status-stream\.js'/, 'public status WebSocket Durable Object must be exported');
assert.match(wranglerSource, /name = "STATUS_STREAM"/, 'public status WebSocket binding must be configured');
assert.match(telemetrySource, /serializeAttachment\(\{ agent_id: agentId, lifecycle_epoch:/, 'Agent WebSocket identity and lifecycle must survive Durable Object hibernation');
assert.match(metricsSource, /export async function processAgentMetricsPayload/, 'HTTP and WebSocket metrics must share one validation/persistence path');
assert.match(wranglerSource, /AGENT_METRICS_STATE_TO_D1 = "false"/, 'production must keep high-frequency Agent current state out of D1');
assert.match(wranglerSource, /PROBE_LATEST_STATUS_TO_D1 = "false"/, 'production must keep high-frequency probe current state out of D1');
assert.match(wranglerSource, /TARGET_SCHEDULE_FLUSH_SEC = "21600"/, 'production D1 schedule mirror must flush at the low-write six-hour cadence');
assert.match(wranglerSource, /LATENCY_ARCHIVE_FLUSH_MIN_SEC = "45"/, 'production Latency reports must reach R2 without a D1 pending rewrite each minute');
assert.match(wranglerSource, /INCIDENT_HEARTBEAT_SEC = "900"/, 'unchanged active incidents must use a low-write heartbeat while error changes stay immediate');
assert.match(wranglerSource, /TELEMETRY_REPORT_DRAIN_SEC = "300"/, 'the shared telemetry DO must drain in bounded five-minute batches');
assert.match(wranglerSource, /AGENT_D1_FALLBACK_BUCKET_SEC = "900"/, 'production D1 telemetry fallback must be compressed into fifteen-minute rows');
assert.match(metricsSource, /skipStateD1/, 'the WebSocket metrics path must be able to skip the D1 current-state write');
assert.match(metricsSource, /!options\.skipStateD1 && !bufferedAgentStateEnabled\(env\)/, 'HTTP metrics must honor the production buffered-state mode instead of writing D1 unconditionally');
assert.match(metricsSource, /persistAgentMetricsStateFallback/, 'buffer failures must retain a D1 latest-state compatibility fallback');
assert.match(metricsSource, /persistAgentTelemetryD1Fallback/, 'telemetry buffer failures must retain a bounded D1 history fallback');
assert.match(metricsSource, /history_d1_fallback/, 'successful degraded writes must be visible in the metrics acknowledgement');
assert.match(metricsSource, /pings:\s*\{\s*series:\s*pingPointsToSeries\(rawPings\)\s*\}/, 'D1 telemetry fallback must store Ping as one compressed report row');
assert.match(metricsSource, /buffered telemetry append failed; writing direct R2/, 'a DO quota failure must fall through to direct R2 before D1 fallback');
assert.match(statusSource, /supplementAgentStatesFromR2/, 'status reads must fall back to R2 latest state when the telemetry DO is unavailable or stale');
const fallbackSource = metricsSource.slice(metricsSource.indexOf('export async function persistAgentTelemetryD1Fallback'), metricsSource.indexOf('async function writeAgentMetricState'));
assert.doesNotMatch(fallbackSource, /writePingHistory\(/, 'D1 telemetry fallback must not write one ping_history row per sample');
assert.match(telemetrySource, /persist latest agent state failed/, 'buffer failures must not silently lose the latest visible state');
assert.doesNotMatch(telemetrySource.slice(telemetrySource.indexOf('webSocketMessage(socket'), telemetrySource.indexOf('scheduleReportDrain()')), /persistAgentMetricsStateFallback/, 'the per-message path must never write D1 (a slow D1 write stalls the shared DO)');
assert.match(telemetrySource, /LATEST_STATE_PREFIX = 'latest:state:'/, 'the telemetry buffer must retain per-Agent latest state keys');
assert.match(telemetrySource, /AGENT_METRICS_STREAM_INSTANCE = 'agent-metrics-stream-v3'/, 'latest-state readers must target the current shared WSS Durable Object instance');
assert.match(wranglerSource, /AGENT_METRICS_STREAM_INSTANCE_NAME = "agent-metrics-stream-v3"/, 'production must be able to rotate a stuck telemetry DO instance without changing protocols');
assert.doesNotMatch(telemetrySource, /idFromName\(`agent:\$\{id\}`\)[\s\S]{0,200}\/latest/, 'per-Agent latest state must never be read from the chunk-buffer instance');
assert.match(telemetrySource, /startAfter/, 'unbounded storage.list() calls must page with a continuation cursor');
assert.match(wranglerSource, /REGION_PROXY_BATCH_ENABLED = "true"/, 'production config must enable region batching');
assert.match(indexSource, /out\.probe\.results\.map\(item => item\?\.warning\)/, 'scheduled probe diagnostics must retain state sync warnings');
assert.match(statusSource, /optionalQuery[\s\S]{0,220}warnings\.push\(warning\)/, 'partial status query failures must be visible in the status warnings');
assert.match(statusSource, /SELECT p\.id, p\.agent_id, p\.name, p\.protocol, p\.transport FROM proxy_targets/, 'public status must select only credential-free proxy metadata');
assert.match(statusSource, /proxy_targets: normalizePublicProxyTargets\(/, 'public status must expose configured proxy metadata for pending checks');
assert.doesNotMatch(statusSource, /SELECT p\.\*.*proxy_targets/, 'public status must not select complete proxy configuration rows');
assert.match(statusSource, /Live status overlay unavailable/, 'snapshot overlay failures must remain visible to status consumers');
assert.match(schemaSource, /CREATE TABLE IF NOT EXISTS agent_contacts/, 'manager contact liveness table must exist');
assert.match(schemaSource, /schema:worker-v31-agent-contacts/, 'agent contacts migration must be tracked');
assert.match(agentTasksSource, /touchAgentManagerContact\(env, rawAgentId\)/, 'task claiming must record manager liveness');
assert.match(statusSource, /manager_online/, 'status payload must expose manager liveness');
assert.match(routesSource, /totp\/disable[\s\S]{0,220}disableTOTP\(request, env\)/, 'disabling TOTP must pass the verification request through');
assert.match(settingsSource, /encryptSecretValue\(String\(secret_key\)/, 'Turnstile secrets must be stored encrypted');
assert.match(settingsSource, /migrateTurnstileEncryption/, 'legacy Turnstile secrets must be migratable');
assert.match(routesSource, /getTurnstileSecret\(env\)/, 'Turnstile verification must read the decrypted secret');
assert.match(staticAssetsSource, /getAdminPath\(env\)/, 'admin path resolution must use the shared cache so path changes take effect immediately');
assert.doesNotMatch(staticAssetsSource, /let adminPathCache/, 'static assets must not keep a second admin-path cache that misses invalidations');
assert.match(utilsSource, /proxy request failed\|cannot connect to the specified address/, 'public probe errors must explain unreachable targets');
assert.match(themesSource, /new Unzip\(/, 'theme ZIP extraction must stream instead of trusting header sizes');
assert.match(themesSource, /totalBytes > EXPANDED_MAX_BYTES/, 'streaming theme extraction must cap real decompressed bytes');
assert.match(ratelimitSource, /keyPrefix \|\| 'global'/, 'global rate limits must be scoped per purpose instead of sharing one bucket');
assert.match(targetsSource, /repair_needed: managerMode !== 'manager'/, 'admin target payloads must flag Agents without a privileged manager');
assert.match(statusSource, /if \(!liveOverlay\) payload = await overlayLiveTargetStatus/, 'fresh snapshots must skip the per-request D1 overlay');
assert.match(statusSource, /STATUS_SNAPSHOT_LIVE_WINDOW_SEC/, 'the snapshot live window must stay configurable');
assert.match(statusSource, /else delete target\.status_source/, 'snapshot Agent overlay must not retain the Agent source for public-IP targets');
assert.match(statusSource, /parsed && typeof parsed === 'object' && !Array\.isArray\(parsed\) \? parsed : \{\}/, 'stored status JSON nulls and arrays must not be treated as metric objects');
assert.match(metricsSource, /warnings\.push\('Latest Agent metrics unavailable'\)/, 'latest metrics read failures must not look like an empty Agent');
assert.match(wranglerSource, /MAX_TARGETS_PER_RUN = "20"/, 'cron work must be spread across minute slots while retaining 100 targets per five minutes');
assert.match(wranglerSource, /global_fetch_strictly_public/, 'signed cron dispatch must loop through the public Worker endpoint instead of bypassing the Worker route');
assert.match(wranglerSource, /not_found_handling = "404-page"/, 'unknown browser routes must render the branded 404 asset');
assert.doesNotMatch(wranglerSource, /!\/\*\.(?:css|js|json)"/, 'dynamic theme files must not be bypassed by extension-wide Assets exclusions');
assert.doesNotMatch(adminAuthSource.slice(adminAuthSource.indexOf('export async function adminAuthConfig'), adminAuthSource.indexOf('export async function passwordLogin')), /admin_path/, 'anonymous auth config must not expose the admin path');
assert.match(adminAuthSource, /if \(!githubEnabled\(env\)\) return new Response\(null, \{ status: 404/, 'a disabled OAuth callback must return 404 before resolving the admin path');
assert.match(adminAuthSource, /throw new ApiError\(404, '未找到'\)/, 'disabled OAuth start and complete endpoints must return 404');
assert.match(adminAuthSource, /from '\.\/credential-policy\.js'/, 'admin auth must reuse the central credential policy');
assert.doesNotMatch(adminAuthSource, /const MIN_PASSWORD_LENGTH\s*=/, 'admin auth must not duplicate the password policy length');
assert.match(resetAdminSource, /from '\.\.\/src\/credential-policy\.js'/, 'reset-admin must reuse the central credential policy');
assert.doesNotMatch(resetAdminSource, /密码至少 12 位/, 'reset-admin must not duplicate policy error messages');
assert.match(credentialPolicySource, /ADMIN_PASSWORD_PEPPER/, 'the credential policy must own the keyed pre-hash pepper configuration');
assert.match(credentialPolicySource, /PASSWORD_PREHASH_HMAC_SHA256/, 'the credential policy must version the keyed pre-hash KDF');
assert.match(credentialPolicySource, /PASSWORD_ITERATIONS_PAID = 600_000/, 'the credential policy must expose a 600k paid/hardened profile');
assert.match(routesSource, /rateLimitByIp\(request, env, 5, 60,[\s\S]{0,180}rateLimitByIp\(request, env, 8, 300/, 'password login must enforce short and cumulative IP windows');
assert.match(routesSource, /return deny\(60\)[\s\S]{0,180}return deny\(300\)/, 'password login rate limits must include Retry-After values');
assert.match(routesSource, /if \(path === '\/api\/v1\/latency' && m === 'GET'\) \{[\s\S]{0,220}allowPublicLatencyRequest\(request, env\)/, 'developer latency alias must share the durable public latency limiter');
assert.match(routesSource, /appearance-script\.js[\s\S]{0,450}getPublicAppearanceScript/, 'custom appearance scripts must use the same-origin JavaScript endpoint');
assert.doesNotMatch(routesSource, /appearance-script\.js[\s\S]{0,450}json\(/, 'custom appearance script endpoint must not wrap JavaScript in JSON');
assert.match(deadLetterSource, /listProbeHistoryDeadLetters/, 'dead-letter administration must list durable failures');
assert.match(deadLetterSource, /replayProbeHistoryDeadLetter/, 'dead-letter administration must replay one durable failure');
assert.match(deadLetterSource, /drainProbeHistoryDeadLetters/, 'dead-letter administration must provide a bounded drain');
assert.match(routesSource, /probe-history\/dead-letter\/drain/, 'dead-letter drain route must be explicit');
assert.match(metricsSource, /latest: sanitizePublicAgentMetrics\(latest, env\)/, 'public metrics must sanitize the latest Agent fingerprint');
assert.match(wranglerSource, /PUBLIC_STATUS_AGENT_DETAILS = "true"/, 'production status page must expose the requested VPS hardware details');
assert.match(wranglerSource, /PUBLIC_STATUS_UNLOCK_DETAILS = "false"/, 'production status page must keep unlock details private by default');
assert.match(wranglerSource, /PUBLIC_STATUS_STORAGE_DETAILS = "false"/, 'production status page must keep storage details private by default');
assert.match(wranglerSource, /STATUS_STREAM/, 'production config must declare the public status stream binding');
assert.match(await readFile(new URL('../src/status-stream.js', import.meta.url), 'utf8'), /MAX_ACTIVE_CONNECTIONS|MAX_SOCKET_AGE_SEC|setAlarm/, 'public status stream must enforce a connection lease');

function urlWith(qs) {
  return new URL('https://example.test/api/agent/metrics?' + qs);
}


{
  const q0 = resolvePublicMetricsQuery(urlWith('hours=24&max_points=0'), {});
  assert.equal(q0.maxPoints, defaultMetricsMaxPointsForHours(24, {}));
  assert.ok(q0.maxPoints > 0);
  const qHuge = resolvePublicMetricsQuery(urlWith('hours=168&max_points=999999'), {});
  assert.equal(qHuge.hours, 72);
  assert.equal(qHuge.maxPoints, 4000);
  const q1h = resolvePublicMetricsQuery(urlWith('hours=1'), {});
  assert.equal(q1h.maxPoints, 3600);
}


assert.equal(isPrivateHost('127.0.0.1'), true);
assert.equal(isPrivateHost('10.0.0.1'), true);
assert.equal(isPrivateHost('192.168.1.1'), true);
assert.equal(isPrivateHost('172.16.5.5'), true);
assert.equal(isPrivateHost('192.0.2.1'), true);
assert.equal(isPrivateHost('198.19.0.1'), true);
assert.equal(isPrivateHost('198.51.100.1'), true);
assert.equal(isPrivateHost('203.0.113.1'), true);
assert.equal(isPrivateHost('8.8.8.8'), false);
assert.equal(isPrivateHost('localhost'), true);
assert.equal(isPrivateHost('::1'), true);
assert.equal(isPrivateHost('[::1]'), true);
assert.equal(isPrivateHost('::ffff:127.0.0.1'), true);
assert.equal(isPrivateHost('::ffff:7f00:1'), true);
assert.equal(isPrivateHost('::ffff:0808:0808'), false);
assert.equal(isPrivateHost('::127.0.0.1'), true);
assert.equal(isPrivateHost('2001:db8::1'), true);
assert.equal(isPrivateHost('64:ff9b::7f00:1'), true);
assert.equal(isPrivateHost('2606:4700:4700::1111'), false);
assert.equal(isPrivateHost('example.com'), false);

assert.throws(() => assertPublicHttpUrl('not a url'), /无效|invalid/i);
assert.throws(() => assertPublicHttpUrl('ftp://example.com'), /http/i);
assert.throws(() => assertPublicHttpUrl('http://127.0.0.1/'), /私有|内部|private/i);
assert.throws(() => assertPublicHttpUrl('https://user:pass@example.com/'), /账号|密码/);
assert.throws(() => assertPublicHttpUrl('https://[::ffff:7f00:1]/'), /私有|内部|private/i);
assert.ok(assertPublicHttpUrl('https://example.com/path'));

{
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } });
  };
  await assert.rejects(
    () => fetchPublicHttpsWithValidatedRedirects('https://images.example.test/start', {}, fetchImpl),
    /HTTPS|私有|内部/,
  );
  assert.deepEqual(requested, ['https://images.example.test/start']);
}

{
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } });
  };
  await assert.rejects(
    () => fetchPublicHttpWithValidatedRedirects('https://public.example.test/start', {}, fetchImpl),
    /私有|内部|private/,
  );
  assert.deepEqual(requested, ['https://public.example.test/start']);
}


{
  const prev = { checked_at: Math.floor(Date.now()/1000) - 400 };
  const points = buildOpenMissedPoints({}, prev, Math.floor(Date.now()/1000));
  assert.ok(Array.isArray(points));
}

// --- v1.1.80 hardening contracts ---------------------------------------------
const checkBucketsSource = await readFile(new URL('../src/admin/check-buckets.js', import.meta.url), 'utf8');
const pingTargetsSource = await readFile(new URL('../src/admin/ping-targets.js', import.meta.url), 'utf8');
assert.match(wranglerSource, /^workers_dev = false$/m, 'production must not expose the workers.dev parallel hostname');
assert.match(wranglerSource, /^ALLOW_WORKERS_DEV = "false"$/m, 'production must explicitly reject the workers.dev hostname as defence in depth');
assert.match(indexSource, /ALLOW_WORKERS_DEV \?\? 'true'/, 'self-hosted deployments must keep workers.dev available by default');
assert.match(indexSource, /workersDevFlag === 'false' \|\| workersDevFlag === '0'/, 'the workers.dev hostname must only be rejected when explicitly disabled');
assert.match(routesSource, /async function allowPublicPingsBatchRequest[\s\S]{0,300}durable: true[\s\S]{0,200}rateLimitGlobal/, 'batch ping limits must be durable and global when D1 is present');
assert.match(routesSource, /path === '\/api\/agent\/pings\/batch' && m === 'GET'[\s\S]{0,220}allowPublicPingsBatchRequest\(request, env\)/, 'the batch ping route must use the fan-out limiter');
assert.match(routesSource, /path === '\/api\/v1\/pings\/batch' && m === 'GET'[\s\S]{0,220}allowPublicPingsBatchRequest\(request, env\)/, 'the developer batch ping alias must share the fan-out limiter');
assert.match(pingTargetsSource, /const PINGS_BATCH_MAX_HOURS = 24;/, 'the anonymous batch ping window must stay bounded');
assert.match(pingTargetsSource, /Math\.min\(hours, PINGS_BATCH_MAX_HOURS\)/, 'the batch ping window must clamp the requested hours');
assert.match(pingTargetsSource, /rateLimitByIp\(request, env, 120, 60[\s\S]{0,260}requireAnyAgent\(request, env\)/, 'agent ping submission must throttle before credential lookup');
assert.match(pingTargetsSource, /SELECT ts, data FROM agent_metrics_history/, 'public Ping reads must include compressed fallback reports');
assert.ok(
  adminAuthSource.indexOf('verifyPassword(password, credentials)') < adminAuthSource.indexOf('rateLimitStatusD1(env, accountKey'),
  'the account failure window must only gate rejected credentials, never a correct password',
);
assert.match(checkBucketsSource, /const CHECK_BUCKET_REFRESH_DAYS = 3;/, 'completed-day summaries must stay repairable');
assert.match(checkBucketsSource, /check_bucket_days summary missing for/, 'a missing completed-day summary must trigger a rebuild');

console.log('hardening tests passed');


{
  assert.equal(resolveCorsOrigin({ ALLOWED_ORIGIN: 'https://sla.example' }), 'https://sla.example');
  assert.equal(resolveCorsOrigin({ PUBLIC_SITE_ORIGIN: 'https://pages.example/' }), 'https://pages.example');
  assert.equal(resolveCorsOrigin({}), '');
}
console.log('cors tests passed');


{
  const request = new Request('https://api.example.test/api/v1', { headers: { origin: 'https://theme.example.test' } });
  const env = {
    ALLOWED_ORIGIN: 'https://status.example.test',
    DEVELOPER_API_ORIGINS: 'https://theme.example.test,http://localhost:5173,*,http://unsafe.example.test',
  };
  assert.equal(resolveDeveloperApiOrigin(request, env), 'https://theme.example.test');
  assert.equal(resolveDeveloperApiOrigin(new Request(request.url, { headers: { origin: 'https://blocked.example.test' } }), env), 'https://status.example.test');
  const manifest = getDeveloperApiManifest(request, env, 'v1.2.3');
  assert.equal(manifest.api_version, 'v1');
  assert.equal(manifest.authentication.write, 'not_available');
  assert.equal(manifest.alternate_frontends, true);
  assert.equal('extensions' in manifest, false);
  assert.ok(manifest.endpoints.every(endpoint => endpoint.method === 'GET' && endpoint.url.startsWith('https://api.example.test/api/v1/')));
  const response = withDeveloperApiHeaders(new Response('{}'), request, env);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://theme.example.test');
  assert.equal(response.headers.get('x-nie-sla-api-version'), 'v1');
  assert.equal(response.headers.get('x-nstatus-api-version'), 'v1');
}
console.log('developer API tests passed');

{
  const secret = 'internal-test-secret';
  const env = { INTERNAL_CRON_SECRET: secret };
  assert.equal(internalRequestAuthorized(new Request('https://nie-sla.internal/', { headers: { 'x-nie-sla-internal-secret': secret } }), env), true);
  assert.equal(internalRequestAuthorized(new Request('https://nstatus.internal/', { headers: { 'x-nstatus-internal-secret': secret } }), env), true);
  assert.equal(internalRequestAuthorized(new Request('https://nstatus.internal/', { headers: { 'x-nstatus-internal-secret': 'wrong-secret' } }), env), false);
  assert.equal(internalRequestAuthorized(new Request('https://nstatus.internal/'), {}), false);
  const headers = internalRequestHeaders(env);
  assert.deepEqual(headers, {
    'content-type': 'application/json',
    'x-nie-sla-internal-binding': 'worker-binding-v1',
    'x-nie-sla-internal-secret': secret,
    'x-nstatus-internal-secret': secret,
  });
  assert.equal(internalRequestAuthorized(new Request('https://nie-sla.internal/', { headers }), env), true);
  assert.equal(internalRequestAuthorized(new Request('https://nie-sla.internal/', { headers: internalRequestHeaders({}) }), {}), true);
  assert.equal(internalRequestAuthorized(new Request('https://public.example/', { headers: internalRequestHeaders({}) }), {}), false);
}
console.log('internal DO auth tests passed');
