import assert from 'node:assert/strict';
import { getAgentUpdatePolicy } from '../src/admin/settings.js';

let metadataFetches = 0;
globalThis.fetch = async (url) => {
  metadataFetches += 1;
  return String(url).endsWith('/bin/VERSION')
    ? new Response('v1.2.3\n')
    : new Response('abc  agent-linux-amd64\n');
};
const env = {
  AGENT_DOWNLOAD_BASE: 'https://release-cache-test.example',
  AGENT_RELEASE_CACHE_SEC: '300',
  DB: { prepare() { return { bind() { return this; }, async first() { return null; }, async run() { return { meta: { changes: 0 } }; } }; } },
};
const first = await getAgentUpdatePolicy(env);
assert.equal(first.latest_version, 'v1.2.3');
assert.match(first.manifest_sha256, /^[a-f0-9]{64}$/);
assert.equal(metadataFetches, 2, 'first policy poll reads VERSION and SHA256SUMS');
const second = await getAgentUpdatePolicy(env);
assert.equal(second.latest_version, first.latest_version);
assert.equal(second.manifest_sha256, first.manifest_sha256);
assert.equal(metadataFetches, 2, 'subsequent policy polls reuse cached immutable release metadata');
const disabled = await getAgentUpdatePolicy({ ...env, AGENT_RELEASE_CACHE_SEC: '0' });
assert.equal(disabled.latest_version, 'v1.2.3');
assert.equal(metadataFetches, 4, 'cache TTL 0 forces a fresh metadata read');
console.log('agent release metadata cache tests passed');
