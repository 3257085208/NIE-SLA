import assert from 'node:assert/strict';
import { deploymentWarnings } from '../src/deployment-warnings.js';

const missing = deploymentWarnings({});
assert.deepEqual(missing.map((item) => item.code), ['internal_cron_secret_missing', 'workers_dev_enabled']);

const hardened = deploymentWarnings({ INTERNAL_CRON_SECRET: 'configured-value', ALLOW_WORKERS_DEV: 'false' });
assert.deepEqual(hardened, []);
const zeroDisabled = deploymentWarnings({ INTERNAL_CRON_SECRET: 'configured-value', ALLOW_WORKERS_DEV: '0' });
assert.deepEqual(zeroDisabled, []);
assert.equal(JSON.stringify(deploymentWarnings({})).includes('configured-value'), false);
for (const warning of missing) {
  assert.equal(typeof warning.message, 'string');
  assert.ok(warning.message.length > 10);
}
console.log('deployment warnings tests passed');
