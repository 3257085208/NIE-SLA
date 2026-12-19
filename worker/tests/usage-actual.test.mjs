import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveUsageActualConfig, fetchActualUsage, getUsageActualConfig } from '../src/admin/usage-actual.js';
import { encryptSecretValue, decryptSecretValue, ENCRYPTED_SECRET_PREFIX } from '../src/totp.js';

// Placeholder ids only. This test ships to the public repository and the
// public-repo safety scan rejects real Cloudflare account/database UUIDs.
const OWN_DB_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_DB_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_TAG = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN = 'tok_abcdefgh12345678';
const ALT_ACCOUNT_TAG = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ALT_TOKEN = 'tok_alt_abcdefgh12345678';
const USAGE_ENCRYPTION_KEY = 'usage-actual-test-key-that-is-long-enough';

function mockEnv(extra = {}) {
  const meta = new Map();
  const row = (value) => ({ value });
  return {
    meta,
    TOTP_ENCRYPTION_KEY: USAGE_ENCRYPTION_KEY,
    ...extra,
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            this.args = args;
            return this;
          },
          async first() {
            if (sql.includes('SELECT value FROM app_meta')) {
              return meta.has(this.args[0]) ? row(meta.get(this.args[0])) : null;
            }
            return null;
          },
          async run() {
            if (sql.includes('INSERT INTO app_meta')) {
              meta.set(this.args[0], this.args[1]);
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    },
  };
}

let fetchCalls = [];

function installFetch(d1Groups, r2Groups = [
  { dimensions: { actionType: 'PutObject' }, sum: { requests: 9 } },
  { dimensions: { actionType: 'GetObject' }, sum: { requests: 90 } },
]) {
  fetchCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), authorization: init.headers?.authorization || '', body: String(init.body || '') });
    return {
      ok: true,
      json: async () => ({
      data: {
        viewer: {
          accounts: [{
            workers: [{ sum: { requests: 777, errors: 0 } }],
            d1: d1Groups,
            durableObjects: [{ sum: { requests: 123, wallTime: 456_000_000 } }],
            durableObjectsDuration: [{ sum: { duration: 12_345 } }],
            r2: r2Groups,
          }],
        },
      },
      }),
    };
  };
}

const BOTH_GROUPS = [
  {
    dimensions: { databaseId: OWN_DB_ID },
    sum: { rowsWritten: 42, rowsRead: 4200, readQueries: 100, writeQueries: 10 },
  },
  {
    dimensions: { databaseId: SECOND_DB_ID },
    sum: { rowsWritten: 7, rowsRead: 700, readQueries: 20, writeQueries: 5 },
  },
];

const SINGLE_GROUP = [BOTH_GROUPS[0]];

test('save then read keeps the token (round-trip)', async () => {
  installFetch(BOTH_GROUPS);
  const env = mockEnv();
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const stored = env.meta.get('cf_usage_api_token');
  assert.match(stored, /^enc:v1:/, 'the API token must be encrypted at rest');
  assert.equal(stored.includes(TOKEN), false, 'the raw API token must not be persisted');
  const config = await getUsageActualConfig(env);
  assert.equal(config.configured, true);
  assert.equal(config.account_tag, ACCOUNT_TAG);
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, true, `expected ok, got: ${JSON.stringify(result)}`);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].authorization, `Bearer ${TOKEN}`);
  assert.equal(JSON.stringify(result).includes(TOKEN), false, 'usage responses and cache data must not contain the token');
  assert.equal(result.actual.d1_rows_written, 49);
  assert.equal(result.actual.d1_queries, 135);
  assert.equal(result.actual_account.d1_rows_written, 49);
  assert.equal(result.actual_account.d1_queries, 135);
  assert.equal(result.d1_scope, 'account');
  assert.deepEqual(result.d1_by_database.map((row) => row.database_id), [OWN_DB_ID, SECOND_DB_ID]);
  assert.equal(result.actual.do_wall_time_sec, 456);
  assert.equal(result.actual.do_duration_gbs, 12_345);
  assert.equal(result.actual.workers_calls, 777);
  assert.equal(result.actual.r2_class_a, 9);
  assert.equal(result.actual.r2_class_b, 90);
  assert.equal(result.actual.r2_requests, 99);
});

test('configured USAGE_D1_DATABASE_IDS filters the own-database total', async () => {
  installFetch(BOTH_GROUPS);
  const env = mockEnv({ USAGE_D1_DATABASE_IDS: ` ${OWN_DB_ID} , ` });
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, true);
  assert.equal(result.actual.d1_rows_written, 42);
  assert.equal(result.actual.d1_queries, 110);
  assert.equal(result.actual_account.d1_rows_written, 49);
  assert.equal(result.d1_scope, 'configured');
  assert.deepEqual(result.d1_database_ids, [OWN_DB_ID]);
});

