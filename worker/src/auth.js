import { findAgentCredential, findEnabledAgentCredential, findEnabledLatencyCredential, findLatencyCredential, hasAgentCredentialRecord, legacyScopedToken, verifyAgentCredential, verifyEnabledAgentCredential } from './agent-credentials.js';
import { findEnabledAgentTarget, sanitizeAgentId } from './utils.js';

export function requireAgent(request, env) {
  const configured = env.AGENT_TOKEN;
  const token = bearerToken(request);
  if (!configured || !token || !constantTimeEqual(token, configured)) throw new ApiError(401, '未授权');
}

export function requireProbeAgent(request, env) {
  const configured = String(env.PROBE_AGENT_TOKEN || env.AGENT_TOKEN || '').trim();
  const token = bearerToken(request);
  if (!configured) throw new ApiError(503, '外部探测接口尚未配置专用 Token');
  if (!token || !constantTimeEqual(token, configured)) throw new ApiError(401, '未授权');
  return { type: 'probe', agent_id: sanitizeAgentId(env.PROBE_AGENT_ID || env.DEFAULT_AGENT_ID || 'external-agent') };
}

// Result submission accepts either a deployment-level probe token bound to the
// configured PROBE_AGENT_ID (DEFAULT_AGENT_ID / external-agent fallback) or a
// per-Agent scoped credential. The identity always comes from the credential,
// never solely from the request body's agent_id.
export async function requireAgentResultIdentity(request, env) {
  const configured = String(env.PROBE_AGENT_TOKEN || env.AGENT_TOKEN || '').trim();
  const token = bearerToken(request);
  if (!token) throw new ApiError(401, '未授权');
  if (configured && constantTimeEqual(token, configured)) {
    return { type: 'probe', agent_id: sanitizeAgentId(env.PROBE_AGENT_ID || env.DEFAULT_AGENT_ID || 'external-agent') };
  }
  if (!env?.DB) throw new ApiError(401, '未授权');
  const credential = await findEnabledAgentCredential(env, token);
  if (credential) return { type: 'scoped', agent_id: sanitizeAgentId(credential.agent_id) };
  try { return await requireAnyAgent(request, env); } catch (_) { throw new ApiError(401, '未授权'); }
}

export async function requireAgentForId(request, env, agentId) {
  const configured = String(env.AGENT_TOKEN || '').trim();
  const id = String(agentId || '').trim();
  if (!id || !env.DB) throw new ApiError(401, '未授权');
  const token = bearerToken(request);
  if (!token) {
    const target = await findEnabledAgentTarget(env, id);
    if (!target) throw new ApiError(401, 'Agent 目标不存在或已禁用');
    throw new ApiError(401, '未授权');
  }
  if (configured && constantTimeEqual(token, configured)) {
    const target = await findEnabledAgentTarget(env, id);
    if (!target) throw new ApiError(401, 'Agent 目标不存在或已禁用');
    return { type: 'global' };
  }
  if (await verifyEnabledAgentCredential(env, 'agent', id, token)) return { type: 'scoped', agent_id: id };
  const target = await findEnabledAgentTarget(env, id);
  if (!target) throw new ApiError(401, 'Agent 目标不存在或已禁用');
  if (await verifyAgentCredential(env, 'agent', id, token)) return { type: 'scoped', agent_id: id };
  if (await hasAgentCredentialRecord(env, 'agent', id)) throw new ApiError(401, '未授权');
  const scoped = await agentScopedToken(env, id);
  if (scoped && constantTimeEqual(token, scoped)) return { type: 'scoped', agent_id: id };
  throw new ApiError(401, '未授权');
}

export async function requireAnyAgent(request, env) {
  const configured = String(env.AGENT_TOKEN || '').trim();
  const token = bearerToken(request);
  if (!token) throw new ApiError(401, '未授权');
  if (configured && constantTimeEqual(token, configured)) return { type: 'global' };
  if (!env.DB) throw new ApiError(401, '未授权');
  const credential = await findEnabledAgentCredential(env, token);
  if (credential) {
    if (credential.target_enabled) return { type: 'scoped', agent_id: credential.agent_id };
    const target = await findEnabledAgentTarget(env, credential.agent_id);
    if (target) return { type: 'scoped', agent_id: credential.agent_id };
  }
  if (!credential) {
    const legacyCredential = await findAgentCredential(env, token);
    if (legacyCredential) {
      const target = await findEnabledAgentTarget(env, legacyCredential.agent_id);
      if (target) return { type: 'scoped', agent_id: legacyCredential.agent_id };
    }
  }
  // Legacy scoped-token fallback. Deriving one HMAC per target on every
  // unauthenticated call was a cheap D1-read+CPU amplifier, so the derived
  // tokens are cached briefly and matched against the (still constant-time)
  // comparison loop.
  const entries = await scopedTokenEntries(env);
  for (const entry of entries) {
    if (!constantTimeEqual(token, entry.token)) continue;
    if (await hasAgentCredentialRecord(env, 'agent', entry.agent_id)) continue;
    return { type: 'scoped', agent_id: entry.agent_id };
  }
  throw new ApiError(401, '未授权');
}

