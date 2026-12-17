import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { agentStatusFields, assertPublicHttpUrl, buildMissedPoints, buildOpenMissedPoints, isPrivateHost, lastPersistedCheckAt, normalizeTarget, parseBoolean, publicCachePrivacyVersion, publicCheckPoint, sanitizeId, sanitizePublicAgentMetrics, sanitizePublicStatusPayload, shouldRunScheduledFollowups, trafficPeriodFromResetDay } from '../src/utils.js';
import { agentScopedToken, latencyAgentScopedToken, requireAgentForId, requireAgentIdentity, requireAnyAgent, requireLatencyAgentForId, safeJson } from '../src/auth.js';
import { clearRateLimitD1, rateLimitD1, rateLimitStatusD1 } from '../src/ratelimit.js';
import { agentD1FallbackBucketSec, compactMetricPoints, compactPingPointsByTarget, loadAgentPingsR2History, loadAgentProxyChecksR2History, metricFieldsForRequest, metricPointsFromPayload, metricPointsToColumns, normalizeAgentMetricState, normalizeAgentVpsInfo, persistAgentTelemetryD1Fallback, pingLossPointsToRuns, pingLossRunsToPoints, pingPointsFromPayload, pingPointsToSeries, proxyCheckPointsFromPayload, proxyCheckPointsToSeries, readAgentLatestStateR2, readAgentLatestStatesR2, summarizePingPointsByTarget, writeAgentLatestStateR2, writeAgentTelemetryR2History } from '../src/metrics.js';
import { runAlertChecks } from '../src/alerts.js';
import { convertPriceToCny, getAgentUpdatePolicy, getExchangeRates, getPublicSettings, normalizeAgentPublicBase, normalizeCurrency, normalizeFrontendAppearance, updatePublicSettings } from '../src/admin/settings.js';
import { normalizeTargetOrder } from '../src/admin/target-order.js';
import { cachedDailySummaryBefore, dailySummaryFromPoints, mergeR2StateUpdates, readR2JsonResult, readR2JsonStrict } from '../src/storage.js';
import { parseJsonBytes } from '../src/r2-body.js';
import { buildSummaryFallbackOptions, checkBucketSummaryQueryPlan } from '../src/admin/check-buckets.js';
import { isAgentApiPath } from '../src/route-policy.js';
import { compactStatusPayload, refreshLatencySources } from '../src/status-payload.js';
import { agentAvailabilitySegments, mergeAgentAvailabilityRows, uptimeBaselineRows } from '../src/agent-availability.js';
import { getAgentInstallCommand } from '../src/admin/install-command.js';
import { getLatencyAgentInstallCommand } from '../src/admin/latency-agents.js';

globalThis.crypto ||= webcrypto;
const originalFetch = globalThis.fetch;

{
  const writes = [];
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return { run: async () => { writes.push({ sql, args }); return { meta: { changes: 1 } }; } };
        },
      };
    },
  };
  const ts = 1_700_000_000;
  assert.equal(await persistAgentTelemetryD1Fallback({ DB: db }, 'vps-fallback', ts, [{ ts, cpu: 12 }], [{ target_id: 'ping-a', ts, latency_ms: 12, ok: 1 }]), true);
  assert.equal(writes.filter(item => /INSERT OR REPLACE INTO agent_metrics_history/.test(item.sql)).length, 1);
  assert.equal(writes[0].args[0], 'vps-fallback');
  assert.equal(agentD1FallbackBucketSec({}), 900);
  assert.equal(writes[0].args[1], Math.floor(ts / 900) * 900);
  assert.match(writes[0].args[2], /"cpu":12/);
  const fallbackData = JSON.parse(writes[0].args[2]);
  assert.equal(pingPointsFromPayload(fallbackData.pings).length, 1);
  assert.equal(pingPointsFromPayload(fallbackData.pings)[0].target_id, 'ping-a');
  assert.equal(await persistAgentTelemetryD1Fallback({ DB: { prepare() { throw new Error('D1 unavailable'); } } }, 'vps-fallback', ts, [{ ts, cpu: 12 }], []), false);
}

{
  const r2 = fakeR2Env();
  const state = { schema: 'nie-sla-agent-metrics-v1', agent_id: 'vps-r2-state', updated_at: '2026-10-23T00:00:00.000Z', cpu_percent: 12 };
  assert.equal(await writeAgentLatestStateR2(r2, state), true);
  assert.deepEqual(await readAgentLatestStateR2(r2, state.agent_id), state);
  assert.deepEqual(await readAgentLatestStatesR2(r2, [state.agent_id, 'missing']), { [state.agent_id]: state });
  assert.equal(await writeAgentLatestStateR2({}, state), false);
}

{
  const r2 = fakeR2Env();
  const env = {
    ...r2,
    DB: { prepare() { throw new Error('D1 lock must not be used in buffered mode'); } },
    TELEMETRY_BUFFER: {
      idFromName: () => 'telemetry-id',
      get: () => ({ async fetch() { throw new Error('Exceeded allowed duration in Durable Objects free tier.'); } }),
    },
    AGENT_METRICS_STATE_TO_D1: 'false',
  };
  const ts = Math.floor(Date.now() / 1000);
  const result = await writeAgentTelemetryR2History(env, 'vps-direct-r2', [{ ts, cpu: 12 }]);
  assert.equal(result.ok, true);
  assert.ok([...r2._objects.keys()].some(key => key.endsWith('/telemetry.json')), 'a DO quota failure must fall through to direct R2 history');
}

assert.equal(parseBoolean(true, false), true);
assert.equal(parseBoolean('true', false), true);
assert.equal(parseBoolean('1', false), true);
assert.equal(parseBoolean('false', true), false);
assert.equal(parseBoolean('0', true), false);
assert.equal(parseBoolean('yes', false), false);
assert.equal(parseBoolean('enabled', false), false);
assert.equal(shouldRunScheduledFollowups({ count: 38 }), true);
assert.equal(shouldRunScheduledFollowups({ count: 0 }), false);
assert.equal(shouldRunScheduledFollowups(null), false);
assert.equal(lastPersistedCheckAt({ last_checked_at: 300 }, { checked_at: 320 }), 300);
assert.equal(lastPersistedCheckAt({ last_checked_at: 620 }, { checked_at: 600 }), 600);
assert.equal(lastPersistedCheckAt({ last_checked_at: 900 }, { checked_at: 920 }), 900);
assert.equal(lastPersistedCheckAt({ last_checked_at: null }, null), 0);

{
  const strictEnv = fakeR2Env();
  await strictEnv.ARCHIVE.put('strict/key.json', JSON.stringify({ ok: 1 }));
  assert.deepEqual(await readR2JsonResult(strictEnv, 'strict/key.json'), { ok: true, found: true, value: { ok: 1 }, key: 'strict/key.json' });
  assert.deepEqual(await readR2JsonResult(strictEnv, 'strict/missing.json'), { ok: true, found: false, value: null, key: 'strict/missing.json' });
  assert.deepEqual(await readR2JsonStrict(strictEnv, 'strict/key.json'), { ok: 1 });
  assert.equal(await readR2JsonStrict(strictEnv, 'strict/missing.json'), null);
  await assert.rejects(() => readR2JsonStrict({ ARCHIVE: { async get() { throw new Error('simulated R2 failure'); } } }, 'strict/broken.json'), /R2 read failed/);
}

const emptyId = sanitizeId('');
assert.equal(emptyId, sanitizeId(''));
assert.match(emptyId, /^id-[a-z0-9]+$/);
assert.equal(sanitizeId('%%%'), sanitizeId('%%%'));
assert.equal(sanitizeId('HTTP://Example.COM/a b'), 'example.com-a-b');

const env = { TIMEZONE_OFFSET_MINUTES: '480' };
const beforeReset = Date.parse('2026-07-05T12:00:00.000Z') / 1000;
const afterReset = Date.parse('2026-07-15T12:00:00.000Z') / 1000;

assert.deepEqual(trafficPeriodFromResetDay(env, 12, beforeReset), {
  month: '2026-06-12',
  reset: 'reset-day',
  reset_day: 12,
  period_start: '2026-06-12',
  period_end: '2026-07-12',
});
assert.deepEqual(trafficPeriodFromResetDay(env, 12, afterReset), {
  month: '2026-07-12',
  reset: 'reset-day',
  reset_day: 12,
  period_start: '2026-07-12',
  period_end: '2026-08-12',
});
assert.deepEqual(trafficPeriodFromResetDay(env, 1, beforeReset), {
  month: '2026-07-01',
  reset: 'calendar-month',
  reset_day: 1,
  period_start: '2026-07-01',
  period_end: '2026-08-01',
});
assert.deepEqual(trafficPeriodFromResetDay(env, 31, Date.parse('2026-03-15T12:00:00.000Z') / 1000), {
  month: '2026-02-28',
  reset: 'reset-day',
  reset_day: 31,
  period_start: '2026-02-28',
  period_end: '2026-03-31',
});

