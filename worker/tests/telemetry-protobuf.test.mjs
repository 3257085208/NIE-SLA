import assert from 'node:assert/strict';
import { decodeAgentMetricsProtobuf } from '../src/telemetry-protobuf.js';

const metrics = concat([
  stringField(1, 'node-a'),
  varintField(2, 17),
  varintField(3, 29),
  fixedField(4, 12.5),
  messageField(5, [
    varintField(1, 4096), varintField(2, 2048), fixedField(3, 50),
    messageField(4, [varintField(1, 1024), varintField(2, 128), fixedField(3, 12.5)]),
  ]),
  messageField(6, [fixedField(1, 1.1), fixedField(2, 2.2), fixedField(3, 3.3)]),
  messageField(7, [fixedField(1, 100), fixedField(2, 50), fixedField(3, 50), fixedField(4, 50)]),
  messageField(8, [fixedField(1, 10), fixedField(2, 20), varintField(3, 1000), varintField(4, 2000), varintField(5, 3), varintField(6, 4)]),
  messageField(9, [fixedField(1, 30), fixedField(2, 40)]),
  varintField(10, 12345),
  messageField(11, [messageField(1, [fixedField(1, 1), fixedField(2, 2), fixedField(3, 0.5)])]),
  messageField(12, [
    varintField(1, 1700000000), fixedField(2, 10), fixedField(3, 20), fixedField(4, 30),
    fixedField(5, 1), fixedField(6, 2), fixedField(7, 3), varintField(8, 4), varintField(9, 5),
    fixedField(10, 6), fixedField(11, 7), fixedField(12, 45),
  ]),
  messageField(13, [
    stringField(1, 'CPU'), varintField(2, 4), varintField(3, 2), stringField(4, 'x86_64'),
    varintField(5, 8192), varintField(6, 1024), fixedField(7, 80), stringField(8, 'Linux'),
    stringField(9, '6.1'), stringField(10, 'kvm'), stringField(11, 'GPU'), varintField(12, 1),
    varintField(13, 1), fixedField(14, 55), messageField(20, [stringField(1, 't1'), stringField(2, 'CPU'), stringField(3, 'thermal'), fixedField(4, 55)]),
  ]),
  messageField(14, [
    stringField(1, 'dns'), varintField(2, 1700000000),
    messageField(3, [varintField(1, 0), varintField(3, 0)]),
    messageField(3, [varintField(1, 20), fixedField(2, 8.5), varintField(3, 1)]),
  ]),
  messageField(15, [
    stringField(1, 'vless-main'), stringField(2, 'VLESS main'), stringField(3, 'vless'),
    varintField(4, 1700000001), fixedField(5, 42.7), varintField(6, 1),
    stringField(7, 'canary'), varintField(9, 12), varintField(10, 31), varintField(11, 43),
  ]),
]);

const frame = concat([
  varintField(1, 1),
  stringField(2, 'agent-a'),
  stringField(3, 'Agent A'),
  stringField(4, 'v1.1.22'),
  bytesField(5, new TextEncoder().encode('{"protocol":1}')),
  messageField(6, metrics),
  messageField(7, [varintField(1, 73400320)]),
]);

const decoded = decodeAgentMetricsProtobuf(frame);
// Additive envelope field 7 mirrors the JSON payload's top-level
// agent_process.rss_bytes. Before this was encoded, protobuf WSS reports
// silently dropped the Agent's self-reported RSS, so the metric_agent_rss
// alert could never fire for protobuf-configured Agents.
assert.deepEqual(decoded.agent_process, { rss_bytes: 73400320 });
// Older Agents that do not send field 7 remain valid and normalize to null.
const decodedWithoutProcess = decodeAgentMetricsProtobuf(concat([
  varintField(1, 1),
  stringField(2, 'agent-a'),
  messageField(6, metrics),
]));
assert.equal(decodedWithoutProcess.agent_process, null);
assert.equal(decoded.agent_id, 'agent-a');
assert.equal(decoded.agent_label, 'Agent A');
assert.equal(decoded.agent_version, 'v1.1.22');
assert.deepEqual(decoded.capabilities, { protocol: 1 });
assert.equal(decoded.metrics.hostname, 'node-a');
assert.equal(decoded.metrics.memory.swap.used_mb, 128);
assert.equal(decoded.metrics.stats.cpu.max, 2);
assert.equal(decoded.metrics.samples[0].cpu_temp, 45);
assert.equal(decoded.metrics.vps_info.temperature_sensors[0].temp_c, 55);
assert.deepEqual(decoded.metrics.ping_series[0].latency_ms, [null, 8.5]);
assert.deepEqual(decoded.metrics.ping_series[0].ok, [0, 1]);
assert.deepEqual(decoded.metrics.proxy_checks, [{
  target_id: 'vless-main', name: 'VLESS main', protocol: 'vless', ts: 1700000001,
  latency_ms: 42.7, handshake_ms: 12, first_byte_ms: 31, total_ms: 43,
  ok: 1, stage: 'canary', error: null,
}]);

assert.throws(() => decodeAgentMetricsProtobuf(concat([varintField(1, 2), messageField(6, metrics)])), /协议版本/);
assert.throws(() => decodeAgentMetricsProtobuf(concat([fixedField(1, 1)])), /wire type/);
assert.ok(frame.length < JSON.stringify({
  agent_id: 'agent-a', agent_label: 'Agent A', agent_version: 'v1.1.22',
  capabilities: { protocol: 1 }, metrics: decoded.metrics,
}).length, 'representative Protobuf frame should be smaller than the JSON envelope');

