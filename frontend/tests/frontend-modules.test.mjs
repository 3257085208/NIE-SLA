import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  buildLinePoints,
  clampChartRange,
  countChartGaps,
  countMissedChecks,
  filterChecksByRange,
  normalizeChartRows,
  trimEmptyPointEdges,
} from '../js/shared/chart-data.js';
import { createAdminClient } from '../js/admin/api.js';
import { latestAgentTaskMaps, shouldOpenNodeQualityReport } from '../js/admin/task-history.js';
import { NQ_OPTION_DEFAULTS, nqOptionsHtml, normalizeNqOptions, readNqOptions } from '../js/admin/nq-options.js';
import { agentInstallCommandFromPayload, latencyInstallCommandFromPayload, copyText } from '../js/install-command.js';
import { LINE_TYPE_OPTIONS, groupByDimension, groupByMenuHtml, groupKeyFor, lineTypeOptionsHtml, normalizeGroupByMode, priceBandKey } from '../js/shared/grouping.js';
import { readStorage, removeStorage, writeStorage } from '../js/shared/storage.js';
import { normalizeBackrouteEntries } from '../js/shared/backroute.js';
import { canShowTemperature, hasGpuData, hasTemperatureData, isVirtualized, isValidTemperature } from '../js/shared/hardware.js';
import {
  CURRENCIES,
  COUNTRIES,
  PROVIDERS,
  countryFlagAsset,
  filterCountries,
  filterProviders,
  normalizeCountryCode,
} from '../js/shared/target-catalogs.js';
import { formatLocationLabel, normalizeCityName } from '../js/shared/format.js';
import {
  bindNodeQualityModal,
  buildNqModalHtml,
  normalizeNqReportLink,
  renderNqAnsiHtml,
  renderNqNetworkReportHtml,
  renderNqReportHtml,
  renderNqRouteReportHtml,
  renderUnlockServicesReportHtml,
  targetHasNodeQuality,
} from '../js/shared/nodequality.js';
import { DEFAULT_APPEARANCE, normalizeAppearance } from '../js/shared/appearance.js';
import { unlockState } from '../js/shared/unlock.js';
import { dailyFleetSlaSeries, targetSlaPercentage } from '../js/shared/sla.js';
import { failedPingTargetsNear, latestPingByTarget, nextPingTargetSelection, normalizeLatencySample, pingLossSeries, pingSampleWindowSec } from '../js/shared/ping.js';
import { onRequest as routeAdminPage } from '../functions/[[path]].js';
import { onRequest as apiProxyRequest, onRequestOptions as apiProxyOptions } from '../functions/api/[[path]].js';

const rows = normalizeChartRows([
  { checked_at: 30, ok: 1, latency_ms: 20 },
  { checked_at: 10, ok: 0, latency_ms: null },
  { checked_at: 20, ok: 1, latency_ms: 10, missed: true },
]);
assert.deepEqual(normalizeBackrouteEntries({ routes: [
  { carrier: '电信', line: '163' },
  { carrier: '联通', line: '9929' },
  { carrier: '移动', line: 'CMI' },
  { carrier: '电信', line: '电信' },
] }), [
  { carrier: '电信', line: '163', target: '', confidence: '' },
  { carrier: '联通', line: '9929', target: '', confidence: '' },
  { carrier: '移动', line: 'CMI', target: '', confidence: '' },
  { carrier: '电信', line: '未识别', target: '', confidence: '' },
]);
assert.deepEqual(rows.map((row) => row.x), [10, 20, 30]);
assert.deepEqual(buildLinePoints(rows), [{ x: 10, y: null }, { x: 30, y: 20 }]);
assert.deepEqual(trimEmptyPointEdges([
  { x: 10, y: null },
  { x: 20, y: 11 },
  { x: 30, y: null },
  { x: 40, y: 12 },
  { x: 50, y: null },
]), [{ x: 20, y: 11 }, { x: 30, y: null }, { x: 40, y: 12 }]);
assert.deepEqual(clampChartRange(-10, 30, 0, 100), { min: 0, max: 40 });
assert.deepEqual(clampChartRange(80, 120, 0, 100), { min: 60, max: 100 });
assert.equal(countChartGaps([{ checked_at: 0 }, { checked_at: 10 }, { checked_at: 40 }], 20), 1);
assert.equal(countMissedChecks([{ missed: true }, {}, { missed: true }]), 2);
assert.deepEqual(filterChecksByRange([{ checked_at: 100 }, { checked_at: 100_000 }], 'day', 100_000), [{ checked_at: 100_000 }]);

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};
globalThis.sessionStorage = globalThis.localStorage;