assert.equal(
  buildMissedPoints(env, { checked_at: 1783330800, ok: 1 }, 1783330800 + 12 * 300, 1, 'auto', 6).length,
  0,
);
assert.equal(
  buildMissedPoints(env, { checked_at: 1783330800, ok: 1 }, 1783330800 + 4 * 300, 1, 'auto', 6).length,
  3,
);
const missedWhileDown = buildMissedPoints(env, { checked_at: 1783330800, ok: 0 }, 1783330800 + 4 * 300, 0, 'auto', 6);
assert.equal(missedWhileDown.length, 3);
assert.ok(missedWhileDown.every(point => point.missed && point.latency_ms === null));
assert.deepEqual(publicCheckPoint(missedWhileDown[0]), {
  ...Object.fromEntries(Object.entries(missedWhileDown[0]).filter(([key]) => key !== 'cf_colo')),
  missed: true,
  region_label: '自动',
  error: null,
});
assert.equal(buildOpenMissedPoints(env, { checked_at: 1783330800, ok: 0 }, 1783330800 + 4 * 300, 'auto').length, 3);
assert.deepEqual(dailySummaryFromPoints([
  { checked_at: 1783330800, ok: 0, total: 1, ok_count: 0, latency_ms: null },
  ...missedWhileDown,
]), {
  total: 1,
  ok_count: 0,
  sum_latency_ms: 0,
  last_ok: 0,
  last_latency_ms: null,
  last_status_code: null,
  last_error: null,
  updated_at: 1783330800,
});

const cachedDaily = { total: 10, ok_count: 9, sum_latency_ms: 180, updated_at: 1200 };
assert.deepEqual(cachedDailySummaryBefore({ checked_at: 1200, daily: { '2026-07-18': cachedDaily } }, '2026-07-18', 1500), {
  total: 10,
  ok_count: 9,
  sum_latency_ms: 180,
});
assert.equal(cachedDailySummaryBefore({ checked_at: 1500, daily: { '2026-07-18': cachedDaily } }, '2026-07-18', 1500), null);
assert.equal(cachedDailySummaryBefore({ checked_at: 1500, daily: { '2026-07-18': cachedDaily } }, '2026-07-18', 1800), null);
assert.deepEqual(checkBucketSummaryQueryPlan('2026-06-19', {
  recentFromDay: '2026-07-17',
  historicalTargetIds: ['vps-a', 'vps-a', 'vps-b'],
}), [
  { where: 'day >= ?', params: ['2026-07-17'] },
  { where: 'day >= ? AND day < ? AND target_id IN (?,?)', params: ['2026-06-19', '2026-07-17', 'vps-a', 'vps-b'] },
]);
assert.deepEqual(checkBucketSummaryQueryPlan('2026-06-19', { targetIds: [] }), []);
assert.deepEqual(checkBucketSummaryQueryPlan('2026-06-19', { targetIds: ['vps-a'] }), [
  { where: '(day >= ?) AND target_id IN (?)', params: ['2026-06-19', 'vps-a'] },
]);
assert.deepEqual(checkBucketSummaryQueryPlan('2026-06-19', {
  targetIds: ['vps-a', 'vps-b'],
  recentFromDay: '2026-06-21',
  historicalTargetRanges: [{ fromDay: '2026-06-19', toDay: '2026-06-20', targetIds: ['vps-a'] }],
}), [
  { where: '(day >= ?) AND target_id IN (?,?)', params: ['2026-06-21', 'vps-a', 'vps-b'] },
  { where: '(day >= ? AND day < ? AND target_id IN (?)) AND target_id IN (?,?)', params: ['2026-06-19', '2026-06-20', 'vps-a', 'vps-a', 'vps-b'] },
]);

assert.deepEqual(buildSummaryFallbackOptions({
  startDay: '2026-07-01',
  days: 3,
  currentDay: '2026-07-03',
  env: { TIMEZONE_OFFSET_MINUTES: '480' },
  r2State: { targets: { 'vps-a': { daily: { '2026-07-01': {}, '2026-07-02': {} } }, 'vps-b': { daily: { '2026-07-02': {} } } } },
  targetIds: ['vps-a', 'vps-b'],
}), {
  targetIds: ['vps-a', 'vps-b'],
  recentFromDay: '2026-07-03',
  historicalTargetIds: ['vps-b'],
  historicalTargetRanges: [{ fromDay: '2026-07-01', toDay: '2026-07-02', targetIds: ['vps-b'] }],
});
assert.deepEqual(buildSummaryFallbackOptions({
  startDay: '2026-07-01',
  days: 3,
  currentDay: '2026-07-03',
  env: { TIMEZONE_OFFSET_MINUTES: '480' },
  r2State: { targets: { 'vps-a': { checked_at: 300, daily: { '2026-07-01': {}, '2026-07-02': {} } } } },
  targetIds: ['vps-a'],
  forceHistoricalTargetIds: ['vps-a'],
}), {
  targetIds: ['vps-a'],
  recentFromDay: '2026-07-03',
  historicalTargetIds: ['vps-a'],
  historicalTargetRanges: [{ fromDay: '2026-07-01', toDay: '2026-07-03', targetIds: ['vps-a'] }],
});
assert.deepEqual(buildSummaryFallbackOptions({
  startDay: '2026-07-01',
  days: 3,
  currentDay: '2026-07-03',
  env: { TIMEZONE_OFFSET_MINUTES: '480' },
  r2State: { targets: { 'vps-a': { daily: {} } } },
  summaryCacheRows: [
    { target_id: 'vps-a', day: '2026-07-01', total: 1 },
    { target_id: 'vps-a', day: '2026-07-02', total: 1 },
  ],
  targetIds: ['vps-a'],
}), {
  targetIds: ['vps-a'],
  recentFromDay: '2026-07-03',
  historicalTargetIds: [],
  historicalTargetRanges: [],
});
assert.deepEqual(buildSummaryFallbackOptions({
  startDay: '2026-07-01',
  days: 3,
  currentDay: '2026-07-03',
  env: { TIMEZONE_OFFSET_MINUTES: '480' },
  r2State: { targets: { 'vps-a': { daily: { '2026-07-01': {}, '2026-07-02': {} } } } },
  targetIds: [],
}), { targetIds: [] });

assert.equal(await rateLimitD1({}, 'missing-db', 1, 60), false);
const rateEnv = fakeRateLimitEnv();
assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => rateLimitD1(rateEnv, 'login:1', 3, 60))), [true, true, true, false, false, false, false, false]);
const limitedStatus = await rateLimitStatusD1(rateEnv, 'login:1', 3, 60);
assert.equal(limitedStatus.limited, true);
assert.equal(limitedStatus.count, 3);
assert.ok(limitedStatus.retryAfter >= 1 && limitedStatus.retryAfter <= 61);
assert.equal(await clearRateLimitD1(rateEnv, 'login:1'), true);
assert.deepEqual(await rateLimitStatusD1(rateEnv, 'login:1', 3, 60), { limited: false, count: 0, retryAfter: 0 });

