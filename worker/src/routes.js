import { ALLOWED_REGIONS, assertPublicHttpUrl, clamp, fetchPublicHttpsWithValidatedRedirects, sanitizeAgentId, sanitizeId, publicCachePrivacyVersion, publicMaskIps, timezoneOffsetMin } from './utils.js';
import { requireAgentForId, requireAnyAgent, requireAnyLatencyAgent, requireLatencyAgentForId, requireProbeAgent, requireAgentResultIdentity, safeJson, json, corsPreflight, ApiError, internalRequestHeaders, resolveCorsOrigin } from './auth.js';
import { getStatusCached, getChecksCached, writeStatusSnapshot, bumpStatusSnapshotGeneration } from './status.js';
import { submitAgentMetrics, getAgentMetricsCached, cleanupAgentMetricsR2, backfillPublicHistoryRollups } from './metrics.js';
import { listTargets, createTarget, updateTarget, bulkUpdateTargets, reorderTargets, deleteTarget, getAgentTargets, submitAgentResults, probeNow, archiveDay, ensureV6Schema, shouldEnsureSchemaForRequest, syncEnvTargets, archiveYesterdayOncePerLocalDay, getPingTargets, submitAgentPings, getAgentPings, getAgentPingsBatch, createPingTarget, updatePingTarget, deletePingTarget, updatePingConfig, getAgentProxyTargets, getStats, cleanupVolatileHistory, getPublicSettings, getPublicAppearanceScript, updatePublicSettings, getAgentUpdatePolicy, getAgentInstallCommand, getAgentInstallScript, getLatencyHealth, listLatencyAgents, createLatencyAgent, updateLatencyAgent, deleteLatencyAgent, getLatencyAgentInstallCommand, getLatencyAgentInstallScript, getLatencyAgentUpdatePolicy, getLatencyAgentTargets, submitLatencyAgentResults, getPublicLatency, createAgentTask, listAgentTasks, claimAgentTask, completeAgentTask, cancelAgentTask, agentTaskCancelStatus, getGeoIpSettings, updateGeoIpSettings, getAgentRuntimeConfig, submitAgentLocation, exportBackup, previewBackup, restoreBackup, getRestoreJobStatus, cancelRestoreJob, cleanupDebugLogs, debugClientIp, debugSummary, listDebugLogs, recordDebugLog, shouldLogDebugOperation, allowDebugLogWrite, estimateUsageFromEnv, getUsageActualConfig, saveUsageActualConfig, fetchActualUsage, getFleetVersions, listTrafficCorrections, saveTrafficCorrection, getFinanceSummary, getTurnstileConfig, getTurnstileSecret, saveTurnstileConfig, getAgentReportInterval, setAgentReportInterval, getMeta, getRetentionHours, updateRetentionConfig, RETENTION_MIN_HOURS, RETENTION_MAX_HOURS, listProbeHistoryDeadLetters, replayProbeHistoryDeadLetter, drainProbeHistoryDeadLetters, previewNezhaMigration, importNezhaMigration, previewKomariMigration, importKomariMigration, previewNodeGetMigration, importNodeGetMigration, getStorageUsage } from './admin.js';
import { createUsageSummaryAccess, getDebugLogSummary, getUsageSummaryAccessStatus, revokeUsageSummaryAccess, usageSummaryBearerToken, validateUsageSummaryAccess } from './admin.js';
import { enrichCfContext } from './probe.js';
import { rateLimitByIp, rateLimitGlobal, rateLimitD1 } from './ratelimit.js';
import { VERSION } from './version.js';
import { setupTOTP, verifyTOTP, disableTOTP, validateAdminSession, checkTOTP } from './totp.js';
import { getAlertSettings, updateAlertSettings, sendTestAlert, runAlertChecks } from './alerts.js';
import { isAgentApiPath } from './route-policy.js';
import { developerApiPreflight, developerApiUrl, getDeveloperApiManifest, withDeveloperApiHeaders } from './developer-api.js';
import { nodeQualityImageSource, publicNodeQualityReport } from './nodequality.js';
import { adminAuthConfig, completeGitHubOAuth, finishGitHubOAuth, getAdminAccount, passwordLogin, startGitHubOAuth, updateAdminAccount } from './admin-auth.js';
import { verifyTurnstileToken } from './turnstile.js';
import { getAppUpdateInfo } from './app-update.js';
import { deleteTheme, getPublicTheme, getThemeConfig, getThemeFile, listManagedThemes, updateTheme, updateThemeConfig, uploadTheme } from './themes.js';
import { encryptionKeyStatus, migrateEncryptionMaterials } from './encryption-maintenance.js';
import { createNodeQualityBrokerImages } from './nq-image-host.js';
import { agentMetricsStreamInstance } from './telemetry-buffer.js';
import { deploymentWarnings } from './deployment-warnings.js';
import { hiddenPublicTargetResponse } from './public-target-visibility.js';

function deny(retryAfter = null) {
  const headers = retryAfter == null ? null : { 'retry-after': String(Math.max(1, Math.ceil(Number(retryAfter) || 1))) };
  return json({ ok: false, error: '请求过于频繁，请稍后重试。' }, 429, null, headers);
}
function pathParam(v) { try { return decodeURIComponent(String(v || '')); } catch (_) { return String(v || ''); } }

const adminSessionCache = new WeakMap();
const latencyInFlight = new Map();
// Restore status/cancel polling has dedicated D1 limits below (600/min and
// 20/min). The blanket 30/min non-Agent limiter made any restore requiring
// more than ~28 bounded steps impossible to monitor from one IP.
const RESTORE_JOB_POLL_PATH = /^\/api\/backup\/restore\/[a-f0-9]{32}(?:\/cancel)?$/;
async function withAdmin(request, env) {
  const cached = adminSessionCache.get(request);
  if (cached?.env === env) return cached.session;
  const presentedSession = String(request.headers.get('x-admin-session') || '').trim();
  const session = presentedSession ? await validateAdminSession(env, presentedSession) : null;
  if (!session?.valid) throw new ApiError(401, '需要有效的管理会话，请重新登录');
  adminSessionCache.set(request, { env, session });
  return session;
}

async function withUsageSummaryAccess(request, env) {
  const presentedSession = String(request.headers.get('x-admin-session') || '').trim();
  if (presentedSession) {
    await withAdmin(request, env);
    return { type: 'admin_session' };
  }
  const token = usageSummaryBearerToken(request);
  if (!token) throw new ApiError(401, '需要有效的管理会话或用量只读凭据');
  await ensureV6Schema(env);
  const access = await validateUsageSummaryAccess(env, token);
  if (!access.valid) throw new ApiError(401, '需要有效的管理会话或用量只读凭据');
  return { type: 'usage_summary_token', expires_at: access.expires_at };
}

function cachedAdminSession(request, env) {
  const cached = adminSessionCache.get(request);
  return cached?.env === env ? cached.session : null;
}

async function loginGate(request, env) {
  const presentedSession = String(request.headers.get('x-admin-session') || '').trim();
  if (presentedSession) {
    const session = await validateAdminSession(env, presentedSession);
    if (!session?.valid) throw new ApiError(401, '会话无效或已过期');
    const totp = await checkTOTP(env);
    return {
      totp_enabled: !!totp.totp_enabled,
      totp_required: !!totp.totp_enabled,
      session_valid: true,
      session_id: presentedSession,
      session_expires_at: session.expires_at,
      auth_mode: 'session',
    };
  }
  throw new ApiError(401, '会话无效或已过期');
}

