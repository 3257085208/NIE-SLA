
import { ApiError } from '../auth.js';
import { clamp, nowSec, sanitizeAgentId, sha256Hex, findTargetIdCollision } from '../utils.js';
import { rotateAgentCredential } from '../agent-credentials.js';
import { getAgentPublicBase, loadAgentRelease } from './settings.js';
import { getPingIntervalSec, MAX_PING_INTERVAL_SEC, MIN_PING_INTERVAL_SEC } from '../ping-config.js';

const INSTALLER_SHA256 = '2f1d64b2ab2787b112096e2900f7be3566854ed04e140de797dea27427923890';
const SETUP_SHA256 = '05e9db40c89120b89bc6fd747c1b41ef06175461b94e286ea2030c05354addb4';
const CFTZ_SHA256 = 'aac7809ea2dd6a4e766753de0e7c3bf426a2a3f2a61be636ed0c7065349e538c';
const INSTALL_TICKET_PREFIX = 'nsi_';
const INSTALL_TICKET_BYTES = 24;
const INSTALL_TICKET_TTL_SEC = 120;
const INSTALL_SCRIPT_PATH = '/api/agent/install-script';

export async function getAgentInstallCommand(env, url, request = null, options = {}) {
  const targetId = String(url.searchParams.get('target_id') || '').trim();
  const agentId = sanitizeAgentId(targetId);
  if (!targetId || !agentId) return { ok: false, error: '必须提供有效的 target_id' };

  const target = await env.DB.prepare(`SELECT id, name FROM targets WHERE id = ?`).bind(targetId).first().catch(() => null);
  if (!target) return { ok: false, error: 'Agent 目标不存在' };
  if (await hasAgentIdCollision(env, targetId, agentId)) {
    return { ok: false, error: '该目标 ID 与其他目标生成了相同的 Agent ID，请先修改其中一个目标 ID' };
  }
  const label = String(target?.name || targetId).trim() || targetId;
  // The long-lived Agent token is not read or embedded here. It is rotated at
  // the moment the one-time ticket is redeemed, so a leaked command/ticket
  // cannot be exchanged for a persistent node identity without invalidating
  // the previous credential.
  const installBase = await agentInstallBase(env, request);
  if (!installBase) return { ok: false, error: 'Agent 安装地址不可用。请从公开前端域名打开管理后台，或配置 PUBLIC_AGENT_INSTALL_BASE。' };
  const apiBase = await agentApiBase(env, request, url, installBase);
  const pingSec = String(await getPingIntervalSec(env));
  const release = await loadAgentRelease(env, request).catch(() => null);
const sha256SumsSha256 = String(env.NIE_SLA_SHA256SUMS_SHA256 || env.NSTATUS_SHA256SUMS_SHA256 || '').trim() || String(release?.manifest_sha256 || '').trim();
const expectedVersion = String(env.AGENT_LATEST_VERSION || '').trim() || String(release?.latest_version || '').trim();
  const installTicket = randomInstallTicket();
  const now = nowSec();
  const ttlSec = clamp(Number(env.INSTALL_TICKET_TTL_SEC || INSTALL_TICKET_TTL_SEC), 30, 300);
  const expiresAt = now + ttlSec;
  await env.DB.prepare(`INSERT INTO agent_install_tickets
    (token_hash, target_id, install_base, api_base, target_label, ping_sec, manifest_sha256, expected_version, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      await sha256Hex(installTicket), targetId, installBase, apiBase, label, Number(pingSec),
      sha256SumsSha256, expectedVersion, now, expiresAt,
    )
    .run();
  await cleanupInstallTickets(env, now);

  const replaceFlag = replaceAgentArgument(options?.replaceAgent);
  const authHeader = `Authorization: Bearer ${installTicket}`;
  // Feed the header through stdin (curl -H @-) so the short-lived ticket is not
  // part of curl's argv/process listing. The ticket is single-use, expires
  // quickly, and redeeming it rotates the long-lived Agent credential.
  const linuxCommand = `(t=$(mktemp) && trap 'rm -f "$t"' EXIT INT TERM && chmod 0600 "$t" && printf '%s\\n' ${shellQuote(authHeader)} | curl -fsSL -H @- ${shellQuote(`${apiBase}${INSTALL_SCRIPT_PATH}`)} -o "$t" && sh "$t"${replaceFlag})`;
  const linuxCommandRootless = `(t=$(mktemp) && trap 'rm -f "$t"' EXIT INT TERM && chmod 0600 "$t" && printf '%s\\n' ${shellQuote(authHeader)} | curl -fsSL -H @- ${shellQuote(`${apiBase}${INSTALL_SCRIPT_PATH}`)} -o "$t" && sh "$t" --rootless${replaceFlag})`;

  return {
    ok: true,
    target_id: targetId,
    target_label: label,
    api_base: apiBase,
    install_base: installBase,
    credential_bound: true,
    credential_type: 'one_time_install_token',
    install_token_expires_at: expiresAt,
    credential_rotated: false,
    linux_command: linuxCommand,
    linux_command_rootless: linuxCommandRootless,
  };
}

export async function getAgentInstallScript(env, request) {
  const ticket = bearerToken(request);
  if (!new RegExp(`^${INSTALL_TICKET_PREFIX}[a-f0-9]{${INSTALL_TICKET_BYTES * 2}}$`).test(ticket)) {
    throw new ApiError(401, '安装凭据无效、已过期或已使用');
  }

  const now = nowSec();
  const row = await env.DB.prepare(`UPDATE agent_install_tickets SET used_at = ?
    WHERE token_hash = ? AND target_id NOT LIKE 'latency:%' AND used_at IS NULL AND expires_at >= ?
    RETURNING target_id, install_base, api_base, target_label, ping_sec, manifest_sha256, expected_version`)
    .bind(now, await sha256Hex(ticket), now)
    .first()
    .catch(() => null);
  if (!row?.target_id) throw new ApiError(401, '安装凭据无效、已过期或已使用');

  const targetId = String(row.target_id || '').trim();
  const agentId = sanitizeAgentId(targetId);
  const target = targetId && agentId
    ? await env.DB.prepare(`SELECT id FROM targets WHERE id = ?`).bind(targetId).first().catch(() => null)
    : null;
  if (!target) throw new ApiError(410, 'Agent 目标已不存在，请重新生成安装命令');
  if (await hasAgentIdCollision(env, targetId, agentId)) {
    throw new ApiError(409, '该目标 ID 与其他目标生成了相同的 Agent ID，请先修改其中一个目标 ID');
  }

  // Always rotate on redemption: reinstall tickets are one-time secrets and a
  // captured command must not yield a long-lived token that survives reinstall.
  const credential = await rotateAgentCredential(env, 'agent', agentId);
  const agentToken = credential?.token || '';
  if (!agentToken) throw new ApiError(500, '无法生成 Agent 专用 Token');

  const script = buildAgentInstallScript({
    installBase: row.install_base,
    apiBase: row.api_base,
    agentToken,
    targetId: agentId,
    label: row.target_label,
    pingSec: row.ping_sec,
    sha256SumsSha256: row.manifest_sha256,
    expectedVersion: row.expected_version,
  });
  return new Response(script, {
    status: 200,
    headers: {
      'cache-control': 'no-store, max-age=0',
      'content-type': 'text/x-shellscript; charset=utf-8',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function hasAgentIdCollision(env, targetId, agentId) {
  const collision = await findTargetIdCollision(env, [targetId]);
  return Boolean(collision && collision.canonical === agentId);
}

function buildAgentInstallScript(config) {
  const linuxEnv = [
    ['NIE_SLA_AGENT_BASE_URL', config.installBase],
    ['DOWNLOAD_BASE', config.installBase],
    ['CFTZ_URL_BASE', config.installBase],
    ['NIE_SLA_API_BASE', config.apiBase],
    ['NIE_SLA_AGENT_TOKEN', config.agentToken],
    ['NIE_SLA_AGENT_ID', config.targetId],
    ['NIE_SLA_AGENT_LABEL', config.label],
    ['NIE_SLA_PING_SEC', String(clamp(Number(config.pingSec || 20), MIN_PING_INTERVAL_SEC, MAX_PING_INTERVAL_SEC))],
    ['NIE_SLA_INSTALLER_SHA256', INSTALLER_SHA256],
    ['NIE_SLA_SETUP_SHA256', SETUP_SHA256],
    ['NIE_SLA_CFTZ_SHA256', CFTZ_SHA256],
    ['NIE_SLA_SHA256SUMS_SHA256', config.sha256SumsSha256],
    ['NIE_SLA_EXPECTED_VERSION', config.expectedVersion],
  ];
  const linuxEnvNames = linuxEnv.map(([key]) => key);
  const preserveEnv = linuxEnvNames.join(',');
  return [
    '#!/bin/sh',
    'set -eu',
    ...linuxEnv.map(([key, value]) => `${key}=${shellQuote(value)}`),
    `export ${linuxEnvNames.join(' ')}`,
    'tmp=$(mktemp)',
    'chmod 0600 "$tmp"',
    `trap 'rm -f "$tmp"' EXIT INT TERM`,
    `curl -fsSL ${shellQuote(`${config.installBase}/install.sh?v=${encodeURIComponent(config.sha256SumsSha256)}`)} -o "$tmp"`,
    `actual=$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$tmp" | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$tmp" | awk '{print $1}'; elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$tmp" | awk '{print $NF}'; else exit 127; fi)`,
    '[ "$actual" = "$NIE_SLA_INSTALLER_SHA256" ]',
    'rootless=0',
    'for arg in "$@"; do if [ "$arg" = "--rootless" ]; then rootless=1; fi; done',
    `if [ "$(id -u)" -eq 0 ] || [ "$rootless" -eq 1 ]; then sh "$tmp" --non-interactive "$@"; else sudo --preserve-env=${preserveEnv} sh "$tmp" --non-interactive "$@"; fi`,
    '',
  ].join('\n');
}