const sensitiveMetrics = {
  schema: 'nstatus-agent-metrics-v1', agent_id: 'vps-a', agent_label: 'VPS A', updated_at: '2026-08-07T00:00:00Z',
  agent_version: 'v1.1.11', hostname: 'private-host', cpu_percent: 12.5, process_count: 99, thread_count: 500,
  memory: { total_mb: 32768, used_mb: 16384, percent: 50, swap: { total_mb: 1024, percent: 10 } },
  load: { load1: 0.2, load5: 0.3, load15: 0.4 }, disk: { total_gb: 900, used_gb: 450, percent: 50 },
  net: { rx_bytes_sec: 100, tx_bytes_sec: 200, rx_bytes: 999999, tx_bytes: 888888, tcp_conns: 20 },
  uptime_sec: 123456, vps_info: { cpu_model: 'private cpu', os: 'private os' }, traffic: { total_bytes: 42 },
};
assert.deepEqual(sanitizePublicAgentMetrics(sensitiveMetrics, {}), {
  schema: 'nstatus-agent-metrics-v1', agent_id: 'vps-a', agent_label: 'VPS A', updated_at: '2026-08-07T00:00:00Z',
  cpu_percent: 12.5, memory: { percent: 50 }, load: { load1: 0.2, load5: 0.3, load15: 0.4 },
  disk: { percent: 50 }, net: { rx_bytes_sec: 100, tx_bytes_sec: 200 },
});
const detailedMetrics = sanitizePublicAgentMetrics(sensitiveMetrics, { PUBLIC_STATUS_AGENT_DETAILS: 'true' });
assert.equal(detailedMetrics.hostname, undefined, 'hostname must never be published even with agent details enabled');
assert.equal('traffic' in detailedMetrics, false, 'exact cumulative traffic must not be published');
assert.deepEqual(detailedMetrics.vps_info, { cpu_model: 'private cpu', os: 'private os' });
assert.equal(detailedMetrics.net.rx_bytes, undefined);
assert.equal(detailedMetrics.net.tx_bytes, undefined);
assert.equal(detailedMetrics.cpu_percent, 12.5, 'requested hardware telemetry remains visible');
assert.equal(detailedMetrics.vps_info.cpu_model, 'private cpu');

const sensitiveStatus = sanitizePublicStatusPayload({
  ok: true,
  storage: { mode: 'd1+r2', status_snapshot_key: 'status/status.json' },
  traffic: { total_bytes: 42 },
  targets: [{
    id: 'vps-a', type: 'tcp', target_host: '203.0.113.4', target_port: 443,
    agent_version: 'v1.1.11', machine_uptime_sec: 123456, agent_metrics: sensitiveMetrics,
    unlock: { services: [{ name: 'Netflix', status: 'unlocked' }] }, traffic_quota_gb: 1000,
  }],
}, {});
assert.equal('storage' in sensitiveStatus, false);
assert.equal('traffic' in sensitiveStatus, false);
assert.equal('unlock' in sensitiveStatus.targets[0], false);
assert.equal('agent_version' in sensitiveStatus.targets[0], false);
assert.equal('machine_uptime_sec' in sensitiveStatus.targets[0], false);
assert.equal('traffic_quota_gb' in sensitiveStatus.targets[0], false);
assert.deepEqual(sensitiveStatus.targets[0].agent_metrics.memory, { percent: 50 });
const compatibleStatus = sanitizePublicStatusPayload({ storage: { mode: 'd1+r2' }, traffic: { total_bytes: 42 }, targets: [{ type: 'tcp', unlock: { ok: true }, agent_metrics: sensitiveMetrics }] }, {
  PUBLIC_STATUS_AGENT_DETAILS: 'true', PUBLIC_STATUS_UNLOCK_DETAILS: 'true', PUBLIC_STATUS_STORAGE_DETAILS: 'true',
});
assert.equal(compatibleStatus.targets[0].agent_metrics.hostname, undefined);
assert.equal(compatibleStatus.targets[0].agent_metrics.cpu_percent, 12.5);
assert.equal(compatibleStatus.targets[0].agent_metrics.vps_info.cpu_model, 'private cpu');
assert.equal('traffic' in compatibleStatus.targets[0].agent_metrics, false);
assert.deepEqual(compatibleStatus.targets[0].unlock, { ok: true });
assert.deepEqual(compatibleStatus.storage, { mode: 'd1+r2' });
assert.notEqual(publicCachePrivacyVersion({}), publicCachePrivacyVersion({ PUBLIC_STATUS_AGENT_DETAILS: 'true' }));
assert.equal(isAgentApiPath('/api/agent/metrics'), true);
assert.equal(isAgentApiPath('/api/agent/ping-targets'), true);
assert.equal(isAgentApiPath('/api/latency-agent/targets'), true);
assert.equal(isAgentApiPath('/api/latency-agent/results'), true);
assert.equal(isAgentApiPath('/api/latency-agent/update-policy'), true);

assert.throws(() => normalizeTarget({ type: 'tcp', name: 'Private VPS', target_host: '', target_port: 0 }), /主机/);
const privateTarget = normalizeTarget({ type: 'tcp', name: 'Private VPS', no_public_ip: true });
assert.equal(privateTarget.no_public_ip, true);
assert.equal(privateTarget.target_host, null);
assert.equal(privateTarget.target_port, null);

const compactStatus = compactStatusPayload({
  ok: true,
  frontend: { theme: 'cards', appearance: { site_name: 'Demo' } },
  days: ['2026-07-19'],
  region_proxy_enabled: true,
  summaries: [{ target_id: 'vps-a', day: '2026-07-19', total: 1, ok_count: 1 }],
  incidents: [{ target_id: 'vps-a', started_at: 1 }],
  ping_targets: [{ id: 'cn', name: 'China' }],
  targets: [{
    id: 'vps-a',
    provider: 'Example',
    daily: { '2026-07-19': { total: 1 } },
    agent_metrics: { cpu_percent: 12, memory: { percent: 34 }, pings: [{ target_id: 'cn', ts: 1 }] },
  }],
});
assert.equal(compactStatus.lite, true);
assert.equal(compactStatus.region_proxy_enabled, true);
assert.equal(compactStatus.frontend.appearance.site_name, 'Demo');
assert.deepEqual(compactStatus.summaries, [{ target_id: 'vps-a', day: '2026-07-19', total: 1, ok_count: 1 }]);
assert.equal(compactStatus.targets[0].provider, 'Example');
assert.equal(compactStatus.targets[0].agent_metrics.cpu_percent, 12);
assert.equal('daily' in compactStatus.targets[0], false);
assert.equal('pings' in compactStatus.targets[0].agent_metrics, false);
const liveLatency = refreshLatencySources({ id: 'vps-a', type: 'tcp', checked_at: 100, latency_ms: 20, ok: 1 }, [
  { id: 'tokyo', name: 'Tokyo', kind: 'external', checked_at: 101, latency_ms: 35, ok: true },
]);
assert.deepEqual(liveLatency.latency_sources.map(source => source.id), ['cloudflare', 'tokyo']);
assert.equal(liveLatency.latency_sources[0].latency_ms, 20);
assert.equal(liveLatency.latency_sources[0].color, '#159754');
assert.equal(refreshLatencySources({ id: 'vps-a', type: 'tcp' }, [], '#123ABC').latency_sources[0].color, '#123abc');
assert.deepEqual(refreshLatencySources({ id: 'private', type: 'tcp', no_public_ip: 1 }, liveLatency.latency_sources).latency_sources, []);
assert.equal(isAgentApiPath('/api/agent/install-command'), false);

globalThis.fetch = async (url) => String(url).endsWith('/bin/VERSION')
  ? new Response('v9.8.7\n')
  : String(url).endsWith('/bin/SHA256SUMS')
    ? new Response('abc  nstatus-metrics-linux-amd64\n')
    : new Response('', { status: 404 });
const installCommand = await getAgentInstallCommand(
  {
    AGENT_TOKEN: 'global-agent-secret',
    PUBLIC_AGENT_API_BASE: 'https://api.example.test',
    DB: {
      prepare() {
        return {
          all: async () => ({ results: [{ id: 'vps-a' }] }),
          bind() {
            return {
              first: async () => ({ id: 'vps-a', name: 'VPS A' }),
              run: async () => ({ meta: { changes: 1 } }),
            };
          },
        };
      },
    },
  },
  new URL('https://api.example.test/api/agent/install-command?target_id=vps-a'),
  new Request('https://api.example.test/api/agent/install-command?target_id=vps-a', {
    headers: { origin: 'https://status.example.test' },
  }),
);
assert.equal(installCommand.ok, true);
assert.equal(installCommand.install_base, 'https://status.example.test');
assert.equal(installCommand.credential_bound, true);
assert.equal(installCommand.credential_type, 'one_time_install_token');
assert.match(installCommand.linux_command, /Authorization: Bearer nsi_[a-f0-9]{48}/);
assert.match(installCommand.linux_command, /https:\/\/api\.example\.test\/api\/agent\/install-script/);
assert.doesNotMatch(installCommand.linux_command, /NSTATUS_AGENT_TOKEN|\bnst_[a-f0-9]{32,}\b/);
assert.ok(installCommand.linux_command.length < 360);
assert.equal('windows_command' in installCommand, false);

