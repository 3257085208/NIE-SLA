import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { encryptionKeyStatus, migrateEncryptionMaterials } from '../src/encryption-maintenance.js';
import { encryptSecretValue, decryptSecretValue, ENCRYPTED_SECRET_PREFIX } from '../src/totp.js';

globalThis.crypto ||= webcrypto;

assert.deepEqual(encryptionKeyStatus({}), {
  ok: true,
  primary_configured: false,
  previous_configured: false,
  alert_dedicated_configured: false,
  snapshot_dedicated_configured: false,
});
assert.deepEqual(encryptionKeyStatus({
  TOTP_ENCRYPTION_KEY: 'primary-secret-value',
  PREVIOUS_ENCRYPTION_KEY: 'previous-secret-value',
  ALERT_ENCRYPTION_KEY: 'alert-secret-value',
  BACKUP_SNAPSHOT_KEY: 'snapshot-secret-value',
}), {
  ok: true,
  primary_configured: true,
  previous_configured: true,
  alert_dedicated_configured: true,
  snapshot_dedicated_configured: true,
});

const missing = await migrateEncryptionMaterials({ ADMIN_PASSWORD: 'must-not-become-primary' });
assert.equal(missing.ok, false);
assert.match(missing.error, /TOTP_ENCRYPTION_KEY/);
assert.equal(JSON.stringify(missing).includes('must-not-become-primary'), false);

const routes = await readFile(new URL('../src/routes.js', import.meta.url), 'utf8');
assert.match(routes, /path === '\/api\/security\/encryption'[^\n]+withAdmin/);
assert.match(routes, /path === '\/api\/security\/encryption\/migrate'[^\n]+withAdmin/);

const PRIMARY_KEY = 'maintenance-primary-key-that-is-long-enough';
const PREVIOUS_KEY = 'maintenance-previous-key-that-is-long-enough';
const LEGACY_TOKEN = 'cf-usage-legacy-token-1234567890abcdef';
const ROTATED_TOKEN = 'cf-usage-rotated-token-abcdef1234567890';

function migrationEnv(meta, extra = {}) {
  return {
    TOTP_ENCRYPTION_KEY: PRIMARY_KEY,
    ...extra,
    meta,
    DB: {
      prepare(sql) {
        let args = [];
        return {
          bind(...values) { args = values; return this; },
          async first() {
            if (/SELECT value FROM app_meta/i.test(sql)) {
              return meta.has(args[0]) ? { value: meta.get(args[0]) } : null;
            }
            return null;
          },
          async all() {
            // Only agent_credentials (empty here) uses .all() during maintenance.
            return { results: [] };
          },
          async run() {
            if (/INSERT INTO app_meta/i.test(sql)) {
              meta.set(args[0], String(args[1]));
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          },
        };
      },
    },
  };
}

// Missing / already-primary configurations are no-ops.
{
  const meta = new Map();
  const report = await migrateEncryptionMaterials(migrationEnv(meta));
  assert.equal(report.ok, true);
  assert.deepEqual(report.results.usage_actual, { total: 0, migrated: 0 });
  assert.equal(meta.size, 0);
}

// Legacy plaintext is encrypted in place with the primary long-term key.
{
  const meta = new Map([['cf_usage_api_token', LEGACY_TOKEN]]);
  const env = migrationEnv(meta);
  const report = await migrateEncryptionMaterials(env);
  assert.equal(report.ok, true);
  assert.deepEqual(report.results.usage_actual, { total: 1, migrated: 1 });
  assert.equal(JSON.stringify(report).includes(LEGACY_TOKEN), false, 'migration reports must not leak token plaintext');
  const stored = meta.get('cf_usage_api_token');
  assert.match(stored, /^enc:v1:/);
  assert.equal(stored.includes(LEGACY_TOKEN), false);
  const decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  assert.equal(decrypted.secret, LEGACY_TOKEN);
  assert.equal(decrypted.needsMigration, false);
  const again = await migrateEncryptionMaterials(env);
  assert.equal(again.ok, true);
  assert.deepEqual(again.results.usage_actual, { total: 1, migrated: 0 });
  assert.equal(meta.get('cf_usage_api_token'), stored, 'an already-primary ciphertext must be left untouched');
}

// A previous-key ciphertext is rewrapped under the primary key without changing plaintext.
{
  const oldCiphertext = await encryptSecretValue(ROTATED_TOKEN, { TOTP_ENCRYPTION_KEY: PREVIOUS_KEY });
  const meta = new Map([['cf_usage_api_token', oldCiphertext]]);
  const env = migrationEnv(meta, { PREVIOUS_ENCRYPTION_KEY: PREVIOUS_KEY });
  const report = await migrateEncryptionMaterials(env);
  assert.equal(report.ok, true);
  assert.deepEqual(report.results.usage_actual, { total: 1, migrated: 1 });
  const stored = meta.get('cf_usage_api_token');
  assert.notEqual(stored, oldCiphertext);
  assert.equal(stored.includes(ROTATED_TOKEN), false);
  const decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  assert.equal(decrypted.secret, ROTATED_TOKEN);
  assert.equal(decrypted.needsMigration, false);
}

// Incompatible or corrupted ciphertext must fail clearly, stay byte-identical, and not block other components.
for (const corrupt of ['enc:v1:not-valid-base64!', 'enc:v2:future-format']) {
  const meta = new Map([['cf_usage_api_token', corrupt]]);
  const env = migrationEnv(meta);
  const report = await migrateEncryptionMaterials(env);
  assert.equal(report.ok, false);
  assert.equal(report.results.usage_actual, undefined);
  const failure = report.errors.find((entry) => entry.component === 'usage_actual');
  assert.ok(failure, 'the usage_actual failure must be reported');
  assert.match(failure.error, /未修改原配置|不受支持/);
  assert.equal(meta.get('cf_usage_api_token'), corrupt, 'an undecryptable ciphertext must never be overwritten');
  assert.ok(report.results.turnstile, 'other migration components must still run');
}
console.log('encryption key rotation tests passed');
