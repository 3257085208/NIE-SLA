import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensureV6Schema } from '../src/admin/schema.js';
import { exportBackup, previewBackup, restoreBackup, getRestoreJobStatus } from '../src/admin/backup.js';
import { encryptScopedSecret, decryptScopedSecret, getOrCreateAgentToken, verifyAgentCredential } from '../src/agent-credentials.js';
import { encryptSecretValue, decryptSecretValue, migrateTOTPEncryption, ENCRYPTED_SECRET_PREFIX } from '../src/totp.js';
import { getAlertSettings, migrateAlertEncryption } from '../src/alerts.js';
import { getTurnstileSecret } from '../src/admin/settings.js';
import { getUsageActualConfig, migrateUsageActualEncryption } from '../src/admin/usage-actual.js';
import { migrateNqImageHostEncryption } from '../src/nq-image-host.js';

globalThis.crypto ||= webcrypto;

async function driveRestore(env, body) {
  const submitted = await restoreBackup(jsonRequest(body), env);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, 'queued');
  assert.match(submitted.job_id, /^[a-f0-9]{32}$/);
  let job = submitted.job;
  let steps = 0;
  while (!['succeeded', 'failed', 'cancelled'].includes(job.status)) {
    steps += 1;
    if (steps > 3000) throw new Error('restore job did not reach a terminal state');
    job = (await getRestoreJobStatus(env, submitted.job_id)).job;
  }
  return { ...job, ok: job.status === 'succeeded' };
}

const OLD_KEYS = {
  TOTP_ENCRYPTION_KEY: 'old-totp-backup-key-that-is-long-enough',
  ALERT_ENCRYPTION_KEY: 'old-alert-backup-key-that-is-long-enough',
  NQ_IMGBED_ENCRYPTION_KEY: 'old-nq-backup-key-that-is-long-enough',
};
const NEW_KEYS = {
  TOTP_ENCRYPTION_KEY: 'new-totp-backup-key-that-is-long-enough',
  ALERT_ENCRYPTION_KEY: 'new-alert-backup-key-that-is-long-enough',
  NQ_IMGBED_ENCRYPTION_KEY: 'new-nq-backup-key-that-is-long-enough',
};
const PASSWORD = 'Backup-migration-password-123!';
const CURRENT_ADMIN_PASSWORD = 'Current-admin-password-123!';
const ACCOUNT_TAG = 'dddddddddddddddddddddddddddddddd';
const PROXY_TARGET_ID = 'proxy-hk';
const PROXY_AGENT_ID = 'vps-a';
const PROXY_SCOPE = `proxy:${PROXY_AGENT_ID}:${PROXY_TARGET_ID}`;
const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const TOTP_PENDING_PLAINTEXT = 'gezdgnbvgy3tqojqgezdgnbvgy3tqojq';
const TOTP_PENDING_SECRET = TOTP_PENDING_PLAINTEXT.toUpperCase();
const CF_USAGE_TOKEN = 'cf-usage-backup-legacy-token-012345';
const TURNSTILE_SECRET = 'turnstile-secret-token-013';
const NQ_TOKEN = 'nq-image-secret-token-014';
const ALERT_TELEGRAM_TOKEN = '123456789:telegram-secret-token-015';
const ALERT_RESEND_KEY = 're_legacy_resend_secret_016';
const ADMIN_RECORD = '{"version":1,"username":"admin","algorithm":"pbkdf2-sha256","iterations":50000,"salt":"c2FsdA==","password_hash":"admin-hash-marker-017"}';
const ALERT_SETTINGS = JSON.stringify({
  enabled: true,
  telegram_chat_id: '-1001234567890',
  telegram_template: '{{title}}\n{{message}}',
  email_to: 'ops@example.test',
  email_from: 'alerts@example.test',
  webhook_enabled: true,
  webhook_url: 'https://hooks.example.test/services/T000/B000/alert-webhook-secret-018',
  offline_minutes: 5,
});
const CHANNEL_SECRETS = JSON.stringify({
  bark_device_key: 'bark-device-secret-019',
  gotify_token: 'gotify-app-secret-020',
  feishu_webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-secret-021',
  dingtalk_webhook: 'https://oapi.dingtalk.com/robot/send?access_token=ding-secret-022',
  wecom_webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-secret-023',
  serverchan_sendkey: 'SCT-serverchan-secret-024',
  webhook_headers: 'Authorization: Bearer webhook-header-secret-025',
});
const NQ_SETTINGS = JSON.stringify({ endpoint: 'https://private-nq.example.test/upload', folder: 'private/nq' });
const PROXY_SECRET_VALUE = JSON.stringify({ uuid: '11111111-1111-4111-8111-111111111111', password: 'proxy-password-secret-026', security: 'auto' });