let lastRequest = null;
globalThis.fetch = async (url, options) => {
  lastRequest = { url, options };
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

const client = createAdminClient({ apiBase: 'https://api.example' });
client.saveSession('session', Math.floor(Date.now() / 1000) + 60);
await client.api('/api/targets');
assert.equal(lastRequest.options.headers.Authorization, undefined);
assert.equal(lastRequest.options.headers['x-admin-session'], 'session');

const taskMaps = latestAgentTaskMaps([
  { id: 'ip-new', agent_id: 'vps-a', action: 'ip_unlock', status: 'failed' },
  { id: 'nq-new', agent_id: 'vps-a', action: 'nodequality', status: 'failed' },
  { id: 'nq-old', agent_id: 'vps-a', action: 'nodequality', status: 'succeeded' },
]);
assert.equal(taskMaps.byAgent.get('vps-a').id, 'ip-new');
assert.equal(taskMaps.byAction.get('vps-a:ip_unlock').id, 'ip-new');
assert.equal(taskMaps.byAction.get('vps-a:nodequality').id, 'nq-new');
assert.equal(shouldOpenNodeQualityReport({ action: 'nodequality', status: 'succeeded', result: { report_saved: false } }), true, 'completed legacy NQ tasks must try the current structured report');
assert.equal(shouldOpenNodeQualityReport({ action: 'nodequality', status: 'failed' }), false);
assert.equal(shouldOpenNodeQualityReport({ action: 'ip_unlock', status: 'succeeded' }), false);
assert.deepEqual(normalizeNqOptions({ hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'eo' }), { hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'auto' });
assert.deepEqual(normalizeNqOptions({ hardware: 'x', ip: 'maybe', net: 'z', route: '', accelerator: 'evil' }), NQ_OPTION_DEFAULTS);
const nqOptionsMarkup = nqOptionsHtml({ hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'eo' });
const nqOptionsMarkupCf = nqOptionsHtml({ hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'cf' });
assert.match(nqOptionsMarkup, /data-nq-option="hardware"/);
assert.match(nqOptionsMarkup, /value="v" selected/);
assert.match(nqOptionsMarkup, /运行 HardwareQuality 测试/);
assert.match(nqOptionsMarkup, /data-nq-option="accelerator"/);
assert.match(nqOptionsMarkupCf, /value="cf" selected/);
assert.doesNotMatch(nqOptionsMarkup, /value="eo"/);
assert.match(nqOptionsMarkup, /加速源/);
const fakeNqRoot = { querySelector(selector) { const key = selector.match(/data-nq-option="([^"]+)"/)?.[1]; return { value: { hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'cf' }[key] }; } };
assert.deepEqual(readNqOptions(fakeNqRoot), { hardware: 'v', ip: 'n', net: 'l', route: 'n', accelerator: 'cf' });
assert.deepEqual(readNqOptions({}), NQ_OPTION_DEFAULTS);
await client.apiAuth('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'secret' }) });
assert.equal(lastRequest.options.headers.Authorization, undefined);
assert.equal(lastRequest.options.headers['x-admin-session'], undefined);
const installResponse = await client.apiAdmin('/api/agent/install-command?target_id=vps-a', {}, 1_000);
assert.equal(installResponse.ok, true);
assert.match(lastRequest.url, /\/api\/agent\/install-command\?target_id=vps-a$/);
assert.equal(lastRequest.options.headers['x-admin-session'], 'session');

let directApiAborted = false;
globalThis.fetch = (_url, options) => new Promise((resolve, reject) => {
  options.signal.addEventListener('abort', () => {
    directApiAborted = true;
    reject(new DOMException('aborted', 'AbortError'));
  }, { once: true });
});
const timeoutClient = createAdminClient({ apiBase: 'https://api.example', defaultTimeoutMs: 25 });
await assert.rejects(timeoutClient.api('/api/slow'), /API 请求超时/);
assert.equal(directApiAborted, true, 'direct Admin API requests must have a default abort deadline');
globalThis.fetch = async (url, options) => {
  lastRequest = { url, options };
  return Response.json({ ok: true });
};

const oneTimeTicket = `nsi_${'a'.repeat(48)}`;
const shortInstallCommand = `(t=$(mktemp) && trap 'rm -f "$t"' EXIT INT TERM && chmod 0600 "$t" && curl -fsSL -H 'Authorization: Bearer ${oneTimeTicket}' 'https://api.example/api/agent/install-script' -o "$t" && sh "$t")`;
const validInstallPayload = {
  ok: true,
  target_id: 'vps-a',
  api_base: 'https://api.example',
  credential_bound: true,
  credential_type: 'one_time_install_token',
  linux_command: shortInstallCommand,
};
assert.equal(agentInstallCommandFromPayload(validInstallPayload, 'vps-a'), shortInstallCommand);
assert.throws(() => agentInstallCommandFromPayload({ ...validInstallPayload, target_id: 'vps-b' }, 'vps-a'), /不匹配/);
assert.throws(() => agentInstallCommandFromPayload({ ...validInstallPayload, credential_bound: false }, 'vps-a'), /未绑定/);
assert.throws(() => agentInstallCommandFromPayload({ ...validInstallPayload, linux_command: "curl -fsSL 'https://api.example/api/agent/install-script' | sh" }, 'vps-a'), /缺少有效/);
const fakeLongLivedAgentToken = 'nst_' + 'a'.repeat(48);
assert.throws(() => agentInstallCommandFromPayload({ ...validInstallPayload, linux_command: `NSTATUS_AGENT_TOKEN='${fakeLongLivedAgentToken}' sh install.sh` }, 'vps-a'), /缺少有效|长期节点凭据/);
const latencyInstallCommand = shortInstallCommand.replace('/api/agent/install-script', '/api/latency-agent/install-script');
const validLatencyInstallPayload = {
  ok: true,
  node_id: 'latency-tokyo',
  api_base: 'https://api.example',
  credential_bound: true,
  credential_type: 'one_time_latency_install_token',
  linux_command: latencyInstallCommand,
};
assert.equal(latencyInstallCommandFromPayload(validLatencyInstallPayload, 'latency-tokyo'), latencyInstallCommand);
assert.throws(() => latencyInstallCommandFromPayload({ ...validLatencyInstallPayload, node_id: 'latency-osaka' }, 'latency-tokyo'), /不匹配/);
assert.throws(() => latencyInstallCommandFromPayload({ ...validLatencyInstallPayload, credential_type: 'one_time_install_token' }, 'latency-tokyo'), /未绑定/);
assert.throws(() => latencyInstallCommandFromPayload({ ...validLatencyInstallPayload, linux_command: `NSTATUS_LATENCY_TOKEN='${fakeLongLivedAgentToken}' sh install-latency.sh` }, 'latency-tokyo'), /缺少有效|长期节点凭据/);

const originalBrowserGlobals = new Map(['navigator', 'window', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let clipboardWrites = 0;
let fallbackCopies = 0;
const installClipboardGlobals = (writeText, fallbackResult = true) => {
  const textarea = {
    value: '',
    style: {},
    setAttribute() {},
    select() {},
    remove() {},
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { isSecureContext: true } });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: { appendChild() {} },
      createElement() { return textarea; },
      execCommand(command) {
        assert.equal(command, 'copy');
        fallbackCopies++;
        return fallbackResult;
      },
    },
  });
};
try {
  installClipboardGlobals(async value => { clipboardWrites++; assert.equal(value, shortInstallCommand); });
  await copyText(shortInstallCommand, { timeoutMs: 100 });
  assert.equal(clipboardWrites, 1);
  assert.equal(fallbackCopies, 0);

  installClipboardGlobals(async () => { clipboardWrites++; throw new DOMException('blocked', 'NotAllowedError'); });
  await copyText(shortInstallCommand, { timeoutMs: 100 });
  assert.equal(fallbackCopies, 1, 'rejected Clipboard API must use the fallback');

  installClipboardGlobals(() => new Promise(() => {}));
  await copyText(shortInstallCommand, { timeoutMs: 100 });
  assert.equal(fallbackCopies, 2, 'pending Clipboard API must time out and use the fallback');

  installClipboardGlobals(async () => { throw new DOMException('blocked', 'NotAllowedError'); }, false);
  await assert.rejects(() => copyText(shortInstallCommand, { timeoutMs: 100 }), /剪贴板权限/);
} finally {
  for (const [key, descriptor] of originalBrowserGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
}

const targets = [
  { name: 'a', group_name: 'G1', provider: 'DMIT', location: 'HK', line_type: '落地鸡', price: 8 },
  { name: 'b', group_name: 'G1', provider: 'DMIT', location: 'US', line_type: '线路鸡', price: 12 },
  { name: 'c', group_name: 'G2', provider: 'Bandwagon', location: 'HK', line_type: '落地鸡', price: 3 },
];
assert.equal(groupKeyFor(targets[0], 'provider'), 'DMIT');
assert.equal(Object.keys(groupByDimension(targets, 'location')).length, 2);
assert.equal(Object.keys(groupByDimension(targets, 'line_type')).length, 2);
assert.equal(priceBandKey({ price: 8 }), '5 – 10');
assert.match(groupByMenuHtml('location'), /role="listbox"/);
assert.match(groupByMenuHtml('location'), /data-group-value="location"[^>]*>国家\/地区<\/button>/);
assert.equal(normalizeGroupByMode('provider'), 'provider');
assert.equal(normalizeGroupByMode('legacy-invalid-value'), 'group');
assert.equal(groupKeyFor(targets[0], 'legacy-invalid-value'), 'G1');

const blockedStorage = {
  getItem() { throw new DOMException('blocked', 'SecurityError'); },
  setItem() { throw new DOMException('blocked', 'SecurityError'); },
  removeItem() { throw new DOMException('blocked', 'SecurityError'); },
};
globalThis.blockedStorage = blockedStorage;
assert.equal(readStorage('blockedStorage', 'key', 'fallback'), 'fallback');
assert.equal(writeStorage('blockedStorage', 'key', 'value'), false);
assert.equal(removeStorage('blockedStorage', 'key'), false);
delete globalThis.blockedStorage;
Object.defineProperty(globalThis, 'blockedStorage', {
  configurable: true,
  get() { throw new DOMException('blocked', 'SecurityError'); },
});
assert.equal(readStorage('blockedStorage', 'key', 'getter-fallback'), 'getter-fallback');
assert.equal(writeStorage('blockedStorage', 'key', 'value'), false);
delete globalThis.blockedStorage;
assert.match(groupByMenuHtml('line_type'), /data-group-value="line_type"[^>]*>机器类型<\/button>/);
for (const type of ['建站机', '线路机', '落地机', '中转机', '家宽机', '解锁机', '存储机', '备份机', '算力机', '游戏机', '邮件机', '综合用途']) {
  assert.equal(LINE_TYPE_OPTIONS.some((option) => option.id === type), true, `${type} must be available as a machine type`);
}
assert.match(lineTypeOptionsHtml('落地鸡'), /value="落地鸡" selected>落地鸡（旧数据）<\/option>/);
assert.match(lineTypeOptionsHtml('" onfocus="alert(1)'), /value="&quot; onfocus=&quot;alert\(1\)"/);
assert.match(lineTypeOptionsHtml('<img src=x onerror=alert(1)>'), /&lt;img src=x onerror=alert\(1\)&gt;/);
assert.equal(groupKeyFor({}, 'line_type'), '未设置机器类型');
const hostileGroupTargets = [
  { name: 'proto-a', group_name: '__proto__' },
  { name: 'proto-b', group_name: '__proto__' },
  { name: 'ctor', group_name: 'constructor' },
  { name: 'tostring', group_name: 'toString' },
  { name: 'hasown', group_name: 'hasOwnProperty' },
  { name: 'normal', group_name: 'G1' },
];
const hostileGroups = groupByDimension(hostileGroupTargets, 'group');
assert.equal(Object.getPrototypeOf(hostileGroups), null, 'group buckets must not inherit Object.prototype');
assert.deepEqual(hostileGroups.__proto__.map((target) => target.name), ['proto-a', 'proto-b'], '__proto__ must be an ordinary group name');
assert.deepEqual(hostileGroups.constructor.map((target) => target.name), ['ctor'], 'constructor must not resolve to the built-in Object constructor');
assert.deepEqual(hostileGroups.toString.map((target) => target.name), ['tostring'], 'toString must not resolve to the built-in Object method');
assert.deepEqual(hostileGroups.hasOwnProperty.map((target) => target.name), ['hasown'], 'hasOwnProperty must stay a data key');
assert.deepEqual(Object.keys(hostileGroups).sort(), ['G1', '__proto__', 'constructor', 'hasOwnProperty', 'toString']);
assert.equal(Object.prototype.push, undefined, 'grouping must never add helpers to Object.prototype');
assert.equal(Object.prototype.polluted, undefined, 'grouping must never touch Object.prototype');
assert.deepEqual(groupByDimension([{ group_name: '__proto__' }, { group_name: 'constructor' }], 'group').__proto__, [{ group_name: '__proto__' }]);
hostileGroups['代理'] = [];
assert.equal(Object.entries(hostileGroups).some(([name]) => name === '代理'), true, 'callers must still be able to add buckets by key');
assert.equal(countryFlagAsset('HK'), './assets/flags/4x3/hk.svg');
assert.equal(isVirtualized({ virtualization: 'kvm' }), true);
assert.equal(isVirtualized({ virtualization: 'bare-metal' }), false);
assert.equal(canShowTemperature({ virtualization: 'docker' }), false);
assert.equal(canShowTemperature({ virtualization: '' }), true);
assert.equal(hasTemperatureData({ virtualization: 'kvm', cpu_temp_c: 40 }), false);
assert.equal(hasTemperatureData({ virtualization: '', disk_temp_c: 36 }), true);
assert.equal(hasTemperatureData({ virtualization: '', temperature_sensors: [{ temp_c: 42 }] }), true);
assert.equal(hasTemperatureData({ virtualization: '', cpu_temp_c: 0 }), false);
assert.equal(hasTemperatureData({ virtualization: '', cpu_temp_c: 0, gpu_temp_c: 0, motherboard_temp_c: 0, disk_temp_c: 0, chipset_temp_c: 0 }), false);
assert.equal(hasTemperatureData({ virtualization: '', temperature_sensors: [{ temp_c: 0 }] }), false);
assert.equal(hasTemperatureData({ virtualization: '', cpu_temp_c: 0, disk_temp_c: 36 }), true);
assert.equal(hasTemperatureData({ virtualization: '', temperature_sensors: [{ temp_c: 0 }, { temp_c: 42 }] }), true);
assert.equal(hasTemperatureData({ virtualization: '', cpu_temp_c: -10 }), true);
assert.equal(isValidTemperature(0), false);
assert.equal(isValidTemperature('0'), false);
assert.equal(isValidTemperature(-10), true);
assert.equal(isValidTemperature(36.5), true);
assert.equal(isValidTemperature(-0), false);
assert.equal(isValidTemperature(null), false);
assert.equal(isValidTemperature(Number.NaN), false);
assert.equal(isValidTemperature(''), false);
assert.equal(isValidTemperature('12.5'), true);
assert.equal(hasGpuData({ gpu_util: 0 }), false);
assert.equal(hasGpuData({ gpu_count: 1 }), true);
assert.equal(hasGpuData({ gpu_name: 'NVIDIA RTX A4000' }), true);
assert.equal(hasGpuData({ virtualization: 'lxc', gpu_count: 1, gpu_name: 'Onboard IGD' }), false);
assert.equal(hasGpuData({ virtualization: 'lxc', gpu_count: 1, gpu_name: 'NVIDIA RTX A4000', gpu_accessible: true }), true);
assert.equal(hasGpuData({ virtualization: 'kvm', gpu_count: 1, gpu_name: 'NVIDIA RTX A4000', gpu_util: 0 }), true);
assert.equal(COUNTRIES.length, 249);
for (const country of COUNTRIES) {
  assert.equal(existsSync(new URL(`../assets/flags/4x3/${country.code.toLowerCase()}.svg`, import.meta.url)), true);
}
assert.equal(PROVIDERS.length >= 140, true);
assert.equal(new Set(PROVIDERS.map((provider) => provider.toLocaleLowerCase('en'))).size, PROVIDERS.length);
assert.deepEqual([...PROVIDERS].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })), PROVIDERS);
for (const provider of ['DMIT', 'LightLayer', 'MKCloud', 'HostDZire', 'Cloudnium', 'HostBrr', 'servaRICA', 'ReliableSite']) {
  assert.equal(PROVIDERS.includes(provider), true, `${provider} must be available in the provider catalog`);
}
assert.equal(CURRENCIES.length >= 15, true);
assert.equal(normalizeCountryCode('香港'), 'HK');
assert.equal(filterCountries('新加坡')[0].code, 'SG');
assert.equal(filterProviders('rack')[0], 'RackNerd');