const ROUTES = [
  { method: 'GET', path: '/' },
  { method: 'GET', path: '/api/health' },
  { method: 'GET', path: '/api/colo-echo', rl: 'public' },
  { method: 'GET', path: '/api/status', rl: 'public' },
  { method: 'GET', path: '/api/status/ws', rl: 'public' },
  { method: 'GET', path: '/api/checks', rl: 'public' },
  { method: 'GET', path: '/api/agent/metrics', rl: 'public' },
  { method: 'GET', path: '/api/agent/pings', rl: 'public' },
  { method: 'GET', path: '/api/latency', rl: 'public' },
  { method: 'GET', path: '/api/appearance-script.js', rl: 'public' },
  { method: 'GET', path: '/api/v1', rl: 'public' },
  { method: 'GET', path: '/api/v1/manifest', rl: 'public' },
  { method: 'GET', path: '/api/v1/status', rl: 'public' },
  { method: 'GET', path: '/api/v1/checks', rl: 'public' },
  { method: 'GET', path: '/api/v1/metrics', rl: 'public' },
  { method: 'GET', path: '/api/v1/pings', rl: 'public' },
  { method: 'GET', path: '/api/v1/latency', rl: 'public' },
  { method: 'GET', path: '/api/themes', rl: 'public' },
  { method: 'GET', path: '/api/nq/:id', rl: 'public' },
  { method: 'GET', path: '/api/nq/:id/image/:tab', rl: 'public' },
  { method: 'POST', path: '/api/nq/image-broker', rl: 'write' },
  { method: 'GET', path: '/api/agent/targets', rl: 'write' },
  { method: 'POST', path: '/api/agent/results', rl: 'write' },
  { method: 'POST', path: '/api/agent/metrics', rl: 'write' },
  { method: 'GET', path: '/api/agent/update-policy', rl: 'write' },
  { method: 'GET', path: '/api/agent/ping-targets', rl: 'write' },
  { method: 'GET', path: '/api/agent/proxy-targets', rl: 'write' },
  { method: 'POST', path: '/api/agent/pings', rl: 'write' },
  { method: 'GET', path: '/api/agent/config', rl: 'write' },
  { method: 'POST', path: '/api/agent/location', rl: 'write' },
  { method: 'GET', path: '/api/agent/tasks', rl: 'write' },
  { method: 'GET', path: '/api/latency-agent/targets', rl: 'write' },
  { method: 'POST', path: '/api/latency-agent/results', rl: 'write' },
  { method: 'GET', path: '/api/latency-agent/update-policy', rl: 'write' },
  { method: 'POST', path: '/api/totp/setup', rl: 'write' },
  { method: 'POST', path: '/api/totp/verify', rl: 'write' },
  { method: 'POST', path: '/api/totp/disable', rl: 'write' },
  { method: 'GET', path: '/api/auth/config', rl: 'public' },
  { method: 'POST', path: '/api/auth/login', rl: 'write' },
  { method: 'GET', path: '/api/auth/account', rl: 'write' },
  { method: 'PATCH', path: '/api/auth/account', rl: 'write' },
  { method: 'GET', path: '/api/auth/github/start', rl: 'write' },
  { method: 'POST', path: '/api/auth/github/start', rl: 'write' },
  { method: 'GET', path: '/api/auth/github/callback', rl: 'write' },
  { method: 'POST', path: '/api/auth/github/complete', rl: 'write' },
  { method: 'GET', path: '/api/login', rl: 'write' },
  { method: 'GET', path: '/api/settings', rl: 'write' },
  { method: 'PATCH', path: '/api/settings', rl: 'write' },
  { method: 'GET', path: '/api/alerts/settings', rl: 'write' },
  { method: 'PATCH', path: '/api/alerts/settings', rl: 'write' },
  { method: 'POST', path: '/api/alerts/test', rl: 'write' },
  { method: 'POST', path: '/api/alerts/check', rl: 'write' },
  { method: 'GET', path: '/api/system/update', rl: 'write' },
  { method: 'GET', path: '/api/security/encryption', rl: 'write' },
  { method: 'POST', path: '/api/security/encryption/migrate', rl: 'write' },
  { method: 'GET', path: '/api/settings/geoip', rl: 'write' },
  { method: 'PATCH', path: '/api/settings/geoip', rl: 'write' },
  { method: 'GET', path: '/api/agent-tasks', rl: 'write' },
  { method: 'POST', path: '/api/agent-tasks', rl: 'write' },
  { method: 'GET', path: '/api/backup/export', rl: 'write' },
  { method: 'POST', path: '/api/backup/export', rl: 'write' },
  { method: 'POST', path: '/api/backup/preview', rl: 'write' },
  { method: 'POST', path: '/api/backup/restore', rl: 'write' },
  { method: 'GET', path: '/api/backup/restore/:id', rl: 'write' },
  { method: 'POST', path: '/api/backup/restore/:id/cancel', rl: 'write' },
  { method: 'GET', path: '/api/stats', rl: 'write' },
  { method: 'GET', path: '/api/agent/install-command', rl: 'write' },
  { method: 'GET', path: '/api/agent/install-script', rl: 'write' },
  { method: 'GET', path: '/api/latency-agent/install-command', rl: 'write' },
  { method: 'GET', path: '/api/latency-agent/install-script', rl: 'write' },
  { method: 'POST', path: '/api/maintenance/cleanup', rl: 'write' },
  { method: 'POST', path: '/api/maintenance/public-rollups/backfill', rl: 'write' },
  { method: 'GET', path: '/api/themes/manage', rl: 'write' },
  { method: 'POST', path: '/api/themes/upload', rl: 'write' },
  { method: 'GET', path: '/api/debug-colo', rl: 'write' },
  { method: 'GET', path: '/api/debug/latency-health', rl: 'write' },
  { method: 'GET', path: '/api/debug/usage-summary', rl: 'write' },
  { method: 'GET', path: '/api/debug/usage-access-token', rl: 'write' },
  { method: 'POST', path: '/api/debug/usage-access-token', rl: 'write' },
  { method: 'DELETE', path: '/api/debug/usage-access-token', rl: 'write' },
  { method: 'GET', path: '/api/debug/logs', rl: 'write' },
  { method: 'GET', path: '/api/targets', rl: 'write' },
  { method: 'POST', path: '/api/targets', rl: 'write' },
  { method: 'PATCH', path: '/api/targets/bulk', rl: 'write' },
  { method: 'PATCH', path: '/api/targets/order', rl: 'write' },
  { method: 'POST', path: '/api/sync-targets', rl: 'write' },
  { method: 'POST', path: '/api/probe-now', rl: 'write' },
  { method: 'POST', path: '/api/archive', rl: 'write' },
  { method: 'POST', path: '/api/ping-targets', rl: 'write' },
  { method: 'GET', path: '/api/ping-targets', rl: 'write' },
  { method: 'PATCH', path: '/api/ping-config', rl: 'write' },
  { method: 'GET', path: '/api/retention-config', rl: 'write' },
  { method: 'PATCH', path: '/api/retention-config', rl: 'write' },
  { method: 'GET', path: '/api/latency-agents', rl: 'write' },
  { method: 'POST', path: '/api/latency-agents', rl: 'write' },
  { method: 'GET', path: '/api/probe-history/dead-letter', rl: 'write' },
  { method: 'POST', path: '/api/probe-history/dead-letter/replay', rl: 'write' },
  { method: 'POST', path: '/api/probe-history/dead-letter/drain', rl: 'write' },
  { method: 'POST', path: '/api/admin/migration/nezha/preview', rl: 'write' },
  { method: 'POST', path: '/api/admin/migration/nezha/import', rl: 'write' },
  { method: 'POST', path: '/api/admin/migration/komari/preview', rl: 'write' },
  { method: 'POST', path: '/api/admin/migration/komari/import', rl: 'write' },
  { method: 'POST', path: '/api/admin/migration/nodeget/preview', rl: 'write' },
  { method: 'POST', path: '/api/admin/migration/nodeget/import', rl: 'write' },
  { method: 'GET', path: '/api/admin/usage-storage', rl: 'write' },
];

