import { ApiError } from '../auth.js';
import { sha256Hex } from '../utils.js';
import { encryptSecretValue, decryptSecretValue, ENCRYPTED_SECRET_PREFIX } from '../totp.js';
import { getMeta, setMeta } from './settings.js';

const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const CONFIG_TOKEN_KEY = 'cf_usage_api_token';
const CONFIG_ACCOUNT_KEY = 'cf_usage_account_tag';
const CACHE_TTL_MS = 10 * 60 * 1000;

let cache = null;

export async function getUsageActualConfig(env) {
  const [token, accountTag] = await Promise.all([
    readUsageToken(env),
    getMeta(env, CONFIG_ACCOUNT_KEY),
  ]);
  return { configured: Boolean(token && accountTag), account_tag: accountTag || null };
}

export async function saveUsageActualConfig(env, { apiToken, accountTag }) {
  const token = String(apiToken || '').trim();
  const tag = String(accountTag || '').trim().replace(/[^0-9a-f]/gi, '');
  if (!/^[0-9a-f]{32,64}$/i.test(tag)) throw new ApiError(400, 'Account ID 必须是 32 位十六进制');
  if (token.length < 20 || /\s/.test(token)) throw new ApiError(400, 'API Token 格式无效');
  const encryptedToken = await encryptSecretValue(token, env);
  await setMeta(env, CONFIG_TOKEN_KEY, encryptedToken);
  await setMeta(env, CONFIG_ACCOUNT_KEY, tag);
  cache = null;
  return { ok: true, configured: true, account_tag: tag };
}

async function readUsageToken(env) {
  const stored = String(await getMeta(env, CONFIG_TOKEN_KEY) || '').trim();
  if (!stored) return '';
  if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) {
    // Deployments before v1.1.120 stored this token as plaintext.  Upgrade on
    // read when possible, but keep serving it if a legacy deployment has not
    // configured the long-term encryption key yet.
    await opportunisticallyUpgradeToken(env, stored);
    return stored;
  }
  let decrypted;
  try {
    decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  } catch (_) {
    throw new Error('Cloudflare API Token 无法解密，请检查 TOTP_ENCRYPTION_KEY 或重新保存配置');
  }
  const token = String(decrypted?.secret || '').trim();
  if (token && decrypted?.needsMigration) await opportunisticallyUpgradeToken(env, token);
  return token;
}

async function opportunisticallyUpgradeToken(env, token) {
  try {
    await setMeta(env, CONFIG_TOKEN_KEY, await encryptSecretValue(token, env));
  } catch (_) {
    // Missing primary material or a transient D1 write failure must not make a
    // compatible legacy token unreadable. A later read will retry the upgrade.
  }
}

export async function migrateUsageActualEncryption(env) {
  if (!String(env?.TOTP_ENCRYPTION_KEY || '').trim()) throw new Error('缺少 TOTP_ENCRYPTION_KEY');
  const stored = String(await getMeta(env, CONFIG_TOKEN_KEY) || '').trim();
  if (!stored) return { total: 0, migrated: 0 };
  if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) {
    if (stored.startsWith('enc:')) throw new Error('Cloudflare API Token 密文格式不受支持，未修改原配置');
    await setMeta(env, CONFIG_TOKEN_KEY, await encryptSecretValue(stored, env));
    cache = null;
    return { total: 1, migrated: 1 };
  }
  let decrypted;
  try {
    decrypted = await decryptSecretValue(stored.slice(ENCRYPTED_SECRET_PREFIX.length), env);
  } catch (_) {
    throw new Error('Cloudflare API Token 密文无法解密，未修改原配置');
  }
  if (!decrypted?.needsMigration) return { total: 1, migrated: 0 };
  const token = String(decrypted.secret || '').trim();
  if (!token) throw new Error('Cloudflare API Token 密文内容为空，未修改原配置');
  await setMeta(env, CONFIG_TOKEN_KEY, await encryptSecretValue(token, env));
  cache = null;
  return { total: 1, migrated: 1 };
}

