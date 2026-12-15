
import { nowSec, clamp, parseBoolean, sha256Hex, assertPublicHttpUrl } from '../utils.js';
import { ApiError, safeJson } from '../auth.js';
import { getAdminPath, setAdminPath } from '../admin-path.js';
import { readSharedConfig, invalidateSharedConfig } from '../config-cache.js';
import { encryptSecretValue, decryptSecretValue, ENCRYPTED_SECRET_PREFIX } from '../totp.js';

const EXCHANGE_RATE_TTL_SEC = 86400;
const EXCHANGE_RATE_RETRY_SEC = 3600;
export const SUPPORTED_CURRENCIES = new Set([
  'CNY', 'USD', 'EUR', 'GBP', 'JPY', 'HKD', 'TWD', 'SGD', 'KRW', 'AUD',
  'CAD', 'CHF', 'NZD', 'RUB', 'INR', 'BRL', 'MXN', 'THB', 'MYR', 'IDR',
  'PHP', 'VND', 'AED', 'TRY', 'PLN', 'SEK', 'NOK', 'DKK', 'CZK', 'ZAR',
]);



export async function getMeta(env, key) {
  const row = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`).bind(key).first();
  return row?.value ?? null;
}

export async function setMeta(env, key, value) {
  await env.DB.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(key, String(value), nowSec()).run();
}

async function deleteMeta(env, key) {
  await env.DB.prepare(`DELETE FROM app_meta WHERE key = ?`).bind(key).run();
}



export async function fetchExchangeRates(env) {
  if (!env.DB) return null;
  const attemptedAt = nowSec();
  await setMeta(env, 'exchange_rates_attempted', String(attemptedAt)).catch(() => {});
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch('https://api.exchangerate-api.com/v4/latest/CNY', {
      headers: { 'User-Agent': 'NIE-SLA/1.0' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.rates || Number(data.rates.CNY) !== 1) return null;
    await setMeta(env, 'exchange_rates', JSON.stringify(data.rates));
    await setMeta(env, 'exchange_rates_updated', String(nowSec()));
    return data.rates;
  } catch (_) { return null; }
  finally { clearTimeout(timer); }
}

export async function getExchangeRates(env) {
  try {
    const raw = await getMeta(env, 'exchange_rates');
    const updated = Number(await getMeta(env, 'exchange_rates_updated') || 0);
    const cached = raw ? JSON.parse(raw) : null;
    if (cached && updated >= nowSec() - EXCHANGE_RATE_TTL_SEC) return cached;

    const attempted = Number(await getMeta(env, 'exchange_rates_attempted') || 0);
    if (attempted < nowSec() - EXCHANGE_RATE_RETRY_SEC) {
      const refreshed = await fetchExchangeRates(env);
      if (refreshed) return refreshed;
    }
    return cached;
  } catch (_) { return null; }
}

export function normalizeCurrency(value, fallback = 'USD') {
  const aliases = { RMB: 'CNY', CNH: 'CNY' };
  const code = aliases[String(value || '').trim().toUpperCase()] || String(value || '').trim().toUpperCase();
  return SUPPORTED_CURRENCIES.has(code) ? code : fallback;
}

export function convertPriceToCny(amount, currency, rates) {
  const value = Number(amount);
  const code = normalizeCurrency(currency, '');
  const rate = Number(rates?.[code]);
  if (!Number.isFinite(value) || value < 0 || !code || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round((value / rate) * 100) / 100;
}



export const DEFAULT_FRONTEND_APPEARANCE = Object.freeze({
  site_name: 'NIE-SLA', site_subtitle: '', hero_subtitle: '', page_title: '', favicon_url: '', brand_home_url: './',
  brand_logo_url: '', brand_logo_alt: '站点 Logo', brand_logo_height: 36,
  header_right_text: '', header_right_image_url: './assets/cloudflare.svg?v=20260719-official',
  header_right_image_alt: 'Cloudflare', header_right_image_width: 109, header_right_link: 'https://www.cloudflare.com/', header_right_mode: 'image',
  search_placeholder: '搜索服务、IP、域名或分组...', group_by_title: '分组方式',
  banner_normal: '所有系统运行正常', banner_down: '{count} 个服务离线', banner_degraded: '{count} 个服务数据延迟',
  banner_unknown: '{count} 个服务等待检查', incident_title: '故障记录', incident_empty: '暂无故障',
  incident_empty_detail: '暂无离线事件。', checks_title: '最近检查', checks_hint: '请选择服务以查看最近检查记录。',
  checks_empty: '请选择服务以查看最近检查记录。', checks_unselected: '未选择服务', chart_title: '响应时间',
  chart_unselected: '未选择服务',
  vps_details_label: 'VPS 详情', no_search_results: '没有匹配的服务。', checks_no_records: '暂无检查记录。',
  summary_total: '{count} 个服务', summary_up: '{count} 个正常', summary_down: '{count} 个离线',
  summary_degraded: '{count} 个延迟', summary_unknown: '{count} 个待检查', summary_latency: '平均延迟 {value}',
  summary_updated: '更新于 {value}', footer_text: '版权所有 © {site_name} 2026', footer_link_text: '', footer_link_url: '',
  accent_color: '#2ea36d', page_background: '#f4f8fc', surface_color: '#ffffff',
  custom_head: '', custom_script: '', custom_bg: '', custom_bg_mobile: '',
  show_header: true, show_banner: true, show_summary: true, show_search: true, show_group_by: true,
  show_incidents: true, show_chart: true, show_vps_details: true, show_checks: true, show_footer: true,
});

function appearanceText(value, fallback, max = 160) {
  const out = String(value ?? '').trim().slice(0, max);
  return out || fallback;
}

function appearanceOptionalText(raw, key, fallback, max = 160) {
  if (!hasOwn(raw, key)) return fallback;
  return String(raw[key] ?? '').trim().slice(0, max);
}

function appearanceUrl(value, fallback = '', allowEmpty = false) {
  const out = String(value ?? '').trim().slice(0, 500);
  if (!out) return allowEmpty ? '' : fallback;
  if (/[\u0000-\u001f\u007f"'()\\<>]/.test(out)) return allowEmpty ? '' : fallback;
  return /^(?:https:\/\/|\/(?!\/)|\.\.?\/)/i.test(out) ? out : (allowEmpty ? '' : fallback);
}

function appearanceOptionalUrl(raw, key, fallback) {
  if (!hasOwn(raw, key)) return fallback;
  return appearanceUrl(raw[key], '', true);
}

function appearanceColor(value, fallback) {
  const out = String(value ?? '').trim();
  return /^#[0-9a-f]{6}$/i.test(out) ? out : fallback;
}

function appearanceInteger(raw, key, fallback, min, max) {
  if (!hasOwn(raw, key)) return fallback;
  const value = Number.parseInt(raw[key], 10);
  return Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

function appearanceBoolean(raw, key, fallback) {
  return hasOwn(raw, key) ? parseBoolean(raw[key], fallback) : fallback;
}

function appearanceChoice(value, allowed, fallback) {
  const out = String(value ?? '').trim().toLowerCase();
  return allowed.has(out) ? out : fallback;
}

export function normalizeFrontendAppearance(input = {}, env = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const d = { ...DEFAULT_FRONTEND_APPEARANCE, site_name: String(env.PUBLIC_SITE_NAME || DEFAULT_FRONTEND_APPEARANCE.site_name) };
  return {
    site_name: appearanceText(raw.site_name, d.site_name, 80),
    site_subtitle: appearanceOptionalText(raw, 'site_subtitle', d.site_subtitle, 120),
    hero_subtitle: appearanceOptionalText(raw, 'hero_subtitle', d.hero_subtitle, 160),
    page_title: appearanceOptionalText(raw, 'page_title', d.page_title, 120),
    favicon_url: appearanceOptionalUrl(raw, 'favicon_url', d.favicon_url),
    brand_home_url: appearanceUrl(raw.brand_home_url, d.brand_home_url),
    brand_logo_url: appearanceOptionalUrl(raw, 'brand_logo_url', d.brand_logo_url),
    brand_logo_alt: appearanceText(raw.brand_logo_alt, d.brand_logo_alt, 80),
    brand_logo_height: appearanceInteger(raw, 'brand_logo_height', d.brand_logo_height, 20, 64),
    custom_head: appearanceOptionalText(raw, 'custom_head', d.custom_head, 4000),
    custom_script: appearanceOptionalText(raw, 'custom_script', d.custom_script, 4000),
    custom_bg: appearanceOptionalUrl(raw, 'custom_bg', d.custom_bg),
    custom_bg_mobile: appearanceOptionalUrl(raw, 'custom_bg_mobile', d.custom_bg_mobile),
    header_right_text: appearanceOptionalText(raw, 'header_right_text', d.header_right_text, 120),
    header_right_image_url: appearanceOptionalUrl(raw, 'header_right_image_url', d.header_right_image_url),
    header_right_image_alt: appearanceText(raw.header_right_image_alt, d.header_right_image_alt, 80),
    header_right_image_width: appearanceInteger(raw, 'header_right_image_width', d.header_right_image_width, 40, 240),
    header_right_link: appearanceOptionalUrl(raw, 'header_right_link', d.header_right_link),
    header_right_mode: appearanceChoice(raw.header_right_mode, new Set(['image', 'text', 'hidden']), d.header_right_mode),
    search_placeholder: appearanceText(raw.search_placeholder, d.search_placeholder, 120),
    group_by_title: appearanceText(raw.group_by_title, d.group_by_title, 40),
    banner_normal: appearanceText(raw.banner_normal, d.banner_normal, 120),
    banner_down: appearanceText(raw.banner_down, d.banner_down, 120),
    banner_degraded: appearanceText(raw.banner_degraded, d.banner_degraded, 120),
    banner_unknown: appearanceText(raw.banner_unknown, d.banner_unknown, 120),
    incident_title: appearanceText(raw.incident_title, d.incident_title, 80),
    incident_empty: appearanceText(raw.incident_empty, d.incident_empty, 80),
    incident_empty_detail: appearanceText(raw.incident_empty_detail, d.incident_empty_detail, 120),
    checks_title: appearanceText(raw.checks_title, d.checks_title, 80),
    checks_hint: appearanceText(raw.checks_hint, d.checks_hint, 120),
    checks_empty: appearanceText(raw.checks_empty, d.checks_empty, 120),
    checks_unselected: appearanceText(raw.checks_unselected, d.checks_unselected, 80),
    chart_title: appearanceText(raw.chart_title, d.chart_title, 80),
    chart_unselected: appearanceText(raw.chart_unselected, d.chart_unselected, 80),
    vps_details_label: appearanceText(raw.vps_details_label, d.vps_details_label, 40),
    no_search_results: appearanceText(raw.no_search_results, d.no_search_results, 120),
    checks_no_records: appearanceText(raw.checks_no_records, d.checks_no_records, 120),
    summary_total: appearanceText(raw.summary_total, d.summary_total, 80),
    summary_up: appearanceText(raw.summary_up, d.summary_up, 80),
    summary_down: appearanceText(raw.summary_down, d.summary_down, 80),
    summary_degraded: appearanceText(raw.summary_degraded, d.summary_degraded, 80),
    summary_unknown: appearanceText(raw.summary_unknown, d.summary_unknown, 80),
    summary_latency: appearanceText(raw.summary_latency, d.summary_latency, 80),
    summary_updated: appearanceText(raw.summary_updated, d.summary_updated, 80),
    footer_text: appearanceText(raw.footer_text, d.footer_text, 160),
    footer_link_text: appearanceOptionalText(raw, 'footer_link_text', d.footer_link_text, 80),
    footer_link_url: appearanceOptionalUrl(raw, 'footer_link_url', d.footer_link_url),
    accent_color: appearanceColor(raw.accent_color, d.accent_color),
    page_background: appearanceColor(raw.page_background, d.page_background),
    surface_color: appearanceColor(raw.surface_color, d.surface_color),
    show_header: appearanceBoolean(raw, 'show_header', d.show_header),
    show_banner: appearanceBoolean(raw, 'show_banner', d.show_banner),
    show_summary: appearanceBoolean(raw, 'show_summary', d.show_summary),
    show_search: appearanceBoolean(raw, 'show_search', d.show_search),
    show_group_by: appearanceBoolean(raw, 'show_group_by', d.show_group_by),
    show_incidents: appearanceBoolean(raw, 'show_incidents', d.show_incidents),
    show_chart: appearanceBoolean(raw, 'show_chart', d.show_chart),
    show_vps_details: appearanceBoolean(raw, 'show_vps_details', d.show_vps_details),
    show_checks: appearanceBoolean(raw, 'show_checks', d.show_checks),
    show_footer: appearanceBoolean(raw, 'show_footer', d.show_footer),
  };
}

export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

export function normalizeAgentPublicBase(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const url = assertPublicHttpUrl(raw);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Agent 连接域名必须使用无账号密码的 HTTPS');
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Agent 连接域名只能填写域名 Origin，不能包含路径、参数或片段');
  }
  return url.origin;
}

export async function getAgentPublicBase(env) {
  try {
    return normalizeAgentPublicBase(await getMeta(env, 'agent_public_base'));
  } catch (_) {
    return '';
  }
}

const AGENT_REPORT_INTERVAL_KEY = 'agent_report_interval';

export async function getAgentReportInterval(env) {
  // Read-through cached: probe/report responses ask for this on every control
  // fetch, so a D1 read per request would be wasteful; a one-minute TTL is
  // fine for an admin-level setting.
  return readSharedConfig(env, AGENT_REPORT_INTERVAL_KEY, 60, async () => {
    try {
      const raw = await getMeta(env, AGENT_REPORT_INTERVAL_KEY);
      const value = Number(raw);
      if (Number.isFinite(value) && value >= 10 && value <= 3600) return Math.floor(value);
    } catch (_) {}
    return 300;
  });
}

export async function setAgentReportInterval(env, seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 10 || value > 3600) throw new Error('上报间隔必须在 10-3600 秒之间');
  await setMeta(env, AGENT_REPORT_INTERVAL_KEY, String(Math.floor(value)));
  await invalidateSharedConfig(AGENT_REPORT_INTERVAL_KEY);
  return Math.floor(value);
}

export async function getTurnstileSecret(env) {
  const stored = String(await getMeta(env, 'turnstile_secret_key').catch(() => null) || '').trim();
  if (!stored) return null;
  if (stored.startsWith(ENCRYPTED_SECRET_PREFIX)) {
    try {
      const decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
      return String(decrypted?.secret || '').trim() || null;
    } catch (error) {
      console.error('turnstile secret decrypt failed:', String(error?.message || error));
      return null;
    }
  }
  return stored;
}

export async function getTurnstileConfig(env) {
  const [siteKey, secretKey, enabled] = await Promise.all([
    getMeta(env, 'turnstile_site_key').catch(() => null),
    getTurnstileSecret(env),
    getMeta(env, 'turnstile_enabled').catch(() => null),
  ]);
  return {
    enabled: parseBoolean(enabled, false) && Boolean(siteKey && secretKey),
    site_key: siteKey || null,
  };
}

export async function saveTurnstileConfig(env, { site_key, secret_key, enabled }) {
  if (site_key !== undefined) await setMeta(env, 'turnstile_site_key', String(site_key || '').trim());
  if (secret_key !== undefined && String(secret_key).trim()) {
    await setMeta(env, 'turnstile_secret_key', await encryptSecretValue(String(secret_key).trim(), env));
  }
  if (enabled !== undefined) await setMeta(env, 'turnstile_enabled', parseBoolean(enabled, false) ? '1' : '0');
  return getTurnstileConfig(env);
}

export async function migrateTurnstileEncryption(env) {
  const stored = String(await getMeta(env, 'turnstile_secret_key').catch(() => null) || '').trim();
  if (!stored) return { migrated: 0, reason: 'not_configured' };
  if (stored.startsWith(ENCRYPTED_SECRET_PREFIX)) return { migrated: 0, reason: 'already_encrypted' };
  await setMeta(env, 'turnstile_secret_key', await encryptSecretValue(stored, env));
  return { migrated: 1 };
}

const PUBLIC_SETTINGS_CACHE_KEY = 'public_settings:v1';

export async function getPublicSettings(env, { includeAdmin = false } = {}) {
  // The public status path reads this on every edge-cache miss; the settings
  // change rarely and admin writes invalidate the cache, so a short
  // read-through TTL removes two app_meta reads per public request without
  // delaying appearance changes beyond the invalidation itself.
  const settings = await readSharedConfig(env, PUBLIC_SETTINGS_CACHE_KEY, 30, async () => {
    let autoUpdate = null;
    let appearanceSaved = null;
    try { autoUpdate = await getMeta(env, 'agent_auto_update'); } catch (_) {}
    try { appearanceSaved = await getMeta(env, 'frontend_appearance'); } catch (_) {}
    let parsedAppearance = {};
    try { parsedAppearance = appearanceSaved ? JSON.parse(appearanceSaved) : {}; } catch (_) {}
    const { trafficPeriod } = await import('../traffic.js');
    return {
      ok: true,
      frontend_theme: 'classic',
      agent_auto_update: parseBoolean(autoUpdate ?? env.AGENT_AUTO_UPDATE_DEFAULT, true),
      appearance: normalizeFrontendAppearance(parsedAppearance, env),
      traffic: trafficPeriod(env),
    };
  });
  const result = { ...settings };
  if (includeAdmin) {
    result.admin_path = await getAdminPath(env);
    result.agent_public_base = await getAgentPublicBase(env);
  }
  return result;
}

export async function getPublicAppearanceScript(env) {
  // Shares the cached public settings read so the per-visitor script request
  // does not add another app_meta read.
  try {
    const settings = await getPublicSettings(env);
    return settings.appearance.custom_script || '';
  } catch (_) {
    return '';
  }
}

export async function updatePublicSettings(request, env) {
  const body = await safeJson(request);
  if (hasOwn(body, 'agent_auto_update')) {
    await setMeta(env, 'agent_auto_update', parseBoolean(body.agent_auto_update, false) ? 'true' : 'false');
  }
  if (hasOwn(body, 'agent_public_base')) {
    let agentPublicBase = '';
    try {
      agentPublicBase = normalizeAgentPublicBase(body.agent_public_base);
    } catch (error) {
      throw new ApiError(400, String(error?.message || error));
    }
    if (agentPublicBase) await setMeta(env, 'agent_public_base', agentPublicBase);
    else await deleteMeta(env, 'agent_public_base');
  }
  if (hasOwn(body, 'appearance') || hasOwn(body, 'frontend_appearance')) {
    const appearance = normalizeFrontendAppearance(body.appearance ?? body.frontend_appearance, env);
    await setMeta(env, 'frontend_appearance', JSON.stringify(appearance));
  }
  if (hasOwn(body, 'admin_path')) await setAdminPath(env, body.admin_path);
  await invalidateSharedConfig(PUBLIC_SETTINGS_CACHE_KEY);
  return getPublicSettings(env, { includeAdmin: true });
}

export async function getAgentUpdatePolicy(env, request = null) {
  const settings = await getPublicSettings(env);
  const release = await loadAgentRelease(env, request).catch((err) => {
    console.error('loadAgentRelease failed:', String(err?.message || err));
    return null;
  });
  return {
    ok: true,
    auto_update: settings.agent_auto_update,
    check_interval_sec: clamp(Number(env.AGENT_UPDATE_CHECK_SEC || 3600), 900, 86400),
    release_ready: Boolean(release),
    ...(release || {}),
  };
}

// Release metadata (VERSION + SHA256SUMS) is identical for every Agent. A
// short in-isolate cache removes repeated asset fetches/hashes during the
// 15-minute update-policy polls while keeping deploys and external release
// changes visible within minutes. Failures are never cached.
const agentReleaseCache = new Map();

function agentReleaseCacheTtlSec(env) {
  const raw = env?.AGENT_RELEASE_CACHE_SEC ?? 300;
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) ? Math.min(3600, Math.max(0, value)) : 300;
}

export async function loadAgentRelease(env, request = null) {
  const requestOrigin = request ? new URL(request.url).origin : '';
  const configuredDownloadBase = String(env.AGENT_DOWNLOAD_BASE || '').trim();
  const storedDownloadBase = await getAgentPublicBase(env);
  const downloadBase = String(configuredDownloadBase || storedDownloadBase || requestOrigin || 'https://status.example.com').trim().replace(/\/+$/, '');
  if (!downloadBase.startsWith('https://')) throw new Error('AGENT_DOWNLOAD_BASE must use HTTPS');
  const metadataMode = !configuredDownloadBase && typeof env.ASSETS?.fetch === 'function' ? 'assets' : 'fetch';
  const cacheKey = `${metadataMode}|${downloadBase}`;
  const ttlSec = agentReleaseCacheTtlSec(env);
  const cached = ttlSec > 0 ? agentReleaseCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) return { ...cached.value };
  const fetchMetadata = metadataMode === 'assets'
    ? (url) => env.ASSETS.fetch(new Request(url))
    : (url) => fetch(url, { cache: 'no-store' });
  const [versionResponse, manifestResponse] = await Promise.all([
    fetchMetadata(`${downloadBase}/bin/VERSION`),
    fetchMetadata(`${downloadBase}/bin/SHA256SUMS`),
  ]);
  if (!versionResponse.ok || !manifestResponse.ok) throw new Error('agent release metadata is unavailable');
  const version = String(await versionResponse.text()).trim();
  if (!/^v?\d+\.\d+\.\d+$/.test(version)) throw new Error('invalid agent release version');
  const manifest = await manifestResponse.text();
  if (!manifest.trim()) throw new Error('empty agent checksum manifest');
  const value = {
    latest_version: version.startsWith('v') ? version : `v${version}`,
    download_base: downloadBase,
    manifest_sha256: await sha256Hex(manifest),
  };
  if (ttlSec > 0) {
    if (agentReleaseCache.size >= 200) agentReleaseCache.clear();
    agentReleaseCache.set(cacheKey, { expiresAt: Date.now() + ttlSec * 1000, value });
  }
  return { ...value };
}