const customizedAppearance = normalizeAppearance({
  site_name: ' Demo ',
  brand_home_url: 'https://status.example/',
  brand_logo_url: 'javascript:alert(1)',
  brand_logo_height: 999,
  header_right_image_width: 10,
  header_right_mode: 'text',
  show_chart: false,
  show_vps_details: '0',
  accent_color: '#123abc',
});
assert.equal(customizedAppearance.site_name, 'Demo');
assert.equal(customizedAppearance.brand_home_url, 'https://status.example/');
assert.equal(customizedAppearance.brand_logo_url, '');
assert.equal(customizedAppearance.brand_logo_height, 64);
assert.equal(customizedAppearance.header_right_image_width, 40);
assert.equal(customizedAppearance.header_right_mode, 'text');
assert.equal(customizedAppearance.show_chart, false);
assert.equal(customizedAppearance.show_vps_details, false);
assert.equal(customizedAppearance.accent_color, '#123abc');
assert.equal(normalizeAppearance({ brand_home_url: 'data:text/html,bad', accent_color: 'red' }).brand_home_url, DEFAULT_APPEARANCE.brand_home_url);
assert.equal(normalizeAppearance({ brand_home_url: 'data:text/html,bad', accent_color: 'red' }).accent_color, DEFAULT_APPEARANCE.accent_color);
for (const [input, expected] of [
  ['../sibling/page.html', '../sibling/page.html'],
  ['./assets/cloudflare.svg?v=20260719-official', './assets/cloudflare.svg?v=20260719-official'],
  ['/assets/brand.svg', '/assets/brand.svg'],
  ['https://status.example/path?q=1#hash', 'https://status.example/path?q=1#hash'],
  ['HTTPS://Status.Example/x', 'HTTPS://Status.Example/x'],
]) {
  assert.equal(normalizeAppearance({ brand_home_url: input }).brand_home_url, expected, `${input} must stay a supported link`);
}
for (const input of [
  'javascript:alert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>',
  '//evil.example/status',
  '/\\evil.example',
  'https://status.example\\@evil.example',
  'http://status.example/insecure',
  'https://',
  '/path\u0000suffix',
  '/path\u0001suffix',
  'https://status.example\u001fpath',
  'https://status.example\n.evil.example',
  '/\t/evil.example',
]) {
  assert.equal(
    normalizeAppearance({ brand_home_url: input }).brand_home_url,
    DEFAULT_APPEARANCE.brand_home_url,
    `${JSON.stringify(input)} must be refused as a brand link`,
  );
}
assert.equal(normalizeAppearance({ brand_logo_url: '/\\evil.example' }).brand_logo_url, '', 'optional URL fields must reject backslash-degenerate paths');
assert.equal(normalizeAppearance({ header_right_link: 'https://status.example\u0001' }).header_right_link, '', 'optional URL fields must reject control characters');
assert.equal(normalizeAppearance({ footer_link_url: 'https://status.example/legal' }).footer_link_url, 'https://status.example/legal');

