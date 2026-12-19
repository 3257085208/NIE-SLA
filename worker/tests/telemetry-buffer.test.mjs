import assert from 'node:assert/strict';
import { AGENT_METRICS_STREAM_INSTANCE, agentMetricsStreamInstance, TelemetryBuffer } from '../src/telemetry-buffer.js';
import { nowSec } from '../src/utils.js';

class FakeAgentSocket {
  constructor() {
    this.sent = [];
    this.attachment = null;
    this.server = null;
  }

  send(data) { this.sent.push(JSON.parse(data)); }

  serializeAttachment(value) { this.attachment = structuredClone(value); }

  deserializeAttachment() { return this.attachment; }
}

// Minimal WebSocketPair/socket fakes must exist before any WSS test runs.
globalThis.WebSocketPair = function WebSocketPair() {
  const client = new FakeAgentSocket();
  const server = new FakeAgentSocket();
  client.server = server;
  return { 0: client, 1: server };
};

const currentHour = Math.floor(Date.now() / 3_600_000) * 3600;
const completedHour = currentHour - 7200;
const storage = memoryStorage();
const archive = memoryR2();
const buffer = new TelemetryBuffer({ storage }, testEnv({ ARCHIVE: archive }));

await append(buffer, {
  agent_id: 'vps-a',
  points: [{
    ts: currentHour + 10,
    cpu: 10,
    temperature_sensors: [{ id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 34 }],
  }],
  pings: [{ target_id: 'cn', ts: currentHour + 10, latency_ms: null, ok: 0 }],
  proxy_checks: [{ target_id: 'proxy-a', name: 'Proxy A', protocol: 'vless', ts: currentHour + 10, handshake_ms: 12, first_byte_ms: 31, total_ms: 43, ok: 1, stage: 'canary' }],
});
await append(buffer, {
  agent_id: 'vps-a',
  points: [
    {
      ts: currentHour + 10,
      cpu: 11,
      temperature_sensors: [{ id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 35 }],
    },
    {
      ts: currentHour + 310,
      cpu: 20,
      temperature_sensors: [{ id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 36 }],
    },
  ],
  pings: [
    { target_id: 'cn', ts: currentHour + 10, latency_ms: null, ok: 0 },
    { target_id: 'cn', ts: currentHour + 310, latency_ms: 30, ok: 1 },
  ],
  proxy_checks: [
    { target_id: 'proxy-a', name: 'Proxy A', protocol: 'vless', ts: currentHour + 10, handshake_ms: 12, first_byte_ms: 31, total_ms: 43, ok: 1, stage: 'canary' },
    { target_id: 'proxy-a', name: 'Proxy A', protocol: 'vless', ts: currentHour + 310, handshake_ms: null, first_byte_ms: null, total_ms: 5000, ok: 0, stage: 'connect', error: 'timeout' },
  ],
});

assert.equal((await storage.list({ prefix: 'chunk:' })).size, 2, 'active data uses fixed five-minute chunks');
const live = await buffer.read(currentHour, currentHour + 3599);
assert.deepEqual(live.points.map(point => point.cpu), [11, 20], 'same-chunk retries are idempotent');
assert.deepEqual(live.points.map(point => point.temperature_sensors), [
  [{ id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 35 }],
  [{ id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: 36 }],
], 'dynamic temperature sensors must survive buffered retries');
assert.deepEqual(live.pings.map(point => point.latency_ms), [null, 30], 'loss samples retain null latency');
assert.deepEqual(live.proxy_checks.map(point => [point.total_ms, point.handshake_ms, point.first_byte_ms, point.ok]), [[43, 12, 31, 1], [5000, null, null, 0]], 'proxy timings and failures survive buffered retries');

