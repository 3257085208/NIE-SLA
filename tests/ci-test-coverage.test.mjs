import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const runner = readFileSync(path.join(root, 'test.sh'), 'utf8');
const registered = new Set(
  [...runner.matchAll(/run_check[^\n]*\bnode\b[^\n]*worker\/tests\/([A-Za-z0-9._-]+\.test\.mjs)/g)]
    .map(match => match[1]),
);
const existing = readdirSync(path.join(root, 'worker', 'tests'))
  .filter(name => name.endsWith('.test.mjs'))
  .sort();
const missing = existing.filter(name => !registered.has(name));
assert.deepEqual(
  missing,
  [],
  `worker regression tests exist but are never executed by test.sh/CI: ${missing.join(', ')}`,
);
for (const critical of ['finance-summary.test.mjs', 'usage-actual.test.mjs', 'usage-capacity.test.mjs', 'usage-estimate.test.mjs', 'usage-inputs.test.mjs']) {
  assert.ok(registered.has(critical), `critical finance/usage regression must remain registered: ${critical}`);
}

const publicCi = readFileSync(path.join(root, '.github', 'workflows', 'public-ci.yml'), 'utf8');
assert.match(publicCi, /run:\s*bash \.\/test\.sh/, 'public CI must run test.sh');
assert.match(publicCi, /pnpm run build && pnpm test/, 'public CI must still run build and root tests');
assert.match(runner, /all worker regression tests are registered/, 'test.sh must enforce its own worker test inventory');
console.log(`CI test coverage passed (${existing.length} worker test files registered)`);