console.log('frontend module tests passed');

assert.equal(normalizeCityName('  Los  Angeles  '), 'Los Angeles');
assert.equal(formatLocationLabel('美国', 'Los Angeles'), '美国 · Los Angeles');
assert.equal(formatLocationLabel('日本', '东京'), '日本 · 东京');
assert.equal(formatLocationLabel('香港', '香港'), '香港');
assert.equal(formatLocationLabel('', 'Singapore'), 'Singapore');
assert.equal(formatLocationLabel('德国', ''), '德国');
assert.equal(typeof bindNodeQualityModal, 'function');
console.log('location label helpers ok');

assert.equal(unlockState({ status: 'Yes', region: 'US', method: 'DNS' }), 'good');
assert.equal(unlockState({ status: '解锁', region: 'CA', method: 'DNS' }), 'good');
assert.equal(unlockState({ status: '仅自制', region: 'DE', method: '原生' }), 'dns');
assert.equal(unlockState({ status: 'Yes', region: 'US', method: 'Native' }), 'good');
assert.equal(unlockState({ status: 'No', region: '', method: 'DNS' }), 'bad');
console.log('unlock state helpers ok');

const slaSummaries = new Map([
  ['probe-a:2026-07-26', { total: 100, ok_count: 99 }],
  ['probe-a:2026-07-27', { total: 10, ok_count: 1 }],
  ['agent-a:2026-07-27', { total: 86400, ok_count: 86300 }],
  ['clamped-a:2026-07-27', { total: 10, ok_count: 20 }],
  ['negative-a:2026-07-27', { total: 10, ok_count: -5 }],
  ['invalid-a:2026-07-27', { total: 'invalid', ok_count: 5 }],
  ['web-a:2026-07-27', { total: 288, ok_count: 287 }],
]);
assert.equal(targetSlaPercentage('probe-a', ['2026-07-26'], slaSummaries), 99);
assert.equal(targetSlaPercentage('probe-a', ['2026-07-26', '2026-07-27'], slaSummaries), 100 / 110 * 100);
assert.equal(targetSlaPercentage('agent-a', ['2026-07-27'], slaSummaries), 86300 / 86400 * 100);
assert.equal(targetSlaPercentage('clamped-a', ['2026-07-27'], slaSummaries), 100);
assert.equal(targetSlaPercentage('negative-a', ['2026-07-27'], slaSummaries), 0);
assert.equal(targetSlaPercentage('invalid-a', ['2026-07-27'], slaSummaries), null);
assert.equal(targetSlaPercentage('missing-a', ['2026-07-27'], slaSummaries), null);
assert.equal(targetSlaPercentage('web-a', ['2026-07-27'], slaSummaries), 287 / 288 * 100);
assert.deepEqual(dailyFleetSlaSeries(
  ['probe-a', 'web-a', 'missing-a'],
  ['2026-07-26', '2026-07-27'],
  slaSummaries,
), [
  { day: '2026-07-26', value: 99, target_count: 1 },
  { day: '2026-07-27', value: ((1 / 10 * 100) + (287 / 288 * 100)) / 2, target_count: 2 },
]);
const pingSamples = [
  { target_id: 'a', ts: 100, latency_ms: 30, ok: 1 },
  { target_id: 'a', ts: 130, latency_ms: null, ok: 0 },
  { target_id: 'b', ts: 100, latency_ms: 45, ok: 1 },
  { target_id: 'b', ts: 130, latency_ms: 50, ok: 1 },
];
assert.equal(latestPingByTarget(pingSamples).get('a').ok, false);
assert.equal(pingSampleWindowSec(pingSamples), 19.5);
assert.deepEqual(failedPingTargetsNear(pingSamples, 132), ['a']);
assert.deepEqual(failedPingTargetsNear(pingSamples, 170), []);
assert.deepEqual(pingLossSeries(pingSamples, ['a', 'b']), [{ x: 100, y: 0 }, { x: 130, y: 0.5 }]);
assert.deepEqual(pingLossSeries(pingSamples, ['b']), [{ x: 100, y: 0 }, { x: 130, y: 0 }]);
assert.deepEqual([...nextPingTargetSelection(null, 'a', ['a', 'b', 'c'])], ['a']);
assert.deepEqual([...nextPingTargetSelection(new Set(['a']), 'b', ['a', 'b', 'c'])], ['a', 'b']);
assert.equal(nextPingTargetSelection(new Set(['a', 'b']), 'c', ['a', 'b', 'c']), null);
assert.equal(nextPingTargetSelection(new Set(['a']), 'a', ['a', 'b', 'c']), null);
assert.deepEqual(normalizeLatencySample('external-a', { checked_at: 200, latency_ms: 999, ok: true }), {
  target_id: 'external-a', ts: 200, latency_ms: 999, ok: true,
});
// Server-judged samples must keep their ok and latency even beyond the 1s
// display budget: slow-but-successful probes are not packet loss.
assert.deepEqual(normalizeLatencySample('external-a', { checked_at: 230, latency_ms: 1001, ok: true }), {
  target_id: 'external-a', ts: 230, latency_ms: 1001, ok: true,
});
// Without a server verdict the latency budget still decides.
assert.deepEqual(normalizeLatencySample('external-a', { checked_at: 240, latency_ms: 1001 }), {
  target_id: 'external-a', ts: 240, latency_ms: null, ok: false,
});
console.log('SLA summary helpers ok');