const latestState = {
  schema: 'nie-sla-agent-metrics-v1',
  agent_id: 'vps-a',
  updated_at: new Date((currentHour + 20) * 1000).toISOString(),
  cpu_percent: 42,
};
await storage.put('latest:state:vps-a', latestState);
const latestResponse = await buffer.fetch(new Request('https://nie-sla.internal/latest?agent_id=vps-a', {
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
assert.deepEqual((await latestResponse.json()).state, latestState, 'per-Agent latest state is readable from the buffer');
const latestWithoutAgent = await buffer.fetch(new Request('https://nie-sla.internal/latest', {
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
assert.equal(latestWithoutAgent.status, 400, 'the internal /latest endpoint must require an agent_id parameter');

const fleetRead = await buffer.fetch(new Request('https://nie-sla.internal/fleet/latest', {
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
assert.deepEqual((await fleetRead.json()).states['vps-a'], latestState, 'fleet latest state is readable for status aggregation');

async function readLatest(bufferInstance, agentId) {
  const response = await bufferInstance.fetch(new Request(`https://nie-sla.internal/latest?agent_id=${agentId}`, {
    headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
  }));
  assert.equal(response.ok, true);
  return (await response.json()).state;
}

// All Agent WebSockets share one Durable Object instance: per-Agent latest
// states must be keyed per Agent and previousState must be the Agent's own.
const wssStorage = memoryStorage();
const wssBuffer = new TelemetryBuffer(
  { storage: wssStorage, acceptWebSocket() {} },
  testEnv({ DB: mockD1() }),
);
const socketA = await openAgentSocket(wssBuffer, 'vps-a');
const socketB = await openAgentSocket(wssBuffer, 'vps-b');
const reportTs = currentHour + 30;
await sendAgentMetrics(wssBuffer, socketA, {
  agent_id: 'vps-a',
  metrics: {
    hostname: 'host-a',
    cpu_percent: 11,
    memory: { used_mb: 1, total_mb: 2 },
    disk: { used_gb: 1, total_gb: 2 },
    net: { rx_bytes: 100, tx_bytes: 100 },
    vps_info: { os: 'A-OS' },
    pings: [{ target_id: 'target-a', ts: reportTs, latency_ms: 10, ok: 1 }],
    proxy_checks: [{ target_id: 'proxy-a', name: 'Proxy A', protocol: 'vless', ts: reportTs, handshake_ms: 12, first_byte_ms: 31, total_ms: 43, ok: 1, stage: 'canary' }],
  },
});
await sendAgentMetrics(wssBuffer, socketB, {
  agent_id: 'vps-b',
  metrics: {
    cpu_percent: 22,
    memory: { used_mb: 2, total_mb: 4 },
    disk: { used_gb: 2, total_gb: 4 },
    net: { rx_bytes: 200, tx_bytes: 200 },
    pings: [{ target_id: 'target-b', ts: reportTs, latency_ms: 20, ok: 1 }],
  },
});
const stateA = await readLatest(wssBuffer, 'vps-a');
const stateB = await readLatest(wssBuffer, 'vps-b');
assert.equal(stateA.cpu_percent, 11);
assert.equal(stateB.cpu_percent, 22, 'Agents sharing one WSS instance must not overwrite each other');
assert.deepEqual(stateA.pings.map(ping => ping.target_id), ['target-a']);
assert.deepEqual(stateA.proxy_checks.map(check => check.target_id), ['proxy-a']);
assert.deepEqual(stateB.pings.map(ping => ping.target_id), ['target-b'], 'an Agent must never merge another Agent\'s pings');
assert.equal(stateA.vps_info?.os, 'A-OS');
assert.equal(stateB.vps_info, null, 'an Agent must never inherit another Agent\'s vps_info');
assert.equal(stateA.hostname, 'host-a');
assert.equal(stateB.hostname, '', 'an Agent must never inherit another Agent\'s hostname');
assert.deepEqual(socketA.sent.map(message => message.type), ['ready', 'metrics_ack']);
assert.equal(socketA.sent[1].ok, true);
assert.equal('latest_state' in socketA.sent[1], false, 'the WSS ack must not expose the internal latest_state field');

await sendAgentMetrics(wssBuffer, socketA, {
  agent_id: 'vps-a',
  metrics: {
    cpu_percent: 12,
    memory: { used_mb: 1, total_mb: 2 },
    disk: { used_gb: 1, total_gb: 2 },
    net: { rx_bytes: 100, tx_bytes: 100 },
  },
});
const stateASecond = await readLatest(wssBuffer, 'vps-a');
assert.equal(stateASecond.cpu_percent, 12);
assert.deepEqual(stateASecond.pings.map(ping => ping.target_id), ['target-a'], 'follow-up reports merge against the Agent\'s own previous state');
assert.deepEqual((await readLatest(wssBuffer, 'vps-b')).pings.map(ping => ping.target_id), ['target-b'], 'an Agent\'s follow-up report must not touch other Agents');

const fleetAfterWs = await wssBuffer.fetch(new Request('https://nie-sla.internal/fleet/latest', {
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
const fleetStatesAfterWs = (await fleetAfterWs.json()).states;
assert.equal(fleetStatesAfterWs['vps-a']?.cpu_percent, 12, 'fleet latest must include the in-memory state before the throttled storage persist runs');
assert.equal(fleetStatesAfterWs['vps-b']?.cpu_percent, 22, 'fleet latest must include every Agent held in memory');

// One shared DO serves every Agent's WSS stream: a single flooding agent must
// be refused with a retryable error instead of an ok/dropped success, so the
// Agent keeps its local backlog and retries it.
const floodSocket = await openAgentSocket(wssBuffer, 'vps-flood');
for (let index = 0; index < 25; index += 1) {
  await sendAgentMetrics(wssBuffer, floodSocket, {
    agent_id: 'vps-flood',
    metrics: { cpu_percent: index, memory: { used_mb: 1, total_mb: 2 }, disk: { used_gb: 1, total_gb: 2 }, net: { rx_bytes: 1, tx_bytes: 1 } },
  });
}
const floodAcks = floodSocket.sent.filter((message) => message.type === 'metrics_ack');
assert.equal(floodAcks.length, 25, 'every flooding message must still receive an ack');
const floodRejected = floodAcks.filter((message) => message.ok === false);
assert.equal(floodRejected.length, 5, 'messages beyond the burst allowance must be refused');
assert.ok(floodRejected.every((message) => message.retryable === true && message.code === 'rate_limited'),
  'rate-limited reports must return a retryable error contract');
assert.equal(floodAcks.filter((message) => message.ok === true && message.dropped === true).length, 0,
  'over-frequency reports must never be acknowledged as ok+true,dropped:true');

// Deleting a target must invalidate reports already queued in the shared WSS
// instance, and an old socket must not write again after the target is
// recreated. This reproduces the former memLatest=false/pendingReports=1 race.
const deleteRaceStorage = memoryStorage();
const deleteRaceBuffer = new TelemetryBuffer(
  { storage: deleteRaceStorage, acceptWebSocket() {}, getWebSockets() { return []; } },
  testEnv({ DB: mockD1() }),
);
const oldDeleteRaceSocket = await openAgentSocket(deleteRaceBuffer, 'vps-delete-race');
await sendAgentMetrics(deleteRaceBuffer, oldDeleteRaceSocket, {
  agent_id: 'vps-delete-race',
  metrics: { cpu_percent: 7, memory: { used_mb: 1, total_mb: 2 }, disk: { used_gb: 1, total_gb: 2 }, net: { rx_bytes: 1, tx_bytes: 1 } },
});
assert.equal(deleteRaceBuffer.memReports.length, 1);
const deleteRaceResponse = await deleteRaceBuffer.fetch(new Request('https://nie-sla.internal/latest?agent_id=vps-delete-race', {
  method: 'DELETE',
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
assert.equal(deleteRaceResponse.ok, true);
assert.equal(deleteRaceBuffer.memReports.length, 0, 'deleting an Agent must remove its pending shared-WSS reports');
await sendAgentMetrics(deleteRaceBuffer, oldDeleteRaceSocket, {
  agent_id: 'vps-delete-race',
  metrics: { cpu_percent: 8, memory: { used_mb: 1, total_mb: 2 }, disk: { used_gb: 1, total_gb: 2 }, net: { rx_bytes: 2, tx_bytes: 2 } },
});
assert.equal(deleteRaceBuffer.memReports.length, 0, 'an old socket must not enqueue after deletion');
const newDeleteRaceSocket = await openAgentSocket(deleteRaceBuffer, 'vps-delete-race');
await sendAgentMetrics(deleteRaceBuffer, newDeleteRaceSocket, {
  agent_id: 'vps-delete-race',
  metrics: { cpu_percent: 9, memory: { used_mb: 1, total_mb: 2 }, disk: { used_gb: 1, total_gb: 2 }, net: { rx_bytes: 3, tx_bytes: 3 } },
});
assert.equal(deleteRaceBuffer.memReports.length, 1, 'a new lifecycle may report normally after recreation');

const retryStorage = memoryStorage();
let availabilityBatchAttempts = 0;
const retryBuffer = new TelemetryBuffer({ storage: retryStorage }, testEnv({
  DB: {
    prepare() {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async all() { return { results: [{ id: 'vps-retry' }] }; },
        async first() { return null; },
        async run() { return { meta: { changes: 1 }, values }; },
      };
    },
    async batch(statements) {
      availabilityBatchAttempts += 1;
      if (availabilityBatchAttempts === 1) throw new Error('temporary D1 outage');
      return Promise.all(statements.map(statement => statement.run()));
    },
  },
}));
const retryNow = nowSec();
const retryReport = {
  agent_id: 'vps-retry',
  ts: retryNow,
  prev_report_at: new Date((retryNow - 10) * 1000).toISOString(),
  points: [],
  pings: [],
  net: null,
  state: null,
};
retryBuffer.memReports = [retryReport];
retryBuffer.memReportsBytes = sumReportBytes(retryBuffer);
assert.equal(await retryBuffer.drainPendingReports(), 0, 'secondary availability failure must retain the report');
assert.equal(retryBuffer.memReports.length, 1, 'failed secondary persistence must requeue the report');
assert.equal(retryBuffer.memReports[0], retryReport, 'requeue must keep the failed report object and its retry state');
assert.ok(retryBuffer.memReports[0].__drainState, 'failed requeue must retain drain bookkeeping');
assert.equal(retryBuffer.memReportsBytes, sumReportBytes(retryBuffer), 'failed requeue must recount the retained reports');
assert.equal(retryBuffer.memReportsBytes, 1024);
assert.equal(await retryBuffer.drainPendingReports(), 1, 'the requeued report must drain after D1 recovers');
assert.equal(retryBuffer.memReports.length, 0);
assert.equal(retryBuffer.memReportsBytes, 0, 'a successful retry must release the requeued report bytes');
assert.equal(availabilityBatchAttempts, 2);

// A drained round must release its byte estimate. Otherwise reports queued in
// the next round are evicted against stale historical usage even though the
// live queue is almost empty.
const nextRoundStorage = memoryStorage();
const nextRoundBuffer = new TelemetryBuffer(
  { storage: nextRoundStorage, acceptWebSocket() {}, getWebSockets() { return []; } },
  testEnv({ DB: mockD1(), AGENT_WS_BURST_LIMIT: '100' }),
);
const nextRoundSocket = await openAgentSocket(nextRoundBuffer, 'vps-next-round');
const firstRoundReport = {
  agent_id: 'vps-next-round',
  lifecycle_epoch: 999,
  ts: nowSec(),
  prev_report_at: null,
  updated_at: null,
  state: null,
  // 1024 + 349_513 * 96 === MAX_MEM_REPORTS_BYTES - 160.
  points: new Array(349_513),
  pings: [],
  proxy_checks: [],
  net: null,
};
nextRoundBuffer.memReports = [firstRoundReport];
nextRoundBuffer.memReportsBytes = sumReportBytes(nextRoundBuffer);
assert.ok(nextRoundBuffer.memReportsBytes > 32 * 1024 * 1024 - 1024
  && nextRoundBuffer.memReportsBytes < 32 * 1024 * 1024, 'first round must sit just below the memory cap');
assert.equal(await nextRoundBuffer.drainPendingReports(), 1, 'the superseded first-round report is consumed by drain');
assert.equal(nextRoundBuffer.memReports.length, 0);
assert.equal(nextRoundBuffer.memReportsBytes, 0, 'drain must clear the consumed round from the byte count');
for (let index = 0; index < 2; index += 1) {
  await sendAgentMetrics(nextRoundBuffer, nextRoundSocket, {
    agent_id: 'vps-next-round',
    metrics: {
      cpu_percent: index,
      memory: { used_mb: 1, total_mb: 2 },
      disk: { used_gb: 1, total_gb: 2 },
      net: { rx_bytes: index + 1, tx_bytes: index + 1 },
    },
  });
}
assert.equal(nextRoundBuffer.memReports.length, 2, 'a fresh round after drain must not be shift-evicted by historical byte usage');
assert.equal(nextRoundBuffer.memReportsBytes, sumReportBytes(nextRoundBuffer), 'fresh-round byte usage must only cover the fresh reports');

// Requeueing after a partial drain must count only the reports that failed,
// not the successful report whose allocation was already released.
const partialStorage = memoryStorage();
const partialNow = nowSec();
const partialBuffer = new TelemetryBuffer({ storage: partialStorage }, testEnv({
  DB: {
    prepare() {
      return {
        bind() { return this; },
        async all() { return { results: [{ id: 'vps-partial-fail' }] }; },
      };
    },
    async batch() { throw new Error('temporary D1 outage'); },
  },
}));
const reportOk = {
  agent_id: 'vps-partial-ok', ts: partialNow, points: [], pings: [], proxy_checks: [], net: null, state: null,
};
const reportFail = {
  agent_id: 'vps-partial-fail',
  ts: partialNow + 1,
  prev_report_at: new Date((partialNow - 10) * 1000).toISOString(),
  points: [],
  pings: [],
  proxy_checks: [],
  net: null,
  state: null,
};
partialBuffer.memReports = [reportOk, reportFail];
partialBuffer.memReportsBytes = sumReportBytes(partialBuffer);
assert.equal(await partialBuffer.drainPendingReports(), 1, 'only the healthy report drains in a partial failure');
assert.equal(partialBuffer.memReports.length, 1);
assert.equal(partialBuffer.memReports[0], reportFail, 'only the failed report stays queued');
assert.ok(partialBuffer.memReports[0].__drainState, 'the failed report keeps its retry bookkeeping');
assert.equal(partialBuffer.memReportsBytes, sumReportBytes(partialBuffer), 'requeued byte count must exclude successfully drained reports');
assert.equal(partialBuffer.memReportsBytes, 1024);

// Failure requeue still truncates to the newest MAX_MEM_REPORTS entries; the
// byte count must follow the sliced array rather than the pre-truncation total.
const overflowStorage = memoryStorage();
const overflowBuffer = new TelemetryBuffer({ storage: overflowStorage }, testEnv({
  DB: {
    prepare() {
      return {
        bind() { return this; },
        async all() { return { results: [{ id: 'vps-overflow' }] }; },
      };
    },
    async batch() { throw new Error('temporary D1 outage'); },
  },
}));
const overflowAt = nowSec();
overflowBuffer.memReports = Array.from({ length: 5001 }, (_, marker) => ({
  agent_id: 'vps-overflow',
  ts: overflowAt + marker,
  prev_report_at: new Date((overflowAt - 10) * 1000).toISOString(),
  points: [],
  pings: [],
  proxy_checks: [],
  net: null,
  state: null,
  marker,
}));
overflowBuffer.memReportsBytes = sumReportBytes(overflowBuffer);
assert.equal(await overflowBuffer.drainPendingReports(), 0, 'all overflow reports fail and requeue');
assert.equal(overflowBuffer.memReports.length, 5000, 'failure requeue keeps the newest 5000 reports');
assert.equal(overflowBuffer.memReports[0].marker, 1, 'the oldest failed report is truncated');
assert.equal(overflowBuffer.memReports.at(-1).marker, 5000);
assert.equal(overflowBuffer.memReportsBytes, 5000 * 1024, 'byte count follows the truncated failure queue');
assert.equal(overflowBuffer.memReportsBytes, sumReportBytes(overflowBuffer));

// Filtering queued reports for a deleted Agent must also release their bytes.
const deleteBytesStorage = memoryStorage();
const deleteBytesBuffer = new TelemetryBuffer({ storage: deleteBytesStorage }, testEnv());
const deleteReport = { agent_id: 'vps-delete-bytes', points: new Array(200), pings: [], proxy_checks: [] };
const keptReportOne = { agent_id: 'vps-keep-bytes', points: new Array(3), pings: new Array(5), proxy_checks: new Array(2) };
const keptReportTwo = { agent_id: 'vps-keep-bytes', points: [], pings: new Array(7), proxy_checks: [] };
deleteBytesBuffer.memReports = [deleteReport, keptReportOne, keptReportTwo];
deleteBytesBuffer.memReportsBytes = sumReportBytes(deleteBytesBuffer);
const deleteBytesResponse = await deleteBytesBuffer.fetch(new Request('https://nie-sla.internal/latest?agent_id=vps-delete-bytes', {
  method: 'DELETE',
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
assert.equal(deleteBytesResponse.ok, true);
assert.deepEqual(deleteBytesBuffer.memReports, [keptReportOne, keptReportTwo], 'DELETE filters only the removed Agent reports');
assert.equal(deleteBytesBuffer.memReportsBytes, estimatedReportBytes(keptReportOne) + estimatedReportBytes(keptReportTwo));
assert.equal(deleteBytesBuffer.memReportsBytes, sumReportBytes(deleteBytesBuffer), 'DELETE must resync bytes to the retained reports');

const futureUpdated = new Date((nowSec() + 3600) * 1000).toISOString();
await wssStorage.put('latest:state:vps-b', { agent_id: 'vps-b', updated_at: futureUpdated, cpu_percent: 99 });
await sendAgentMetrics(wssBuffer, socketB, {
  agent_id: 'vps-b',
  metrics: {
    cpu_percent: 5,
    memory: { used_mb: 1, total_mb: 2 },
    disk: { used_gb: 1, total_gb: 2 },
    net: { rx_bytes: 1, tx_bytes: 1 },
  },
});
assert.equal((await readLatest(wssBuffer, 'vps-b')).cpu_percent, 99, 'a stale WSS message must not overwrite a newer latest state');

await buffer.flushCompletedHours(currentHour + 4600);
assert.equal(archive.rawPuts, 1, 'multiple chunks in one completed hour use one raw R2 write');
assert.equal((await storage.list({ prefix: 'chunk:' })).size, 0);
const payload = JSON.parse([...archive.objects.values()][0]);
assert.equal(payload.metrics.series.dt.length, 2);
assert.deepEqual(payload.metrics.series.temperature_sensors, [{
  id: 'pch:temp1', label: 'PCH', kind: 'chipset', temp_c: [35, 36],
}], 'dynamic temperature sensors must survive buffered R2 flush');
assert.equal(payload.pings.series[0].dt.length, 2);
assert.deepEqual(payload.pings.series[0].latency_ms, [null, 30]);
assert.deepEqual(payload.pings.series[0].ok, [0, 1]);
assert.deepEqual(payload.proxy_checks.series[0].total_ms, [43, 5000]);
assert.deepEqual(payload.proxy_checks.series[0].handshake_ms, [12, null]);
assert.deepEqual(payload.proxy_checks.series[0].first_byte_ms, [31, null]);
assert.deepEqual(payload.proxy_checks.series[0].ok, [1, 0]);

const capacityStorage = memoryStorage();
const capacityBuffer = new TelemetryBuffer({ storage: capacityStorage }, testEnv({ ARCHIVE: memoryR2() }));
await append(capacityBuffer, {
  agent_id: 'vps-capacity',
  points: Array.from({ length: 300 }, (_, index) => ({ ts: currentHour + index, cpu: index % 100, mem: 50 })),
  pings: Array.from({ length: 5 }, (_, target) => Array.from({ length: 300 }, (_, index) => ({
    target_id: `target-${target}`,
    ts: currentHour + index,
    latency_ms: index % 19 === 0 ? null : 20 + index % 10,
    ok: index % 19 === 0 ? 0 : 1,
  }))).flat(),
});
const storedChunks = await capacityStorage.list({ prefix: 'chunk:' });
assert.equal(storedChunks.size, 1);
assert.ok(Math.max(...[...storedChunks.values()].map(value => JSON.stringify(value).length)) < 128 * 1024,
  'a full 1-second five-target chunk must stay below the Durable Object value limit');

const legacyStorage = memoryStorage();
await legacyStorage.put(`hour:${completedHour + 3600}`, {
  schema: 'nie-sla-telemetry-buffer-v1',
  agent_id: 'vps-legacy',
  hour: completedHour + 3600,
  points: [{ ts: completedHour + 3610, cpu: 40 }],
  pings: [{ target_id: 'legacy', ts: completedHour + 3610, latency_ms: 50, ok: 1 }],
});
const legacyArchive = memoryR2();
const legacyBuffer = new TelemetryBuffer({ storage: legacyStorage }, testEnv({ ARCHIVE: legacyArchive }));
assert.equal((await legacyBuffer.read(completedHour + 3600, completedHour + 7199)).points.length, 1, 'legacy hour buffers remain readable');
await legacyBuffer.flushCompletedHours(currentHour + 3600);
assert.equal(legacyArchive.rawPuts, 1, 'legacy hour buffers migrate to compact R2');
assert.equal((await legacyStorage.list({ prefix: 'hour:' })).size, 0);

const crossStorage = memoryStorage();
const crossArchive = memoryR2();
const crossBuffer = new TelemetryBuffer({ storage: crossStorage }, testEnv({ ARCHIVE: crossArchive }));
await append(crossBuffer, {
  agent_id: 'vps-cross',
  points: [{ ts: completedHour + 3599, cpu: 1 }, { ts: completedHour + 3601, cpu: 2 }],
  pings: [],
});
await crossBuffer.flushCompletedHours(currentHour + 3600);
assert.equal(crossArchive.rawPuts, 2, 'cross-hour input flushes into separate hourly objects');

const corruptStorage = memoryStorage();
const corruptArchive = memoryR2();
const corruptBuffer = new TelemetryBuffer({ storage: corruptStorage }, testEnv({ ARCHIVE: corruptArchive }));
await append(corruptBuffer, {
  agent_id: 'vps-corrupt',
  points: [{ ts: currentHour + 10, cpu: 99 }],
  pings: [],
});
const corruptDate = new Date(currentHour * 1000).toISOString();
const corruptKey = `agent-metrics-v1/vps-corrupt/${corruptDate.slice(0, 10)}/${corruptDate.slice(11, 13)}/telemetry.json`;
corruptArchive.objects.set(corruptKey, '{not-json');
await corruptBuffer.flushCompletedHours(currentHour + 4600);
assert.equal(corruptArchive.puts, 0, 'corrupt R2 telemetry must not be overwritten');
assert.equal((await corruptStorage.list({ prefix: 'chunk:' })).size, 1, 'failed corrupt-object flush must retain buffered chunks for retry');

const splitStorage = memoryStorage();
const splitArchive = memoryR2();
const splitBuffer = new TelemetryBuffer({ storage: splitStorage }, testEnv({ ARCHIVE: splitArchive }));
splitArchive.readable = false;
await append(splitBuffer, { agent_id: 'vps-split', points: [{ ts: completedHour + 10, cpu: 77 }], pings: [] });
assert.equal((await splitStorage.list({ prefix: 'chunk:' })).size, 1, 'split test must start with one buffered chunk');
assert.equal(splitArchive.rawPuts, 1, 'a HEAD/GET split still attempts the archive write');
assert.equal((await splitStorage.list({ prefix: 'chunk:' })).size, 1, 'a HEAD/GET split must retain the source chunk');
splitArchive.readable = true;
await splitBuffer.flushCompletedHours(currentHour + 4600);
assert.equal(splitArchive.rawPuts, 2, 'the retained chunk must retry after archive reads recover');
assert.equal((await splitStorage.list({ prefix: 'chunk:' })).size, 0, 'the source chunk releases only after GET readback succeeds');

const exportStorage = memoryStorage();
const exportArchive = memoryR2();
const exportBuffer = new TelemetryBuffer({ storage: exportStorage }, testEnv({
  ARCHIVE: exportArchive,
  TIMESERIES_EXPORT_URL: 'https://metrics.example.com/import',
  TIMESERIES_EXPORT_TOKEN: 'test-token-never-log',
}));
await append(exportBuffer, {
  agent_id: 'vps-export',
  points: [],
  pings: [{ target_id: 'edge', ts: currentHour + 10, latency_ms: null, ok: 0 }],
});
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('export temporarily unavailable'); };
await exportBuffer.flushCompletedHours(currentHour + 4600);
globalThis.fetch = originalFetch;
assert.equal(exportArchive.rawPuts, 1, 'R2 remains authoritative when optional export fails');
assert.equal((await exportStorage.list({ prefix: 'chunk:' })).size, 0, 'export failure must not retain acknowledged ingest chunks');
const exportRetries = await exportStorage.list({ prefix: 'export:' });
assert.equal(exportRetries.size, 1, 'export failure retains an independent retry marker');
assert.equal([...exportRetries.values()][0].attempts, 1);
assert.doesNotMatch([...exportRetries.values()][0].last_error, /metrics\.example|test-token/, 'retry metadata must not expose endpoint or token');

const deleteStorage = memoryStorage();
const deleteBuffer = new TelemetryBuffer({ storage: deleteStorage }, testEnv({ ARCHIVE: archive }));
await append(deleteBuffer, { agent_id: 'vps-delete', points: [{ ts: currentHour + 30, cpu: 30 }], pings: [] });
await deleteStorage.put(`hour:${completedHour}`, { agent_id: 'vps-delete', hour: completedHour, points: [], pings: [] });
const deleted = await deleteBuffer.fetch(new Request('https://nie-sla.internal/delete', { method: 'POST', headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' } }));
assert.equal(deleted.ok, true);
assert.equal((await deleteStorage.list()).size, 0, 'deleting an Agent clears new and legacy telemetry');

const controlStorage = memoryStorage();
let controlQueries = 0;
const controlBuffer = new TelemetryBuffer({ storage: controlStorage }, testEnv({
  DB: {
    prepare(sql) {
      controlQueries += 1;
      return {
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [{ id: 'dns', target: '1.1.1.1:53', enabled: 1 }] }; },
      };
    },
  },
}));
const firstControl = await controlBuffer.readControlSnapshot();
const firstControlQueries = controlQueries;
const secondControl = await controlBuffer.readControlSnapshot();
assert.deepEqual(secondControl, firstControl, 'WSS control snapshots must be cached in the DO');
assert.equal(controlQueries, firstControlQueries, 'a cached control snapshot must not touch D1 again');
assert.equal(firstControl.ping_targets[0].protocol, 'tcp');
assert.equal(firstControl.proxy_canary_port, 443, 'WSS control must use the HTTPS canary default');
// The ping interval may be served by the shared config cache, so the first
// snapshot issues 2-3 D1 reads depending on whether that cache is warm.
// (The report interval is viewer-gated and no longer reads app_meta/D1.)
assert.ok(firstControlQueries >= 2 && firstControlQueries <= 3, `control snapshot D1 reads ${firstControlQueries}`);

const pagedStorage = memoryStorage();
const pagedBuffer = new TelemetryBuffer({ storage: pagedStorage }, testEnv());
for (let index = 0; index < 1100; index++) {
  const id = `agent-${String(index).padStart(4, '0')}`;
  await pagedStorage.put(`latest:state:${id}`, { agent_id: id, updated_at: 1, cpu_percent: index });
}
const pagedFleet = await pagedBuffer.fetch(new Request('https://nie-sla.internal/fleet/latest', {
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
const pagedStates = (await pagedFleet.json()).states;
assert.equal(Object.keys(pagedStates).length, 1100, 'fleet aggregation must page past the storage.list() truncation limit');
assert.equal(pagedStates['agent-0000']?.cpu_percent, 0);
assert.equal(pagedStates['agent-1099']?.cpu_percent, 1099);

const timedStorage = memoryStorage();
const timedBuffer = new TelemetryBuffer({ storage: timedStorage }, { ...testEnv(), TELEMETRY_REPORT_DRAIN_SEC: '300' });
const beforeAlarm = Date.now();
await timedBuffer.scheduleReportDrain();
const scheduledAlarm = await timedStorage.getAlarm();
assert.ok(scheduledAlarm >= beforeAlarm + 299_000 && scheduledAlarm <= Date.now() + 301_000, 'production report drains must be spaced about five minutes apart');
assert.equal(agentMetricsStreamInstance({}), 'agent-metrics-stream-v3');
assert.equal(agentMetricsStreamInstance({ AGENT_METRICS_STREAM_INSTANCE_NAME: 'agent-metrics-stream-next' }), 'agent-metrics-stream-next');

// One shared stream instance owns every Agent's live buffer: chunks are keyed
// per Agent, reads filter by Agent, hour flushes stay per-Agent R2 objects,
// and deleting one Agent never touches another Agent's buffered points.
const scopedStorage = memoryStorage();
const scopedArchive = memoryR2();
const scopedBuffer = new TelemetryBuffer({ storage: scopedStorage }, testEnv({ ARCHIVE: scopedArchive }));
await append(scopedBuffer, {
  agent_id: 'vps-one',
  points: [{ ts: currentHour + 10, cpu: 1 }],
  pings: [{ target_id: 't1', ts: currentHour + 10, latency_ms: 5, ok: 1 }],
});
await append(scopedBuffer, {
  agent_id: 'vps-two',
  points: [{ ts: currentHour + 10, cpu: 2 }],
  pings: [{ target_id: 't2', ts: currentHour + 10, latency_ms: 6, ok: 1 }],
});
assert.equal((await scopedStorage.list({ prefix: 'chunk:' })).size, 2, 'shared stream buffers key chunks per Agent');
const scopedOne = await scopedBuffer.read(currentHour, currentHour + 3599, 'vps-one');
assert.deepEqual(scopedOne.points.map(point => point.cpu), [1], 'an Agent read must not see another Agent\'s points');
assert.deepEqual(scopedOne.pings.map(ping => ping.target_id), ['t1']);
const scopedTwo = await scopedBuffer.read(currentHour, currentHour + 3599, 'vps-two');
assert.deepEqual(scopedTwo.points.map(point => point.cpu), [2]);
const deleteOneResponse = await scopedBuffer.fetch(new Request('https://nie-sla.internal/delete-agent?agent_id=vps-one', {
  method: 'POST',
  headers: { 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
}));
assert.equal(deleteOneResponse.ok, true);
assert.equal((await scopedStorage.list({ prefix: 'chunk:' })).size, 1, 'deleting one Agent keeps other buffered chunks');
assert.equal((await scopedBuffer.read(currentHour, currentHour + 3599, 'vps-one')).points.length, 0);
await scopedBuffer.flushCompletedHours(currentHour + 4600);
assert.equal(scopedArchive.rawPuts, 1, 'only the surviving Agent hour is archived');
assert.match([...scopedArchive.objects.keys()][0], /agent-metrics-v1\/vps-two\//);

// Transitional migration: the shared stream instance pulls the former
// per-Agent buffer once and merges it locally before first use.
const migrationStorage = memoryStorage();
const migrationArchive = memoryR2();
const legacyReadRequests = [];
const migrationHits = [];
const migrationBuffer = new TelemetryBuffer(
  { storage: migrationStorage, id: { name: AGENT_METRICS_STREAM_INSTANCE } },
  testEnv({
    ARCHIVE: migrationArchive,
    TELEMETRY_BUFFER: {
      idFromName(name) { return { name }; },
      get(id) {
        migrationHits.push(id.name);
        return {
          async fetch(url, init = {}) {
            if (String(url).includes('/read')) {
              legacyReadRequests.push(String(url));
              return Response.json({ points: [{ ts: currentHour + 5, cpu: 55 }], pings: [], proxy_checks: [] });
            }
            if (String(url).includes('/delete') && init.method === 'POST') return Response.json({ ok: true });
            return Response.json({ ok: false }, { status: 404 });
          },
        };
      },
    },
  }),
);
await append(migrationBuffer, { agent_id: 'vps-migrate', points: [{ ts: currentHour + 40, cpu: 44 }], pings: [] });
const migrated = await migrationBuffer.read(currentHour, currentHour + 3599, 'vps-migrate');
assert.deepEqual(migrated.points.map(point => point.cpu), [55, 44], 'legacy per-Agent points migrate into the shared buffer');
assert.equal(migrationHits.filter(name => name === 'agent:vps-migrate').length, 1, 'migration deletes the former per-Agent buffer');
assert.equal(legacyReadRequests.length, 1);
await append(migrationBuffer, { agent_id: 'vps-migrate', points: [{ ts: currentHour + 50, cpu: 45 }], pings: [] });
assert.equal(legacyReadRequests.length, 1, 'migration runs once per Agent');

// A slow completed-hour archive must not delete points appended to the same
// chunk while flushHour is waiting on R2. Both writes are serialized by the
// per-instance buffer lock and the late point is archived on the next flush.
{
  const raceStorage = memoryStorage();
  const raceArchive = memoryR2();
  let readStartedResolve;
  const readStarted = new Promise((resolve) => { readStartedResolve = resolve; });
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const realGet = raceArchive.get.bind(raceArchive);
  let gated = false;
  raceArchive.get = async (key) => {
    if (!gated) {
      gated = true;
      readStartedResolve();
      await gate;
    }
    return realGet(key);
  };
  const raceBuffer = new TelemetryBuffer({ storage: raceStorage }, testEnv({ ARCHIVE: raceArchive }));
  await raceBuffer.appendLocal({ agent_id: 'vps-race', points: [{ ts: completedHour + 10, cpu: 1 }] });
  const firstFlush = raceBuffer.flushCompletedHours(currentHour);
  await readStarted;
  const lateAppend = raceBuffer.appendLocal({ agent_id: 'vps-race', points: [{ ts: completedHour + 20, cpu: 99 }] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseRead();
  await Promise.all([firstFlush, lateAppend]);
  const liveAfterFlush = await raceBuffer.read(completedHour, completedHour + 3599, 'vps-race');
  assert.deepEqual(liveAfterFlush.points.map(point => point.cpu), [99], 'a point appended during R2 flush must remain buffered');
  await raceBuffer.flushCompletedHours(currentHour + 3600);
  const archived = JSON.parse([...raceArchive.objects.entries()].find(([key]) => key.includes('/vps-race/') && key.endsWith('/telemetry.json'))[1]);
  assert.deepEqual(archived.metrics.series.values.cpu, [1, 99], 'both the original and concurrently appended points must reach the archive');
  assert.equal((await raceStorage.list({ prefix: 'chunk:' })).size, 0, 'the flushed chunk is removed only after archiving both points');
}

// Drain alarms happen every few minutes while completed-hour chunks only become
// eligible on the archive boundary. Early alarms must not list every live chunk.
{
  const storage = memoryStorage();
  const alarmBuffer = new TelemetryBuffer({ storage }, testEnv({ TELEMETRY_FLUSH_INTERVAL_SEC: '3600' }));
  const now = nowSec();
  await append(alarmBuffer, { agent_id: 'alarm-gate-a', points: [{ ts: now, cpu: 1 }], pings: [], proxy_checks: [] });
  assert.ok(alarmBuffer.nextBufferFlushAtSec > now, 'current-hour chunk schedules the next archive boundary');
  let scans = 0;
  const originalBufferRows = alarmBuffer.bufferRows.bind(alarmBuffer);
  alarmBuffer.bufferRows = async (...args) => { scans += 1; return originalBufferRows(...args); };
  await alarmBuffer.alarm();
  assert.equal(scans, 0, 'early drain alarm must not scan live chunks');
  assert.equal(await storage.getAlarm(), alarmBuffer.nextBufferFlushAtSec * 1000, 'skipped alarm must preserve the next archive boundary');
  alarmBuffer.nextBufferFlushAtSec = now - 1;
  scans = 0;
  await alarmBuffer.alarm();
  assert.equal(scans, 1, 'due alarm scans once and avoids the redundant bufferRows(1) probe');
}

// Expired duplicate markers still stop matching immediately via expires_at;
// cleanup itself is rate-limited to the configured sweep interval.
{
  const storage = memoryStorage();
  const sweepBuffer = new TelemetryBuffer({ storage }, testEnv({ TELEMETRY_DEDUP_SWEEP_SEC: '300' }));
  await storage.put('pending:report-idem:expired-a', { expires_at: nowSec() - 10 });
  await sweepBuffer.sweepDuplicateMarkersLocked();
  assert.equal(await storage.get('pending:report-idem:expired-a'), undefined, 'first sweep removes expired markers');
  await storage.put('pending:report-idem:expired-b', { expires_at: nowSec() - 10 });
  await sweepBuffer.sweepDuplicateMarkersLocked();
  assert.ok(await storage.get('pending:report-idem:expired-b'), 'default five-minute sweep window suppresses immediate rescans');
  sweepBuffer.duplicateSweepAt = Date.now() - 301000;
  await sweepBuffer.sweepDuplicateMarkersLocked();
  assert.equal(await storage.get('pending:report-idem:expired-b'), undefined, 'markers are cleaned once the interval elapses');
}

// HTTP-fallback ingestion (/append) must honor the same archive-boundary gate
// as alarm(). Previously every HTTP report ran flushCompletedHours(), which
// lists and deserializes every live chunk of every Agent in the shared stream
// DO even when no hour can be completed yet - O(agents * chunks) DO reads per
// report. The first append may scan once to discover the next boundary; the
// following appends before that boundary must not scan again, while a due
// append still archives completed hours.
{
  const gateStorage = memoryStorage();
  const gateCounts = { lists: 0 };
  const originalList = gateStorage.list.bind(gateStorage);
  gateStorage.list = async (options = {}) => {
    gateCounts.lists += 1;
    return originalList(options);
  };
  const gateArchive = memoryR2();
  const gateBuffer = new TelemetryBuffer({ storage: gateStorage }, testEnv({
    ARCHIVE: gateArchive,
    TELEMETRY_FLUSH_INTERVAL_SEC: '3600',
  }));
  const gateNow = nowSec();
  for (let index = 0; index < 5; index += 1) {
    await append(gateBuffer, {
      agent_id: `vps-http-gate-${index}`,
      points: [{ ts: gateNow, cpu: index }],
      pings: [],
    });
  }
  assert.equal(gateCounts.lists, 2, 'appends before the archive boundary must not rescan live chunks per report');
  gateBuffer.nextBufferFlushAtSec = gateNow - 1;
  await append(gateBuffer, {
    agent_id: 'vps-http-gate-due',
    points: [{ ts: completedHour + 30, cpu: 7 }],
    pings: [],
  });
  assert.equal(gateCounts.lists, 4, 'a due append performs exactly one more chunk scan');
  assert.equal((await gateStorage.list({ prefix: 'chunk:vps-http-gate-due:' })).size, 0, 'due completed-hour data is archived by the append path');
  assert.equal(gateArchive.rawPuts, 1, 'due completed-hour data reaches R2 from the HTTP append path');
}

console.log('durable telemetry buffer tests passed');

function testEnv(extra = {}) {
  return { INTERNAL_CRON_SECRET: 'telemetry-test-secret', ...extra };
}

function estimatedReportBytes(report) {
  const points = report?.points?.length || 0;
  const pings = report?.pings?.length || 0;
  const proxyChecks = report?.proxy_checks?.length || 0;
  return 1024 + points * 96 + pings * 48 + proxyChecks * 96;
}

function sumReportBytes(buffer) {
  return buffer.memReports.reduce((total, report) => total + estimatedReportBytes(report), 0);
}

async function append(buffer, body) {
  const response = await buffer.fetch(new Request('https://nie-sla.internal/append', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nie-sla-internal-secret': 'telemetry-test-secret' },
    body: JSON.stringify(body),
  }));
  assert.equal(response.ok, true);
}

function memoryStorage() {
  const values = new Map();
  let alarm = null;
  const api = {
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async deleteAll() { values.clear(); alarm = null; },
    async list({ prefix = '', limit = Number.MAX_SAFE_INTEGER, startAfter } = {}) {
      return new Map([...values]
        .filter(([key]) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
        .slice(0, limit));
    },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async transaction(callback) { return callback(api); },
    async acceptWebSocket() {},
  };
  return api;
}

async function openAgentSocket(buffer, agentId) {
  // Node's undici Response rejects the 101 upgrade status and drops the
  // workerd-only webSocket init, so shim it just for the DO handshake.
  const realResponse = globalThis.Response;
  globalThis.Response = class extends realResponse {
    constructor(body, init = {}) {
      const { webSocket, ...rest } = init;
      if (webSocket !== undefined) {
        super(body, { ...rest, status: 200 });
        Object.defineProperty(this, 'status', { value: init.status });
        Object.defineProperty(this, 'webSocket', { value: webSocket });
      } else {
        super(body, rest);
      }
    }
  };
  try {
    const response = await buffer.fetch(new Request('https://nie-sla.internal/agent-metrics/ws', {
      headers: {
        upgrade: 'websocket',
        'x-nie-sla-agent-id': agentId,
        'x-nie-sla-internal-secret': 'telemetry-test-secret',
      },
    }));
    assert.equal(response.status, 101);
    return response.webSocket.server;
  } finally {
    globalThis.Response = realResponse;
  }
}

async function sendAgentMetrics(buffer, socket, payload) {
  await buffer.webSocketMessage(socket, JSON.stringify({ type: 'metrics', payload }));
}

function mockD1() {
  return {
    prepare() {
      const statement = {
        bind() { return statement; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() { return { meta: { changes: 0 } }; },
      };
      return statement;
    },
    async batch() { return []; },
  };
}

function memoryR2() {
  return {
    objects: new Map(),
    puts: 0,
    rawPuts: 0,
    readable: true,
    async get(key) {
      if (!this.readable) return null;
      const body = this.objects.get(key);
      return body == null ? null : { async json() { return JSON.parse(body); } };
    },
    async put(key, body) {
      this.puts += 1;
      if (String(key).endsWith('/telemetry.json')) this.rawPuts += 1;
      this.objects.set(key, String(body));
    },
  };
}