const installCommandWithoutSourceHeaders = await getAgentInstallCommand(
  {
    AGENT_TOKEN: 'global-agent-secret',
    PUBLIC_AGENT_API_BASE: 'https://api.example.test',
    PUBLIC_SITE_ORIGIN: 'https://status.example.test',
    DB: {
      prepare() {
        return {
          all: async () => ({ results: [{ id: 'vps-a' }] }),
          bind() {
            return {
              first: async () => ({ id: 'vps-a', name: 'VPS A' }),
              run: async () => ({ meta: { changes: 1 } }),
            };
          },
        };
      },
    },
  },
  new URL('https://api.example.test/api/agent/install-command?target_id=vps-a'),
  new Request('https://api.example.test/api/agent/install-command?target_id=vps-a'),
);
assert.equal(installCommandWithoutSourceHeaders.ok, true);

const integratedWorkerCommand = await getAgentInstallCommand(
  {
    AGENT_TOKEN: 'global-agent-secret',
    DB: {
      prepare() {
        return {
          all: async () => ({ results: [{ id: 'vps-a' }] }),
          bind() {
            return {
              first: async () => ({ id: 'vps-a', name: 'VPS A' }),
              run: async () => ({ meta: { changes: 1 } }),
            };
          },
        };
      },
    },
  },
  new URL('https://generated-name.workers.dev/api/agent/install-command?target_id=vps-a'),
  new Request('https://generated-name.workers.dev/api/agent/install-command?target_id=vps-a'),
);
assert.equal(integratedWorkerCommand.ok, true);
assert.equal(integratedWorkerCommand.install_base, 'https://generated-name.workers.dev');
assert.equal(integratedWorkerCommand.api_base, 'https://generated-name.workers.dev');
assert.match(integratedWorkerCommand.linux_command, /https:\/\/generated-name\.workers\.dev\/api\/agent\/install-script/);
assert.equal(installCommandWithoutSourceHeaders.install_base, 'https://status.example.test');
assert.match(installCommandWithoutSourceHeaders.linux_command, /https:\/\/api\.example\.test\/api\/agent\/install-script/);
const latencyInstallCommand = await getLatencyAgentInstallCommand(
  {
    AGENT_TOKEN: 'global-agent-secret',
    PUBLIC_AGENT_API_BASE: 'https://api.example.test',
    PUBLIC_SITE_ORIGIN: 'https://status.example.test',
    DB: {
      prepare() {
        return { bind() { return { first: async () => ({ id: 'latency-tokyo', name: '东京 IIJ' }), run: async () => ({ meta: { changes: 1 } }) }; } };
      },
    },
  },
  new URL('https://api.example.test/api/latency-agent/install-command?node_id=latency-tokyo'),
  new Request('https://api.example.test/api/latency-agent/install-command?node_id=latency-tokyo'),
);
assert.equal(latencyInstallCommand.ok, true);
assert.match(latencyInstallCommand.linux_command, /\/api\/latency-agent\/install-script/);
assert.match(latencyInstallCommand.linux_command, /Authorization: Bearer nsi_[a-f0-9]{48}/);
assert.equal(latencyInstallCommand.credential_type, 'one_time_latency_install_token');
assert.doesNotMatch(latencyInstallCommand.linux_command, /NSTATUS_LATENCY_TOKEN|\bnst_[a-f0-9]{32,}\b/);
assert.doesNotMatch(latencyInstallCommand.linux_command, /NSTATUS_AGENT_ID=/);
globalThis.fetch = originalFetch;
assert.equal(isAgentApiPath('/api/login'), false);

assert.deepEqual(await safeJson(new Request('https://example.com', { method: 'POST', body: '{"ok":true}' }), 64), { ok: true });
await assert.rejects(
  () => safeJson(new Request('https://example.com', { method: 'POST', body: JSON.stringify({ value: 'x'.repeat(100) }) }), 32),
  err => err?.status === 413,
);

const authEnv = authEnvWithTargets(['vps-a', 'vps-b']);
const scopedToken = await agentScopedToken(authEnv, 'vps-a');
assert.match(scopedToken, /^nst_[a-f0-9]{48}$/);
assert.deepEqual(await requireAgentForId(agentRequest('global-secret'), authEnv, 'vps-a'), { type: 'global' });
assert.deepEqual(await requireAgentForId(agentRequest(scopedToken), authEnv, 'vps-a'), { type: 'scoped', agent_id: 'vps-a' });
assert.deepEqual(await requireAgentIdentity(agentRequest(scopedToken), authEnv, 'vps-a'), { type: 'scoped', agent_id: 'vps-a' });
const externalScopedToken = await agentScopedToken(authEnv, 'external-probe');
assert.deepEqual(await requireAgentIdentity(agentRequest(externalScopedToken), authEnv, 'external-probe'), { type: 'scoped', agent_id: 'external-probe' });
await assert.rejects(() => requireAgentForId(agentRequest(scopedToken), authEnv, 'vps-b'), /未授权/);
await assert.rejects(() => requireAgentForId(agentRequest(scopedToken), authEnv, 'deleted-vps'), /不存在或已禁用/);
assert.deepEqual(await requireAnyAgent(agentRequest(scopedToken), authEnvWithTargets(['vps-a'])), { type: 'scoped', agent_id: 'vps-a' });
await assert.rejects(() => requireAnyAgent(agentRequest(scopedToken), authEnvWithTargets(['vps-b'])), /未授权/);
const latencyAuthEnv = authEnvWithTargets(['latency-tokyo']);
const latencyToken = await latencyAgentScopedToken(latencyAuthEnv, 'latency-tokyo');
assert.deepEqual(await requireLatencyAgentForId(agentRequest(latencyToken), latencyAuthEnv, 'latency-tokyo'), { type: 'scoped', node_id: 'latency-tokyo' });

const settingsEnv = fakeD1Env();
assert.equal((await getPublicSettings(settingsEnv)).agent_auto_update, true);
assert.equal('themes' in (await getPublicSettings(settingsEnv)), false);
assert.equal(normalizeAgentPublicBase('https://Agent.Example.com/'), 'https://agent.example.com');
assert.throws(() => normalizeAgentPublicBase('http://agent.example.com'), /HTTPS/);
assert.throws(() => normalizeAgentPublicBase('https://user:pass@agent.example.com'), /账号密码/);
assert.throws(() => normalizeAgentPublicBase('https://agent.example.com/api'), /路径/);
assert.throws(() => normalizeAgentPublicBase('https://agent.example.com/?from=admin'), /参数/);
assert.throws(() => normalizeAgentPublicBase('https://127.0.0.1'), /私有|内部/);
assert.throws(() => normalizeAgentPublicBase('https://127.0.0.1.'), /私有|内部/);