// Cardinality and string budgets are enforced while decoding, before the
// repeated messages become JavaScript objects.  A 1 MB malicious frame must be
// rejected instead of turning into tens of MB of arrays.
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat([
    stringField(1, 'node-b'),
    ...Array.from({ length: 911 }, () => messageField(12, [varintField(1, 1700000000)])),
  ]))),
  /samples 数量超限/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat([
    stringField(1, 'node-b'),
    messageField(14, [
      stringField(1, 'dns-too-many'), varintField(2, 1700000000),
      ...Array.from({ length: 5001 }, (_, index) => messageField(3, [varintField(1, index)])),
    ]),
  ]))),
  /ping 点数量超限/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat([
    stringField(1, 'node-b'),
    ...Array.from({ length: 101 }, (_, index) => messageField(15, [
      stringField(1, `proxy-${index}`), stringField(2, 'proxy'), stringField(3, 'vless'),
      varintField(4, 1700000000), fixedField(5, 10), varintField(6, 1),
    ])),
  ]))),
  /proxy checks 数量超限/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat([stringField(1, 'x'.repeat(70_000))]))),
  /字符串过大/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat([
    stringField(1, 'node-b'),
    ...Array.from({ length: 9 }, () => stringField(1, 's'.repeat(60_000))),
  ]))),
  /字符串预算超限/,
);

// Regression (NIE-P3-08): every decoded submessage, including fixed singular
// fields that are overwritten when repeated on the wire, must be charged to
// the shared decoded-items budget.  Each of these frames is well under the
// payload byte limit, but expands into more than 50,000 decoded messages.
assert.throws(
  () => decodeAgentMetricsProtobuf(concat([
    varintField(1, 1),
    ...Array.from({ length: 50_001 }, () => messageField(6, [])),
  ])),
  /解码对象数量超限/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat(
    Array.from({ length: 25_000 }, (_, index) => messageField(5, [
      messageField(4, [varintField(2, index + 1)]),
    ])),
  ))),
  /解码对象数量超限/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat(
    Array.from({ length: 25_000 }, () => messageField(11, [messageField(1, [])])),
  ))),
  /解码对象数量超限/,
);
assert.throws(
  () => decodeAgentMetricsProtobuf(frameFor(concat(
    Array.from({ length: 16_667 }, () => messageField(13, [
      messageField(20, []),
      messageField(21, []),
    ])),
  ))),
  /解码对象数量超限/,
);

// Exactly 50,000 decoded messages are still accepted, and repeated fixed
// submessages below the budget decode normally (last value wins, as protobuf
// wire semantics require for singular fields).
const nestedBelowBudget = decodeAgentMetricsProtobuf(frameFor(concat([
  ...Array.from({ length: 24_999 }, (_, index) => messageField(5, [
    messageField(4, [varintField(2, index + 1)]),
  ])),
  messageField(6, [fixedField(1, 1.25)]),
])));
assert.equal(nestedBelowBudget.metrics.memory.swap.used_mb, 24_999);
assert.equal(nestedBelowBudget.metrics.load.load1, 1.25);

// A legitimate maximum-sized report still decodes: 910 samples, 5,000 ping
// points and 100 proxy checks stay below the business limits.
const largeMetrics = concat([
  stringField(1, 'node-large'),
  ...Array.from({ length: 910 }, (_, index) => messageField(12, [
    varintField(1, 1700000000 + index), fixedField(2, 10), fixedField(3, 20),
  ])),
  messageField(14, [
    stringField(1, 'dns-large'), varintField(2, 1700000000),
    ...Array.from({ length: 5_000 }, (_, index) => messageField(3, [
      varintField(1, index), varintField(3, 1),
    ])),
  ]),
  ...Array.from({ length: 100 }, (_, index) => messageField(15, [
    stringField(1, `proxy-${index}`), stringField(2, 'proxy'), stringField(3, 'vless'),
    varintField(4, 1700000000), fixedField(5, 10), varintField(6, 1),
  ])),
]);
const largeDecoded = decodeAgentMetricsProtobuf(frameFor(largeMetrics));
assert.equal(largeDecoded.metrics.samples.length, 910);
assert.equal(largeDecoded.metrics.ping_series[0].dt.length, 5_000);
assert.equal(largeDecoded.metrics.proxy_checks.length, 100);

function frameFor(metricsBody) {
  return concat([
    varintField(1, 1),
    stringField(2, 'agent-large'),
    stringField(3, 'Agent Large'),
    stringField(4, 'v1.1.22'),
    messageField(6, metricsBody),
  ]);
}

console.log(`telemetry protobuf passed: ${frame.length} bytes`);

function varintField(field, value) { return concat([varint((field << 3) | 0), varint(value)]); }
function bytesField(field, value) { return concat([varint((field << 3) | 2), varint(value.length), value]); }
function stringField(field, value) { return bytesField(field, new TextEncoder().encode(value)); }
function messageField(field, value) { return bytesField(field, value instanceof Uint8Array ? value : concat(value)); }
function fixedField(field, value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return concat([varint((field << 3) | 1), bytes]);
}
function varint(value) {
  const out = [];
  let next = Number(value);
  while (next >= 0x80) { out.push((next & 0x7f) | 0x80); next = Math.floor(next / 128); }
  out.push(next);
  return Uint8Array.from(out);
}
function concat(parts) {
  const arrays = parts.flatMap(part => part instanceof Uint8Array ? [part] : part);
  const size = arrays.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of arrays) { result.set(part, offset); offset += part.length; }
  return result;
}