const previousFetch = globalThis.fetch;
const realAuthConfig = { ok: true, password_enabled: true, github_enabled: false };
globalThis.fetch = async (url) => {
  assert.match(String(url), /\/api\/auth\/config$/);
  return Response.json(realAuthConfig);
};
const pagesAssets = {
  fetch: async request => {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/admin.html') return new Response(null, { status: 307, headers: { location: '/admin' } });
    return new Response(pathname);
  },
};
const pagesEnv = {
  NSTATUS_API_BASE: 'https://api.example',
  ADMIN_PATH: '/console-7f3a',
  ASSETS: pagesAssets,
};
const routePage = (pathname, env = pagesEnv) => routeAdminPage({
  request: new Request(`https://status.example${pathname}`),
  env,
  next: async request => new Response(request ? new URL(request.url).pathname : 'next'),
});

// Real /api/auth/config response shape (no admin_path): Pages resolves the
// custom admin entry from its own ADMIN_PATH env instead of the Worker config.
const customAdminPage = await routePage('/console-7f3a');
assert.equal(customAdminPage.status, 200);
assert.equal(await customAdminPage.text(), '/admin');
assert.equal(customAdminPage.headers.get('location'), null);
assert.equal(customAdminPage.headers.get('cache-control'), 'no-store');
assert.equal(customAdminPage.headers.get('x-frame-options'), 'DENY');
assert.equal(customAdminPage.headers.get('x-content-type-options'), 'nosniff');
const trailingAdminPage = await routePage('/console-7f3a/');
assert.equal(trailingAdminPage.status, 308);
assert.equal(trailingAdminPage.headers.get('location'), 'https://status.example/console-7f3a');
assert.equal((await routePage('/admin')).status, 404, 'default /admin must be hidden when Pages ADMIN_PATH is custom');
assert.equal((await routePage('/admin/')).status, 404);
assert.equal((await routePage('/admin.html')).status, 404);
assert.equal(await (await routePage('/unrelated')).text(), 'next');

// Without Pages ADMIN_PATH the router keeps the /admin fallback.
const defaultPagesEnv = { NSTATUS_API_BASE: 'https://api.example', ASSETS: pagesAssets };
const defaultAdminPage = await routePage('/admin', defaultPagesEnv);
assert.equal(defaultAdminPage.status, 200);
assert.equal(await defaultAdminPage.text(), '/admin');
assert.equal((await routePage('/admin/', defaultPagesEnv)).status, 308);
assert.equal(await (await routePage('/admin.html', defaultPagesEnv)).text(), 'next', 'default deployment keeps passing /admin.html to Pages redirects');

// The Pages-specific alias works when ADMIN_PATH is unset and is normalized.
const aliasEnv = {
  NSTATUS_API_BASE: 'https://api.example',
  NIE_SLA_ADMIN_PATH: ' ops-panel/ ',
  ASSETS: pagesAssets,
};
const aliasAdminPage = await routePage('/ops-panel', aliasEnv);
assert.equal(aliasAdminPage.status, 200);
assert.equal(await aliasAdminPage.text(), '/admin');
assert.equal((await routePage('/ops-panel/', aliasEnv)).headers.get('location'), 'https://status.example/ops-panel');
assert.equal((await routePage('/admin', aliasEnv)).status, 404);