let schemaStatements = null;

async function createEnv(extra) {
  const sqlite = new DatabaseSync(':memory:');
  const env = { DB: d1(sqlite), ARCHIVE: mockArchive(), TIMEZONE_OFFSET_MINUTES: '480', ADMIN_PASSWORD: CURRENT_ADMIN_PASSWORD, ...extra };
  if (!schemaStatements) {
    await ensureV6Schema(env);
    schemaStatements = sqlite.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all().map((row) => row.sql);
  } else {
    // ensureV6Schema memoizes per isolate; clone its DDL for independent in-memory deployments.
    for (const sql of schemaStatements) sqlite.exec(sql);
  }
  return { sqlite, env };
}

async function main() {
  const { sqlite, env: oldEnv } = await createEnv(OLD_KEYS);
  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
    VALUES (?, ?, 'Default', 'tcp', 1, 1, ?, ?, 1)`).run('vps-a', 'VPS A', now, now);
  sqlite.prepare(`INSERT INTO proxy_targets (id, agent_id, name, protocol, server, port, transport, sni, ws_path, ws_host, enabled, timeout_ms, created_at, updated_at)
    VALUES (?, ?, 'HK Proxy', 'socks5', '203.0.113.10', 1080, 'tcp', 'proxy.example.test', '/', 'proxy.example.test', 1, 5000, ?, ?)`).run(PROXY_TARGET_ID, PROXY_AGENT_ID, now, now);

  const portableSeeds = {
    admin_path: '/ops-console',
    agent_ping_interval_sec: '15',
    agent_report_interval: '120',
    agent_retention_hours: '168',
    agent_auto_update: 'true',
    agent_public_base: 'https://agent.example.test',
    frontend_appearance: JSON.stringify({ site_name: 'Portable Site' }),
    geoip_provider: 'custom',
    geoip_custom_url: 'https://geo.example.test/lookup?region=public',
    latency_cloudflare_color: '#123456',
    turnstile_site_key: 'site-key-public',
    turnstile_enabled: '1',
    cf_usage_account_tag: ACCOUNT_TAG,
    'themes:registry:v1': '[]',
    'themes:builtin-state:v1': JSON.stringify({ classic: { enabled: true } }),
    'extensions:registry:v1': '[]',
    'themes:config:my-theme': JSON.stringify({ headline: 'Portable headline' }),
    'traffic_corr:vps-a': JSON.stringify({ rx_bytes: 123, tx_bytes: 456, updated_at: now }),
  };
  const excludedSeeds = {
    usage_summary_access_v1: JSON.stringify([{ token_hash: 'a'.repeat(64), expires_at: now + 3600 }]),
    r2_state_lock: `${now + 30}:lock-token`,
    'probe:run:lease': `${now + 180}:probe-token`,
    'maintenance:hourly': '12345',
    'maintenance:daily': '456',
    latency_agent_alert_check_at: String(now),
    alert_pending_deliveries: JSON.stringify([{ message: 'pending-delivery-secret-027' }]),
    alert_channel_backoff: JSON.stringify({ telegram: { attempts: 2 } }),
    alert_last_result: JSON.stringify({ ok: false, error: 'bot123:delivery-secret-028' }),
    'agent_history_lock:vps-a': `${now + 90}:history-lock`,
    'scheduled:probe:last': JSON.stringify({ ok: true }),
    'scheduled:last': JSON.stringify({ ok: true }),
    'daily_archive_done:2026-12-14': String(now),
    targets_last_sync_at: String(now),
    targets_last_sync_hash: 'sync-hash-runtime',
    targets_last_sync_count: '1',
    exchange_rates: JSON.stringify({ USD: 0.14 }),
    exchange_rates_updated: String(now),
    exchange_rates_attempted: String(now),
    turnstile_used: 'deadbeef-runtime-turnstile-replay',
    'totp_last_used_step:deadbeef': '12345:runtime-totp-replay',
    'latency-results:last-cleanup': String(now),
    totp_session_id: 'sha256:runtime-session',
    totp_session_expires: String(now + 3600),
    totp_sessions: '[]',
    github_oauth_states: '[]',
    github_oauth_tickets: '[]',
    app_update_custom_marker: 'legacy-app-update-runtime',
    unknown_future_config: 'unknown-future-must-stay-private',
    'themes:config:Bad_ID': 'invalid-theme-key',
    'traffic_corr:Bad_ID': 'invalid-traffic-key',
  };
  const sensitiveSeeds = {
    admin_credentials_v1: ADMIN_RECORD,
    alert_settings: ALERT_SETTINGS,
    alert_channel_secrets: await encryptSharedSecret(CHANNEL_SECRETS, OLD_KEYS.ALERT_ENCRYPTION_KEY),
    alert_telegram_bot_token: await encryptSharedSecret(ALERT_TELEGRAM_TOKEN, OLD_KEYS.ALERT_ENCRYPTION_KEY),
    alert_resend_api_key: ALERT_RESEND_KEY,
    totp_secret: await encryptSecretValue(TOTP_SECRET, oldEnv),
    totp_pending_secret: TOTP_PENDING_PLAINTEXT,
    cf_usage_api_token: CF_USAGE_TOKEN,
    turnstile_secret_key: await encryptSecretValue(TURNSTILE_SECRET, oldEnv),
    nq_image_host_settings: NQ_SETTINGS,
    nq_image_host_token: await encryptNqToken(NQ_TOKEN, OLD_KEYS.NQ_IMGBED_ENCRYPTION_KEY),
  };
  const insertMeta = sqlite.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)');
  for (const [key, value] of Object.entries({ ...portableSeeds, ...excludedSeeds, ...sensitiveSeeds })) insertMeta.run(key, value, now);

  const originalAgentToken = await getOrCreateAgentToken(oldEnv, 'agent', PROXY_AGENT_ID);
  const oldProxyCiphertext = await encryptScopedSecret(PROXY_SECRET_VALUE, oldEnv, PROXY_SCOPE);
  sqlite.prepare('INSERT INTO proxy_target_secrets (target_id, agent_id, secret_ciphertext, updated_at) VALUES (?, ?, ?, ?)')
    .run(PROXY_TARGET_ID, PROXY_AGENT_ID, oldProxyCiphertext, now);
  assert.equal((await decryptScopedSecret(oldProxyCiphertext, oldEnv, PROXY_SCOPE)).value, PROXY_SECRET_VALUE);
  assert.deepEqual(await migrateNqImageHostEncryption(oldEnv), { total: 1, migrated: 0 }, 'the seeded NQ token format must match production');
  assert.deepEqual(await migrateAlertEncryption(oldEnv), { total: 3, migrated: 1 }, 'the seeded alert formats must match production');
  assert.deepEqual(await migrateTOTPEncryption(oldEnv), { total: 2, migrated: 1 }, 'legacy TOTP plaintext is recognized by production migration');
  // Restore the pending TOTP plaintext for the export test after the probe migration.
  sqlite.prepare("UPDATE app_meta SET value = ? WHERE key = 'totp_pending_secret'").run(TOTP_PENDING_PLAINTEXT);
  sqlite.prepare("UPDATE app_meta SET value = ? WHERE key = 'alert_resend_api_key'").run(ALERT_RESEND_KEY);

  const portable = await exportBackup(new Request('https://example.test/api/backup/export'), oldEnv);
  assert.equal('sensitive' in portable.backup, false);
  assert.equal(portable.backup.schema, 'nie-sla-backup-v1');
  assert.equal(portable.backup.version, 1);
  assert.deepEqual(portable.backup.portable.app_meta.map((row) => row.key).sort(), Object.keys(portableSeeds).sort());
  const portableJson = JSON.stringify(portable.backup);
  for (const marker of ['alert-webhook-secret-018', 'proxy-password-secret-026', 'cf-usage-backup-legacy-token', 'pending-delivery-secret-027', 'unknown-future-must-stay-private', 'bot123:delivery-secret-028']) {
    assert.equal(portableJson.includes(marker), false, `portable backup leaked ${marker}`);
  }

  const protectedResult = await exportBackup(jsonRequest({ include_secrets: true, password: PASSWORD }), oldEnv);
  const archive = protectedResult.backup;
  assert.equal(archive.schema, 'nie-sla-backup-v1');
  assert.equal(archive.version, 1);
  assert.equal(archive.sensitive.algorithm, 'PBKDF2-SHA256+A256GCM');
  const protectedJson = JSON.stringify(archive);
  const secretMarkers = [
    TOTP_SECRET, TOTP_PENDING_PLAINTEXT, CF_USAGE_TOKEN, TURNSTILE_SECRET, NQ_TOKEN,
    ALERT_TELEGRAM_TOKEN, ALERT_RESEND_KEY, CHANNEL_SECRETS, ALERT_SETTINGS, ADMIN_RECORD,
    PROXY_SECRET_VALUE, 'proxy-password-secret-026', oldProxyCiphertext, 'pending-delivery-secret-027',
  ];
  for (const marker of secretMarkers) assert.equal(protectedJson.includes(marker), false, 'the encrypted backup envelope must not expose secret material');

  const preview = await previewBackup(jsonRequest({ backup: archive, password: PASSWORD }));
  assert.equal(preview.preview.counts.targets, 1);
  assert.equal(preview.preview.counts.proxy_targets, 1);
  assert.equal(preview.preview.counts.app_meta, Object.keys(portableSeeds).length);
  assert.equal(preview.preview.sensitive, true);
  assert.equal(preview.preview.sensitive_counts.agent_tokens, 1);
  assert.equal(preview.preview.sensitive_counts.agent_credentials, 0);
  assert.equal(preview.preview.sensitive_counts.proxy_target_secrets, 1);
  assert.equal(preview.preview.sensitive_counts.app_meta, Object.keys(sensitiveSeeds).length);
  assert.equal(preview.preview.agent_connections_preserved, true);
  assert.equal(preview.preview.requires_explicit_approval, true);
  assert.ok(preview.preview.protected_meta_keys.includes('admin_path'));
  assert.ok(preview.preview.protected_meta_keys.includes('agent_public_base'));
  assert.ok(preview.preview.protected_meta_keys.includes('frontend_appearance'));
  assert.ok(preview.preview.sensitive_meta_keys.includes('admin_credentials_v1'));
  assert.ok(preview.preview.sensitive_meta_keys.includes('alert_channel_secrets'));
  assert.ok(preview.preview.overwrites.some(item => item.key === 'admin_credentials_v1' && item.source === 'backup.sensitive.app_meta'));
  assert.equal(JSON.stringify(preview).includes('proxy-password-secret'), false, 'preview must only return counts');
  await assert.rejects(() => previewBackup(jsonRequest({ backup: archive, password: 'wrong-password' })), (error) => error?.status === 400);

  const { sqlite: newSqlite, env: newEnv } = await createEnv(NEW_KEYS);
  const restoredResult = await driveRestore(newEnv, { backup: archive, password: PASSWORD, mode: 'replace', confirm: 'RESTORE', allow_sensitive_restore: true, current_password: CURRENT_ADMIN_PASSWORD });
  assert.equal(restoredResult.ok, true);
  assert.equal(restoredResult.status, 'succeeded');
  assert.equal(restoredResult.sessions_revoked, true);
  assert.equal(restoredResult.restored.agent_tokens, 1);
  assert.equal(restoredResult.restored.proxy_target_secrets, 1);
  assert.equal(restoredResult.restored.sensitive_meta, Object.keys(sensitiveSeeds).length);
  assert.deepEqual(restoredResult.runtime_cleanup, { d1_cleared: true, r2_cleared: true, warnings: [] });
  assert.equal([...newEnv.ARCHIVE.objects.keys()].some(key => key.startsWith('backups/pre-restore-')), false, 'async restore must not write a full pre-restore snapshot');
  assert.equal(newEnv.ARCHIVE.objects.size, 0, 'restore job payload must be deleted at terminal state');
  const restoredMeta = new Map(newSqlite.prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]));
  for (const [key, value] of Object.entries(portableSeeds)) assert.equal(restoredMeta.get(key), value, `portable key ${key} must be restored`);
  for (const key of Object.keys(excludedSeeds)) assert.equal(restoredMeta.has(key), false, `excluded key ${key} must not be restored`);
  assert.equal(restoredMeta.get('admin_credentials_v1'), ADMIN_RECORD);
  assert.equal(restoredMeta.get('alert_settings'), ALERT_SETTINGS);
  assert.equal(restoredMeta.get('nq_image_host_settings'), NQ_SETTINGS);

  const newTotpCipher = restoredMeta.get('totp_secret');
  assert.notEqual(newTotpCipher, sensitiveSeeds.totp_secret);
  assert.match(newTotpCipher, /^enc:v1:/);
  assert.equal((await decryptSecretValue(newTotpCipher.slice(ENCRYPTED_SECRET_PREFIX.length), newEnv)).secret, TOTP_SECRET);
  const pendingCipher = restoredMeta.get('totp_pending_secret');
  assert.match(pendingCipher, /^enc:v1:/);
  assert.equal(pendingCipher.includes(TOTP_PENDING_SECRET), false);
  assert.equal((await decryptSecretValue(pendingCipher.slice(ENCRYPTED_SECRET_PREFIX.length), newEnv)).secret, TOTP_PENDING_SECRET);
  assert.deepEqual(await migrateTOTPEncryption(newEnv), { total: 2, migrated: 0 });

  const newUsageCipher = restoredMeta.get('cf_usage_api_token');
  assert.match(newUsageCipher, /^enc:v1:/);
  assert.equal(newUsageCipher.includes(CF_USAGE_TOKEN), false);
  assert.equal((await decryptSecretValue(newUsageCipher.slice(ENCRYPTED_SECRET_PREFIX.length), newEnv)).secret, CF_USAGE_TOKEN);
  assert.deepEqual(await migrateUsageActualEncryption(newEnv), { total: 1, migrated: 0 });
  assert.deepEqual(await getUsageActualConfig(newEnv), { configured: true, account_tag: ACCOUNT_TAG });

  const newTurnstileCipher = restoredMeta.get('turnstile_secret_key');
  assert.notEqual(newTurnstileCipher, sensitiveSeeds.turnstile_secret_key);
  assert.equal(await getTurnstileSecret(newEnv), TURNSTILE_SECRET);

  const newNqCipher = restoredMeta.get('nq_image_host_token');
  assert.notEqual(newNqCipher, sensitiveSeeds.nq_image_host_token);
  assert.equal(await decryptNqToken(newNqCipher, NEW_KEYS.NQ_IMGBED_ENCRYPTION_KEY), NQ_TOKEN);
  assert.equal(await decryptNqToken(newNqCipher, OLD_KEYS.NQ_IMGBED_ENCRYPTION_KEY).catch(() => null), null);
  assert.deepEqual(await migrateNqImageHostEncryption(newEnv), { total: 1, migrated: 0 });

  const oldAlertRows = { alert_channel_secrets: CHANNEL_SECRETS, alert_telegram_bot_token: ALERT_TELEGRAM_TOKEN, alert_resend_api_key: ALERT_RESEND_KEY };
  for (const [key, plaintext] of Object.entries(oldAlertRows)) {
    const ciphertext = restoredMeta.get(key);
    assert.match(ciphertext, /^enc:v1:/);
    assert.notEqual(ciphertext, sensitiveSeeds[key]);
    assert.equal(ciphertext.includes(plaintext), false);
    assert.equal(await decryptSharedSecret(ciphertext, NEW_KEYS.ALERT_ENCRYPTION_KEY), plaintext, `${key} must be re-encrypted under the new alert primary key`);
    assert.equal(await decryptSharedSecret(ciphertext, OLD_KEYS.ALERT_ENCRYPTION_KEY).catch(() => null), null);
  }
  assert.deepEqual(await migrateAlertEncryption(newEnv), { total: 3, migrated: 0 });
  const alertSettings = await getAlertSettings(newEnv, { includeSecret: true });
  assert.equal(alertSettings.enabled, true);
  assert.equal(alertSettings.telegram_chat_id, '-1001234567890');
  assert.equal(alertSettings.email_to, 'ops@example.test');
  assert.equal(alertSettings.webhook_url, 'https://hooks.example.test/services/T000/B000/alert-webhook-secret-018');
  assert.equal(alertSettings.telegram_bot_token, ALERT_TELEGRAM_TOKEN);
  assert.equal(alertSettings.resend_api_key, ALERT_RESEND_KEY);
  assert.equal(alertSettings.bark_device_key, 'bark-device-secret-019');
  assert.equal(alertSettings.gotify_token, 'gotify-app-secret-020');
  assert.equal(alertSettings.serverchan_sendkey, 'SCT-serverchan-secret-024');
  assert.equal(alertSettings.webhook_headers, 'Authorization: Bearer webhook-header-secret-025');

  const proxyRow = newSqlite.prepare('SELECT secret_ciphertext FROM proxy_target_secrets WHERE target_id = ?').get(PROXY_TARGET_ID);
  assert.match(proxyRow.secret_ciphertext, /^enc:v1:/);
  assert.notEqual(proxyRow.secret_ciphertext, oldProxyCiphertext);
  assert.equal(proxyRow.secret_ciphertext.includes('proxy-password-secret'), false);
  const newProxy = await decryptScopedSecret(proxyRow.secret_ciphertext, newEnv, PROXY_SCOPE);
  assert.equal(newProxy.value, PROXY_SECRET_VALUE);
  assert.equal(newProxy.needsMigration, false);
  await assert.rejects(() => decryptScopedSecret(proxyRow.secret_ciphertext, oldEnv, PROXY_SCOPE));
  assert.equal(await verifyAgentCredential(newEnv, 'agent', PROXY_AGENT_ID, originalAgentToken), true);

  // A new-format restore that cannot rewrap secrets must fail clearly and roll back portable writes.
  const rollback = await createEnv({});
  rollback.sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
    VALUES ('keep-me', 'Keep Me', 'Default', 'tcp', 1, 1, ?, ?, 1)`).run(now, now);
  rollback.sqlite.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').run('admin_path', '/keep-existing-admin', now);
  rollback.sqlite.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').run('agent_auto_update', 'false', now);
  rollback.sqlite.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').run('cf_usage_api_token', 'existing-usage-secret-placeholder', now);
  rollback.sqlite.prepare('INSERT INTO proxy_target_secrets (target_id, agent_id, secret_ciphertext, updated_at) VALUES (?, ?, ?, ?)').run('existing-proxy', PROXY_AGENT_ID, 'existing-proxy-ciphertext-placeholder', now);
  await assert.rejects(
    () => restoreBackup(jsonRequest({ backup: archive, password: PASSWORD, mode: 'replace', confirm: 'RESTORE', allow_sensitive_restore: true, current_password: CURRENT_ADMIN_PASSWORD }), rollback.env),
    (error) => (error?.status === 500 || error?.status === 503) && /TOTP_ENCRYPTION_KEY/.test(error.message),
  );
  assert.equal(rollback.sqlite.prepare('SELECT COUNT(*) AS count FROM restore_jobs').get().count, 0, 'a rejected restore must not queue a job');
  assert.equal(rollback.env.ARCHIVE.objects.size, 0, 'a rejected restore must not persist a job payload');
  assert.equal(rollback.sqlite.prepare("SELECT name FROM targets WHERE id = 'keep-me'").get()?.name, 'Keep Me');
  assert.equal(rollback.sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'vps-a'").get().count, 0);
  assert.equal(rollback.sqlite.prepare("SELECT value FROM app_meta WHERE key = 'admin_path'").get()?.value, '/keep-existing-admin');
  assert.equal(rollback.sqlite.prepare("SELECT value FROM app_meta WHERE key = 'agent_auto_update'").get()?.value, 'false');
  assert.equal(rollback.sqlite.prepare("SELECT secret_ciphertext FROM proxy_target_secrets WHERE target_id = 'existing-proxy'").get()?.secret_ciphertext, 'existing-proxy-ciphertext-placeholder');
  assert.equal(rollback.sqlite.prepare('SELECT COUNT(*) AS count FROM proxy_target_secrets').get().count, 1);
  assert.equal(rollback.sqlite.prepare("SELECT value FROM app_meta WHERE key = 'cf_usage_api_token'").get()?.value, 'existing-usage-secret-placeholder');
  assert.equal(rollback.sqlite.prepare("SELECT COUNT(*) AS count FROM app_meta WHERE key = 'totp_secret'").get().count, 0);

  // With a payload-encryption key but no TOTP_ENCRYPTION_KEY, re-encryption
  // capability is validated synchronously and still leaves live data untouched.
  const noTotp = await createEnv({ BACKUP_SNAPSHOT_KEY: 'snapshot-only-key-that-is-long-enough' });
  noTotp.sqlite.prepare(`INSERT INTO targets (id, name, group_name, type, enabled, no_public_ip, created_at, updated_at, traffic_reset_day)
    VALUES ('keep-no-totp', 'Keep No TOTP', 'Default', 'tcp', 1, 1, ?, ?, 1)`).run(now, now);
  await assert.rejects(
    () => restoreBackup(jsonRequest({ backup: archive, password: PASSWORD, mode: 'merge', confirm: 'RESTORE', allow_sensitive_restore: true, current_password: CURRENT_ADMIN_PASSWORD }), noTotp.env),
    (error) => error?.status === 500 && /TOTP_ENCRYPTION_KEY/.test(error.message),
  );
  assert.equal(noTotp.sqlite.prepare("SELECT name FROM targets WHERE id = 'keep-no-totp'").get()?.name, 'Keep No TOTP');
  assert.equal(noTotp.sqlite.prepare("SELECT COUNT(*) AS count FROM targets WHERE id = 'vps-a'").get().count, 0);
  assert.equal(noTotp.sqlite.prepare('SELECT COUNT(*) AS count FROM restore_jobs').get().count, 0);
  assert.equal(noTotp.env.ARCHIVE.objects.size, 0);

  // Backups written before material_version=2 carried raw ciphertext in app_meta and are still accepted unchanged.
  const legacyPayload = {
    agent_tokens: [{ subject_type: 'agent', subject_id: PROXY_AGENT_ID, token: originalAgentToken }],
    app_meta: [
      { key: 'alert_telegram_bot_token', value: sensitiveSeeds.alert_telegram_bot_token, updated_at: now },
      { key: 'totp_secret', value: sensitiveSeeds.totp_secret, updated_at: now },
      { key: 'cf_usage_api_token', value: 'legacy-cf-token-in-old-archive', updated_at: now },
      { key: 'nq_image_host_token', value: sensitiveSeeds.nq_image_host_token, updated_at: now },
      { key: 'not_classified_meta', value: 'legacy-ignored-meta', updated_at: now },
    ],
  };
  const legacyArchive = structuredClone(portable.backup);
  legacyArchive.sensitive = await encryptBackupPayload(legacyPayload, PASSWORD);
  legacyArchive.sensitive.compatibility = 'legacy-format';
  const legacyPreview = await previewBackup(jsonRequest({ backup: legacyArchive, password: PASSWORD }));
  assert.equal(legacyPreview.preview.sensitive_counts.agent_tokens, 1);
  assert.equal(legacyPreview.preview.sensitive_counts.app_meta, 5, 'legacy preview keeps its raw row-count semantics');
  const legacyTarget = await createEnv(OLD_KEYS);
  const legacyRestored = await driveRestore(legacyTarget.env, { backup: legacyArchive, password: PASSWORD, mode: 'replace', confirm: 'RESTORE', allow_sensitive_restore: true, current_password: CURRENT_ADMIN_PASSWORD });
  assert.equal(legacyRestored.ok, true);
  assert.equal(legacyRestored.restored.agent_tokens, 1);
  assert.equal(legacyRestored.restored.sensitive_meta, 4);
  const legacyMeta = new Map(legacyTarget.sqlite.prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]));
  for (const row of legacyPayload.app_meta.slice(0, 4)) assert.equal(legacyMeta.get(row.key), row.value, 'legacy raw sensitive rows remain restorable when the old keys are present');
  assert.equal(legacyMeta.has('not_classified_meta'), false);
  assert.equal(await verifyAgentCredential(legacyTarget.env, 'agent', PROXY_AGENT_ID, originalAgentToken), true);
  assert.equal((await getAlertSettings(legacyTarget.env, { includeSecret: true })).telegram_bot_token, ALERT_TELEGRAM_TOKEN);
  assert.equal((await decryptSecretValue(sensitiveSeeds.totp_secret.slice(ENCRYPTED_SECRET_PREFIX.length), legacyTarget.env)).secret, TOTP_SECRET);
  assert.equal(legacyMeta.get('cf_usage_api_token'), 'legacy-cf-token-in-old-archive');

  // Default (no explicit approval): sensitive sections and control-plane
  // portable keys are skipped, even with the right backup password.
  {
    const unprivileged = await createEnv(NEW_KEYS);
    unprivileged.sqlite.prepare(`INSERT INTO app_meta (key, value, updated_at) VALUES ('admin_path', '/keep-admin', ?), ('agent_public_base', 'https://keep.example', ?)`).run(now, now);
    const partial = await driveRestore(unprivileged.env, { backup: archive, password: PASSWORD, mode: 'merge', confirm: 'RESTORE' });
    assert.equal(partial.ok, true);
    assert.ok(partial.skipped?.sensitive, 'sensitive archive section must be skipped without explicit approval');
    assert.deepEqual(partial.skipped.protected_meta_keys.sort(), ['admin_path', 'agent_public_base', 'frontend_appearance']);
    const partialMeta = new Map(unprivileged.sqlite.prepare('SELECT key, value FROM app_meta').all().map(row => [row.key, row.value]));
    assert.equal(partialMeta.get('admin_path'), '/keep-admin', 'protected admin_path must not be overwritten by default');
    assert.equal(partialMeta.get('agent_public_base'), 'https://keep.example', 'protected agent_public_base must not be overwritten by default');
    assert.equal(partialMeta.has('admin_credentials_v1'), false, 'admin credentials must not be restored without reauthentication');
    assert.equal((await previewBackup(jsonRequest({ backup: archive, password: PASSWORD }))).preview.sensitive_meta_keys.includes('admin_credentials_v1'), true);
    await assert.rejects(
      () => restoreBackup(jsonRequest({ backup: archive, password: PASSWORD, mode: 'merge', confirm: 'RESTORE', allow_sensitive_restore: true, current_password: 'wrong-password' }), unprivileged.env),
      error => error?.status === 403 && /当前管理员密码/.test(error.message),
    );
    await assert.rejects(
      () => restoreBackup(jsonRequest({ backup: portable.backup, mode: 'replace', confirm: 'RESTORE' }), unprivileged.env),
      error => error?.status === 403 && /当前管理员密码/.test(error.message),
    );
  }

  // A portable backup intentionally omits Turnstile's secret. Restoring its
  // enabled flag into a fresh database must fail safe (disabled with warning),
  // not leave every login returning 503.
  const portableOnly = await exportBackup(jsonRequest({}), oldEnv);
  const { sqlite: portableSqlite, env: portableEnv } = await createEnv(NEW_KEYS);
  const portableRestore = await driveRestore(portableEnv, { backup: portableOnly.backup, mode: 'replace', confirm: 'RESTORE', current_password: CURRENT_ADMIN_PASSWORD });
  assert.equal(portableRestore.ok, true);
  assert.match(String(portableRestore.warnings?.[0] || ''), /Turnstile/);
  const portableMeta = new Map(portableSqlite.prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]));
  assert.equal(portableMeta.get('turnstile_enabled'), '0');
  assert.equal(portableMeta.get('turnstile_site_key'), 'site-key-public');
  console.log('backup secret allowlist and re-encryption tests passed');
}