{
  const privateHosts = [
    '127.0.0.1', '127.0.0.1.', '127.0.0.1..', '10.1.2.3', '172.16.0.9', '192.168.1.1',
    '169.254.169.254', '0.0.0.0', '100.64.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '2130706433', '0177.0.0.1', '1.2.3', '127..0.0.1', '0x7f.0.0.1', 'a..b.example.com',
    'localhost', 'foo.localhost', 'dev.local', '',
    '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fc00::1', 'fe80::1', 'ff02::1',
    '64:ff9b::127.0.0.1', '[::ffff:127.0.0.1]',
  ];
  for (const host of privateHosts) assert.equal(isPrivateHost(host), true, `expected private: ${JSON.stringify(host)}`);
  const publicHosts = ['example.com', 'example.com.', 'status.example.com', 'my-server.example.com',
    'a.cn', '8.8.8.8', '1.1.1.1', '2606:4700::1111', '[2606:4700::1111]', 'xn--fsq.example.com'];
  for (const host of publicHosts) assert.equal(isPrivateHost(host), false, `expected public: ${JSON.stringify(host)}`);
  assertPublicHttpUrl('https://example.com./path');
  assert.throws(() => assertPublicHttpUrl('http://127.0.0.1./admin'), /私有|内部/);
  assert.throws(() => assertPublicHttpUrl('http://2130706433/'), /私有|内部/);
}
await updatePublicSettings(new Request('https://example.com', { method: 'PATCH', body: JSON.stringify({ frontend_theme: 'cards' }) }), settingsEnv);
assert.equal((await getPublicSettings(settingsEnv)).frontend_theme, 'classic');
assert.equal(normalizeFrontendAppearance({ site_name: ' Demo ', brand_logo_url: 'javascript:bad', accent_color: 'red' }).site_name, 'Demo');
assert.equal(normalizeFrontendAppearance({ site_name: ' Demo ', brand_logo_url: 'javascript:bad', accent_color: 'red' }).brand_logo_url, '');
assert.equal(normalizeFrontendAppearance({ site_name: ' Demo ', brand_logo_url: 'javascript:bad', accent_color: 'red' }).accent_color, '#2ea36d');
for (const unsafeBg of [
  'https://cdn.example/bg.png\");background:url(https://evil.example/',
  'https://cdn.example/bg(1).png',
  'https://cdn.example/bg\n.png',
]) {
  assert.equal(normalizeFrontendAppearance({ custom_bg: unsafeBg }).custom_bg, '', 'unsafe CSS URL characters must be rejected');
  assert.equal(normalizeFrontendAppearance({ custom_bg_mobile: unsafeBg }).custom_bg_mobile, '');
}
assert.equal(normalizeFrontendAppearance({ custom_bg: 'https://cdn.example/bg.png?v=1' }).custom_bg, 'https://cdn.example/bg.png?v=1');
const appearance = normalizeFrontendAppearance({
  brand_home_url: 'data:text/html,bad',
  brand_logo_height: 500,
  header_right_image_width: 20,
  header_right_mode: 'invalid',
  hero_subtitle: ' 自定义说明 ',
  show_header: 'false',
  show_chart: 0,
  show_vps_details: '1',
});
assert.equal(appearance.brand_home_url, './');
assert.equal(appearance.brand_logo_height, 64);
assert.equal(appearance.header_right_image_width, 40);
assert.equal(appearance.header_right_mode, 'image');
assert.equal(appearance.hero_subtitle, '自定义说明');
assert.equal(appearance.show_header, false);
assert.equal(appearance.show_chart, false);
assert.equal(appearance.show_vps_details, true);
assert.equal(normalizeCurrency('rmb'), 'CNY');
assert.equal(normalizeCurrency('not-a-currency'), 'USD');
assert.equal(convertPriceToCny(10, 'USD', { CNY: 1, USD: 0.14 }), 71.43);
assert.equal(convertPriceToCny(10, 'UNKNOWN', { CNY: 1 }), null);
globalThis.fetch = async (url) => String(url).includes('api.exchangerate-api.com')
  ? new Response(JSON.stringify({ rates: { CNY: 1, USD: 0.14, EUR: 0.12 } }), { headers: { 'content-type': 'application/json' } })
  : new Response('', { status: 404 });
const fetchedRates = await getExchangeRates(settingsEnv);
assert.equal(fetchedRates.USD, 0.14);
assert.ok(settingsEnv._tables.app_meta.some(row => row.key === 'exchange_rates_updated'));
await updatePublicSettings(new Request('https://example.com', {
  method: 'PATCH',
  body: JSON.stringify({ agent_auto_update: true }),
}), settingsEnv);
assert.equal((await getPublicSettings(settingsEnv)).agent_auto_update, true);
await updatePublicSettings(new Request('https://example.com', { method: 'PATCH', body: JSON.stringify({ appearance: { site_name: 'Status Demo', banner_normal: '全部在线' } }) }), settingsEnv);
assert.equal((await getPublicSettings(settingsEnv)).appearance.site_name, 'Status Demo');
assert.equal((await getPublicSettings(settingsEnv)).appearance.banner_normal, '全部在线');
globalThis.fetch = async (url) => String(url).endsWith('/bin/VERSION')
  ? new Response('v1.0.9\n')
  : new Response('abc  nstatus-metrics-linux-amd64\n');
const updatePolicy = await getAgentUpdatePolicy({ ...settingsEnv, AGENT_DOWNLOAD_BASE: 'https://downloads.example' });
assert.equal(updatePolicy.auto_update, true);
assert.equal(updatePolicy.release_ready, true);
assert.equal(updatePolicy.latest_version, 'v1.0.9');
assert.match(updatePolicy.manifest_sha256, /^[a-f0-9]{64}$/);
const assetRequests = [];
globalThis.fetch = async () => { throw new Error('same-origin Worker fetch must not be used for bound assets'); };
const sameOriginPolicy = await getAgentUpdatePolicy({
  ...settingsEnv,
  ASSETS: {
    async fetch(request) {
      assetRequests.push(new URL(request.url).pathname);
      return request.url.endsWith('/bin/VERSION')
        ? new Response('v1.0.21\n')
        : new Response('abc  nstatus-metrics-linux-amd64\n');
    },
  },
}, new Request('https://one-click.example/api/agent/update-policy?agent_id=vps-a'));
assert.equal(sameOriginPolicy.download_base, 'https://one-click.example');
assert.equal(sameOriginPolicy.release_ready, true);
assert.equal(sameOriginPolicy.latest_version, 'v1.0.21');
assert.deepEqual(assetRequests.sort(), ['/bin/SHA256SUMS', '/bin/VERSION']);
await updatePublicSettings(new Request('https://example.com', {
  method: 'PATCH',
  body: JSON.stringify({ agent_public_base: 'https://agent.example.com/' }),
}), settingsEnv);
assert.equal((await getPublicSettings(settingsEnv)).agent_public_base, undefined);
assert.equal((await getPublicSettings(settingsEnv, { includeAdmin: true })).agent_public_base, 'https://agent.example.com');
const customOriginPolicy = await getAgentUpdatePolicy({
  ...settingsEnv,
  ASSETS: {
    async fetch(request) {
      return request.url.endsWith('/bin/VERSION')
        ? new Response('v1.0.22\n')
        : new Response('def  nstatus-metrics-linux-amd64\n');
    },
  },
}, new Request('https://generated-name.workers.dev/api/agent/update-policy?agent_id=vps-a'));
assert.equal(customOriginPolicy.download_base, 'https://agent.example.com');
assert.equal(customOriginPolicy.latest_version, 'v1.0.22');
await updatePublicSettings(new Request('https://example.com', {
  method: 'PATCH',
  body: JSON.stringify({ agent_public_base: '' }),
}), settingsEnv);
assert.equal((await getPublicSettings(settingsEnv, { includeAdmin: true })).agent_public_base, '');
globalThis.fetch = originalFetch;

const reordered = normalizeTargetOrder(['web-c', 'vps-a'], ['vps-a', 'vps-b', 'web-c']);
assert.equal(reordered.ok, true);
assert.deepEqual(reordered.ids, ['web-c', 'vps-a', 'vps-b']);
const duplicateOrder = normalizeTargetOrder(['vps-a', 'vps-a'], ['vps-a', 'vps-b']);
assert.equal(duplicateOrder.ok, false);
assert.equal(normalizeTargetOrder(['missing'], ['vps-a']).ok, false);

const liveAgent = agentStatusFields({ updated_at: new Date().toISOString() }, {});
assert.equal(liveAgent.status_source, 'agent');
assert.equal(liveAgent.agent_online, true);
const publicAgent = agentStatusFields({ updated_at: new Date().toISOString() }, {}, { includeStatusSource: false });
assert.equal(publicAgent.status_source, undefined, 'public-IP targets must keep probe status as their primary status source');
assert.equal(publicAgent.agent_online, true, 'public-IP targets must still expose Agent freshness separately');
assert.equal(agentStatusFields({ updated_at: '2020-01-01T00:00:00.000Z' }, {}).agent_online, false);