const scopedTokenCaches = new WeakMap();

async function scopedTokenEntries(env) {
  const key = env?.DB;
  const cacheable = key && (typeof key === 'object' || typeof key === 'function');
  const now = Date.now();
  const cached = cacheable ? scopedTokenCaches.get(key) : null;
  if (cached && cached.expires_at > now) return cached.entries;
  const rows = await env.DB.prepare(`SELECT id FROM targets WHERE enabled = 1`).all().catch(() => ({ results: [] }));
  const entries = [];
  for (const row of (rows.results || []).slice(0, 500)) {
    const token = await agentScopedToken(env, row.id);
    if (token) entries.push({ agent_id: String(row.id || ''), token });
  }
  if (cacheable) scopedTokenCaches.set(key, { expires_at: now + 30_000, entries });
  return entries;
}

export async function requireAgentIdentity(request, env, agentId) {
  const configured = String(env.AGENT_TOKEN || '').trim();
  const id = sanitizeAgentId(String(agentId || '').trim());
  if (!String(agentId || '').trim() || !id) throw new ApiError(401, '缺少有效的 Agent ID');
  const token = bearerToken(request);
  if (!token) throw new ApiError(401, '未授权');
  if (configured && constantTimeEqual(token, configured)) return { type: 'global', agent_id: id };
  if (await verifyAgentCredential(env, 'agent', id, token)) return { type: 'scoped', agent_id: id };
  if (await hasAgentCredentialRecord(env, 'agent', id)) throw new ApiError(401, '未授权');
  const scoped = await agentScopedToken(env, id);
  if (scoped && constantTimeEqual(token, scoped)) return { type: 'scoped', agent_id: id };
  throw new ApiError(401, '未授权');
}

export async function agentScopedToken(env, agentId) {
  const id = String(agentId || '').trim();
  if (!id) return '';
  return legacyScopedToken(env, 'agent', id);
}

export async function requireLatencyAgentForId(request, env, nodeId) {
  const id = sanitizeAgentId(nodeId);
  if (!id || !env.DB) throw new ApiError(401, 'Latency 节点不存在或已禁用');
  const token = bearerToken(request);
  const globalToken = String(env.AGENT_TOKEN || '').trim();
  if (!token) {
    const node = await env.DB.prepare(`SELECT id FROM latency_agents WHERE id = ? AND enabled = 1`).bind(id).first().catch(() => null);
    if (!node) throw new ApiError(401, 'Latency 节点不存在或已禁用');
    throw new ApiError(401, '未授权');
  }
  if (globalToken && constantTimeEqual(token, globalToken)) {
    const node = await env.DB.prepare(`SELECT id FROM latency_agents WHERE id = ? AND enabled = 1`).bind(id).first().catch(() => null);
    if (!node) throw new ApiError(401, 'Latency 节点不存在或已禁用');
    return { type: 'global', node_id: id };
  }
  if (await verifyEnabledAgentCredential(env, 'latency', id, token)) return { type: 'scoped', node_id: id };
  const node = await env.DB.prepare(`SELECT id FROM latency_agents WHERE id = ? AND enabled = 1`).bind(id).first().catch(() => null);
  if (!node) throw new ApiError(401, 'Latency 节点不存在或已禁用');
  if (token && await verifyAgentCredential(env, 'latency', id, token)) return { type: 'scoped', node_id: id };
  if (token && await hasAgentCredentialRecord(env, 'latency', id)) throw new ApiError(401, '未授权');
  const scoped = await latencyAgentScopedToken(env, id);
  if (token && scoped && constantTimeEqual(token, scoped)) return { type: 'scoped', node_id: id };
  throw new ApiError(401, '未授权');
}

export async function latencyAgentScopedToken(env, nodeId) {
  return legacyScopedToken(env, 'latency', sanitizeAgentId(nodeId));
}