function jsonRequest(value) {
  return new Request('https://example.test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
}

function d1(database) {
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
      // D1 batches run inside a single transaction; mirror that so atomic
      // apply/rollback behavior is exercised by these tests.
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

function mockArchive() {
  return {
    objects: new Map(),
    async put(key, value) { this.objects.set(key, value); },
    async get(key) {
      const value = this.objects.get(key);
      if (value == null) return null;
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
      return { arrayBuffer: async () => bytes, size: bytes.byteLength };
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix));
      const offset = cursor ? Number(cursor) || 0 : 0;
      const pageKeys = keys.slice(offset, offset + limit);
      return { objects: pageKeys.map((key) => ({ key })), truncated: false };
    },
    async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key); },
  };
}

function toBase64(bytes) { return Buffer.from(bytes).toString('base64'); }
function fromBase64(value) { return new Uint8Array(Buffer.from(String(value), 'base64')); }

async function deriveMaterialKey(material, usages) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM', length: 256 }, false, usages);
}

function combinedCiphertext(iv, encrypted) {
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(encrypted), iv.length);
  return combined;
}

async function encryptSharedSecret(plaintext, material) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await deriveMaterialKey(material, ['encrypt']), new TextEncoder().encode(plaintext));
  return ENCRYPTED_SECRET_PREFIX + toBase64(combinedCiphertext(iv, encrypted));
}

async function decryptSharedSecret(ciphertext, material) {
  const combined = fromBase64(String(ciphertext).slice(ENCRYPTED_SECRET_PREFIX.length));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: combined.slice(0, 12) }, await deriveMaterialKey(material, ['decrypt']), combined.slice(12));
  return new TextDecoder().decode(plain);
}

async function encryptNqToken(token, material) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('NIE-SLA:nq-image-host-token:v1') }, await deriveMaterialKey(material, ['encrypt']), new TextEncoder().encode(token));
  return ENCRYPTED_SECRET_PREFIX + toBase64(combinedCiphertext(iv, encrypted));
}

async function decryptNqToken(ciphertext, material) {
  const combined = fromBase64(String(ciphertext).slice(ENCRYPTED_SECRET_PREFIX.length));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: combined.slice(0, 12), additionalData: new TextEncoder().encode('NIE-SLA:nq-image-host-token:v1') }, await deriveMaterialKey(material, ['decrypt']), combined.slice(12));
  return new TextDecoder().decode(plain);
}

async function encryptBackupPayload(value, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { algorithm: 'PBKDF2-SHA256+A256GCM', iterations: 100_000, salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) };
}

await main();