const availabilityEnv = { TIMEZONE_OFFSET_MINUTES: '0', AGENT_OFFLINE_AFTER_SEC: '900' };
assert.deepEqual(agentAvailabilitySegments('2026-07-20T23:50:00Z', '2026-07-22T00:10:00Z', availabilityEnv), [
  { day: '2026-07-20', total: 600, ok_count: 600 },
  { day: '2026-07-21', total: 86400, ok_count: 300 },
  { day: '2026-07-22', total: 600, ok_count: 0 },
]);
assert.deepEqual(agentAvailabilitySegments('2026-07-24T10:00:00Z', '2026-07-24T10:05:00Z', availabilityEnv), [
  { day: '2026-07-24', total: 300, ok_count: 300 },
]);
assert.deepEqual(mergeAgentAvailabilityRows(
  [{ agent_id: 'private-vps', day: '2026-07-24', total_sec: 600, online_sec: 600 }],
  [{ agent_id: 'private-vps', updated_at: '2026-07-24T00:10:00Z' }],
  availabilityEnv,
  Math.floor(new Date('2026-07-24T01:10:00Z').getTime() / 1000),
), [{ agent_id: 'private-vps', day: '2026-07-24', total: 4200, ok_count: 1500 }]);
const baselineMetrics = [{
  agent_id: 'private-vps',
  updated_at: '2026-07-24T12:00:00Z',
  uptime_sec: 4 * 86400,
}];
const baselineTargets = [{
  id: 'private-vps',
  no_public_ip: 1,
  created_at: Math.floor(new Date('2026-07-21T04:00:00Z').getTime() / 1000),
}];
assert.deepEqual(uptimeBaselineRows([], baselineMetrics, baselineTargets, availabilityEnv, Math.floor(new Date('2026-07-24T12:00:00Z').getTime() / 1000)), [
  { agent_id: 'private-vps', day: '2026-07-21', total: 72000, ok_count: 72000 },
  { agent_id: 'private-vps', day: '2026-07-22', total: 86400, ok_count: 86400 },
  { agent_id: 'private-vps', day: '2026-07-23', total: 86400, ok_count: 86400 },
  { agent_id: 'private-vps', day: '2026-07-24', total: 43200, ok_count: 43200 },
]);
assert.deepEqual(uptimeBaselineRows(
  [{ agent_id: 'private-vps', day: '2026-07-24', total_sec: 60, online_sec: 60 }],
  baselineMetrics,
  baselineTargets,
  availabilityEnv,
  Math.floor(new Date('2026-07-24T12:00:00Z').getTime() / 1000),
).map(row => row.day), ['2026-07-21', '2026-07-22', '2026-07-23']);

const lockedR2Env = fakeLockedR2Env();
const mergedStates = await Promise.all([
  mergeR2StateUpdates(lockedR2Env, [{ target_id: 'a', checked_at: 1, ok: 1 }]),
  mergeR2StateUpdates(lockedR2Env, [{ target_id: 'b', checked_at: 2, ok: 1 }]),
]);
assert.ok(mergedStates.every(result => result.ok));
assert.deepEqual(Object.keys((await lockedR2Env.ARCHIVE.get('state/status.json')).value.targets).sort(), ['a', 'b']);

const metricPoints = Array.from({ length: 1000 }, (_, i) => ({
  ts: 1000 + i,
  cpu: i % 100,
  mem: 50,
  disk: 10,
  load1: 0.1,
  load5: 0.2,
  load15: 0.3,
  process_count: 99,
  net_rx: i,
  net_tx: i * 2,
  tcp_conns: 1,
  udp_conns: 2,
  disk_read: 0,
  disk_write: 0,
}));
const compactMetrics = compactMetricPoints(metricPoints, 100);
assert.ok(compactMetrics.length <= 100);
assert.equal(compactMetrics[0].ts, metricPoints[0].ts);
assert.equal(compactMetrics.at(-1).ts, metricPoints.at(-1).ts);
assert.deepEqual(metricFieldsForRequest('proc'), ['process_count']);
assert.deepEqual(metricFieldsForRequest('net'), ['net_rx', 'net_tx']);
const metricColumns = metricPointsToColumns(metricPoints.slice(0, 3), ['cpu']);
assert.deepEqual(metricColumns.fields, ['cpu']);
assert.deepEqual(metricColumns.dt, [0, 1, 2]);
assert.deepEqual(metricColumns.values.cpu, [0, 1, 2]);
assert.deepEqual(metricPointsFromPayload({ series: metricColumns }, ['cpu']).map(p => p.cpu), [0, 1, 2]);
const extendedMetricColumns = metricPointsToColumns(metricPoints.slice(0, 3), ['load1', 'load5', 'load15', 'process_count']);
assert.deepEqual(extendedMetricColumns.values.load5, [0.2, 0.2, 0.2]);
assert.deepEqual(extendedMetricColumns.values.load15, [0.3, 0.3, 0.3]);
assert.deepEqual(extendedMetricColumns.values.process_count, [99, 99, 99]);
assert.deepEqual(metricPointsFromPayload({ series: extendedMetricColumns }, ['load1', 'load5', 'load15', 'process_count']).map(point => [point.load5, point.load15, point.process_count]), [[0.2, 0.3, 99], [0.2, 0.3, 99], [0.2, 0.3, 99]]);
const sensorPoints = [
  {
    ts: 2000,
    cpu_temp: 40,
    temperature_sensors: [
      { id: 'nvme:temp1', label: 'Composite', kind: 'disk', temp_c: 31.9 },
      { id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 34 },
    ],
  },
  {
    ts: 2001,
    cpu_temp: 41,
    temperature_sensors: [{ id: 'nvme:temp1', label: 'Composite', kind: 'disk', temp_c: 32.1 }],
  },
];
const sensorColumns = metricPointsToColumns(sensorPoints, ['cpu_temp']);
assert.deepEqual(sensorColumns.temperature_sensors.map(sensor => sensor.id), ['nvme:temp1', 'pch:temp1']);
assert.deepEqual(sensorColumns.temperature_sensors[0].temp_c, [31.9, 32.1]);
assert.deepEqual(sensorColumns.temperature_sensors[1].temp_c, [34, null]);
assert.deepEqual(metricPointsFromPayload({ series: sensorColumns }, ['cpu_temp']).map(point => point.temperature_sensors), [
  [
    { id: 'nvme:temp1', label: 'Composite', kind: 'disk', temp_c: 31.9 },
    { id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 34 },
  ],
  [{ id: 'nvme:temp1', label: 'Composite', kind: 'disk', temp_c: 32.1 }],
]);
const sensorR2Env = fakeR2Env();
await writeAgentTelemetryR2History(sensorR2Env, 'sensor-vps', sensorPoints);
const sensorTelemetry = [...sensorR2Env._objects.values()].find(item => item.key.endsWith('/telemetry.json'));
assert.deepEqual(metricPointsFromPayload(sensorTelemetry.value.metrics).map(point => point.temperature_sensors), [
  [
    { id: 'nvme:temp1', label: 'Composite', kind: 'disk', temp_c: 31.9 },
    { id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 34 },
  ],
  [{ id: 'nvme:temp1', label: 'Composite', kind: 'disk', temp_c: 32.1 }],
]);
const boundedState = normalizeAgentMetricState({
  cpu_percent: 150,
  process_count: -5,
  memory: { total_mb: 1024, used_mb: -1, percent: 125 },
  disk: { total_gb: 14, used_gb: 6, avail_gb: 8, percent: -20 },
  load: { load1: -1 },
  net: { rx_bytes_sec: -1, tx_bytes_sec: 1e308 },
  diskio: { read_bytes_sec: -1, write_bytes_sec: 1e308 },
});
assert.equal(boundedState.cpu_percent, 100);
assert.equal(boundedState.process_count, 0);
assert.equal(boundedState.memory.used_mb, 0);
assert.equal(boundedState.memory.percent, 0);
assert.equal(boundedState.disk.percent, 42.86);
assert.equal(boundedState.net.rx_bytes_sec, 0);
assert.equal(boundedState.net.tx_bytes_sec, 1024 ** 5);
const boundedPoints = compactMetricPoints([{ ts: 1, cpu: 150, mem: -1, disk: 101, net_rx: -1, gpu_util: 150, cpu_temp: -500 }], 2);
assert.deepEqual({ cpu: boundedPoints[0].cpu, mem: boundedPoints[0].mem, disk: boundedPoints[0].disk, net_rx: boundedPoints[0].net_rx }, { cpu: 100, mem: 0, disk: 100, net_rx: 0 });
assert.equal(boundedPoints[0].gpu_util, 100);
assert.equal(boundedPoints[0].cpu_temp, -100);
const boundedVpsInfo = normalizeAgentVpsInfo({
  cpu_model: 'x'.repeat(400),
  cpu_cores: -1,
  total_disk_gb: 1e308,
  gpu_util: 150,
  temperature_sensors: [
    { id: 'cpu-1', label: 'CPU', kind: 'cpu', temp_c: 5000 },
    { id: 'null-1', label: 'Null', kind: 'cpu', temp_c: null },
    { id: 'empty-1', label: 'Empty', kind: 'cpu', temp_c: '' },
    { id: 'nan-1', label: 'NaN', kind: 'cpu', temp_c: 'not-a-number' },
  ],
});
assert.equal(boundedVpsInfo.cpu_model.length, 256);
assert.equal(boundedVpsInfo.cpu_cores, 0);
assert.equal(boundedVpsInfo.total_disk_gb, 1_000_000_000_000);
assert.equal(boundedVpsInfo.gpu_util, 100);
assert.deepEqual(boundedVpsInfo.temperature_sensors, [{ id: 'cpu-1', label: 'CPU', kind: 'cpu', temp_c: 1000 }]);