// ADMIN_PATH wins over the alias when both are configured.
const bothPathsEnv = { ...aliasEnv, ADMIN_PATH: '/primary-panel' };
assert.equal(await (await routePage('/primary-panel', bothPathsEnv)).text(), '/admin');
assert.equal(await (await routePage('/ops-panel', bothPathsEnv)).text(), 'next');
assert.equal((await routePage('/admin', bothPathsEnv)).status, 404);

// Unsafe, reserved, or malformed values fall back to /admin instead of
// hijacking static routes or the API proxy.
for (const badPath of ['   ', '/api', 'assets/', '/js', '/favicon', '/a', '/bad.path', 'two/segments', 'https://evil.example/x']) {
  const badEnv = { ...defaultPagesEnv, ADMIN_PATH: badPath };
  const fallback = await routePage('/admin', badEnv);
  assert.equal(fallback.status, 200, `ADMIN_PATH ${JSON.stringify(badPath)} must fall back to /admin`);
  assert.equal(await fallback.text(), '/admin');
  assert.equal(await (await routePage('/api', badEnv)).text(), 'next', 'reserved routes must never resolve to admin');
}
const badAliasEnv = { ...defaultPagesEnv, ADMIN_PATH: '', NIE_SLA_ADMIN_PATH: '/api' };
assert.equal(await (await routePage('/admin', badAliasEnv)).text(), '/admin');
assert.equal(await (await routePage('/api', badAliasEnv)).text(), 'next');

// Even a config response carrying admin_path must not move or reveal the
// Pages admin entry: the anonymous config is not a routing instruction.
globalThis.fetch = async () => Response.json({ ...realAuthConfig, admin_path: '/config-redirect' });
const spoofedConfigPage = await routePage('/config-redirect');
assert.equal(await spoofedConfigPage.text(), 'next', 'auth config must not redirect the Pages admin path');
assert.equal(spoofedConfigPage.headers.get('location'), null);
assert.equal(await (await routePage('/console-7f3a')).text(), '/admin');
assert.equal((await routePage('/admin')).status, 404);
assert.equal(await (await routePage('/admin', defaultPagesEnv)).text(), '/admin');
assert.equal(await (await routePage('/config-redirect', defaultPagesEnv)).text(), 'next');

// A missing or unreachable auth config must fail closed: falling through to
// context.next() would serve the static default admin page even on deployments
// that hid the admin entry behind a custom ADMIN_PATH.
let adminRouterNextCalls = 0;
const routeAdmin = (pathname, env) => routeAdminPage({
  request: new Request(`https://status.example${pathname}`),
  env,
  next: async request => {
    adminRouterNextCalls += 1;
    return new Response(request ? new URL(request.url).pathname : 'next');
  },
});
const missingBasePage = await routeAdmin('/admin', {});
assert.equal(missingBasePage.status, 503, 'missing NIE_SLA_API_BASE must fail closed instead of passing through');
assert.equal(missingBasePage.headers.get('cache-control'), 'no-store');
assert.equal(missingBasePage.headers.get('x-frame-options'), 'DENY');
assert.match(missingBasePage.headers.get('content-type'), /application\/json/);
const missingBaseBody = await missingBasePage.json();
assert.equal(missingBaseBody.ok, false);
assert.match(missingBaseBody.error, /NIE_SLA_API_BASE/, 'the failure must name the missing configuration');
assert.equal(adminRouterNextCalls, 0, 'a candidate admin path must never be passed through');

globalThis.fetch = async () => { throw new Error('network down'); };
const unreachableConfigPage = await routeAdmin('/console-7f3a', {
  NIE_SLA_API_BASE: 'https://api.example',
  ADMIN_PATH: '/console-7f3a',
});
assert.equal(unreachableConfigPage.status, 503, 'an unreachable auth config must fail closed');
assert.equal((await unreachableConfigPage.json()).ok, false);
assert.equal(adminRouterNextCalls, 0, 'a failed config read must never be passed through');

globalThis.fetch = async () => new Response('upstream error', { status: 500 });
const badConfigPage = await routeAdmin('/admin.html', { NIE_SLA_API_BASE: 'https://api.example' });
assert.equal(badConfigPage.status, 503, 'a non-OK auth config must fail closed');
assert.equal((await badConfigPage.json()).ok, false);
assert.equal(adminRouterNextCalls, 0);

globalThis.fetch = async () => new Response('not json', { status: 200 });
const malformedConfigPage = await routeAdmin('/console-7f3a', {
  NIE_SLA_API_BASE: 'https://api.example',
  ADMIN_PATH: '/console-7f3a',
});
assert.equal(malformedConfigPage.status, 503, 'a malformed auth config must fail closed');
assert.equal((await malformedConfigPage.json()).ok, false);
assert.equal(adminRouterNextCalls, 0);

// Single-segment clean URLs are potential custom ADMIN_PATH values, so they fail
// closed without a config; multi-segment and dotted asset routes still pass
// through untouched (index.html, /assets/..., /js/..., /404.html ...).
assert.equal(await (await routeAdmin('/unrelated/page.html', {})).text(), 'next', 'non-candidate routes must keep passing through without an API base');
assert.equal(adminRouterNextCalls, 1, 'only non-candidate routes may call context.next()');
globalThis.fetch = previousFetch;
console.log('Pages admin path routing ok');

const sameOriginPreflight = await apiProxyOptions({ request: new Request('https://status.example/api/status', {
  method: 'OPTIONS',
  headers: { origin: 'https://status.example' },
}) });
assert.equal(sameOriginPreflight.headers.get('access-control-allow-origin'), 'https://status.example');
const crossOriginPreflight = await apiProxyOptions({ request: new Request('https://status.example/api/status', {
  method: 'OPTIONS',
  headers: { origin: 'https://evil.example' },
}) });
assert.equal(crossOriginPreflight.headers.get('access-control-allow-origin'), null);

const previousProxyFetch = globalThis.fetch;
let proxyUpstreamCalls = 0;
globalThis.fetch = async () => {
  proxyUpstreamCalls += 1;
  return new Response('upstream', { status: 200 });
};
const missingProxyBase = await apiProxyRequest({
  request: new Request('https://status.example/api/status'),
  env: {},
});
assert.equal(missingProxyBase.status, 500, 'the API proxy must fail closed without an API base');
assert.equal(missingProxyBase.headers.get('cache-control'), 'no-store');
assert.match(missingProxyBase.headers.get('content-type'), /application\/json/);
const missingProxyBody = await missingProxyBase.json();
assert.equal(missingProxyBody.ok, false);
assert.match(missingProxyBody.error, /NIE_SLA_API_BASE/);
assert.equal(proxyUpstreamCalls, 0, 'the proxy must not attempt an upstream call while unconfigured');
const hostEscape = await apiProxyRequest({
  request: new Request('https://status.example//evil.example/steal'),
  env: { NIE_SLA_API_BASE: 'https://api.example' },
});
assert.equal(hostEscape.status, 400, 'protocol-relative paths must not escape the configured API origin');
assert.equal(proxyUpstreamCalls, 0, 'a host-escape path must not be fetched');