test('R2 actual usage separates Class A, Class B, free and unclassified operations', async () => {
  // https://developers.cloudflare.com/r2/pricing/ : HeadBucket/UsageSummary
  // are Class B, PutBucket/ListParts are Class A, and deletes plus
  // AbortMultipartUpload are free. Unknown future action names must not be
  // guessed into a billable class.
  installFetch(SINGLE_GROUP, [
    { dimensions: { actionType: 'HeadBucket' }, sum: { requests: 5 } },
    { dimensions: { actionType: 'UsageSummary' }, sum: { requests: 4 } },
    { dimensions: { actionType: 'PutBucket' }, sum: { requests: 2 } },
    { dimensions: { actionType: 'ListParts' }, sum: { requests: 11 } },
    { dimensions: { actionType: 'DeleteObject' }, sum: { requests: 7 } },
    { dimensions: { actionType: 'DeleteObjects' }, sum: { requests: 2 } },
    { dimensions: { actionType: 'DeleteBucket' }, sum: { requests: 1 } },
    { dimensions: { actionType: 'AbortMultipartUpload' }, sum: { requests: 3 } },
    { dimensions: { actionType: 'FutureUnclassifiedOperation' }, sum: { requests: 6 } },
  ]);
  const env = mockEnv();
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, true);
  assert.equal(result.actual.r2_class_a, 13, 'only stocked/bucket-mutating Class A operations are billed as A');
  assert.equal(result.actual.r2_class_b, 9, 'HeadBucket and UsageSummary are Class B, not Class A');
  assert.equal(result.actual.r2_requests, 41, 'total requests still include free and unclassified operations');
});

test('single-database accounts fall back to that database', async () => {
  installFetch(SINGLE_GROUP);
  const env = mockEnv();
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, true);
  assert.equal(result.actual.d1_rows_written, 42);
  assert.equal(result.d1_scope, 'single');
  assert.deepEqual(result.d1_database_ids, [OWN_DB_ID]);
});

test('quota-day mode reports the current UTC day and a day-end projection', async () => {
  installFetch(BOTH_GROUPS);
  const env = mockEnv();
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const result = await fetchActualUsage(env, 24, { quotaDay: true });
  assert.equal(result.ok, true);
  assert.equal(result.window_mode, 'utc-day');
  assert.match(result.day_start, /T00:00:00Z$/);
  assert.ok(result.window_hours > 0 && result.window_hours <= 24);
  assert.ok(result.projection.workers_calls >= result.actual.workers_calls);
  assert.ok(result.projection.do_duration_gbs >= result.actual.do_duration_gbs);
  assert.ok(Math.abs(result.projection.do_duration_gbs - result.actual.do_duration_gbs * 24 / result.window_hours) <= 50);
});

test('quota-day projection uses the reported window precision at a fixed instant', async () => {
  installFetch(BOTH_GROUPS);
  const env = mockEnv();
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const now = Date.UTC(2026, 0, 1, 0, 5, 0);
  const result = await fetchActualUsage(env, 24, { quotaDay: true, now });
  assert.equal(result.ok, true);
  assert.equal(result.window_hours, 0.08, 'five minutes after UTC midnight must be reported as 0.08 hours');
  assert.equal(result.projection.do_duration_gbs, Math.round(result.actual.do_duration_gbs * 24 / result.window_hours));
  assert.equal(result.projection.workers_calls, Math.round(result.actual.workers_calls * 24 / result.window_hours));
});

test('unconfigured account reports a clear error, not a crash', async () => {
  const result = await fetchActualUsage(mockEnv(), 24);
  assert.equal(result.ok, false);
  assert.match(result.error, /尚未配置/);
});

test('invalid account id is rejected on save', async () => {
  await assert.rejects(() => saveUsageActualConfig(mockEnv(), { apiToken: TOKEN, accountTag: 'nothex' }), /Account ID/);
});

test('save refuses to fall back to plaintext when the long-term key is missing', async () => {
  const env = mockEnv({ TOTP_ENCRYPTION_KEY: '' });
  await assert.rejects(
    () => saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG }),
    /TOTP_ENCRYPTION_KEY/,
  );
  assert.equal(env.meta.has('cf_usage_api_token'), false);
  assert.equal(env.meta.has('cf_usage_account_tag'), false);
});

test('legacy plaintext token is readable and opportunistically upgraded on fetch', async () => {
  installFetch(SINGLE_GROUP);
  const env = mockEnv();
  env.meta.set('cf_usage_api_token', ALT_TOKEN);
  env.meta.set('cf_usage_account_tag', ALT_ACCOUNT_TAG);
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, true, `expected ok, got: ${JSON.stringify(result)}`);
  assert.equal(fetchCalls.at(-1).authorization, `Bearer ${ALT_TOKEN}`);
  const stored = env.meta.get('cf_usage_api_token');
  assert.match(stored, /^enc:v1:/);
  assert.equal(stored.includes(ALT_TOKEN), false);
  const decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  assert.equal(decrypted.secret, ALT_TOKEN);
  assert.equal(decrypted.needsMigration, false);
});