async function gql(token, query, variables) {
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`Cloudflare API HTTP ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors.map((error) => error.message).join('; ').slice(0, 300));
  return body.data;
}

export async function fetchActualUsage(env, hours = 24, options = {}) {
  const quotaDay = options?.quotaDay === true;
  let token, accountTag;
  try {
    token = await readUsageToken(env);
    accountTag = await getMeta(env, CONFIG_ACCOUNT_KEY);
  } catch (configError) {
    return { ok: false, error: `读取配置失败（请重试）：${configError.message}`, retryable: true };
  }
  if (!token || !accountTag) return { ok: false, error: '尚未配置 Cloudflare API Token，请先在上方保存' };
  // Tests and callers can pin the evaluation instant.  Production omits it and
  // uses the wall clock; keeping the value explicit also guarantees that the
  // projection and the reported window_hours are derived from the same instant.
  const now = Number.isFinite(Number(options?.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now();
  const tokenFingerprint = await sha256Hex(`${accountTag}\n${token}`);
  const configuredD1 = String(env.USAGE_D1_DATABASE_IDS || '');
  const cacheKey = `${quotaDay ? 'day' : 'hours'}:${hours}:${accountTag}:${tokenFingerprint}:${configuredD1}`;
  if (cache?.key === cacheKey && cache.expiresAt > now) return { ok: true, ...cloneUsageData(cache.data), cached: true };

  const dayStartMs = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const windowStartMs = quotaDay ? dayStartMs : now - Math.min(168, Math.max(1, hours)) * 3_600_000;
  const elapsedHours = Math.max(0.01, (now - windowStartMs) / 3_600_000);
  // Report the same precision that the projection uses.  Previously the result
  // exposed a two-decimal window while the projection used the raw sub-second
  // elapsed value, so a page computing actual * 24 / window_hours disagreed
  // with the server by hundreds of GB-seconds just after the UTC midnight roll.
  // For rolling windows the requested hours are the semantic window; for
  // quota-day mode the elapsed UTC-day hours are rounded once and reused.
  const windowHours = quotaDay
    ? Math.max(0.01, Math.round(elapsedHours * 100) / 100)
    : Math.min(168, Math.max(1, Number(hours)));
  const since = new Date(windowStartMs).toISOString().slice(0, 19) + 'Z';
  const until = new Date(now).toISOString().slice(0, 19) + 'Z';
  const window = `datetime_geq: "${since}", datetime_lt: "${until}"`;

  const data = await gql(token, `query {
    viewer {
      accounts(filter: { accountTag: "${accountTag}" }) {
        workers: workersInvocationsAdaptive(limit: 10000, filter: { ${window} }) {
          sum { requests errors }
        }
        d1: d1AnalyticsAdaptiveGroups(limit: 100, filter: { ${window} }) {
          dimensions { databaseId }
          sum { rowsWritten rowsRead readQueries writeQueries }
        }
        durableObjects: durableObjectsInvocationsAdaptiveGroups(limit: 1, filter: { ${window} }) {
          sum { requests wallTime }
        }
        durableObjectsDuration: durableObjectsPeriodicGroups(limit: 1, filter: { ${window} }) {
          sum { duration }
        }
        r2: r2OperationsAdaptiveGroups(limit: 50, filter: { ${window} }) {
          dimensions { actionType }
          sum { requests }
        }
      }
    }
  }`).catch((error) => { throw new ApiError(502, `GraphQL 查询失败：${error.message}`); });

  const account = data?.viewer?.accounts?.[0] || {};
  const sumOf = (group) => (Array.isArray(group) ? group[0]?.sum : group?.sum) || {};
  const sumAll = (group, key) => (Array.isArray(group) ? group : [group])
    .reduce((total, item) => total + Number(item?.sum?.[key] || 0), 0);
  // Never hard-code a deployment's D1 database id here: this module ships to
  // the public repository. USAGE_D1_DATABASE_IDS is optional; when it is not
  // configured the account-wide D1 total is reported (the D1 free quota itself
  // is account-level), or the single database when the account owns exactly one.
  const configuredD1Ids = String(env.USAGE_D1_DATABASE_IDS || '')
    .split(',').map((value) => value.trim()).filter(Boolean);
  const d1Groups = Array.isArray(account.d1) ? account.d1 : [account.d1];
  const singleD1Id = d1Groups.length === 1 ? String(d1Groups[0]?.dimensions?.databaseId || '') : '';
  const ownD1Ids = configuredD1Ids.length
    ? configuredD1Ids
    : (singleD1Id ? [singleD1Id] : []);
  const d1Total = { rowsWritten: 0, rowsRead: 0, readQueries: 0, writeQueries: 0 };
  const d1Own = { rowsWritten: 0, rowsRead: 0, readQueries: 0, writeQueries: 0 };
  const d1ByDatabase = [];
  for (const group of d1Groups) {
    const sum = group?.sum || {};
    const row = {
      database_id: String(group?.dimensions?.databaseId || ''),
      rows_written: Number(sum.rowsWritten || 0),
      rows_read: Number(sum.rowsRead || 0),
      read_queries: Number(sum.readQueries || 0),
      write_queries: Number(sum.writeQueries || 0),
    };
    d1ByDatabase.push(row);
    for (const key of Object.keys(d1Total)) d1Total[key] += Number(sum[key] || 0);
    if (ownD1Ids.includes(row.database_id)) {
      for (const key of Object.keys(d1Own)) d1Own[key] += Number(sum[key] || 0);
    }
  }
  const d1 = ownD1Ids.length ? d1Own : d1Total;
  const durable = sumOf(account.durableObjects);
  const durableDuration = sumOf(account.durableObjectsDuration);
  // Cloudflare R2 pricing operation classes (developers.cloudflare.com/r2/pricing).
  // DeleteObject(s)/DeleteBucket/AbortMultipartUpload are free; HeadBucket is
  // Class B. Keep unrecognized operation names out of both billable classes.
  const r2ClassA = new Set([
    'ListBuckets', 'PutBucket', 'ListObjects', 'ListObjectsV2', 'PutObject', 'CopyObject',
    'CompleteMultipartUpload', 'CreateMultipartUpload', 'LifecycleStorageTierTransition',
    'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts',
    'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration',
  ]);
  const r2ClassB = new Set([
    'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary',
    'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors', 'GetBucketLifecycleConfiguration',
  ]);
  let r2A = 0;
  let r2B = 0;
  let r2Requests = 0;
  for (const group of Array.isArray(account.r2) ? account.r2 : [account.r2]) {
    const type = String(group?.dimensions?.actionType || '');
    const count = Number(group?.sum?.requests || 0);
    r2Requests += count;
    if (r2ClassA.has(type)) r2A += count;
    else if (r2ClassB.has(type)) r2B += count;
  }
  const actual = {
    workers_calls: sumAll(account.workers, 'requests'),
    d1_rows_written: Number(d1.rowsWritten || 0),
    d1_rows_read: Number(d1.rowsRead || 0),
    d1_queries: Number(d1.readQueries || 0) + Number(d1.writeQueries || 0),
    do_requests: Number(durable.requests || 0),
    do_wall_time_sec: Math.round(Number(durable.wallTime || 0) / 1_000_000),
    do_duration_gbs: Number(durableDuration.duration || 0),
    r2_class_a: r2A,
    r2_class_b: r2B,
    r2_requests: r2Requests,
  };
  const projection = {};
  for (const [key, value] of Object.entries(actual)) {
    if (key === 'do_wall_time_sec') continue;
    projection[key] = Math.round(Number(value || 0) * 24 / windowHours);
  }
  const result = {
    window_mode: quotaDay ? 'utc-day' : 'rolling',
    window_hours: windowHours,
    day_start: quotaDay ? since : null,
    projection,
    actual,
    d1_scope: configuredD1Ids.length ? 'configured' : (singleD1Id ? 'single' : 'account'),
    d1_database_ids: ownD1Ids,
    d1_by_database: d1ByDatabase,
    actual_account: {
      d1_rows_written: d1Total.rowsWritten,
      d1_rows_read: d1Total.rowsRead,
      d1_queries: d1Total.readQueries + d1Total.writeQueries,
    },
    unavailable: ['DO SQLite 行写入（GraphQL 未暴露，请在控制台查看）'],
    fetched_at: Math.floor(now / 1000),
  };
  cache = { key: cacheKey, hours, expiresAt: now + CACHE_TTL_MS, data: cloneUsageData(result) };
  return { ok: true, ...cloneUsageData(result) };
}

function cloneUsageData(value) {
  return JSON.parse(JSON.stringify(value));
}