const r2Env = fakeR2Env();
const hourStart = Math.floor(Date.now() / 3_600_000) * 3600;
const firstBatch = Array.from({ length: 300 }, (_, i) => ({ ...metricPoints[i], ts: hourStart + i }));
const secondBatch = Array.from({ length: 300 }, (_, i) => ({ ...metricPoints[i], ts: hourStart + 300 + i }));
await writeAgentTelemetryR2History(r2Env, 'vps-a', firstBatch);
await writeAgentTelemetryR2History(r2Env, 'vps-a', secondBatch);
const telemetryObject = [...r2Env._objects.values()].find(item => item.key.endsWith('/telemetry.json'));
assert.ok(telemetryObject, 'combined telemetry history should be written to R2');
assert.equal(metricPointsFromPayload(telemetryObject.value.metrics).length, 600, 'successive reports must retain every raw sample');
assert.deepEqual(metricPointsFromPayload(telemetryObject.value.metrics)[0].process_count, 99, 'process history must survive R2 normalization');
assert.deepEqual(metricPointsFromPayload(telemetryObject.value.metrics)[0].load5, 0.2, '5-minute load history must survive R2 normalization');
assert.deepEqual(metricPointsFromPayload(telemetryObject.value.metrics)[0].load15, 0.3, '15-minute load history must survive R2 normalization');
assert.equal(r2Env._puts, 4, 'two reports write two raw hourly objects plus two metric rollup day projections');
const proxyPoints = [
  { target_id: 'proxy-a', name: 'Proxy A', protocol: 'vless', ts: hourStart + 600, handshake_ms: 12, first_byte_ms: 31, total_ms: 43, ok: 1, stage: 'canary', error: null },
  { target_id: 'proxy-a', name: 'Proxy A', protocol: 'vless', ts: hourStart + 900, handshake_ms: null, first_byte_ms: null, total_ms: 5000, ok: 0, stage: 'connect', error: 'timeout' },
];
assert.equal(proxyCheckPointsToSeries(proxyPoints)[0].dt.length, 2, 'proxy series must preserve every raw timing sample');
await writeAgentTelemetryR2History(r2Env, 'vps-a', [], [], proxyPoints);
const telemetryWithProxy = [...r2Env._objects.values()].find(item => item.key.endsWith('/telemetry.json'));
const storedProxyPoints = proxyCheckPointsFromPayload(telemetryWithProxy.value.proxy_checks);
assert.deepEqual(storedProxyPoints.map(point => [point.ts, point.handshake_ms, point.first_byte_ms, point.total_ms, point.ok]), [
  [hourStart + 600, 12, 31, 43, 1],
  [hourStart + 900, null, null, 5000, 0],
], 'proxy R2 history must preserve raw handshake, first-byte, total, and failure values');
const loadedProxy = await loadAgentProxyChecksR2History(r2Env, 'vps-a', hourStart, hourStart + 3600);
assert.deepEqual(loadedProxy.checks.map(point => point.target_id), ['proxy-a', 'proxy-a'], 'proxy history loader must read the combined telemetry object');

const pingPoints = Array.from({ length: 500 }, (_, i) => ({ target_id: 'a', ts: 2000 + i, latency_ms: 10 + i, ok: 1 }))
  .concat(Array.from({ length: 20 }, (_, i) => ({ target_id: 'b', ts: 3000 + i, latency_ms: 20, ok: 1 })));
const compactPings = compactPingPointsByTarget(pingPoints, 50);
assert.ok(compactPings.filter(p => p.target_id === 'a').length <= 50);
assert.equal(compactPings.filter(p => p.target_id === 'b').length, 20);
assert.equal(compactPings.find(p => p.target_id === 'a').ts, 2000);
assert.deepEqual(summarizePingPointsByTarget([
  { target_id: 'a', ts: 1, latency_ms: 10, ok: 1 },
  { target_id: 'a', ts: 2, latency_ms: null, ok: 0 },
  { target_id: 'b', ts: 3, latency_ms: 20, ok: 1 },
]), [
  { target_id: 'a', total: 2, ok: 1, lost: 1, loss_rate: 50 },
  { target_id: 'b', total: 1, ok: 1, lost: 0, loss_rate: 0 },
]);
const pingSeries = pingPointsToSeries(pingPoints.slice(0, 3));
assert.deepEqual(pingSeries[0].dt, [0, 1, 2]);
assert.deepEqual(pingSeries[0].latency_ms, [10, 11, 12]);
assert.deepEqual(pingPointsFromPayload({ series: pingSeries }).map(p => p.latency_ms), [10, 11, 12]);
const sparseLosses = [100, 103, 109, 110, 111, 150].map(ts => ({ target_id: 'a', ts, latency_ms: null, ok: 0 }));
const sparseLossRuns = pingLossPointsToRuns(sparseLosses);
assert.deepEqual(pingLossRunsToPoints(sparseLossRuns).map(point => point.ts), sparseLosses.map(point => point.ts), 'sparse loss runs must round-trip exactly');
const fullDayLosses = Array.from({ length: 86_400 }, (_, index) => ({ target_id: 'dense', ts: 10_000 + index, latency_ms: null, ok: 0 }));
const fullDayLossRuns = pingLossPointsToRuns(fullDayLosses);
assert.deepEqual(fullDayLossRuns[0].runs, [[0, 1, 86_400]], 'a continuous one-second outage must use one run');
assert.ok(JSON.stringify(fullDayLossRuns).length < 128, 'a full-day outage must remain compact');
const full72HourTarget = Array.from({ length: 72 * 3600 }, (_, index) => ({ target_id: 'capacity', ts: 20_000 + index, latency_ms: null, ok: 0 }));
const full72HourRuns = pingLossPointsToRuns(full72HourTarget);
const estimatedFleetPayload = JSON.stringify(full72HourRuns).length * 5 * 100;
assert.ok(estimatedFleetPayload < 128 * 1024, '100 Agents x five full-outage targets x 72 hours must remain compact as runs');
const currentHourPings = pingPoints.slice(0, 3).map((point, index) => ({ ...point, ts: hourStart + index }));
await writeAgentTelemetryR2History(r2Env, 'vps-a', [], currentHourPings);
const telemetryWithPings = [...r2Env._objects.values()].find(item => item.key.endsWith('/telemetry.json'));
assert.equal(pingPointsFromPayload(telemetryWithPings.value.pings).length, 3, 'ping history should share the telemetry object');
assert.equal(metricPointsFromPayload(telemetryWithPings.value.metrics).length, 600, 'ping-only reports must preserve metric history');
const loadedCombinedPings = await loadAgentPingsR2History(r2Env, 'vps-a', hourStart, hourStart + 10);
assert.equal(loadedCombinedPings.pings.length, 3, 'combined telemetry pings should remain readable through the public loader');

const legacyR2Env = fakeR2Env();
const legacyIso = new Date(hourStart * 1000).toISOString();
const legacyBase = `agent-metrics-v1/vps-a/${legacyIso.slice(0, 10)}/${legacyIso.slice(11, 13)}`;
await legacyR2Env.ARCHIVE.put(`${legacyBase}/metrics.json`, JSON.stringify({ series: metricPointsToColumns(firstBatch.slice(0, 2)) }));
await legacyR2Env.ARCHIVE.put(`${legacyBase}/pings.json`, JSON.stringify({ series: pingPointsToSeries(pingPoints.slice(0, 2).map((point, index) => ({ ...point, ts: hourStart + index }))) }));
await writeAgentTelemetryR2History(legacyR2Env, 'vps-a', [{ ...metricPoints[2], ts: hourStart + 2 }]);
const migratedTelemetry = [...legacyR2Env._objects.values()].find(item => item.key.endsWith('/telemetry.json'));
assert.equal(metricPointsFromPayload(migratedTelemetry.value.metrics).length, 3, 'legacy metric objects should migrate without data loss');
assert.equal(pingPointsFromPayload(migratedTelemetry.value.pings).length, 2, 'legacy ping objects should migrate without data loss');

globalThis.fetch = async () => ({ ok: true, text: async () => '' });
const fakeAlertEnv = fakeD1Env();
const alertResult = await runAlertChecks(fakeAlertEnv, { max_messages: 5 });
assert.equal(alertResult.ok, true);
assert.equal(alertResult.sent, 1);
assert.equal(fakeAlertEnv._tables.alert_state.length, 1);
assert.equal(fakeAlertEnv._alertStatePointReads, 0, 'alert checks should preload state instead of querying each rule');
globalThis.fetch = originalFetch;