let proxiedRequest = null;
globalThis.fetch = async (input, init = {}) => {
  const request = input instanceof Request ? input : new Request(input, init);
  proxiedRequest = {
    url: request.url,
    method: request.method,
    body: ['GET', 'HEAD'].includes(request.method) ? '' : await request.clone().text(),
    redirect: request.redirect,
  };
  const headers = new Headers();
  headers.append('location', 'https://github.com/login/oauth/authorize?client_id=demo');
  headers.append('set-cookie', 'nie_gh_state=state-1; Path=/api/auth/github; HttpOnly; Secure; SameSite=Lax');
  headers.append('set-cookie', 'nie_sla_admin_session=session-1; Path=/; HttpOnly; Secure; SameSite=Lax');
  return new Response(null, { status: 302, headers });
};
const oauthStartPost = await apiProxyRequest({
  request: new Request('https://status.example/api/auth/github/start', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'turnstile_token=token-123',
  }),
  env: { NIE_SLA_API_BASE: 'https://api.example' },
});
assert.equal(proxiedRequest.url, 'https://api.example/api/auth/github/start', 'the form POST must reach the Worker OAuth start route');
assert.equal(proxiedRequest.method, 'POST');
assert.equal(proxiedRequest.body, 'turnstile_token=token-123', 'the Turnstile token must stay in the request body');
assert.equal(proxiedRequest.redirect, 'manual', 'the OAuth 302 must be relayed instead of followed server-side');
assert.equal(oauthStartPost.status, 302);
assert.equal(oauthStartPost.headers.get('location'), 'https://github.com/login/oauth/authorize?client_id=demo');
assert.deepEqual(oauthStartPost.headers.getSetCookie(), [
  'nie_gh_state=state-1; Path=/api/auth/github; HttpOnly; Secure; SameSite=Lax',
  'nie_sla_admin_session=session-1; Path=/; HttpOnly; Secure; SameSite=Lax',
], 'every Set-Cookie header must survive the proxy hop');

globalThis.fetch = async () => { throw new Error('upstream down'); };
const upstreamFailure = await apiProxyRequest({
  request: new Request('https://status.example/api/status'),
  env: { NIE_SLA_API_BASE: 'https://api.example' },
});
assert.equal(upstreamFailure.status, 502);
const upstreamFailureBody = await upstreamFailure.json();
assert.equal(upstreamFailureBody.ok, false);
assert.match(upstreamFailureBody.error, /upstream request failed/);
assert.match(upstreamFailureBody.detail, /upstream down/);
globalThis.fetch = previousProxyFetch;
console.log('Pages API proxy CORS ok');
console.log('Pages API proxy fail-closed ok');

