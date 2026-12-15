import { createHash } from 'node:crypto';

export function assertSumsManifestPinned(manifestText, expectedSha256) {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('update-manifest.json is missing a valid sums_sha256 release pin');
  }
  const actual = createHash('sha256').update(String(manifestText || '')).digest('hex');
  if (actual !== expected) {
    throw new Error(`Release SHA256SUMS does not match update-manifest.json (expected ${expected}, got ${actual})`);
  }
  return actual;
}