console.log('worker utility tests passed');

function fakeRateLimitEnv() {
  const rows = [];
  return {
    DB: {
      prepare(sql) {
        let params = [];
        return {
          bind(...values) { params = values; return this; },
          async run() {
            if (sql.startsWith('DELETE FROM rate_limits WHERE key = ? AND ts < ?')) {
              const [key, cutoff] = params;
              for (let i = rows.length - 1; i >= 0; i--) if (rows[i].key === key && rows[i].ts < cutoff) rows.splice(i, 1);
              return { meta: { changes: 0 } };
            }
            if (sql.startsWith('INSERT INTO rate_limits')) {
              const [key, ts, countKey, cutoff, limit] = params;
              const count = rows.filter(row => row.key === countKey && row.ts >= cutoff).length;
              if (count >= limit) return { meta: { changes: 0 } };
              rows.push({ key, ts });
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith('DELETE FROM rate_limits WHERE key = ?')) {
              const [key] = params;
              for (let i = rows.length - 1; i >= 0; i--) if (rows[i].key === key) rows.splice(i, 1);
              return { meta: { changes: 0 } };
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (sql.startsWith('SELECT COUNT(*) AS count, MIN(ts) AS oldest_ts')) {
              const [key, cutoff] = params;
              const found = rows.filter(row => row.key === key && row.ts >= cutoff);
              return { count: found.length, oldest_ts: found.length ? Math.min(...found.map(row => row.ts)) : null };
            }
            return null;
          },
        };
      },
    },
  };
}

function fakeLockedR2Env() {
  const objects = new Map();
  let lock = null;
  return {
    DB: {
      prepare(sql) {
        let params = [];
        return {
          bind(...values) { params = values; return this; },
          async run() {
            if (sql.startsWith('INSERT INTO app_meta')) {
              const [key, token, updatedAt, now] = params;
              if (!lock || Number.parseInt(lock.value, 10) < now) lock = { key, value: token, updated_at: updatedAt };
              return { meta: { changes: lock?.value === token ? 1 : 0 } };
            }
            if (sql.startsWith('DELETE FROM app_meta') && lock?.key === params[0] && lock?.value === params[1]) lock = null;
            return { meta: { changes: 1 } };
          },
          async first() {
            return sql.includes('FROM app_meta') && lock?.key === params[0] ? { value: lock.value } : null;
          },
        };
      },
    },
    ARCHIVE: {
      async get(key) {
        const value = objects.get(key);
        if (!value) return null;
        const copy = () => JSON.parse(JSON.stringify(value));
        return { value: copy(), json: async () => copy() };
      },
      async put(key, body) {
        await new Promise(resolve => setTimeout(resolve, 10));
        objects.set(key, JSON.parse(body));
      },
    },
  };
}

function fakeD1Env() {
  const nowIso = new Date().toISOString();
  let alertStatePointReads = 0;
  const tables = {
    app_meta: [
      { key: 'alert_settings', value: JSON.stringify({ enabled: true, telegram_chat_id: '1', cpu_percent: 1, repeat_minutes: 0 }), updated_at: 1 },
    ],
    targets: [{ id: 'test-vps', name: 'Test VPS', enabled: 1, alert_enabled: 1, interval_sec: 300 }],
    agent_metrics_state: [{
      agent_id: 'test-vps',
      updated_at: nowIso,
      cpu_percent: 2,
      memory: '{}',
      load: '{}',
      disk: '{}',
      net: '{}',
      diskio: '{}',
      process_count: 1,
      thread_count: 1,
    }],
    agent_traffic_monthly: [],
    latest_status: [{ target_id: 'test-vps', checked_at: Math.floor(Date.now() / 1000), ok: 1, latency_ms: 1 }],
    alert_state: [],
  };
  const env = {
    TELEGRAM_BOT_TOKEN: '123:test',
    DB: {
      prepare(sql) {
        if (sql.includes('FROM alert_state') && sql.includes('WHERE target_id')) alertStatePointReads++;
        return fakeStatement(sql, tables);
      },
    },
    _tables: tables,
    get _alertStatePointReads() { return alertStatePointReads; },
  };
  return env;
}

function fakeR2Env() {
  const objects = new Map();
  let puts = 0;
  return {
    ARCHIVE: {
      async get(key) {
        const item = objects.get(key);
        return item ? { json: async () => JSON.parse(JSON.stringify(item.value)) } : null;
      },
      async put(key, body) {
        puts++;
        const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
        objects.set(key, { key, value: await parseJsonBytes(bytes) });
      },
    },
    _objects: objects,
    get _puts() { return puts; },
  };
}

function agentRequest(token) {
  return new Request('https://example.com', {
    headers: { authorization: `Bearer ${token}` },
  });
}

function authEnvWithTargets(ids) {
  return {
    AGENT_TOKEN: 'global-secret',
    DB: {
      prepare() {
        let values = [];
        return {
          bind(...params) { values = params; return this; },
          all: async () => ({ results: ids.map(id => ({ id })) }),
          first: async () => ids.includes(String(values[0] || '')) ? { id: values[0] } : null,
        };
      },
    },
  };
}

function fakeStatement(sql, tables) {
  let params = [];
  return {
    bind(...values) {
      params = values;
      return this;
    },
    async all() {
      if (sql.includes('FROM targets')) return { results: tables.targets };
      if (sql.includes('FROM agent_metrics_state')) return { results: tables.agent_metrics_state };
      if (sql.includes('FROM agent_traffic_monthly')) return { results: tables.agent_traffic_monthly };
      if (sql.includes('FROM latest_status')) return { results: tables.latest_status };
      if (sql.includes("rule_key LIKE 'traffic:%'")) return { results: tables.alert_state.filter(row => row.target_id === params[0] && row.rule_key.startsWith('traffic:')) };
      if (sql.includes('FROM alert_state')) return { results: tables.alert_state.filter(row => row.target_id === params[0]) };
      return { results: [] };
    },
    async first() {
      if (sql.includes('FROM app_meta')) return tables.app_meta.find(row => row.key === params[0]) || null;
      if (sql.includes('FROM alert_state')) return tables.alert_state.find(row => row.target_id === params[0] && row.rule_key === params[1]) || null;
      return null;
    },
    async run() {
      if (sql.includes('INSERT INTO alert_state')) {
        if (sql.includes("VALUES (?, ?, 'ok'")) {
          const [targetId, ruleKey, resolvedAt, updatedAt] = params;
          tables.alert_state.push({ target_id: targetId, rule_key: ruleKey, status: 'ok', resolved_at: resolvedAt, updated_at: updatedAt });
        } else {
          const [targetId, ruleKey, value, openedAt, sentAt, updatedAt] = params;
          tables.alert_state.push({ target_id: targetId, rule_key: ruleKey, status: 'active', last_value: value, opened_at: openedAt, last_sent_at: sentAt, updated_at: updatedAt });
        }
      } else if (sql.includes('INSERT INTO app_meta')) {
        const [key, value, updatedAt] = params;
        const row = tables.app_meta.find(item => item.key === key);
        if (row) Object.assign(row, { value, updated_at: updatedAt });
        else tables.app_meta.push({ key, value, updated_at: updatedAt });
      } else if (sql.includes('DELETE FROM app_meta')) {
        const index = tables.app_meta.findIndex(item => item.key === params[0]);
        if (index >= 0) tables.app_meta.splice(index, 1);
      }
      return { success: true, meta: { changes: 1 } };
    },
  };
}



{
  const pts = compactMetricPoints([
    { ts: 1, cpu: 1, cpu_temp: 40, gpu_temp: 50, gpu_util: 10, motherboard_temp: 35, disk_temp: 32, chipset_temp: 44 },
    { ts: 2, cpu: 2, cpu_temp: 42, gpu_temp: 52, gpu_util: 20, motherboard_temp: 37, disk_temp: 34, chipset_temp: 46 },
  ], 2);
  assert.equal(pts.length, 2);
  assert.equal(pts[0].cpu_temp, 40);
  assert.equal(pts[1].gpu_util, 20);
  assert.equal(pts[0].motherboard_temp, 35);
  assert.equal(pts[1].disk_temp, 34);
  assert.deepEqual(metricFieldsForRequest('temp'), ['cpu_temp', 'gpu_temp', 'motherboard_temp', 'disk_temp', 'chipset_temp']);
}