assert.equal(targetHasNodeQuality({ type: 'tcp', has_nq: 1 }), true);
assert.equal(targetHasNodeQuality({ type: 'tcp', nq: { has_report: true } }), true);
assert.equal(targetHasNodeQuality({ type: 'http', has_nq: 1 }), false);
assert.equal(unlockState({ status: '中国' }), 'bad', 'China-only unlock status must render as a failed state');
assert.equal(unlockState({ status: '屏蔽' }), 'bad', 'blocked unlock status must render as a failed state');
assert.match(renderNqAnsiHtml('\u001b[31mred\u001b[0m'), /color:#ef4444/);
assert.equal(renderNqAnsiHtml('123456789012345678901234567890', 10), '1234567890\n1234567890\n1234567890', 'wrapped ANSI lines must break at the character budget');
assert.match(renderNqAnsiHtml('  ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij', 20), /\n {2}/, 'wrapped continuation lines must keep the source leading indent');
assert.equal(renderNqAnsiHtml('中文中文中文中文中文', 10), '中文中文中\n文中文中文', 'CJK characters must count as double-width columns when wrapping');
assert.equal(renderNqAnsiHtml('AB中CD中EF中', 10), 'AB中CD中EF\n中', 'mixed ASCII and CJK lines must wrap at the display column budget');
assert.match(renderNqAnsiHtml('操作系统/内核：        Debian GNU/Linux 12 (bookworm)', 24), /\n {13,}/, 'continuation lines must align to the value column after a label colon');
assert.match(renderNqAnsiHtml('  自由文本行内容超过预算就折行', 10), /\n {2}/, 'plain indented lines must keep their leading indent when wrapped');
assert.equal(renderNqAnsiHtml('123456789012345678901234567890'), '123456789012345678901234567890', 'ANSI rendering must not wrap without a budget');
assert.match(renderNqReportHtml('五、流媒体服务解锁检测\n服务商： TikTok Netflix\n状态： 解锁 失败\n地区： [TW] []\n方式： DNS\n六、邮局连通性及黑名单检测'), /nq-media-grid[\s\S]*nq-media-badge success[\s\S]*nq-media-badge danger/);
const sparseUnlock = renderNqReportHtml('五、流媒体服务解锁检测\n服务商：  TikTok   Disney+  Netflix Youtube  AmazonPV  Reddit   Bilibili\n状态：     失败     失败     失败    失败     屏蔽     解锁     失败\n地区：                         []\n方式：                         DNS\n六、邮局连通性及黑名单检测');
assert.match(sparseUnlock, /nq-media-label">地区<\/span>[\s\S]*nq-media-cell ">—<\/span>[\s\S]*nq-media-cell ">\[\]<\/span>/, 'sparse unlock fields must retain their source column');
const networkLayout = renderNqNetworkReportHtml('报告标题\n一、BGP信息\n注册信息：ARIN\n二、本地策略\nTCP拥塞控制算法：bbr');
assert.match(networkLayout, /nq-network-section[\s\S]*nq-network-title">一、BGP信息[\s\S]*nq-network-scroll/, 'network reports must split long terminal output into locally scrollable sections');
const inlineNetworkHeading = renderNqNetworkReportHtml('\u001b[37m四、三网TCP大包延迟（依次为电信|联通|移动 Step=80ms） \u001b[36m京\u001b[31m155\u001b[0m\n津 156 168 307\n六、国内测速   发送 延迟 接收 延迟\n杭州电信 ERROR ERROR');
assert.doesNotMatch(inlineNetworkHeading, /nq-network-title">(?:(?!<\/div>)[\s\S])*京/, 'the first province must not remain inside the network section title');
assert.match(inlineNetworkHeading, /nq-network-scroll[\s\S]*京[\s\S]*155[\s\S]*津/, 'inline province data must move to the network section body');
assert.match(inlineNetworkHeading, /nq-network-title">六、国内测速[\s\S]*nq-network-scroll[\s\S]*发送 延迟 接收 延迟/, 'inline speed-test columns must move below their section title');
const routeLayout = renderNqRouteReportHtml('五、三网回程路由\n  北京 电信 Cogent -> 163\n地理路径：美国 -> 北京 自治系统路径：AS174 -> AS4134\n 3 0.66ms 10.9.*.* * RFC1918\n 5-8 146.85ms 202.97.*.* AS4134 [CHINANET-BB] 中国 北京 电信');
assert.match(routeLayout, /nq-route-block[\s\S]*nq-route-path[\s\S]*nq-route-hop-number">3[\s\S]*nq-route-latency success">0\.66ms/, 'route reports must render responsive hop rows');
assert.match(routeLayout, /nq-route-asn">AS4134[\s\S]*nq-route-network">CHINANET-BB[\s\S]*nq-route-location">中国 北京 电信/, 'route hop metadata must retain ASN, network, and location');
const proxiedNqImage = buildNqModalHtml({
  report_time: '2026-07-23 22:41:36 CST',
  image_proxy_base: '/api/nq/vps-a/image',
  tabs: [{ id: 'network', kind: 'image', image: 'https://private-image-host.example/network.webp' }],
});
assert.match(proxiedNqImage, /\/api\/nq\/vps-a\/image\/network/);
assert.doesNotMatch(proxiedNqImage, /private-image-host\.example|data-nq-original/);
assert.match(proxiedNqImage, /referrerpolicy="no-referrer"/);
assert.match(proxiedNqImage, /role="tab"[^>]+aria-selected="true"/);
assert.match(proxiedNqImage, /role="tablist" aria-label="报告章节"/);
assert.match(proxiedNqImage, /role="tabpanel" aria-labelledby="nq-tab-0" tabindex="0"/);
const hostedNqWithSource = buildNqModalHtml({
  image_proxy_base: '/api/nq/vps-a/image',
  tabs: [
    { id: 'network', kind: 'image', image: '/api/nq/vps-a/image/network', content: '一、BGP信息\n注册信息：ARIN' },
    { id: 'route', kind: 'image', image: '/api/nq/vps-a/image/route', content: '五、三网回程路由\n北京 电信 Cogent -> 163' },
  ],
});
assert.equal((hostedNqWithSource.match(/class="nq-image"/g) || []).length, 2, 'network and route tabs must show their hosted terminal SVGs');
assert.match(hostedNqWithSource, /\/api\/nq\/vps-a\/image\/network[\s\S]*\/api\/nq\/vps-a\/image\/route/, 'hosted reports must use same-origin image proxy URLs');
assert.match(hostedNqWithSource, /nq-image-fallback[\s\S]*nq-network-report[\s\S]*nq-image-fallback[\s\S]*nq-route-report/, 'source text must remain available only as an image-load fallback');
assert.doesNotMatch(hostedNqWithSource, /nq-original-report|nq-original-panel/, 'hosted reports must not bypass the historical terminal images');
assert.equal(normalizeNqReportLink('https://www.nodequality.com/r/example-report/'), 'https://nodequality.com/r/example-report');
assert.equal(normalizeNqReportLink('javascript:alert(1)'), '');
assert.equal(normalizeNqReportLink('https://nodequality.com.evil.example/r/example-report'), '');
const unsafeNqUrls = buildNqModalHtml({
  link: 'javascript:alert(1)',
  image_proxy_base: '//image-host.example/api/nq/vps-a/image',
  tabs: [{ id: 'network', kind: 'image', image: 'https://private-image-host.example/network.webp', content: 'safe fallback' }],
});
assert.doesNotMatch(unsafeNqUrls, /javascript:|image-host\.example|private-image-host\.example|打开原报告/);
assert.match(unsafeNqUrls, /safe fallback/);
assert.match(buildNqModalHtml({ tabs: [{ id: 'network', kind: 'ansi', content: '一、BGP信息' }, { id: 'route', kind: 'ansi', content: '五、三网回程路由' }] }), /nq-network-panel[\s\S]*nq-route-panel/, 'text-only network and route tabs must retain dedicated fallbacks');
const adminSource = readFileSync(new URL('../js/admin.js', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const adminCss = readFileSync(new URL('../admin.css', import.meta.url), 'utf8');
assert.match(adminSource, /document\.body\.classList\.add\("admin-modal-open"\)/, 'admin modals must lock background scrolling');
assert.match(adminSource, /modalReturnFocus[\s\S]*returnFocus\.focus\(\)/, 'admin modals must restore focus to their opener');
assert.match(adminSource, /const agentVersion = status\.agent_version \|\| target\.agent_runtime\?\.agent_version/, 'admin probe rows must fall back to the authenticated target runtime version');
assert.match(adminSource, /onkeydown[\s\S]{0,900}event\.key !== "Tab"/, 'admin modals must trap keyboard focus');
assert.equal(adminSource.match(/input:not\(\[disabled\]\):not\(\[type="hidden"\]\)/g)?.length, 2, 'admin modal focus management must exclude hidden form fields');
assert.match(adminCss, /body\.admin-modal-open\s*\{\s*overflow:\s*hidden/, 'admin modal scroll locking must be styled');
assert.match(appSource, /部分状态数据暂不可用/, 'public status warnings must not be rendered as real empty data');
assert.match(appSource, /connectStatusStream\(\)/, 'public page must attempt the live status stream');
assert.match(appSource, /statusStreamConnected[\s\S]{0,100}loadStatus\(\)/, 'status stream must retain polling fallback');
assert.match(appSource, /setInterval\(\(\) => \{[\s\S]{0,140}10_000\)/, 'status polling fallback must refresh at ten-second cadence');
assert.match(appSource, /fetch\(api\('\/api\/status\?days=30&lite=1'\), \{[\s\S]{0,80}cache: 'default'/, 'status polling must honor the ten-second public cache');
assert.match(appSource, /data\.series\.temperature_sensors/, 'metric history must decode dynamic temperature sensors');
assert.match(appSource, /temperatureSensorChartDefinitions\(latest, history\)/, 'temperature chart must include dynamic sensor series');
assert.match(appSource, /currentOnly[\s\S]{0,220}pointRadius = 4/, 'current-only sensors must remain visible without fabricated history');
console.log('NodeQuality frontend helpers ok');