export async function requireAnyLatencyAgent(request, env) {
  const configured = String(env.AGENT_TOKEN || '').trim();
  const token = bearerToken(request);
  if (!token) throw new ApiError(401, '未授权');
  if (configured && constantTimeEqual(token, configured)) return { type: 'global' };
  if (!env.DB) throw new ApiError(401, '未授权');
  const credential = await findEnabledLatencyCredential(env, token);
  if (credential) {
    if (credential.target_enabled) return { type: 'scoped', node_id: credential.node_id };
    const node = await env.DB.prepare(`SELECT id FROM latency_agents WHERE id = ? AND enabled = 1`).bind(credential.node_id).first().catch(() => null);
    if (node) return { type: 'scoped', node_id: credential.node_id };
  }
  if (!credential) {
    const legacyCredential = await findLatencyCredential(env, token);
    if (legacyCredential) {
      const node = await env.DB.prepare(`SELECT id FROM latency_agents WHERE id = ? AND enabled = 1`).bind(legacyCredential.node_id).first().catch(() => null);
      if (node) return { type: 'scoped', node_id: legacyCredential.node_id };
    }
  }
  const rows = await env.DB.prepare(`SELECT id FROM latency_agents WHERE enabled = 1`).all().catch(() => ({ results: [] }));
  for (const row of rows.results || []) {
    const scoped = await latencyAgentScopedToken(env, row.id);
    if (!scoped || !constantTimeEqual(token, scoped)) continue;
    if (await hasAgentCredentialRecord(env, 'latency', row.id)) continue;
    return { type: 'scoped', node_id: String(row.id || '') };
  }
  throw new ApiError(401, '未授权');
}

export function bearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : '';
}

export function resolveCorsOrigin(env) {
  const allowed = String(env?.ALLOWED_ORIGIN || '').trim();
  if (allowed) return allowed;
  const site = String(env?.PUBLIC_SITE_ORIGIN || env?.PUBLIC_PAGES_ORIGIN || '').trim();
  if (site) return site.replace(/\/+$/, '');
  const worker = String(env?.PUBLIC_WORKER_URL || '').trim();
  if (worker) {
    try { return new URL(worker).origin; } catch (_) {}
  }
  return '';
}

export function constantTimeEqual(a, b) {
  const left = String(a || ''), right = String(b || '');
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return diff === 0;
}

export function internalScheduleSecret(env) {
  return String(env?.INTERNAL_CRON_SECRET || '').trim();
}

const INTERNAL_BINDING_HEADER = 'x-nie-sla-internal-binding';
const INTERNAL_BINDING_VALUE = 'worker-binding-v1';

export function internalRequestHeaders(env) {
  const secret = internalScheduleSecret(env);
  return {
    'content-type': 'application/json',
    [INTERNAL_BINDING_HEADER]: INTERNAL_BINDING_VALUE,
    ...(secret ? { 'x-nie-sla-internal-secret': secret, 'x-nstatus-internal-secret': secret } : {}),
  };
}

export function internalRequestAuthorized(request, env) {
  const expected = internalScheduleSecret(env);
  const presented = String(request.headers.get('x-nie-sla-internal-secret') || request.headers.get('x-nstatus-internal-secret') || '');
  if (expected && constantTimeEqual(expected, presented)) return true;
  // Durable Object namespaces are reachable only through the Worker binding.
  // The non-public .internal URL plus the binding marker keeps internal calls
  // working if a deployment temporarily drops the optional shared secret.
  let internalHost = false;
  try { internalHost = new URL(request.url).hostname.endsWith('.internal'); } catch (_) {}
  return internalHost && constantTimeEqual(INTERNAL_BINDING_VALUE, request.headers.get(INTERNAL_BINDING_HEADER) || '');
}

export class ApiError extends Error {
  constructor(status, message, headers = null) { super(message); this.status = status; this.headers = headers; }
}

export async function safeJson(request, maxBytes = 256_000) {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new ApiError(413, '请求内容过大');
  try {
    let text = '';
    if (request.body) {
      const reader = request.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ApiError(413, '请求内容过大');
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    }
    if (!text.trim()) return {};
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('请求内容必须是 JSON 对象');
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, `JSON 请求内容无效：${err.message}`);
  }
}

export function json(data, status = 200, env = null, extraHeaders = null) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, max-age=0',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
  };
  const origin = resolveCorsOrigin(env);
  // A literal ACAO "null" matches sandboxed iframes. When no explicit origin
  // allowlist is configured, omit CORS headers instead.
  if (origin) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-methods'] = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';
    headers['access-control-allow-headers'] = 'content-type,authorization,x-admin-session,x-totp-code,x-theme-sha256,x-extension-filename,x-extension-sha256';
    headers['access-control-max-age'] = '86400';
  }
  return new Response(JSON.stringify(data), { status, headers: { ...headers, ...(extraHeaders || {}) } });
}

export function corsPreflight(env) {
  const headers = {};
  const origin = resolveCorsOrigin(env);
  if (origin) {
    headers['access-control-allow-origin'] = origin;
  headers['access-control-allow-methods'] = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';
    headers['access-control-allow-headers'] = 'content-type,authorization,x-admin-session,x-totp-code,x-theme-sha256,x-extension-filename,x-extension-sha256';
    headers['access-control-max-age'] = '86400';
  }
  return new Response(null, { status: 204, headers });
}