async function cleanupInstallTickets(env, now) {
  await env.DB.prepare(`DELETE FROM agent_install_tickets
    WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)`)
    .bind(now - 3600, now - 3600)
    .run()
    .catch(() => {});
}

function randomInstallTicket() {
  const bytes = crypto.getRandomValues(new Uint8Array(INSTALL_TICKET_BYTES));
  return INSTALL_TICKET_PREFIX + Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

function bearerToken(request) {
  const match = String(request?.headers?.get?.('authorization') || '').match(/^Bearer\s+(.+)$/i);
  return String(match?.[1] || '').trim();
}

export async function agentApiBase(env, request = null, url = null, installBase = '') {
  const stored = await getAgentPublicBase(env);
  if (stored) return stored;

  const explicit = String(env.PUBLIC_AGENT_API_BASE || env.AGENT_API_BASE || env.PUBLIC_API_BASE || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const publicOrigin = publicRequestOrigin(request);
  if (publicOrigin) return publicOrigin.replace(/\/+$/, '');

  const workerUrl = String(env.PUBLIC_WORKER_URL || '').trim();
  if (workerUrl) return workerUrl.replace(/\/+$/, '');

  if (installBase) return installBase.replace(/\/+$/, '');
  return String(url ? `${url.protocol}//${url.host}` : '').replace(/\/+$/, '');
}

export async function agentInstallBase(env, request = null) {
  const explicit = String(
    env.PUBLIC_AGENT_INSTALL_BASE
      || env.AGENT_INSTALL_BASE
      || '',
  ).trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const stored = await getAgentPublicBase(env);
  if (stored) return stored;

  const siteOrigin = String(env.PUBLIC_SITE_ORIGIN || '').trim();
  if (siteOrigin) return siteOrigin.replace(/\/+$/, '');

  const publicOrigin = publicRequestOrigin(request);
  if (publicOrigin) return publicOrigin.replace(/\/+$/, '');




  const workerOrigin = requestUrlOrigin(request);
  return workerOrigin ? workerOrigin.replace(/\/+$/, '') : '';
}

function publicRequestOrigin(request = null) {
  const origin = String(request?.headers?.get?.('origin') || '').trim();
  if (isPublicHttpOrigin(origin)) return origin;

  const referer = String(request?.headers?.get?.('referer') || '').trim();
  try {
    const u = new URL(referer);
    const value = `${u.protocol}//${u.host}`;
    if (isPublicHttpOrigin(value)) return value;
  } catch (_) {}

  return '';
}

function requestUrlOrigin(request = null) {
  try {
    const origin = new URL(String(request?.url || '')).origin;
    return isPublicHttpOrigin(origin) ? origin : '';
  } catch (_) {
    return '';
  }
}

function isPublicHttpOrigin(value) {
  try {
    const u = new URL(String(value || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
  } catch (_) {
    return false;
  }
}

export function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

function replaceAgentArgument(value) {
  const source = String(value || '').trim().toLowerCase();
  if (source !== 'nezha' && source !== 'komari' && source !== 'nodeget') return '';
  return ` --replace-agent ${source}`;
}
