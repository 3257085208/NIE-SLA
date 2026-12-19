import assert from 'node:assert/strict';
import { buildMetricPublicRollup } from '../src/public-history-rollups.js';

// Regression coverage for ROLLUP-08: bucket averages for optional temperature
// fields were divided by the count of every sample in the bucket, so samples
// that did not report the field diluted the value towards zero.
const ts = 1_730_000_010;
const rollup = buildMetricPublicRollup([
  { ts, cpu: 20, cpu_temp: 60 },
  { ts: ts + 1, cpu: 30, cpu_temp: 80 },
  { ts: ts + 2, cpu: 40 },
  { ts: ts + 3, cpu: 50, gpu_util: 50 },
]);
assert.equal(rollup.points.length, 1);
const point = rollup.points[0];
assert.equal(point.cpu, 35);
assert.equal(point.cpu_temp, 70, 'cpu_temp average must use only the two samples that reported it, not 140/4');
assert.equal(point.gpu_util, 50, 'gpu_util average must use only the sample that reported it');
assert.equal(rollup.raw_count, 4);
assert.equal(rollup.bucket_counts[String(rollup.points[0].ts)], 4);

// Sparse direct inputs still count only present numeric fields per key.
const sparse = buildMetricPublicRollup([{ ts, cpu: 10 }, { ts: ts + 1, mem: 40 }]);
assert.equal(sparse.points[0].cpu, 10);
assert.equal(sparse.points[0].mem, 40);
assert.equal(sparse.points[0].disk, 0);

console.log('public history metric rollup average tests passed');
