import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { createS3ArchiveFacade } from '../src/r2s3.js';
import { writeR2Json, updateR2JsonWithCas } from '../src/storage.js';

globalThis.crypto ||= webcrypto;

const encoder = new TextEncoder();
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

// Native R2 binding: the write path must ask R2 to verify the SHA-256 of the
// exact stored bytes, expose ETags for CAS, and translate a null conditional
// PUT into a structured conflict instead of silently treating it as persisted.
{
  const objects = new Map();
  const calls = [];
  const env = { ARCHIVE: {
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        etag: entry.etag,
        async arrayBuffer() { return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength); },
      };
    },
    async put(key, body, options) {
      calls.push({ key, body, options });
      const bytes = typeof body === 'string' ? encoder.encode(body) : new Uint8Array(body);
      const current = objects.get(key);
      const onlyIf = options?.onlyIf;
      if (onlyIf && typeof onlyIf === 'object') {
        if (onlyIf.etagMatches != null && (!current || current.etag !== onlyIf.etagMatches)) return null;
        if (onlyIf.etagDoesNotMatch === '*' && current) return null;
      }
      const etag = `native-${objects.size + calls.length}`;
      objects.set(key, { bytes, etag });
      return { size: bytes.byteLength, etag };
    },
  } };
  const first = await writeR2Json(env, 'native/a.json', { schema: 'test', value: '网络' }, { schema: 'test' });
  assert.equal(calls[0].options.sha256, sha256Hex(calls[0].body), 'native PUT must carry the SHA-256 of the encoded body');
  assert.equal(first.serverConfirmed, true);
  assert.ok(first.etag);
  const stale = await writeR2Json(env, 'native/a.json', { schema: 'test', value: 'stale' }, { schema: 'test' }, { onlyIf: { etagMatches: 'wrong-etag' } });
  assert.deepEqual(stale, { ok: false, conflict: true, key: 'native/a.json' });
  const updated = await updateR2JsonWithCas(env, 'native/a.json', (current) => ({ value: { ...current, value: 'new' } }), { metadata: { schema: 'test' } });
  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.equal(calls.at(-1).options.onlyIf.etagMatches, first.etag, 'CAS merge must condition on the ETag returned by the read');
}

// S3 facade: conditional PUT headers and Content-MD5 integrity must be signed,
// 412 must become a null result, and reads/heads must expose the ETag.
const originalFetch = globalThis.fetch;
const requests = [];
const objects = new Map();
try {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    const headers = init.headers || {};
    const body = typeof init.body === 'string'
      ? encoder.encode(init.body)
      : init.body instanceof Uint8Array
        ? init.body
        : new Uint8Array(0);
    requests.push({ method, url: url.toString(), headers, body });
    const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ''));
    if (method === 'PUT') {
      const current = objects.get(key);
      if (headers['if-match'] != null && (!current || current.etag !== headers['if-match'])) {
        return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      }
      if (headers['if-none-match'] === '*' && current) {
        return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      }
      const etag = `"s3-${objects.size + requests.length}"`;
      objects.set(key, { body, etag });
      return new Response('', { status: 200, headers: { etag } });
    }
    const entry = objects.get(key);
    if (!entry) return new Response('', { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(entry.body.byteLength), etag: entry.etag } });
    return new Response(entry.body, { status: 200, headers: { etag: entry.etag } });
  };
  const facade = createS3ArchiveFacade({
    R2_S3_ACCOUNT_ID: 'a'.repeat(32),
    R2_S3_BUCKET: 'test-bucket',
    R2_S3_ACCESS_KEY_ID: 'access-key',
    R2_S3_SECRET_ACCESS_KEY: 'secret-key',
    R2_S3_TIMEOUT_MS: 1_000,
  });
  const env = { ARCHIVE: facade };
  await updateR2JsonWithCas(env, 'rollups/day.json', () => ({ value: { schema: 'rollup-v1', hours: {} } }), { metadata: { schema: 'rollup-v1' } });
  const firstPut = requests.at(-1);
  assert.equal(firstPut.headers['content-md5'], createHash('md5').update(firstPut.body).digest('base64'), 'S3 PUT must carry Content-MD5 of the stored bytes');
  assert.match(firstPut.headers.authorization, /SignedHeaders=.*content-md5/);
  assert.equal(firstPut.headers['if-none-match'], '*', 'create-only CAS must send If-None-Match: *');
  const read = await facade.get('rollups/day.json');
  assert.equal(read.etag, objects.get('rollups/day.json').etag);
  const head = await facade.head('rollups/day.json');
  assert.equal(head.etag, objects.get('rollups/day.json').etag);
  const conflict = await facade.put('rollups/day.json', '{}', { onlyIf: { etagMatches: 'stale-etag' } });
  assert.equal(conflict, null, 'a 412 conditional PUT must behave like native R2 null');
  const conditionalPut = requests.at(-1);
  assert.equal(conditionalPut.headers['if-match'], 'stale-etag');
  assert.match(conditionalPut.headers.authorization, /SignedHeaders=.*if-match/);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(objects.get('rollups/day.json').body)), { schema: 'rollup-v1', hours: {} }, 'failed conditional PUT must not overwrite');
  const merged = await updateR2JsonWithCas(env, 'rollups/day.json', (current) => current
    ? { value: { ...current, hours: { ...current.hours, '1730000000': { raw_count: 1 } } } }
    : { skip: true }, { metadata: { schema: 'rollup-v1' } });
  assert.equal(merged.changed, true);
  assert.equal(merged.value.hours['1730000000'].raw_count, 1);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('r2 conditional write and checksum tests passed');