test('getUsageActualConfig upgrades legacy plaintext without breaking keyless legacy reads', async () => {
  const env = mockEnv();
  env.meta.set('cf_usage_api_token', ALT_TOKEN);
  env.meta.set('cf_usage_account_tag', ALT_ACCOUNT_TAG);
  const config = await getUsageActualConfig(env);
  assert.deepEqual(config, { configured: true, account_tag: ALT_ACCOUNT_TAG });
  assert.match(env.meta.get('cf_usage_api_token'), /^enc:v1:/);

  const keyless = mockEnv({ TOTP_ENCRYPTION_KEY: '' });
  keyless.meta.set('cf_usage_api_token', ALT_TOKEN);
  keyless.meta.set('cf_usage_account_tag', ALT_ACCOUNT_TAG);
  assert.deepEqual(await getUsageActualConfig(keyless), { configured: true, account_tag: ALT_ACCOUNT_TAG });
  assert.equal(keyless.meta.get('cf_usage_api_token'), ALT_TOKEN, 'a keyless legacy deployment must still be able to read its token');
});

test('previous-key ciphertext is read and rewrapped with the primary key', async () => {
  installFetch(SINGLE_GROUP);
  const previousKey = 'previous-usage-key-that-is-long-enough';
  const currentKey = 'current-usage-key-that-is-long-enough';
  const rotatedToken = 'tok_rotated_abcdefgh12345678';
  const rotatedAccountTag = 'cccccccccccccccccccccccccccccccc';
  const oldCiphertext = await encryptSecretValue(rotatedToken, { TOTP_ENCRYPTION_KEY: previousKey });
  const env = mockEnv({ TOTP_ENCRYPTION_KEY: currentKey, PREVIOUS_ENCRYPTION_KEY: previousKey });
  env.meta.set('cf_usage_api_token', oldCiphertext);
  env.meta.set('cf_usage_account_tag', rotatedAccountTag);
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, true, `expected ok, got: ${JSON.stringify(result)}`);
  assert.equal(result.cached, undefined);
  assert.equal(fetchCalls.at(-1).authorization, `Bearer ${rotatedToken}`);
  const stored = env.meta.get('cf_usage_api_token');
  assert.notEqual(stored, oldCiphertext);
  assert.match(stored, /^enc:v1:/);
  const decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  assert.equal(decrypted.secret, rotatedToken);
  assert.equal(decrypted.needsMigration, false);
});

test('undecryptable ciphertext fails closed without fetching or overwriting it', async () => {
  installFetch(SINGLE_GROUP);
  const env = mockEnv();
  const corrupt = 'enc:v1:this-is-not-a-valid-ciphertext';
  env.meta.set('cf_usage_api_token', corrupt);
  env.meta.set('cf_usage_account_tag', ALT_ACCOUNT_TAG);
  const result = await fetchActualUsage(env, 24);
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.match(result.error, /无法解密/);
  assert.equal(fetchCalls.length, 0);
  assert.equal(env.meta.get('cf_usage_api_token'), corrupt);
  await assert.rejects(() => getUsageActualConfig(env), /无法解密/);
});

test('cache is scoped to the deployment account/token config and returns defensive copies', async () => {
  installFetch(BOTH_GROUPS);
  const env = mockEnv();
  await saveUsageActualConfig(env, { apiToken: TOKEN, accountTag: ACCOUNT_TAG });
  const first = await fetchActualUsage(env, 24);
  assert.equal(first.cached, undefined);
  assert.equal(first.actual.d1_rows_written, 49);
  const expectedWorkersProjection = first.projection.workers_calls;
  first.actual.d1_rows_written = 999_999;
  first.projection.workers_calls = 999_999;
  first.d1_by_database[0].database_id = 'mutated-by-caller';
  const cached = await fetchActualUsage(env, 24);
  assert.equal(cached.cached, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(cached.actual.d1_rows_written, 49, 'mutating a returned result must not poison nested cache data');
  assert.equal(cached.projection.workers_calls, expectedWorkersProjection);
  assert.equal(cached.d1_by_database[0].database_id, OWN_DB_ID);

  const scoped = { ...env, USAGE_D1_DATABASE_IDS: OWN_DB_ID };
  const scopedResult = await fetchActualUsage(scoped, 24);
  assert.equal(scopedResult.cached, undefined, 'D1 scope changes must not reuse another scope result');
  assert.equal(scopedResult.d1_scope, 'configured');
  assert.equal(scopedResult.actual.d1_rows_written, 42);

  // Simulate another isolate updating D1 directly without calling save().
  env.meta.set('cf_usage_api_token', await encryptSecretValue(ALT_TOKEN, env));
  env.meta.set('cf_usage_account_tag', ALT_ACCOUNT_TAG);
  installFetch(SINGLE_GROUP);
  const switched = await fetchActualUsage(env, 24);
  assert.equal(switched.cached, undefined, 'a new token/account must not receive the previous account cache');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].authorization, `Bearer ${ALT_TOKEN}`);
  assert.match(fetchCalls[0].body, new RegExp(ALT_ACCOUNT_TAG));
  assert.equal(switched.d1_scope, 'single');
});