async function dispatchStatic(env, url, request, ctx) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const m = request.method;


  if (path === '/api/status/ws' && m === 'GET') {
    if (String(request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('WebSocket upgrade required', { status: 426 });
    if (!env.STATUS_STREAM) return json({ ok: false, error: '缺少状态 Durable Object' }, 503, env);
    if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true, keyPrefix: 'status-stream' })) return deny();
    const origin = String(request.headers.get('origin') || '').trim().replace(/\/+$/, '');
    const allowedOrigin = resolveCorsOrigin(env).replace(/\/+$/, '');
    if (origin && allowedOrigin && origin !== allowedOrigin) return json({ ok: false, error: '来源不被允许' }, 403, env);
    const id = env.STATUS_STREAM.idFromName('public-status-stream');
    const forwarded = new Request('https://nie-sla.internal/status/ws', request);
    for (const [key, value] of Object.entries(internalRequestHeaders(env))) forwarded.headers.set(key, value);
    return env.STATUS_STREAM.get(id).fetch(forwarded);
  }


  if (path === '/api/agent/metrics/ws' && m === 'GET') {
    if (String(request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('WebSocket upgrade required', { status: 426 });
    if (!env.TELEMETRY_BUFFER) return json({ ok: false, error: '缺少遥测 Durable Object' }, 503, env);
    if (!await rateLimitByIp(request, env, 60, 60, { bestEffort: true })) return deny();
    const agentId = sanitizeAgentId(url.searchParams.get('agent_id') || '');
    const identity = await requireAgentForId(request, env, agentId);
    if (!identity) throw new ApiError(401, '未授权');
    const id = env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env));
    const stub = env.TELEMETRY_BUFFER.get(id);
    const forwarded = new Request('https://nie-sla.internal/agent-metrics/ws', request);
    forwarded.headers.set('x-nie-sla-agent-id', agentId);
    for (const [key, value] of Object.entries(internalRequestHeaders(env))) forwarded.headers.set(key, value);
    return stub.fetch(forwarded);
  }

  if (path === '/') {
    return json({ ok: true, name: env.PUBLIC_SITE_NAME || 'NIE-SLA', version: VERSION, time: new Date().toISOString() }, 200, env);
  }
  if (path === '/api/health') {
    const body = { ok: true, name: env.PUBLIC_SITE_NAME || 'NIE-SLA', version: VERSION, time: new Date().toISOString() };
    // Deployment diagnostics are only for an authenticated administrator; the
    // anonymous health probe stays generic and reveals no missing-secret state.
    if (url.searchParams.get('diagnostics') === '1') {
      await withAdmin(request, env);
      body.deployment_warnings = deploymentWarnings(env);
    }
    return json(body, 200, env);
  }


  if (path === '/api/colo-echo' && m === 'GET') { return json({ ok: true, colo: request.cf?.colo || null, city: request.cf?.city || null, country: request.cf?.country || null, ts: Date.now() }, 200, env); }
  if (path === '/api/status' && m === 'GET') { return getStatusCached(request, env, url, ctx); }
  if (path === '/api/checks' && m === 'GET') { if (!await allowPublicChecksRequest(request, env)) return deny(60); return getChecksCached(request, env, url, ctx); }
  if (path === '/api/appearance-script.js' && m === 'GET') {
    await ensureV6Schema(env);
    return new Response(`${await getPublicAppearanceScript(env)}\n`, { status: 200, headers: { 'cache-control': 'no-store', 'content-type': 'application/javascript; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } });
  }
  if (path === '/api/agent/metrics' && m === 'GET') { if (!await allowPublicMetricsRequest(request, env)) return deny(60); return getAgentMetricsCached(request, env, url, ctx); }
  if (path === '/api/agent/pings' && m === 'GET') {
    if (!await allowPublicPingsRequest(request, env)) return deny(60);
    const payload = await getAgentPings(env, url);
    if (payload?.notFound) return hiddenPublicTargetResponse(env);
    return json(payload, 200, env, { 'cache-control': 'public, max-age=20, s-maxage=20, stale-while-revalidate=60' });
  }
  if (path === '/api/latency' && m === 'GET') { if (!await allowPublicLatencyRequest(request, env)) return deny(60); await ensureV6Schema(env); return getPublicLatencyCached(env, url, ctx); }
  if ((path === '/api/v1' || path === '/api/v1/manifest') && m === 'GET') { return withDeveloperApiHeaders(json(getDeveloperApiManifest(request, env, VERSION), 200, env, { 'cache-control': 'public, max-age=300' }), request, env); }
  if (path === '/api/v1/status' && m === 'GET') { return withDeveloperApiHeaders(await getStatusCached(request, env, developerApiUrl(url, '/api/status'), ctx), request, env); }
  if (path === '/api/v1/checks' && m === 'GET') { if (!await allowPublicChecksRequest(request, env)) return withDeveloperApiHeaders(deny(60), request, env); return withDeveloperApiHeaders(await getChecksCached(request, env, developerApiUrl(url, '/api/checks'), ctx), request, env); }
  if (path === '/api/v1/metrics' && m === 'GET') { if (!await allowPublicMetricsRequest(request, env)) return withDeveloperApiHeaders(deny(60), request, env); return withDeveloperApiHeaders(await getAgentMetricsCached(request, env, developerApiUrl(url, '/api/agent/metrics'), ctx), request, env); }
  if (path === '/api/v1/pings' && m === 'GET') {
    if (!await allowPublicPingsRequest(request, env)) return withDeveloperApiHeaders(deny(60), request, env);
    const payload = await getAgentPings(env, developerApiUrl(url, '/api/agent/pings'));
    if (payload?.notFound) return withDeveloperApiHeaders(hiddenPublicTargetResponse(env), request, env);
    return withDeveloperApiHeaders(json(payload, 200, env, { 'cache-control': 'public, max-age=20, s-maxage=20, stale-while-revalidate=60' }), request, env);
  }
  if (path === '/api/v1/latency' && m === 'GET') { if (!await allowPublicLatencyRequest(request, env)) return withDeveloperApiHeaders(deny(60), request, env); await ensureV6Schema(env); return withDeveloperApiHeaders(await getPublicLatencyCached(env, developerApiUrl(url, '/api/latency'), ctx), request, env); }
  if (path === '/api/agent/pings/batch' && m === 'GET') {
    if (!await allowPublicPingsBatchRequest(request, env)) return deny();
    const payload = await getAgentPingsBatch(env, url, ctx);
    if (payload?.notFound) return hiddenPublicTargetResponse(env);
    return json(payload, 200, env, { 'cache-control': 'public, max-age=20, s-maxage=20, stale-while-revalidate=60' });
  }
  if (path === '/api/v1/pings/batch' && m === 'GET') {
    if (!await allowPublicPingsBatchRequest(request, env)) return withDeveloperApiHeaders(deny(), request, env);
    const payload = await getAgentPingsBatch(env, developerApiUrl(url, '/api/agent/pings/batch'), ctx);
    if (payload?.notFound) return withDeveloperApiHeaders(hiddenPublicTargetResponse(env), request, env);
    return withDeveloperApiHeaders(json(payload, 200, env, { 'cache-control': 'public, max-age=20, s-maxage=20, stale-while-revalidate=60' }), request, env);
  }
  if (path === '/api/themes' && m === 'GET') { return json(await getPublicTheme(env), 200, env, { 'cache-control': 'public, max-age=20, s-maxage=20, stale-while-revalidate=60' }); }
  if (path === '/api/nq/image-broker' && m === 'POST') {
    try {
      if (!['1', 'true'].includes(String(env.NQ_PUBLIC_BROKER_ENABLED || '').trim().toLowerCase())) {
        throw new ApiError(404, '未找到请求的资源');
      }
      const contentType = String(request.headers.get('content-type') || '').toLowerCase();
      if (!contentType.startsWith('application/json')) throw new ApiError(415, 'NQ 图片服务只接受 JSON');
      const sourceIp = String(request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 80);
      if (!await rateLimitByIp(request, env, 100, 3600, { keyPrefix: 'nq-broker:ip' })
        || !await rateLimitGlobal(request, env, 1000, 3600, { keyPrefix: 'nq-broker' })) {
        throw new ApiError(429, '请求过于频繁，请稍后重试。');
      }
      return json(await createNodeQualityBrokerImages(env, await safeJson(request, 128 * 1024)), 200, env, { 'cache-control': 'no-store' });
    } catch (error) {
      const status = error?.status || 500;
      const message = status === 500 ? '服务器内部错误' : String(error?.message || '请求失败');
      return json({ ok: false, error: message }, status, env, { 'cache-control': 'no-store' });
    }
  }
  const nqImageMatch = path.match(/^\/api\/(?:nq|nodequality)\/([^/]+)\/image\/([^/]+)$/);
  if (nqImageMatch && m === 'GET') {
    if (!await rateLimitByIp(request, env, 60, 60, { bestEffort: true })) return deny();
    await ensureV6Schema(env);
    const id = pathParam(nqImageMatch[1]);
    const tabId = pathParam(nqImageMatch[2]);
    const target = await env.DB.prepare(`SELECT id, name, type, enabled, nq_report, nq_updated_at FROM targets WHERE id = ?`).bind(id).first().catch(() => null);
    if (!target || target.type !== 'tcp' || Number(target.enabled || 0) !== 1) return new Response('Not found', { status: 404 });
    const imageSource = nodeQualityImageSource(target, tabId);
    if (!imageSource) return new Response('Not found', { status: 404 });
    const cacheUrl = new URL(request.url);
    cacheUrl.search = '';
    cacheUrl.searchParams.set('v', String(Number(target.nq_updated_at || 0)));
    const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
    let cachedImage = null;
    if (globalThis.caches?.default) {
      cachedImage = await caches.default.match(cacheKey).catch(() => null);
      if (cachedImage) {
        const hit = new Response(cachedImage.body, { status: cachedImage.status, headers: new Headers(cachedImage.headers) });
        hit.headers.set('x-nq-cache', 'hit');
        return hit;
      }
    }
    let upstream;
    try {
      upstream = await fetchPublicHttpsWithValidatedRedirects(imageSource, {
        headers: {
          accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
          referer: `${url.origin}/`,
          'user-agent': 'NIE-SLA NodeQuality image proxy',
        },
      });
    } catch (_) {
      return new Response('Image upstream unavailable', { status: 502 });
    }
    try {
      const finalUrl = assertPublicHttpUrl(upstream.url || imageSource);
      if (finalUrl.protocol !== 'https:') throw new Error('insecure image redirect');
    } catch (_) {
      await upstream.body?.cancel().catch(() => {});
      return new Response('Image upstream unavailable', { status: 502 });
    }
    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
    if (!upstream.ok || !contentType.startsWith('image/')) return new Response('Image upstream unavailable', { status: 502 });
    const maxImageBytes = 8 * 1024 * 1024;
    const declaredSize = Number(upstream.headers.get('content-length') || 0);
    if (declaredSize > maxImageBytes) {
      await upstream.body?.cancel().catch(() => {});
      return new Response('Image upstream is too large', { status: 413 });
    }
    const imageBytes = await readResponseBodyLimited(upstream.body, maxImageBytes).catch(() => null);
    if (!imageBytes) return new Response('Image upstream is too large', { status: 413 });
    const headers = new Headers({
      'cache-control': 'public, max-age=3600',
      'content-type': contentType,
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    headers.set('content-length', String(imageBytes.byteLength));
    const response = new Response(imageBytes, { status: 200, headers });
    let cacheError = null;
    if (globalThis.caches?.default) {
      try { await caches.default.put(cacheKey, response.clone()); }
      catch (error) { cacheError = String(error?.message || error); }
    }
    headers.set('x-nq-cache', cacheError ? `error:${cacheError.slice(0, 100)}` : 'miss');
    return response;
  }
  const nqMatch = path.match(/^\/api\/(?:nq|nodequality)\/([^/]+)$/);
  if (nqMatch && m === 'GET') {
    if (!await rateLimitByIp(request, env, 60, 60, { bestEffort: true })) return deny();
    await ensureV6Schema(env);
    const id = pathParam(nqMatch[1]);
    const target = await env.DB.prepare(`SELECT id, name, type, enabled, nq_report, nq_updated_at FROM targets WHERE id = ?`).bind(id).first().catch(() => null);
    if (!target || target.type !== 'tcp' || Number(target.enabled || 0) !== 1) return json({ ok: false, error: '未找到 NodeQuality 报告' }, 404, env);
    const report = publicNodeQualityReport(target, { maskIps: publicMaskIps(env) });
    if (!report) return json({ ok: false, error: '该探针尚未上传 NodeQuality 报告' }, 404, env);
    return json(report, 200, env, { 'cache-control': 'public, max-age=30' });
  }
  const revisionedThemeFileMatch = path.match(/^\/api\/themes\/file\/([^/]+)\/@([^/]+)\/(.+)$/);
  if (revisionedThemeFileMatch && m === 'GET') {
    if (!await rateLimitByIp(request, env, 2000, 60, { bestEffort: true, keyPrefix: 'theme-file' })) return deny();
    return getThemeFile(env, pathParam(revisionedThemeFileMatch[1]), pathParam(revisionedThemeFileMatch[3]), pathParam(revisionedThemeFileMatch[2]));
  }
  const themeFileMatch = path.match(/^\/api\/themes\/file\/([^/]+)\/(.+)$/);
  if (themeFileMatch && m === 'GET') {
    if (!await rateLimitByIp(request, env, 2000, 60, { bestEffort: true, keyPrefix: 'theme-file' })) return deny();
    return getThemeFile(env, pathParam(themeFileMatch[1]), pathParam(themeFileMatch[2]));
  }


  if (!isAgentApiPath(path) && path !== '/api/debug/usage-summary' && !RESTORE_JOB_POLL_PATH.test(path)) {
    // Never pick the durable D1 write branch from an unvalidated request
    // header: a forged Authorization: Bearer value used to force one
    // rate_limits INSERT per anonymous request.
    if (!await rateLimitByIp(request, env, 30, 60, { bestEffort: true })) return deny();
  }

  if (path === '/api/agent/install-script' && m === 'GET') {
    await ensureV6Schema(env);
    return getAgentInstallScript(env, request);
  }
  if (path === '/api/latency-agent/install-script' && m === 'GET') {
    await ensureV6Schema(env);
    return getLatencyAgentInstallScript(env, request);
  }


  if (path === '/api/agent/targets' && m === 'GET') {
    requireProbeAgent(request, env);
    if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny();
    return json(await getAgentTargets(env, url), 200, env, { 'cache-control': 'no-store' });
  }
  if (path === '/api/agent/results' && m === 'POST') {
    const identity = await requireAgentResultIdentity(request, env);
    if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny();
    const body = await safeJson(request);
    return json(await submitAgentResults(request, env, body, identity), 200, env, { 'cache-control': 'no-store' });
  }
  if (path === '/api/agent/metrics' && m === 'POST') return submitAgentMetrics(request, env);
  if (path === '/api/agent/update-policy' && m === 'GET') { const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny(); return json(await getAgentUpdatePolicy(env, request), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/ping-targets' && m === 'GET') { const agentId = url.searchParams.get('agent_id') || ''; if (agentId) await requireAgentForId(request, env, agentId); else await requireAnyAgent(request, env); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny(); return json(await getPingTargets(env, { protocols: url.searchParams.get('probe_protocols') || 'tcp' }), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/proxy-targets' && m === 'GET') { await ensureV6Schema(env); const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny(); return json({ ok: true, proxy_targets: await getAgentProxyTargets(env, agentId, { includeSecrets: true }), proxy_canary_host: String(env.PROXY_CANARY_HOST || 'example.com').trim() || 'example.com', proxy_canary_port: clamp(Number(env.PROXY_CANARY_PORT || 443), 1, 65535) }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/pings' && m === 'POST') return json(await submitAgentPings(request, env), 200, env, { 'cache-control': 'no-store' });
  if (path === '/api/agent/config' && m === 'GET') { await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true, keyPrefix: 'agent-config' })) return deny(); const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); return json(await getAgentRuntimeConfig(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/location' && m === 'POST') { await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true, keyPrefix: 'agent-location' })) return deny(); const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); return json(await submitAgentLocation(request, env, agentId), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/tasks' && m === 'GET') { await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true, keyPrefix: 'agent-tasks' })) return deny(); const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); const runnerInstanceId = url.searchParams.get('runner_instance_id') || request.headers.get('x-nie-sla-runner-instance') || request.headers.get('x-nstatus-runner-instance') || ''; return json(await claimAgentTask(env, agentId, url.searchParams.get('actions') || '', runnerInstanceId), 200, env, { 'cache-control': 'no-store' }); }
  const agentTaskCancelStatusMatch = path.match(/^\/api\/agent\/tasks\/([^/]+)\/cancel-status$/);
  if (agentTaskCancelStatusMatch && m === 'GET') { await ensureV6Schema(env); const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny(); return json(await agentTaskCancelStatus(env, agentId, pathParam(agentTaskCancelStatusMatch[1])), 200, env, { 'cache-control': 'no-store' }); }
  const agentTaskResultMatch = path.match(/^\/api\/agent\/tasks\/([^/]+)$/);
  if (agentTaskResultMatch && m === 'POST') { await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 60, 60, { bestEffort: true, keyPrefix: 'agent-task-result' })) return deny(); const agentId = url.searchParams.get('agent_id') || ''; await requireAgentForId(request, env, agentId); const taskBody = await completeAgentTask(request, env, pathParam(agentTaskResultMatch[1]), agentId); await maybeLogDebugOperation(request, env, url, path, m, 200, ctx, taskBody?.task?.status === 'failed'); return json(taskBody, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/latency-agent/targets' && m === 'GET') { await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true, keyPrefix: 'latency-targets' })) return deny(); const nodeId = url.searchParams.get('node_id') || ''; await requireLatencyAgentForId(request, env, nodeId); return json(await getLatencyAgentTargets(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/latency-agent/results' && m === 'POST') { await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true, keyPrefix: 'latency-results' })) return deny(); const identity = await requireAnyLatencyAgent(request, env); const body = await safeJson(request); const nodeId = sanitizeAgentId(body.node_id); if (identity?.type !== 'scoped' || sanitizeAgentId(identity.node_id) !== nodeId) await requireLatencyAgentForId(request, env, body.node_id); return json(await submitLatencyAgentResults(request, env, body), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/latency-agent/update-policy' && m === 'GET') { await ensureV6Schema(env); const nodeId = url.searchParams.get('node_id') || ''; await requireLatencyAgentForId(request, env, nodeId); if (!await rateLimitByIp(request, env, 120, 60, { bestEffort: true })) return deny(); return json(await getLatencyAgentUpdatePolicy(env), 200, env, { 'cache-control': 'no-store' }); }


  if (path === '/api/totp/setup' && m === 'POST') { await withAdmin(request, env); return setupTOTP(env); }
  if (path === '/api/totp/verify' && m === 'POST') { const adminSession = await withAdmin(request, env); if (!await rateLimitD1(env, `totp-verify:${debugClientIp(request)}`, 10, 300)) return deny(300); return verifyTOTP(request, env, { subject: adminSession?.subject }); }
  if (path === '/api/totp/disable' && m === 'POST') { await withAdmin(request, env); if (!await rateLimitD1(env, `totp-disable:${debugClientIp(request)}`, 10, 300)) return deny(300); return disableTOTP(request, env); }


  if (path === '/api/auth/config' && m === 'GET') return json(await adminAuthConfig(env), 200, env, { 'cache-control': 'no-store' });
  if (path === '/api/auth/login' && m === 'POST') {
    if (!await rateLimitByIp(request, env, 5, 60, { durable: true, keyPrefix: 'login-ip-short' })) return deny(60);
    if (!await rateLimitByIp(request, env, 8, 300, { durable: true, keyPrefix: 'login-ip-window' })) return deny(300);
    return json(await passwordLogin(request, env), 200, env, { 'cache-control': 'no-store' });
  }
  if (path === '/api/auth/account' && m === 'GET') { await withAdmin(request, env); return json(await getAdminAccount(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/auth/account' && m === 'PATCH') { await withAdmin(request, env); if (!await rateLimitD1(env, 'admin-account-update', 6, 600)) return deny(); return json(await updateAdminAccount(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/auth/github/start' && (m === 'GET' || m === 'POST')) return startGitHubOAuth(request, env);
  if (path === '/api/auth/github/callback' && m === 'GET') return finishGitHubOAuth(request, env);
  if (path === '/api/auth/github/complete' && m === 'POST') return json(await completeGitHubOAuth(request, env), 200, env, { 'cache-control': 'no-store' });
  if (path === '/api/login' && m === 'GET') { return json({ ok: true, ...(await loginGate(request, env)) }, 200, env); }


  if (path === '/api/settings' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await getPublicSettings(env, { includeAdmin: true }), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/settings' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); const result = await updatePublicSettings(request, env); clearStatusCaches(url, env, ctx).catch(() => {}); return json(result, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/probe-history/dead-letter' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await listProbeHistoryDeadLetters(env, url), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/probe-history/dead-letter/replay' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await replayProbeHistoryDeadLetter(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/probe-history/dead-letter/drain' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await drainProbeHistoryDeadLetters(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/system/update' && m === 'GET') { await withAdmin(request, env); return json(await getAppUpdateInfo(env, { force: url.searchParams.get('refresh') === '1' }), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/security/encryption' && m === 'GET') { await withAdmin(request, env); return json(encryptionKeyStatus(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/security/encryption/migrate' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 3, 60, { bestEffort: true, keyPrefix: 'encryption-migrate' })) return deny(); return json(await migrateEncryptionMaterials(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/settings/geoip' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json({ ok: true, ...(await getGeoIpSettings(env, { includeAdmin: true })) }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/settings/geoip' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); return json(await updateGeoIpSettings(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent-tasks' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await listAgentTasks(env, url), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent-tasks' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await createAgentTask(request, env), 201, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/backup/export' && (m === 'GET' || m === 'POST')) { await withAdmin(request, env); await ensureV6Schema(env); return json(await exportBackup(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/backup/preview' && m === 'POST') {
    await withAdmin(request, env);
    await ensureV6Schema(env);
    if (!await rateLimitD1(env, `backup-preview:${debugClientIp(request)}`, 10, 60)) return deny();
    return json(await previewBackup(request), 200, env, { 'cache-control': 'no-store' });
  }
  if (path === '/api/backup/restore' && m === 'POST') {
    await withAdmin(request, env);
    await ensureV6Schema(env);
    if (!await rateLimitD1(env, `backup-restore:${debugClientIp(request)}`, 3, 300)) return deny();
    return json(await restoreBackup(request, env), 202, env, { 'cache-control': 'no-store' });
  }
  const restoreJobMatch = path.match(/^\/api\/backup\/restore\/([^/]+)$/);
  if (restoreJobMatch && m === 'GET') {
    await withAdmin(request, env);
    await ensureV6Schema(env);
    if (!await rateLimitD1(env, `backup-restore-status:${debugClientIp(request)}`, 600, 60)) return deny();
    return json(await getRestoreJobStatus(env, pathParam(restoreJobMatch[1])), 200, env, { 'cache-control': 'no-store' });
  }
  const restoreJobCancelMatch = path.match(/^\/api\/backup\/restore\/([^/]+)\/cancel$/);
  if (restoreJobCancelMatch && m === 'POST') {
    await withAdmin(request, env);
    await ensureV6Schema(env);
    if (!await rateLimitD1(env, `backup-restore-cancel:${debugClientIp(request)}`, 20, 60)) return deny();
    return json(await cancelRestoreJob(env, pathParam(restoreJobCancelMatch[1])), 200, env, { 'cache-control': 'no-store' });
  }


  if (path === '/api/alerts/settings' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json({ ok: true, ...(await getAlertSettings(env)) }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/alerts/settings' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); return json(await updateAlertSettings(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/alerts/test' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 10, 60, { bestEffort: true, keyPrefix: 'alerts-test' })) return deny(); return json(await sendTestAlert(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/alerts/check' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitByIp(request, env, 6, 60, { bestEffort: true, keyPrefix: 'alerts-check' })) return deny(); return json(await runAlertChecks(env, { force: true }), 200, env, { 'cache-control': 'no-store' }); }


  if (path === '/api/stats' && m === 'GET') { await withAdmin(request, env); return json(await getStats(env), 200, env); }
  if (path === '/api/agent/install-command' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await getAgentInstallCommand(env, url, request), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/latency-agent/install-command' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await getLatencyAgentInstallCommand(env, url, request), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/maintenance/cleanup' && m === 'POST') { await withAdmin(request, env); const body = await safeJson(request).catch(() => ({})); return json({ ok: true, d1: await cleanupVolatileHistory(env, body), r2: await cleanupAgentMetricsR2(env, body) }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/maintenance/public-rollups/backfill' && m === 'POST') {
    await withAdmin(request, env);
    await ensureV6Schema(env);
    if (!await rateLimitD1(env, `rollup-backfill:${debugClientIp(request)}`, 6, 300)) return deny();
    const body = await safeJson(request).catch(() => ({}));
    return json(await backfillPublicHistoryRollups(env, body), 200, env, { 'cache-control': 'no-store' });
  }
  if (path === '/api/themes/manage' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await listManagedThemes(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/themes/upload' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await uploadTheme(request, env), 201, env, { 'cache-control': 'no-store' }); }
  const themeConfigMatch = path.match(/^\/api\/themes\/([^/]+)\/config$/);
  if (themeConfigMatch && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await getThemeConfig(pathParam(themeConfigMatch[1]), env), 200, env, { 'cache-control': 'no-store' }); }
  if (themeConfigMatch && (m === 'PUT' || m === 'PATCH')) { await withAdmin(request, env); await ensureV6Schema(env); return json(await updateThemeConfig(pathParam(themeConfigMatch[1]), request, env), 200, env, { 'cache-control': 'no-store' }); }


  if (path === '/api/debug-colo' && m === 'GET') { await withAdmin(request, env); return debugColo(env, url); }
  if (path === '/api/debug/latency-health' && m === 'GET') { await withAdmin(request, env); return json(await getLatencyHealth(env, url), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/debug/usage-access-token' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await getUsageSummaryAccessStatus(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/debug/usage-access-token' && m === 'POST') { if (!await rateLimitByIp(request, env, 3, 300, { bestEffort: true, keyPrefix: 'usage-summary-access-token' })) return deny(300); await withAdmin(request, env); await ensureV6Schema(env); return json(await createUsageSummaryAccess(env), 201, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/debug/usage-access-token' && m === 'DELETE') { if (!await rateLimitByIp(request, env, 3, 300, { bestEffort: true, keyPrefix: 'usage-summary-access-token' })) return deny(300); await withAdmin(request, env); await ensureV6Schema(env); return json(await revokeUsageSummaryAccess(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/debug/usage-summary' && m === 'GET') { if (!await rateLimitByIp(request, env, 6, 300, { bestEffort: true, keyPrefix: 'debug-usage-summary' })) return deny(300); await withUsageSummaryAccess(request, env); await ensureV6Schema(env); return json(await getDebugLogSummary(env, url), 200, env, { 'cache-control': 'private, max-age=30, stale-while-revalidate=30', 'x-nie-sla-debug-cost': 'one-bounded-d1-aggregate' }); }
  if (path === '/api/debug/logs' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await listDebugLogs(env, url), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/targets' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await listTargets(env), 200, env); }
  if (path === '/api/sync-targets' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await syncEnvTargets(env, { force: true }), 200, env); }
  if (path === '/api/targets' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); const result = await createTarget(request, env); await clearStatusCaches(url, env, ctx); return json({ ok: true, id: result.id }, 201, env); }
  if (path === '/api/admin/migration/nezha/preview' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, `migration-preview:${debugClientIp(request)}`, 10, 60)) return deny(); return json(await previewNezhaMigration(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/admin/migration/nezha/import' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, `migration-import:${debugClientIp(request)}`, 5, 300)) return deny(); return json(await importNezhaMigration(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/admin/migration/komari/preview' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, `migration-preview:${debugClientIp(request)}`, 10, 60)) return deny(); return json(await previewKomariMigration(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/admin/migration/komari/import' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, `migration-import:${debugClientIp(request)}`, 5, 300)) return deny(); return json(await importKomariMigration(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/admin/migration/nodeget/preview' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, `migration-preview:${debugClientIp(request)}`, 10, 60)) return deny(); return json(await previewNodeGetMigration(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/admin/migration/nodeget/import' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, `migration-import:${debugClientIp(request)}`, 5, 300)) return deny(); return json(await importNodeGetMigration(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/targets/bulk' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); const result = await bulkUpdateTargets(request, env); if (result.ok) await clearStatusCaches(url, env, ctx); return json(result, result.ok ? 200 : 400, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/targets/order' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); const result = await reorderTargets(request, env); if (result.ok) await clearStatusCaches(url, env, ctx); return json(result, result.ok ? 200 : 400, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/usage-actual' && m === 'GET') { await withAdmin(request, env); const hours = clamp(Number(url.searchParams.get('hours') || 24), 1, 168); const quotaDay = url.searchParams.get('day') === '1'; return json(await fetchActualUsage(env, hours, { quotaDay }), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/usage-actual/config' && m === 'GET') { await withAdmin(request, env); return json(await getUsageActualConfig(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/usage-actual/config' && m === 'POST') { await withAdmin(request, env); if (!await rateLimitD1(env, 'usage-actual-config', 10, 600)) return deny(); const body = await safeJson(request); return json(await saveUsageActualConfig(env, { apiToken: body?.api_token, accountTag: body?.account_tag }), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/report-interval' && m === 'GET') { await withAdmin(request, env); return json({ ok: true, interval_sec: await getAgentReportInterval(env) }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/agent/report-interval' && m === 'POST') { await withAdmin(request, env); const body = await safeJson(request); try { const value = await setAgentReportInterval(env, body?.interval_sec); return json({ ok: true, interval_sec: value }, 200, env, { 'cache-control': 'no-store' }); } catch (err) { return json({ ok: false, error: err.message }, 400, env); } }
  if (path === '/api/turnstile/config' && m === 'GET') { return json(await getTurnstileConfig(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/turnstile/config' && m === 'POST') { await withAdmin(request, env); const body = await safeJson(request); return json(await saveTurnstileConfig(env, body), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/turnstile/verify' && m === 'POST') {
    if (!await rateLimitD1(env, `turnstile-verify:${debugClientIp(request)}`, 10, 300)) return deny(300);
    const body = await safeJson(request);
    const config = await getTurnstileConfig(env);
    if (!config.enabled || !body?.token) return json({ ok: false, error: 'Turnstile 未启用或缺少 token' }, 400, env);
    const result = await verifyTurnstileToken(env, body.token, { secret: await getTurnstileSecret(env), remoteIp: debugClientIp(request) });
    if (!result.ok) return json({ ok: false, error: result.reason === 'unavailable' ? '人机验证服务暂时不可用' : '人机验证失败' }, result.reason === 'unavailable' ? 503 : 403, env);
    return json({ ok: true }, 200, env, { 'cache-control': 'no-store' });
  }
  if (path === '/api/finance-summary' && m === 'GET') { await withAdmin(request, env); return json(await getFinanceSummary(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/traffic-corrections' && m === 'GET') { await withAdmin(request, env); return json({ ok: true, corrections: await listTrafficCorrections(env) }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/traffic-corrections' && m === 'POST') { await withAdmin(request, env); const body = await safeJson(request); return json(await saveTrafficCorrection(env, body?.agent_id, body?.rx_gb ?? 0, body?.tx_gb ?? 0), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/fleet-versions' && m === 'GET') { await withAdmin(request, env); return json(await getFleetVersions(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/usage-estimate' && m === 'GET') { await withAdmin(request, env); const hours = clamp(Number(url.searchParams.get('hours') || 24), 1, 168); return json(await estimateUsageFromEnv(env, hours), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/admin/usage-storage' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); if (!await rateLimitD1(env, 'usage-storage', 6, 300)) return deny(300); return json(await getStorageUsage(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/probe-now' && m === 'POST') {
    await withAdmin(request, env);
    if (!await rateLimitD1(env, 'probe-now', 5, 60)) return deny();
    const result = await probeNow(env, (await safeJson(request))?.id || null);
    // A manual probe writes fresh check history and R2 state, so cached public
    // status and the R2 snapshot must be invalidated before the admin page
    // reloads its target rows (otherwise the UI keeps showing the old state).
    if (result?.count) await clearStatusCaches(url, env, ctx);
    return json(result, 200, env);
  }
  if (path === '/api/archive' && m === 'POST') {
    await withAdmin(request, env);
    const body = await safeJson(request).catch(() => ({}));
    const day = body?.day ? String(body.day) : archiveYesterdayLocal(env);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ ok: false, error: 'day 必须是 YYYY-MM-DD' }, 400, env);
    return json(await archiveDay(env, day), 200, env);
  }
  if (path === '/api/ping-targets' && m === 'POST') { await withAdmin(request, env); return json(await createPingTarget(request, env), 201, env); }
  if (path === '/api/ping-targets' && m === 'GET') { await withAdmin(request, env); return json(await getPingTargets(env, { enabledOnly: false }), 200, env); }
  if (path === '/api/ping-config' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); return json(await updatePingConfig(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/retention-config' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json({ ok: true, retention_hours: await getRetentionHours(env), min_hours: RETENTION_MIN_HOURS, max_hours: RETENTION_MAX_HOURS }, 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/retention-config' && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); return json(await updateRetentionConfig(request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/latency-agents' && m === 'GET') { await withAdmin(request, env); await ensureV6Schema(env); return json(await listLatencyAgents(env), 200, env, { 'cache-control': 'no-store' }); }
  if (path === '/api/latency-agents' && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await createLatencyAgent(request, env), 201, env, { 'cache-control': 'no-store' }); }


  const targetMatch = path.match(/^\/api\/targets\/([^/]+)$/);
  if (targetMatch && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); const result = await updateTarget(pathParam(targetMatch[1]), request, env); await clearStatusCaches(url, env, ctx); return json(result, 200, env); }
  if (targetMatch && m === 'DELETE') { await withAdmin(request, env); await ensureV6Schema(env); const result = await deleteTarget(pathParam(targetMatch[1]), env); await clearStatusCaches(url, env, ctx); return json(result, 200, env); }

  const pingMatch = path.match(/^\/api\/ping-targets\/([^/]+)$/);
  if (pingMatch && m === 'PATCH') { await withAdmin(request, env); return json(await updatePingTarget(pathParam(pingMatch[1]), request, env), 200, env); }
  if (pingMatch && m === 'DELETE') { await withAdmin(request, env); return json(await deletePingTarget(pathParam(pingMatch[1]), env), 200, env); }

  const latencyAgentMatch = path.match(/^\/api\/latency-agents\/([^/]+)$/);
  if (latencyAgentMatch && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); return json(await updateLatencyAgent(pathParam(latencyAgentMatch[1]), request, env), 200, env); }
  if (latencyAgentMatch && m === 'DELETE') { await withAdmin(request, env); await ensureV6Schema(env); return json(await deleteLatencyAgent(pathParam(latencyAgentMatch[1]), env), 200, env); }

  const adminTaskMatch = path.match(/^\/api\/agent-tasks\/([^/]+)$/);
  const adminTaskCancelMatch = path.match(/^\/api\/agent-tasks\/([^/]+)\/cancel$/);
  if (adminTaskCancelMatch && m === 'POST') { await withAdmin(request, env); await ensureV6Schema(env); return json(await cancelAgentTask(env, pathParam(adminTaskCancelMatch[1])), 200, env, { 'cache-control': 'no-store' }); }
  if (adminTaskMatch && m === 'DELETE') { await withAdmin(request, env); await ensureV6Schema(env); return json(await cancelAgentTask(env, pathParam(adminTaskMatch[1])), 200, env, { 'cache-control': 'no-store' }); }

  const themeMatch = path.match(/^\/api\/themes\/([^/]+)$/);
  if (themeMatch && m === 'PATCH') { await withAdmin(request, env); await ensureV6Schema(env); return json(await updateTheme(pathParam(themeMatch[1]), request, env), 200, env, { 'cache-control': 'no-store' }); }
  if (themeMatch && m === 'DELETE') { await withAdmin(request, env); await ensureV6Schema(env); return json(await deleteTheme(pathParam(themeMatch[1]), env), 200, env, { 'cache-control': 'no-store' }); }

  return null;
}

async function readResponseBodyLimited(body, maxBytes) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('response body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function getPublicLatencyCached(env, url, ctx = null) {
  const cache = globalThis.caches?.default;
  const cacheUrl = new URL(`${url.origin}/api/latency`);
  cacheUrl.searchParams.set('target_id', String(url.searchParams.get('target_id') || ''));
  cacheUrl.searchParams.set('hours', String(clamp(Number(url.searchParams.get('hours') || 24), 1, 168)));
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }
  const key = cacheKey.url;
  let pending = latencyInFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const response = json(await getPublicLatency(env, cacheUrl), 200, env, { 'cache-control': 'public, max-age=30', 'x-nie-sla-cache': 'miss', 'x-nstatus-cache': 'miss' });
      if (cache && response.ok) {
        const task = cache.put(cacheKey, response.clone()).catch(error => console.error('latency cache put failed:', String(error?.message || error)));
        if (ctx?.waitUntil) ctx.waitUntil(task); else await task;
      }
      return response;
    })();
    latencyInFlight.set(key, pending);
  }
  try {
    return (await pending).clone();
  } finally {
    if (latencyInFlight.get(key) === pending) latencyInFlight.delete(key);
  }
}

async function allowPublicLatencyRequest(request, env) {
  const options = env?.DB
    ? { durable: true, keyPrefix: 'latency-public' }
    : { bestEffort: true, keyPrefix: 'latency-public' };
  return await rateLimitByIp(request, env, 60, 60, options)
    && await rateLimitGlobal(request, env, 600, 60, options);
}

async function allowPublicHistoryRequest(request, env, prefix, ipLimit, globalLimit) {
  const options = env?.DB
    ? { durable: true, keyPrefix: prefix }
    : { bestEffort: true, keyPrefix: prefix };
  return await rateLimitByIp(request, env, ipLimit, 60, options)
    && await rateLimitGlobal(request, env, globalLimit, 60, options);
}

// Public history reads can trigger DO/R2 scans. Their durable per-IP and
// global buckets run before cache validation or any history layer is touched.
async function allowPublicChecksRequest(request, env) {
  return await allowPublicHistoryRequest(request, env, 'checks-public', 30, 300);
}
async function allowPublicMetricsRequest(request, env) {
  return await allowPublicHistoryRequest(request, env, 'metrics-public', 120, 1200);
}
async function allowPublicPingsRequest(request, env) {
  return await allowPublicHistoryRequest(request, env, 'pings-public', 60, 600);
}

// The batch ping endpoint fans out to up to 50 agents of D1/R2 history in one
// anonymous request, so its limits are durable (per-IP and global) whenever D1
// is available instead of the per-isolate in-memory fallback.
async function allowPublicPingsBatchRequest(request, env) {
  const options = env?.DB
    ? { durable: true, keyPrefix: 'pings-batch' }
    : { bestEffort: true, keyPrefix: 'pings-batch' };
  return await rateLimitByIp(request, env, 30, 60, options)
    && await rateLimitGlobal(request, env, 300, 60, options);
}




function debugActorFor(url, request, env) {
  const session = cachedAdminSession(request, env);
  if (session?.subject) return String(session.subject).slice(0, 120);
  if (url.pathname.startsWith('/api/agent/')) {
    return String(url.searchParams.get('agent_id') || '').trim().slice(0, 120) || 'agent';
  }
  if (url.pathname.startsWith('/api/latency-agent/')) {
    return String(url.searchParams.get('node_id') || '').trim().slice(0, 120) || 'latency-agent';
  }
  if (url.pathname.startsWith('/api/auth/')) return 'auth';
  if (url.pathname.endsWith('/install-script')) return 'install';
  return 'system';
}

async function maybeLogDebugOperation(request, env, url, path, method, status, ctx, failed = false) {
  if (!shouldLogDebugOperation(path, method, failed, status)) return;
  if (!allowDebugLogWrite(request, path, env)) return;
  const entry = {
    ip: debugClientIp(request),
    method,
    path,
    actor: debugActorFor(url, request, env),
    summary: failed ? `${debugSummary(path, method)}失败` : debugSummary(path, method),
    status,
  };
  const task = recordDebugLog(env, entry);
  if (ctx?.waitUntil) { ctx.waitUntil(task); return; }
  await task;
}

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (shouldEnsureSchemaForRequest(path, request.method, env)) await ensureV6Schema(env);
  if (request.method === 'OPTIONS') return path === '/api/v1' || path.startsWith('/api/v1/') ? developerApiPreflight(request, env) : corsPreflight(env);


  if (!await rateLimitGlobal(request, env, 2000, 60, { bestEffort: true })) return deny();

  try {
    const response = await dispatchStatic(env, url, request, ctx);
    if (response) {
      await maybeLogDebugOperation(request, env, url, path, request.method, response.status, ctx);
      return response;
    }
    await maybeLogDebugOperation(request, env, url, path, request.method, 404, ctx);
    return json({ ok: false, error: '未找到请求的资源' }, 404, env);
  } catch (error) {
    await maybeLogDebugOperation(request, env, url, path, request.method, error?.status || 500, ctx, true);
    throw error;
  }
}

function archiveYesterdayLocal(env) {
  const d = new Date((Math.floor(Date.now() / 1000) + timezoneOffsetMin(env) * 60 - 86400) * 1000);
  return d.toISOString().slice(0, 10);
}

async function clearStatusCaches(url, env, ctx = null) {
  // Drop the R2 status snapshot as well: an edge-cache miss would otherwise
  // still serve the previous target order/state for up to the snapshot's
  // freshness window (~150s). Rebuild it in the background right away so the
  // next request finds a fresh snapshot instead of paying the full rebuild
  // cost (and timing out the admin dashboard under concurrency).
  const snapshotKey = String(env?.STATUS_SNAPSHOT_KEY || 'status/status.json').replace(/^\/+/, '');
  try { await bumpStatusSnapshotGeneration(env); } catch (_) {}
  try { await env?.ARCHIVE?.delete?.(snapshotKey); } catch (_) {}
  if (ctx?.waitUntil) {
    try { ctx.waitUntil(writeStatusSnapshot(env, { force: true }).catch(() => {})); } catch (_) {}
  }
  if (!globalThis.caches?.default) return;
  // statusCacheKey() accepts any clamped day count and distinguishes lite and
  // anonymous fresh/cache=0 variants. Clearing only four day values left a
  // deleted or disabled target readable from the remaining cache keys.
  const variants = [];
  for (let days = 1; days <= 90; days += 1) {
    for (const lite of [false, true]) {
      for (const fresh of [false, true]) {
        const cacheUrl = new URL(`${url.origin}/api/status`);
        cacheUrl.searchParams.set('days', String(days));
        cacheUrl.searchParams.set('privacy', publicCachePrivacyVersion(env));
        if (lite) cacheUrl.searchParams.set('lite', '1');
        if (fresh) cacheUrl.searchParams.set('fresh', '1');
        variants.push(caches.default.delete(new Request(cacheUrl.toString(), { method: 'GET' })));
      }
    }
  }
  await Promise.all(variants);
}


async function debugColo(env, url) {
  const region = url.searchParams.get('region') || 'auto';
  const targetId = url.searchParams.get('target_id') || '';
  const version = sanitizeId(env.REGION_PROXY_VERSION || 'v9');
  if (region !== 'auto' && env.REGION_PROXY && ALLOWED_REGIONS.has(region)) {
    const targetKey = sanitizeId(targetId || 'debug');
    const objectName = `probe-region-${region}-${version}-${targetKey}`;
    const id = env.REGION_PROXY.idFromName(objectName);
    const stub = env.REGION_PROXY.get(id, { locationHint: region });
    const res = await stub.fetch('https://nie-sla.internal/debug-colo', { method: 'POST', headers: internalRequestHeaders(env), body: JSON.stringify({ region, version, objectName }) });
    const body = await res.json();
    return json({ ok: true, region, version, objectName, via: 'durable_object', ...body }, 200, env);
  }
  const cf = await enrichCfContext({}, env);
  return json({ ok: true, region, version, via: 'worker', colo: cf.colo, echo_colo: cf.echo_colo, trace_colo: cf.trace_colo, request_colo: cf.request_colo }, 200, env);
}
