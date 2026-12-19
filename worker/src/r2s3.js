import { clamp } from './utils.js';
import { parseJsonBytes } from './r2-body.js';

const cache = new WeakMap();
const ALGO = 'AWS4-HMAC-SHA256';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;

function awsEncode(value) {
  return encodeURIComponent(String(value ?? ''))
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalQuery(query = {}) {
  const pairs = Object.entries(query).map(([key, value]) => [awsEncode(key), awsEncode(value)]);
  pairs.sort((a, b) => codePointCompare(a[0], b[0]) || codePointCompare(a[1], b[1]));
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

// SigV4 canonical sorting is byte/code-point order, not locale collation.
function codePointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalHeaderValue(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function decodeXml(value) {
  return String(value || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#x2F;/gi, '/').replace(/&#x27;/gi, "'").replace(/&amp;/g, '&');
}

function md5(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const originalBits = input.byteLength * 8;
  const paddedLength = ((input.byteLength + 9 + 63) >>> 6) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(input);
  buffer[input.byteLength] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, originalBits >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(originalBits / 0x1_0000_0000), true);
  const shifts = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  const constants = Array.from({ length: 64 }, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 0x1_0000_0000) >>> 0);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  for (let offset = 0; offset < paddedLength; offset += 64) {
    const words = Array.from({ length: 16 }, (_, index) => view.getUint32(offset + index * 4, true));
    let a = a0; let b = b0; let c = c0; let d = d0;
    for (let index = 0; index < 64; index += 1) {
      let f; let g;
      if (index < 16) { f = (b & c) | (~b & d); g = index; }
      else if (index < 32) { f = (d & b) | (~d & c); g = (5 * index + 1) % 16; }
      else if (index < 48) { f = b ^ c ^ d; g = (3 * index + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * index) % 16; }
      const sum = (a + f + constants[index] + words[g]) >>> 0;
      const rotated = ((sum << shifts[index]) | (sum >>> (32 - shifts[index]))) >>> 0;
      a = d; d = c; c = b; b = (b + rotated) >>> 0;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const output = new Uint8Array(16);
  const outView = new DataView(output.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return output;
}

function base64For(value) {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function xmlEscape(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function byteLength(value, encoder) {
  if (typeof value === 'string') return encoder.encode(value).byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return Number(value?.size) || 0;
}

function bodyBytes(value, encoder) {
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

async function responseError(operation, response) {
  let detail = '';
  try { detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 240); } catch (_) {}
  return new Error(`S3 ${operation} failed (${response.status})${detail ? `: ${detail}` : ''}`);
}

export function withS3Archive(env) {
  if (!env || !env.ARCHIVE) return env;
  const accessKey = String(env.R2_S3_ACCESS_KEY_ID || '').trim();
  const secretKey = String(env.R2_S3_SECRET_ACCESS_KEY || '').trim();
  const accountId = String(env.R2_S3_ACCOUNT_ID || '').trim();
  if (!accessKey || !secretKey || !accountId) return env;
  const memo = cache.get(env);
  if (memo) return memo;
  // Keep the native binding available for read-heavy public history paths.
  // The S3 facade remains the write/compatibility plane, while native R2 reads
  // avoid turning a long multi-segment history request into dozens of fetches.
  const wrapped = {
    ...env,
    ARCHIVE_NATIVE: env.ARCHIVE,
    ARCHIVE: createS3ArchiveFacade({ ...env, R2_S3_ACCESS_KEY_ID: accessKey, R2_S3_SECRET_ACCESS_KEY: secretKey, R2_S3_ACCOUNT_ID: accountId }),
  };
  cache.set(env, wrapped);
  return wrapped;
}

export function createS3ArchiveFacade(env) {
  const host = `${String(env.R2_S3_ACCOUNT_ID).trim()}.r2.cloudflarestorage.com`;
  const bucket = String(env.R2_S3_BUCKET || 'nie-sla-archive').replace(/^\/+|\/+$/g, '');
  const accessKey = String(env.R2_S3_ACCESS_KEY_ID || '').trim();
  const secretKey = String(env.R2_S3_SECRET_ACCESS_KEY || '').trim();
  const region = 'auto';
  const encoder = new TextEncoder();
  const timeoutMs = clamp(Number(env.R2_S3_TIMEOUT_MS || DEFAULT_TIMEOUT_MS), 100, MAX_TIMEOUT_MS);

  async function hmacRaw(key, value) {
    const cryptoKey = await crypto.subtle.importKey('raw', typeof key === 'string' ? encoder.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(value)));
  }

  async function sha256Hex(data) {
    const digest = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? encoder.encode(data) : data);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function uriFor(key) {
    const path = String(key || '').replace(/^\/+/, '');
    return `/${awsEncode(bucket)}${path ? `/${path.split('/').map(awsEncode).join('/')}` : ''}`;
  }

  async function request(method, key, { query = {}, body = null, contentType = null, customMetadata = {}, extraHeaders = {} } = {}) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const date = amzDate.slice(0, 8);
    const payloadHash = 'UNSIGNED-PAYLOAD';
    const canonicalUri = uriFor(key);
    const sortedQuery = canonicalQuery(query);
    const requestHeaders = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) requestHeaders['content-type'] = contentType;
    for (const [name, value] of Object.entries(extraHeaders || {})) {
      const cleanName = String(name || '').trim().toLowerCase();
      if (!/^[a-z0-9-]{1,64}$/.test(cleanName) || value == null) continue;
      requestHeaders[cleanName] = String(value).replace(/[\r\n]/g, ' ').slice(0, 2048);
    }
    for (const [name, value] of Object.entries(customMetadata || {})) {
      const cleanName = String(name || '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{1,64}$/.test(cleanName) || value == null) continue;
      requestHeaders[`x-amz-meta-${cleanName}`] = String(value).replace(/[\r\n]/g, ' ').slice(0, 2048);
    }
    const canonicalHeaderEntries = Object.entries(requestHeaders)
      .map(([name, value]) => [name.toLowerCase(), canonicalHeaderValue(value)])
      .sort((a, b) => codePointCompare(a[0], b[0]));
    const canonicalHeaders = `${canonicalHeaderEntries.map(([name, value]) => `${name}:${value}`).join('\n')}\n`;
    const signedHeaders = canonicalHeaderEntries.map(([name]) => name).join(';');
    const canonicalRequest = [method, canonicalUri, sortedQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${date}/${region}/s3/aws4_request`;
    const stringToSign = [ALGO, amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
    const kDate = await hmacRaw(`AWS4${secretKey}`, date);
    const kRegion = await hmacRaw(kDate, region);
    const kService = await hmacRaw(kRegion, 's3');
    const kSigning = await hmacRaw(kService, 'aws4_request');
    const cryptoKey = await crypto.subtle.importKey('raw', kSigning, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(stringToSign)))].map(b => b.toString(16).padStart(2, '0')).join('');
    const authorization = `${ALGO} Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const headers = { ...requestHeaders, authorization };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${endpoint()}${canonicalUri}${sortedQuery ? `?${sortedQuery}` : ''}`, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`S3 ${method} ${key || '/'} timed out after ${timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function endpoint() { return `https://${host}`; }

  return {
    async put(key, body, opts = {}) {
      const contentType = opts?.httpMetadata?.contentType || 'application/octet-stream';
      const bytes = bodyBytes(body, encoder);
      const extraHeaders = { 'content-md5': base64For(md5(bytes)) };
      const onlyIf = opts?.onlyIf;
      if (onlyIf && typeof onlyIf === 'object') {
        if (onlyIf.etagMatches != null) extraHeaders['if-match'] = String(onlyIf.etagMatches);
        if (onlyIf.etagDoesNotMatch != null) extraHeaders['if-none-match'] = String(onlyIf.etagDoesNotMatch);
      }
      const res = await request('PUT', key, { body, contentType, customMetadata: opts?.customMetadata, extraHeaders });
      if (onlyIf && (res.status === 412 || res.status === 409)) return null;
      if (!res.ok) throw await responseError('put', res);
      const size = byteLength(body, encoder);
      const etag = res.headers?.get?.('etag') || null;
      return { size, etag, serverConfirmed: true };
    },
    async get(key) {
      const res = await request('GET', key);
      if (res.status === 404) return null;
      if (!res.ok) throw await responseError('get', res);
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const etag = res.headers?.get?.('etag') || null;
      return {
        arrayBuffer: async () => buffer,
        json: async () => parseJsonBytes(bytes),
        size: bytes.byteLength,
        etag,
        httpEtag: etag,
      };
    },
    async head(key) {
      const res = await request('HEAD', key);
      if (res.status === 404) return null;
      if (!res.ok) throw await responseError('head', res);
      const len = Number(res.headers.get('content-length') || 0);
      const etag = res.headers.get('etag') || null;
      return { size: len, etag, httpEtag: etag };
    },
    async delete(keys) {
      const list = (Array.isArray(keys) ? keys : [keys]).map(key => String(key || '')).filter(Boolean);
      // S3 DeleteObjects accepts up to 1000 keys per signed HTTP request. Doing
      // one DELETE per key multiplied a prefix cleanup into hundreds of Worker
      // subrequests; one batch keeps cleanup within the request budget.
      for (let offset = 0; offset < list.length; offset += 1000) {
        const chunk = list.slice(offset, offset + 1000);
        const xml = '<Delete><Quiet>true</Quiet>' + chunk.map(key => '<Object><Key>' + xmlEscape(key) + '</Key></Object>').join('') + '</Delete>';
        const body = encoder.encode(xml);
        const res = await request('POST', '', {
          query: { delete: '' },
          body,
          contentType: 'application/xml',
          extraHeaders: { 'content-md5': base64For(md5(body)) },
        });
        if (!res.ok && res.status !== 404) throw await responseError('delete', res);
        if (res.ok) {
          const text = await res.text().catch(() => '');
          const error = text.match(/<Error>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<Code>([\s\S]*?)<\/Code>/);
          if (error) throw new Error(`S3 delete failed for ${decodeXml(error[1])}: ${decodeXml(error[2])}`);
        }
      }
      return {};
    },
    async list({ prefix = '', cursor = undefined, limit = 1000 } = {}) {
      const query = { 'list-type': '2', prefix };
      if (cursor) query['continuation-token'] = cursor;
      query['max-keys'] = String(clamp(Number(limit) || 1000, 1, 1000));
      const res = await request('GET', '', { query });
      if (!res.ok) throw await responseError('list', res);
      const xml = await res.text();
      const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, content]) => ({
        key: decodeXml(content.match(/<Key>([\s\S]*?)<\/Key>/)?.[1] || ''),
        size: Number(content.match(/<Size>(\d+)<\/Size>/)?.[1] || 0),
        last_modified: content.match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1] || '',
      })).filter((object) => object.key);
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      const token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      return { objects, truncated, cursor: token ? decodeXml(token[1]) : undefined };
    },
  };
}
