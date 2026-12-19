import { nowSec, sanitizeAgentId, clamp, MAX_AGENT_PAYLOAD_BYTES } from './utils.js';
import { recordAgentAvailability } from './agent-availability.js';
import { agentStateTimestamp, bufferedAgentStateEnabled } from './agent-state.js';
import { internalRequestAuthorized, internalRequestHeaders } from './auth.js';
import { withS3Archive } from './r2s3.js';
import { getAgentMetrics, persistAgentMetricsStateFallback, persistAgentTraffic, processAgentMetricsPayload } from './metrics.js';
import { readR2JsonResult } from './storage.js';
import { encodeJsonBody, httpMetadataFor } from './r2-body.js';
import { exportTelemetryHour, maxExportAttempts, normalizeExportAttempt, timeseriesExportEnabled } from './timeseries-export.js';
import { getPingIntervalSec } from './ping-config.js';
import { getAdaptiveReportInterval } from './adaptive-report.js';
import { listTrafficCorrections } from './admin/traffic-corrections.js';
import { trafficSettingsFromTarget } from './traffic.js';
import { pingTargetProtocol } from './ping-target-protocol.js';
import { getCachedProxyControl, getProxyControlRows } from './admin/proxy-targets.js';
import { decodeAgentMetricsProtobuf } from './telemetry-protobuf.js';
import { storePublicMetricRollupHour, storePublicPingRollupHour } from './public-history-rollups.js';

const HOUR_SEC = 3600;
const CHUNK_SEC = 300;
const DEFAULT_FLUSH_SEC = 3600;
const MIN_FLUSH_SEC = 600;
const MAX_FLUSH_SEC = 86400;
const DEFAULT_REPORT_DRAIN_SEC = 30;
const CHUNK_PREFIX = 'chunk:';
const LEGACY_BUFFER_PREFIX = 'hour:';
const EXPORT_PREFIX = 'export:';
export const AGENT_METRICS_STREAM_INSTANCE = 'agent-metrics-stream-v3';

export function agentMetricsStreamInstance(env = {}) {
  return String(env.AGENT_METRICS_STREAM_INSTANCE_NAME || AGENT_METRICS_STREAM_INSTANCE)
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .slice(0, 128) || AGENT_METRICS_STREAM_INSTANCE;
}
const PUBLIC_METRICS_READER_SHARDS = 16;
const LATEST_STATE_PREFIX = 'latest:state:';
const LAST_SEEN_PREFIX = 'last:seen:';
const STORAGE_LIST_PAGE_LIMIT = 500;
const FLUSH_GRACE_SEC = 600;
const MAX_MEM_REPORTS = 5_000;
// A single report can carry up to ~220 KB; 5000 of them would exceed the DO
// memory limit. Bound the in-memory buffer by estimated bytes as well.
const MAX_MEM_REPORTS_BYTES = 32 * 1024 * 1024;
const MAX_BUFFER_READ_POINTS = 20_000;

function estimateReportBytes(report) {
  const points = report?.points?.length || 0;
  const pings = report?.pings?.length || 0;
  const proxyChecks = report?.proxy_checks?.length || 0;
  return 1024 + points * 96 + pings * 48 + proxyChecks * 96;
}
const LATEST_PERSIST_THROTTLE_SEC = 300;
// The latest state is persisted at most once per LATEST_PERSIST_THROTTLE_SEC and
// is skipped entirely by the HTTP fallback path, so it cannot serve as an
// "Agent last reported" clock. The heartbeat is written on every accepted
// report (in memory) and persisted at this cadence, which keeps the durable
// value well inside the 600s default alert threshold.
const LAST_SEEN_PERSIST_INTERVAL_SEC = 120;
const AGENT_LIFECYCLE_PREFIX = 'agent:lifecycle:';
// Durable staging queue for accepted WSS reports. The in-memory array is only
// a bounded cache: a report is acknowledged only after its queue record is
// durably written, and an alarm can reload every record after hibernation or
// eviction and finish the R2/D1 side effects.
const PENDING_REPORT_PREFIX = 'pending:report:';
const PENDING_REPORT_DEDUP_PREFIX = 'pending:report-idem:';
const DEFAULT_MAX_STAGED_REPORTS = 5_000;
const DEFAULT_MAX_STAGED_BYTES = 32 * 1024 * 1024;
const REPORT_DEDUP_TTL_SEC = 15 * 60;

function latestStateKey(agentId) {
  return `${LATEST_STATE_PREFIX}${sanitizeAgentId(agentId)}`;
}

function lastSeenKey(agentId) {
  return `${LAST_SEEN_PREFIX}${sanitizeAgentId(agentId)}`;
}

function agentLifecycleKey(agentId) {
  return `${AGENT_LIFECYCLE_PREFIX}${sanitizeAgentId(agentId)}`;
}

export class TelemetryBuffer {
  constructor(state, env) {
    env = withS3Archive(env);
    this.state = state;
    this.env = env;
    this.memLatest = new Map();
    this.memLastSeen = new Map();
    // Per-instance read-through caches. They are cleared on hibernation and
    // every mutation below updates them, so persisted durability semantics are
    // unchanged while hot WSS messages avoid repeating identical SQLite reads.
    this.memLifecycle = new Map();
    this.memControl = new Map();
    this.lastSeenPersistAt = new Map();
    this.memReports = [];
    this.memReportsBytes = 0;
    this.latestPersistAt = new Map();
    this.msgWindows = new Map();
    this.migratedAgents = new Set();
    this.pendingLoaded = false;
    this.pendingCount = 0;
    this.pendingBytes = 0;
    this.pendingSeq = 0;
    this.pendingLock = Promise.resolve();
    this.bufferLock = Promise.resolve();
    this.duplicateSweepAt = 0;
    // In-memory scheduling hints. They are intentionally not persisted:
    // after hibernation the first alarm performs one authoritative scan, then
    // subsequent drain alarms skip buffer scans until the next hour is due.
    this.nextBufferFlushAtSec = 0;
    this.exportsPending = false;
  }

  maxStagedReports() {
    const configured = Number(this.env.TELEMETRY_MAX_STAGED_REPORTS || DEFAULT_MAX_STAGED_REPORTS);
    return Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : DEFAULT_MAX_STAGED_REPORTS;
  }

  maxStagedBytes() {
    const configured = Number(this.env.TELEMETRY_MAX_STAGED_BYTES || DEFAULT_MAX_STAGED_BYTES);
    return Number.isFinite(configured) ? Math.max(1024, Math.floor(configured)) : DEFAULT_MAX_STAGED_BYTES;
  }

  async withPendingLock(callback) {
    let release;
    const previous = this.pendingLock;
    this.pendingLock = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }

  // Serialize chunk mutations (append, hour archive + delete, Agent purge) in
  // this Durable Object instance. Storage transactions alone do not stop a
  // long-running flush from deleting a chunk after a concurrent append merged
  // a newer point into that same chunk.
  async withBufferLock(callback) {
    let release;
    const previous = this.bufferLock;
    this.bufferLock = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }

  newPendingReportId() {
    this.pendingSeq = (this.pendingSeq + 1) % 1_000_000_000;
    return `${String(Date.now()).padStart(13, '0')}-${String(this.pendingSeq).padStart(9, '0')}-${Math.random().toString(36).slice(2, 10)}`;
  }

  pendingReportKey(queueId) {
    return `${PENDING_REPORT_PREFIX}${queueId}`;
  }

  dedupKey(fingerprint) {
    return `${PENDING_REPORT_DEDUP_PREFIX}${fingerprint}`;
  }

  async ensurePendingIndexLoaded() {
    if (this.pendingLoaded) return;
    const rows = await this.listStorageEntries(PENDING_REPORT_PREFIX);
    let count = 0;
    let bytes = 0;
    for (const value of rows.values()) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      count += 1;
      bytes += estimateReportBytes(value);
    }
    this.pendingCount = count;
    this.pendingBytes = bytes;
    this.pendingLoaded = true;
  }

  async findPendingDuplicate(fingerprint) {
    if (!fingerprint) return null;
    const entry = await this.state.storage.get(this.dedupKey(fingerprint));
    if (!entry || typeof entry !== 'object') return null;
    if (Number(entry.expires_at || 0) <= nowSec()) return null;
    return entry;
  }

  async sweepDuplicateMarkersLocked() {
    const now = Date.now();
    // The dedup TTL (900s) still rejects every expired marker. Sweeping active
    // markers every minute was pure row-read overhead; default to five minutes
    // while allowing deployments/tests to tune within a bounded range.
    const rawInterval = Number(this.env?.TELEMETRY_DEDUP_SWEEP_SEC ?? 300);
    const sweepIntervalSec = Number.isFinite(rawInterval) ? Math.min(3600, Math.max(60, Math.floor(rawInterval))) : 300;
    if (now - this.duplicateSweepAt < sweepIntervalSec * 1000) return;
    this.duplicateSweepAt = now;
    const rows = await this.listStorageEntries(PENDING_REPORT_DEDUP_PREFIX);
    const nowSeconds = nowSec();
    for (const [key, value] of rows) {
      if (Number(value?.expires_at || 0) > nowSeconds) continue;
      try {
        if (value?.report_key && await this.state.storage.get(value.report_key)) continue;
        await this.state.storage.delete(key);
      } catch (_) {}
    }
  }

  // Durable staging is the acknowledgement boundary for WSS reports. The
  // memory cache is trimmed independently and never discards a unique copy.
  async stagePendingReport(report, { fingerprint = null, lifecycleEpoch = null, enforceCapacity = true } = {}) {
    return this.withPendingLock(async () => {
      const storage = this.state.storage;
      await this.ensurePendingIndexLoaded();
      if (lifecycleEpoch != null) {
        const currentEpoch = await this.currentAgentLifecycleEpoch(report.agent_id, lifecycleEpoch);
        if (currentEpoch == null || (Number(lifecycleEpoch) > 0 && currentEpoch !== Number(lifecycleEpoch))) {
          return { accepted: false, superseded: true };
        }
      }
      if (fingerprint) {
        const existing = await this.findPendingDuplicate(fingerprint);
        if (existing) return { accepted: true, duplicate: true, key: existing.report_key || null };
      }
      const bytes = estimateReportBytes(report);
      if (enforceCapacity && (this.pendingCount >= this.maxStagedReports() || this.pendingBytes + bytes > this.maxStagedBytes())) {
        return { accepted: false, full: true, retryAfterSec: 30 };
      }
      if (!report.__queueId) report.__queueId = this.newPendingReportId();
      if (!report.__queuedAt) report.__queuedAt = Date.now();
      const key = this.pendingReportKey(report.__queueId);
      const dedupKey = fingerprint ? this.dedupKey(fingerprint) : null;
      const marker = dedupKey ? {
        report_key: key,
        agent_id: sanitizeAgentId(report.agent_id),
        created_at: nowSec(),
        expires_at: nowSec() + REPORT_DEDUP_TTL_SEC,
      } : null;
      let recordWritten = false;
      let markerWritten = false;
      try {
        if (typeof storage.transaction === 'function') {
          await storage.transaction(async (txn) => {
            await txn.put(key, report);
            recordWritten = true;
            if (dedupKey) {
              await txn.put(dedupKey, marker);
              markerWritten = true;
            }
          });
        } else {
          await storage.put(key, report);
          recordWritten = true;
          if (dedupKey) {
            await storage.put(dedupKey, marker);
            markerWritten = true;
          }
        }
      } catch (error) {
        // A stub or failed transaction may have left the record behind even
        // though the dedup marker was not written. Roll back best-effort and
        // report a retryable failure so the Agent keeps its local copy.
        if (recordWritten && !markerWritten) await storage.delete(key).catch(() => {});
        console.error('stage pending telemetry report failed:', String(error?.message || error));
        const wrapped = new Error('遥测暂存写入失败，请稍后重试');
        wrapped.status = 503;
        throw wrapped;
      }
      this.pendingCount += 1;
      this.pendingBytes += bytes;
      this.pendingLoaded = true;
      this.memReports.push(report);
      this.recountMemReportsBytes();
      this.trimMemReportCache();
      await this.sweepDuplicateMarkersLocked().catch(() => {});
      return { accepted: true, duplicate: false, key, bytes };
    });
  }

  trimMemReportCache() {
    let evicted = 0;
    while (
      this.memReports.length > MAX_MEM_REPORTS
      || (this.memReportsBytes > MAX_MEM_REPORTS_BYTES && this.memReports.length > 1)
    ) {
      const report = this.memReports.shift();
      this.memReportsBytes -= estimateReportBytes(report);
      evicted += 1;
    }
    if (evicted > 0) {
      this.recountMemReportsBytes();
      console.error(JSON.stringify({ diag: 'mem_reports_cache_evict', evicted, bytes: this.memReportsBytes, durable_pending: this.pendingCount }));
    }
  }

  // memReportsBytes must always be the sum of the estimates for the reports
  // currently held in memory. Recompute it whenever the queue is replaced,
  // filtered, drained or requeued instead of carrying over stale byte counts.
  recountMemReportsBytes() {
    this.memReportsBytes = this.memReports.reduce((total, report) => total + estimateReportBytes(report), 0);
    return this.memReportsBytes;
  }

  // One shared DO serves every Agent's WSS reports; bound each agent's message
  // rate so one misbehaving node cannot exhaust the instance.
  allowAgentMessage(agentId) {
    const now = nowSec();
    const windowSec = clamp(Number(this.env.AGENT_WS_BURST_WINDOW_SEC || 300), 30, 3600);
    const limit = clamp(Number(this.env.AGENT_WS_BURST_LIMIT || 20), 2, 1000);
    let entry = this.msgWindows.get(agentId);
    if (!entry || now - entry.start >= windowSec) {
      entry = { start: now, count: 0 };
      this.msgWindows.set(agentId, entry);
      if (this.msgWindows.size > 5000) {
        for (const [key, value] of this.msgWindows) {
          if (now - value.start >= windowSec) this.msgWindows.delete(key);
        }
      }
    }
    entry.count += 1;
    return entry.count <= limit;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (!internalRequestAuthorized(request, this.env)) return new Response(JSON.stringify({ ok: false, error: '未授权' }), { status: 401, headers: { 'content-type': 'application/json' } });
    if (request.method === 'GET' && url.pathname === '/public-metrics') {
      return getAgentMetrics(this.env, url, this.state);
    }
    if (request.method === 'GET' && url.pathname === '/agent-metrics/ws' && String(request.headers.get('upgrade') || '').toLowerCase() === 'websocket') {
      return this.openAgentMetricsSocket(request);
    }
    if (request.method === 'GET' && url.pathname === '/latest') {
      const agentId = sanitizeAgentId(url.searchParams.get('agent_id') || '');
      if (!agentId) return Response.json({ ok: false, error: 'Agent ID 无效' }, { status: 400 });
      if ((await this.state.storage.get(agentLifecycleKey(agentId)))?.deleted_at) {
        return Response.json({ ok: true, state: null });
      }
      const memo = this.memLatest.get(agentId);
      if (memo) return Response.json({ ok: true, state: memo });
      return Response.json({ ok: true, state: await this.state.storage.get(latestStateKey(agentId)) || null });
    }
    if (request.method === 'DELETE' && url.pathname === '/latest') {
      const agentId = sanitizeAgentId(url.searchParams.get('agent_id') || '');
      if (!agentId) return Response.json({ ok: false, error: 'Agent ID 无效' }, { status: 400 });
      await this.withPendingLock(async () => {
        await this.markAgentDeleted(agentId);
        this.memLatest.delete(agentId);
        this.memLastSeen.delete(agentId);
        this.lastSeenPersistAt.delete(agentId);
        this.latestPersistAt.delete(agentId);
        this.memReports = this.memReports.filter((report) => sanitizeAgentId(String(report?.agent_id || '')) !== agentId);
        this.recountMemReportsBytes();
        await this.purgePendingAgentLocked(agentId);
      });
      await this.state.storage.delete(latestStateKey(agentId));
      await this.state.storage.delete(lastSeenKey(agentId));
      for (const socket of this.state.getWebSockets?.(`agent:${agentId}`) || []) {
        try { socket.close?.(1000, 'agent deleted'); } catch (_) {}
      }
      return Response.json({ ok: true, agent_id: agentId });
    }
    if (request.method === 'POST' && url.pathname === '/last-seen') {
      const body = await request.json().catch(() => ({}));
      const agentId = sanitizeAgentId(body?.agent_id || url.searchParams.get('agent_id') || '');
      if (!agentId) return Response.json({ ok: false, error: 'Agent ID 无效' }, { status: 400 });
      return Response.json(await this.recordAgentLastSeen(agentId, body?.seen_at));
    }
    if (request.method === 'GET' && url.pathname === '/fleet/latest') {
      return Response.json(await this.readFleetLatestStates());
    }
    if (request.method === 'POST' && url.pathname === '/append') {
      const body = await request.json();
      return Response.json(await this.append(body));
    }
    if (request.method === 'GET' && url.pathname === '/read') {
      return Response.json(await this.read(
        Number(url.searchParams.get('since') || 0),
        Number(url.searchParams.get('until') || nowSec()),
        sanitizeAgentId(url.searchParams.get('agent_id') || '') || null,
      ));
    }
    if (request.method === 'POST' && url.pathname === '/delete-agent') {
      const agentId = sanitizeAgentId(url.searchParams.get('agent_id') || '');
      if (!agentId) return Response.json({ ok: false, error: 'Agent ID 无效' }, { status: 400 });
      return Response.json(await this.deleteAgentBuffer(agentId));
    }
    if (request.method === 'POST' && url.pathname === '/delete') {
      await this.withPendingLock(async () => {
        await this.state.storage.deleteAll();
        this.memReports = [];
        this.recountMemReportsBytes();
        this.pendingLoaded = false;
        this.pendingCount = 0;
        this.pendingBytes = 0;
        this.memLatest.clear();
        this.memLastSeen.clear();
        this.memLifecycle.clear();
        this.memControl.clear();
        this.lastSeenPersistAt.clear();
        this.latestPersistAt.clear();
        this.migratedAgents.clear();
        this.msgWindows.clear();
      });
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  }

  async openAgentMetricsSocket(request) {
    const agentId = sanitizeAgentId(request.headers.get('x-nie-sla-agent-id') || '');
    if (!agentId) return new Response(JSON.stringify({ ok: false, error: '缺少 Agent ID' }), { status: 400, headers: { 'content-type': 'application/json' } });
    const WebSocketPairCtor = globalThis.WebSocketPair;
    if (typeof WebSocketPairCtor !== 'function') return new Response(JSON.stringify({ ok: false, error: 'WebSocket runtime unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
    const lifecycle = await this.openAgentLifecycle(agentId);
    const pair = new WebSocketPairCtor();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ agent_id: agentId, lifecycle_epoch: lifecycle.epoch });
    this.state.acceptWebSocket(server, [`agent:${agentId}`]);
    server.send(JSON.stringify({ ok: true, type: 'ready', agent_id: agentId }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    try {
      const attachment = socket.deserializeAttachment() || {};
      const agentId = sanitizeAgentId(attachment.agent_id || '');
      // Charge every frame (including control pings, malformed frames and
      // duplicates) before parsing/hashing/dedup work. Previously ping and
      // duplicate branches returned before this budget was consumed.
      if (agentId && !this.allowAgentMessage(agentId)) {
        socket.send(JSON.stringify({
          ok: false,
          type: 'metrics_ack',
          error: '上报过于频繁，请稍后重试',
          retryable: true,
          code: 'rate_limited',
        }));
        return;
      }
      const body = typeof message === 'string'
        ? parseJsonMessage(message)
        : parseBinaryMessage(message);
      if (body?.type === 'ping') {
        socket.send(JSON.stringify({ ok: true, type: 'pong' }));
        return;
      }
      const payload = body?.type === 'metrics' ? body.payload : body;
      const lifecycleEpoch = await this.currentAgentLifecycleEpoch(agentId, attachment.lifecycle_epoch);
      if (lifecycleEpoch == null) {
        socket.close?.(1000, 'agent deleted or superseded');
        return;
      }
      const fingerprint = await reportFingerprint(agentId, lifecycleEpoch, message);
      // A retry after a lost ACK may match a report that is still staged or
      // was already drained. Both cases are idempotent successes: the durable
      // copy (or its tombstone) proves the report was accepted.
      const duplicate = await this.findPendingDuplicate(fingerprint);
      if (duplicate) {
        await this.ensureReportDrainScheduled();
        const control = await this.readControlSnapshot(agentId);
        const scopedControl = control
          ? { ...control, traffic_correction: control.traffic_corrections?.[agentId] || null, traffic_corrections: undefined }
          : null;
        socket.send(JSON.stringify({
          ok: true,
          type: 'metrics_ack',
          agent_id: agentId,
          deduplicated: true,
          server_time: nowSec(),
          ...(scopedControl ? { control: scopedControl } : {}),
        }));
        return;
      }
      let previousState = null;
      if (agentId) {
        const memo = this.memLatest.get(agentId) || null;
        // Storage can hold a newer state written during eviction/upgrade; keep
        // the authoritative comparison on every message.
        const stored = await this.state.storage.get(latestStateKey(agentId)) || null;
        previousState = agentStateTimestamp(stored?.updated_at || 0) > agentStateTimestamp(memo?.updated_at || 0) ? stored : memo;
      }
      const result = await processAgentMetricsPayload(this.env, payload, null, attachment.agent_id, {
        previousState,
        skipStateD1: true,
        returnLatestState: true,
        wss: true,
      });
      if (await this.currentAgentLifecycleEpoch(agentId, lifecycleEpoch) !== lifecycleEpoch) {
        socket.close?.(1000, 'agent deleted or superseded');
        return;
      }
      const reportTs = nowSec();
      const latestState = result?.latest_state;
      let acceptedState = null;
      if (latestState) {
        const prevTs = agentStateTimestamp(previousState?.updated_at);
        if (agentStateTimestamp(latestState.updated_at) >= prevTs || nowSec() - prevTs > 900) {
          acceptedState = latestState;
        }
      }
      const report = {
        agent_id: agentId,
        lifecycle_epoch: lifecycleEpoch,
        ts: reportTs,
        prev_report_at: previousState?.updated_at || null,
        updated_at: acceptedState?.updated_at || null,
        state: acceptedState,
        points: result?.mapped_points || [],
        pings: result?.mapped_pings || [],
        proxy_checks: result?.mapped_proxy_checks || [],
        net: result?.net || null,
        uptime_sec: result?.latest_state?.uptime_sec ?? payload?.metrics?.uptime_sec ?? null,
      };
      const control = await this.readControlSnapshot(agentId);
      const scopedControl = control
        ? { ...control, traffic_correction: control.traffic_corrections?.[agentId] || null, traffic_corrections: undefined }
        : null;
      // The ACK is sent only after the staging record (and its dedup marker)
      // are durably stored. Memory is updated only once persistence succeeded.
      const staged = await this.stagePendingReport(report, {
        fingerprint,
        lifecycleEpoch: agentId ? lifecycleEpoch : null,
      });
      if (!staged.accepted) {
        if (staged.superseded) {
          socket.close?.(1000, 'agent deleted or superseded');
          return;
        }
        if (staged.full) {
          socket.send(JSON.stringify({
            ok: false,
            type: 'metrics_ack',
            error: '遥测暂存队列已满，请稍后重试',
            retryable: true,
            code: 'buffer_full',
            retry_after_sec: staged.retryAfterSec || 30,
          }));
          return;
        }
        const failed = new Error('遥测暂存失败，请稍后重试');
        failed.status = 503;
        throw failed;
      }
      if (staged.duplicate) {
        await this.ensureReportDrainScheduled();
        socket.send(JSON.stringify({
          ok: true,
          type: 'metrics_ack',
          agent_id: agentId,
          deduplicated: true,
          server_time: reportTs,
          ...(scopedControl ? { control: scopedControl } : {}),
        }));
        return;
      }
      if (acceptedState) this.memLatest.set(acceptedState.agent_id || agentId, acceptedState);
      else if (previousState) this.memLatest.set(previousState.agent_id || agentId, previousState);
      await this.recordAgentLastSeen(agentId, reportTs);
      await this.ensureReportDrainScheduled();
      const { latest_state: _latestState, mapped_points: _p, mapped_pings: _q, mapped_proxy_checks: _r, net: _n, ...ack } = result || {};
      socket.send(JSON.stringify({ ...ack, ...(scopedControl ? { control: scopedControl } : {}), type: 'metrics_ack' }));
    } catch (error) {
      const status = Number(error?.status || 400);
      socket.send(JSON.stringify({ ok: false, type: 'metrics_ack', error: String(error?.message || 'WS metrics failed'), retryable: status >= 500 }));
    }
  }

  async scheduleReportDrain() {
    const drainDelayMs = clamp(Number(this.env.TELEMETRY_REPORT_DRAIN_SEC || DEFAULT_REPORT_DRAIN_SEC), 30, 900) * 1000;
    const existing = await this.state.storage.getAlarm();
    if (existing != null && existing <= Date.now() + drainDelayMs) return;
    await this.state.storage.setAlarm(Date.now() + drainDelayMs);
  }

  async ensureReportDrainScheduled() {
    try {
      await this.scheduleReportDrain();
    } catch (error) {
      console.error('schedule telemetry drain failed:', String(error?.message || error));
      const wrapped = new Error('遥测暂存已保存，但排程失败，请重试');
      wrapped.status = 503;
      throw wrapped;
    }
  }

  webSocketClose() {}

  webSocketError(_socket, error) {
    console.error('agent metrics websocket error:', String(error?.message || error));
  }

  async alarm() {
    try {
      await this.drainPendingReports();
    } catch (error) {
      console.error('drain pending reports failed:', String(error?.message || error));
      const existing = await this.state.storage.getAlarm();
      const retryAt = Date.now() + 60_000;
      if (existing == null || existing > retryAt) await this.state.storage.setAlarm(retryAt).catch(() => {});
    }
    const now = nowSec();
    // Drain alarms normally fire every TELEMETRY_REPORT_DRAIN_SEC (often 300s)
    // while completed-hour chunks only become eligible on the next archive
    // boundary. Do not list/deserialize every live chunk on those early alarms.
    // Pending timeseries exports keep their own retry cadence and bypass this.
    if (this.exportsPending || !this.nextBufferFlushAtSec || now >= this.nextBufferFlushAtSec) {
      try {
        await this.flushCompletedHours(now);
      } catch (error) {
        this.nextBufferFlushAtSec = 0;
        console.error('flush completed hours failed:', String(error?.message || error));
        const existing = await this.state.storage.getAlarm();
        const retryAt = Date.now() + 5 * 60 * 1000;
        if (existing == null || existing > retryAt) await this.state.storage.setAlarm(retryAt).catch(() => {});
      }
    } else {
      // A consumed drain alarm is gone even when the buffer archive is not due
      // yet. Persist the next boundary so the last chunks still flush when no
      // further reports arrive.
      try {
        await this.scheduleAlarmIfSooner(Math.max(1000, this.nextBufferFlushAtSec * 1000 - Date.now()));
      } catch (error) {
        this.nextBufferFlushAtSec = 0;
        console.error('reschedule buffer flush failed:', String(error?.message || error));
      }
    }
  }

  async drainPendingReports() {
    return this.withPendingLock(async () => {
      const storage = this.state.storage;
      const preFailures = [];
      // Unit tests and old instances may hand reports directly to the cache.
      // Persist those before any side effect so a crash cannot lose them.
      for (const report of this.memReports) {
        if (!report || typeof report !== 'object' || Array.isArray(report) || report.__queueId) continue;
        const queueId = this.newPendingReportId();
        const queuedAt = Number(report.__queuedAt || Date.now());
        const record = { ...report, __queueId: queueId, __queuedAt: queuedAt };
        try {
          await storage.put(this.pendingReportKey(queueId), record);
          report.__queueId = queueId;
          report.__queuedAt = queuedAt;
        } catch (error) {
          console.error('stage legacy in-memory telemetry report failed:', String(error?.message || error));
          preFailures.push(report);
        }
      }
      const storedRows = await this.listStorageEntries(PENDING_REPORT_PREFIX);
      const records = new Map();
      for (const [key, value] of storedRows) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          await storage.delete(key).catch(() => {});
          continue;
        }
        if (!value.__queueId) value.__queueId = String(key).slice(PENDING_REPORT_PREFIX.length);
        records.set(key, value);
      }
      // Prefer live cache objects so existing in-process references and their
      // retry bookkeeping stay attached, while storage remains authoritative.
      const liveById = new Map();
      for (const report of this.memReports) {
        if (report?.__queueId) liveById.set(report.__queueId, report);
      }
      for (const [key, stored] of records) {
        const live = liveById.get(stored.__queueId);
        if (!live) continue;
        if (!live.__drainState && stored.__drainState) live.__drainState = stored.__drainState;
        records.set(key, live);
      }
      this.memReports = [];
      this.recountMemReportsBytes();
      const recountPending = () => {
        let bytes = 0;
        for (const value of records.values()) bytes += estimateReportBytes(value);
        this.pendingCount = records.size;
        this.pendingBytes = bytes;
        this.pendingLoaded = true;
      };
      recountPending();
      if (!records.size) {
        if (preFailures.length) {
          this.memReports = [...preFailures];
          this.recountMemReportsBytes();
          const existing = await storage.getAlarm();
          const retryAt = Date.now() + 60_000;
          if (existing == null || existing > retryAt) await storage.setAlarm(retryAt);
        }
        return 0;
      }
      const reports = [...records.values()].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
      const groups = new Map();
      for (const report of reports) {
        const id = sanitizeAgentId(String(report.agent_id || ''));
        if (!id) continue;
        const group = groups.get(id) || [];
        group.push(report);
        groups.set(id, group);
      }
      const noPublicIpAgents = await this.loadNoPublicIpAgents([...groups.keys()]);
      const trafficSettingsByAgent = reports.some(report => report?.net)
        ? await this.loadTrafficSettingsMap([...groups.keys()])
        : new Map();
      const failures = [];
      let drained = 0;
      const removeRecord = async (item) => {
        const key = this.pendingReportKey(item.__queueId);
        await storage.delete(key);
        records.delete(key);
      };
      const saveProgress = async (item) => {
        const key = this.pendingReportKey(item.__queueId);
        if (!records.has(key)) return;
        await storage.put(key, item);
      };
      for (const [agentId, group] of groups) {
        const lifecycleEpoch = Number(group[0]?.lifecycle_epoch || 0) || null;
        if (await this.currentAgentLifecycleEpoch(agentId, lifecycleEpoch) == null) {
          for (const item of group) {
            try {
              await removeRecord(item);
              drained += 1;
            } catch (error) {
              failures.push(item);
              console.error('discard superseded telemetry report failed:', String(error?.message || error));
            }
          }
          continue;
        }
        const drainState = (item) => {
          if (!item.__drainState) item.__drainState = {};
          return item.__drainState;
        };
        let groupFailed = false;
        const newestReport = group.reduce((latest, item) => (
          item.state && (!latest || agentStateTimestamp(item.state.updated_at) > agentStateTimestamp(latest.state?.updated_at)) ? item : latest
        ), null);
        if (newestReport?.state && !drainState(newestReport).latestStatePersisted) {
          try {
            const outcome = await this.persistLatestState(agentId, newestReport.state);
            if (outcome?.persisted === true) {
              drainState(newestReport).latestStatePersisted = true;
              await saveProgress(newestReport);
            } else {
              groupFailed = true;
            }
          } catch (error) {
            groupFailed = true;
            console.error('persist latest agent state failed:', String(error?.message || error));
          }
        }
        try {
          const points = group.flatMap(item => item.points || []);
          const pings = group.flatMap(item => item.pings || []);
          const proxyChecks = group.flatMap(item => item.proxy_checks || []);
          if ((points.length || pings.length || proxyChecks.length) && !group.every(item => drainState(item).telemetryAppended)) {
            await this.ensureLegacyBufferMigrated(agentId);
            await this.appendLocal({ agent_id: agentId, points, pings, proxy_checks: proxyChecks });
            for (const item of group) {
              drainState(item).telemetryAppended = true;
              await saveProgress(item);
            }
          }
        } catch (error) {
          console.error('drain buffered agent reports failed:', String(error?.message || error));
          failures.push(...group);
          continue;
        }
        if ((noPublicIpAgents.get(agentId) || 0) === 1 && group[0].prev_report_at && !drainState(group[0]).availabilityPersisted) {
          const lastAt = group[group.length - 1].ts;
          try {
            await recordAgentAvailability(this.env, agentId, group[0].prev_report_at, lastAt);
            drainState(group[0]).availabilityPersisted = true;
            await saveProgress(group[0]);
          } catch (error) {
            groupFailed = true;
            console.error('record agent availability failed:', String(error?.message || error));
          }
        }
        const trafficSettings = trafficSettingsByAgent.get(agentId) || null;
        for (const item of group) {
          if (item.net && !drainState(item).trafficPersisted) {
            try {
              const outcome = await persistAgentTraffic(this.env, agentId, { net: item.net, uptime_sec: item.uptime_sec ?? item.state?.uptime_sec }, item.ts, trafficSettings ? { settings: trafficSettings } : {});
              drainState(item).trafficPersisted = true;
              // Traffic is disabled for this target: there is no non-idempotent
              // D1 effect to checkpoint, so avoid rewriting the whole report just
              // to remember a no-op. Enabled/throttled writes keep their old
              // durable progress semantics.
              if (outcome?.reason === 'disabled') continue;
              await saveProgress(item);
            } catch (error) {
              groupFailed = true;
              console.error('replay agent traffic failed:', String(error?.message || error));
            }
          }
        }
        const latestItem = group.reduce((latest, item) => (
          item.state && (!latest || agentStateTimestamp(item.state.updated_at) > agentStateTimestamp(latest.state?.updated_at)) ? item : latest
        ), null);
        if (latestItem?.state && !drainState(latestItem).latestStatePersisted) {
          try {
            const outcome = await this.persistLatestState(agentId, latestItem.state);
            if (outcome?.persisted === true) {
              drainState(latestItem).latestStatePersisted = true;
              await saveProgress(latestItem);
            } else {
              groupFailed = true;
            }
          } catch (error) {
            groupFailed = true;
            console.error('persist latest agent state failed:', String(error?.message || error));
          }
        }
        if (groupFailed) {
          failures.push(...group);
          continue;
        }
        let deleteFailed = false;
        for (const item of group) {
          try {
            await removeRecord(item);
          } catch (error) {
            deleteFailed = true;
            failures.push(item);
            console.error('release drained telemetry report failed:', String(error?.message || error));
          }
        }
        if (!deleteFailed) drained += group.length;
      }
      recountPending();
      const requeued = [...failures, ...preFailures];
      if (requeued.length) {
        this.memReports = [...requeued, ...this.memReports];
        this.recountMemReportsBytes();
        this.trimMemReportCache();
        const existing = await storage.getAlarm();
        const retryAt = Date.now() + 60_000;
        if (existing == null || existing > retryAt) await storage.setAlarm(retryAt);
      }
      if (drained > 0) console.log(JSON.stringify({ diag: 'drain', drained, failCount: requeued.length, agents: groups.size }));
      return drained;
    });
  }

  // Authoritative "Agent last reported" clock. Reports arrive through two
  // transports: WSS (recorded here on every accepted message) and the HTTP
  // fallback (recorded through the internal /last-seen route). Both keep the
  // in-memory value exact and persist it in bounded steps so an evicted DO
  // still answers within the alert threshold instead of falling back to the
  // 300s-throttled latest state or the 900s-throttled D1 mirror.
  async recordAgentLastSeen(rawAgentId, seenAt = null) {
    const agentId = sanitizeAgentId(rawAgentId);
    if (!agentId) return { ok: false, error: 'Agent ID 无效' };
    const at = Math.floor(Number(seenAt) || 0) || nowSec();
    if (Number(this.memLastSeen.get(agentId) || 0) < at) this.memLastSeen.set(agentId, at);
    // Best effort: a storage hiccup must never fail telemetry ingestion.
    try {
      const key = lastSeenKey(agentId);
      // Cache the persisted copy separately from the exact in-memory clock so
      // every message does not need a SQLite read just to decide throttling.
      let persisted = this.lastSeenPersistAt.get(agentId);
      if (persisted === undefined) {
        persisted = Number(await this.state.storage.get(key) || 0);
        this.lastSeenPersistAt.set(agentId, persisted);
      }
      if (at > persisted && (persisted === 0 || at - persisted >= LAST_SEEN_PERSIST_INTERVAL_SEC)) {
        await this.state.storage.put(key, at);
        this.lastSeenPersistAt.set(agentId, at);
      }
    } catch (error) {
      console.error('agent last-seen persist failed:', String(error?.message || error));
    }
    return { ok: true, agent_id: agentId, last_seen: at };
  }

  async persistLatestState(agentId, state) {
    const now = nowSec();
    const lastPersistedAt = Number(this.latestPersistAt.get(agentId) || 0);
    if (lastPersistedAt > 0 && now - lastPersistedAt < LATEST_PERSIST_THROTTLE_SEC) {
      return { ok: false, persisted: false, throttled: true, reason: 'throttled', next_allowed_at: lastPersistedAt + LATEST_PERSIST_THROTTLE_SEC };
    }
    // Only advance the throttle marker after every required write succeeded.
    // A failed DO storage put (or D1 mirror write) must be retried immediately
    // by the caller instead of being suppressed for the whole window.
    await this.state.storage.put(latestStateKey(agentId), state);
    // When the buffered-state architecture is active the DO storage is the
    // authoritative copy and read paths merge it in; the D1 mirror only exists
    // for deployments that keep AGENT_METRICS_STATE_TO_D1 enabled (or when no
    // TelemetryBuffer is bound). Writing it unconditionally was the second
    // largest D1 write source at scale.
    if (!bufferedAgentStateEnabled(this.env)) {
      await persistAgentMetricsStateFallback(this.env, { ...state, updated_at: new Date(now * 1000).toISOString() });
    }
    this.latestPersistAt.set(agentId, now);
    return { ok: true, persisted: true, throttled: false };
  }

  async openAgentLifecycle(agentId) {
    const key = agentLifecycleKey(agentId);
    const current = await this.state.storage.get(key);
    if (current?.deleted_at) {
      const lifecycle = { epoch: (Number(current.epoch) || 0) + 1, deleted_at: null, opened_at: nowSec() };
      await this.state.storage.put(key, lifecycle);
      this.memLifecycle.set(agentId, lifecycle);
      return lifecycle;
    }
    if (current && Number(current.epoch) > 0) { this.memLifecycle.set(agentId, current); return current; }
    const lifecycle = { epoch: 1, deleted_at: null, opened_at: nowSec() };
    await this.state.storage.put(key, lifecycle);
    this.memLifecycle.set(agentId, lifecycle);
    return lifecycle;
  }

  async markAgentDeleted(agentId) {
    const key = agentLifecycleKey(agentId);
    const current = await this.state.storage.get(key);
    const deleted = {
      epoch: (Number(current?.epoch) || 0) + 1,
      deleted_at: nowSec(),
    };
    await this.state.storage.put(key, deleted);
    this.memLifecycle.set(agentId, deleted);
  }

  async currentAgentLifecycleEpoch(agentId, expectedEpoch = null) {
    if (!agentId) return null;
    let current = this.memLifecycle.get(agentId);
    if (current === undefined) {
      current = await this.state.storage.get(agentLifecycleKey(agentId)) || null;
      if (current) this.memLifecycle.set(agentId, current);
    }
    if (current?.deleted_at) return null;
    if (!current) return Number(expectedEpoch || 0) || 0;
    const epoch = Number(current?.epoch || expectedEpoch || 0) || 0;
    if (!epoch) return null;
    if (expectedEpoch != null && Number(expectedEpoch) > 0 && epoch !== Number(expectedEpoch)) return null;
    return epoch;
  }

  // One bounded target query per drain batch replaces one D1 SELECT per report
  // when computing traffic_enabled settings. Missing/deleted targets simply
  // fall back to persistAgentTraffic's existing lookup.
  async loadTrafficSettingsMap(agentIds) {
    const map = new Map();
    const ids = [...new Set((agentIds || []).map(id => sanitizeAgentId(id)).filter(Boolean))];
    if (!this.env?.DB || !ids.length) return map;
    const at = nowSec();
    for (let offset = 0; offset < ids.length; offset += 80) {
      const chunk = ids.slice(offset, offset + 80);
      const marks = chunk.map(() => '?').join(',');
      let rows = null;
      try {
        rows = await this.env.DB.prepare(`SELECT id, traffic_enabled, traffic_quota_gb, traffic_mode, traffic_reset_day, expires_at FROM targets WHERE id IN (${marks})`).bind(...chunk).all();
      } catch (_) {
        try {
          rows = await this.env.DB.prepare(`SELECT id, traffic_enabled, traffic_quota_gb, expires_at FROM targets WHERE id IN (${marks})`).bind(...chunk).all();
        } catch (_) {}
      }
      for (const row of rows?.results || []) {
        const id = sanitizeAgentId(row?.id);
        if (id) map.set(id, trafficSettingsFromTarget(row, this.env, at));
      }
    }
    return map;
  }

  async loadNoPublicIpAgents(agentIds) {
    const map = new Map();
    if (!this.env.DB || !agentIds.length) return map;
    for (let offset = 0; offset < agentIds.length; offset += 90) {
      const chunk = agentIds.slice(offset, offset + 90);
      try {
        const rows = await this.env.DB.prepare(`SELECT id FROM targets WHERE no_public_ip = 1 AND id IN (${chunk.map(() => '?').join(',')})`)
          .bind(...chunk).all();
        for (const row of rows.results || []) map.set(String(row.id), 1);
      } catch (error) {
        console.error('load no-public-ip targets failed:', String(error?.message || error));
      }
    }
    return map;
  }

  async append(body) {
    const agentId = sanitizeAgentId(body?.agent_id);
    if (!agentId) throw new Error('Agent ID 无效');
    await this.ensureLegacyBufferMigrated(agentId);
    const result = await this.appendLocal(body);
    if (result?.skipped) return result;
    await this.scheduleFlush();
    const now = nowSec();
    // HTTP-fallback reports arrive here directly. Listing every live chunk on
    // each report made ingestion cost O(agents * chunks) DO reads even though
    // completed hours only become eligible at the archive boundary. Share the
    // same in-memory gate as alarm(): scan once to discover the boundary, then
    // only rescan once that boundary is due (or pending exports need retrying).
    if (this.exportsPending || !this.nextBufferFlushAtSec || now >= this.nextBufferFlushAtSec) {
      try {
        await this.flushCompletedHours(now);
      } catch (error) {
        this.nextBufferFlushAtSec = 0;
        throw error;
      }
    }
    return result;
  }

  // One shared stream instance owns every Agent's live buffer so WSS drains do
  // not cost an extra Durable Object request per Agent report. Chunks are keyed
  // by Agent, so this local write replaces the former per-Agent DO fetch while
  // keeping the same five-minute merge semantics.
  async appendLocal(body) {
    return this.withBufferLock(() => this.appendLocalLocked(body));
  }

  async appendLocalLocked(body) {
    const agentId = sanitizeAgentId(body?.agent_id);
    if (!agentId) throw new Error('Agent ID 无效');
    const grouped = groupByChunk(body?.points, body?.pings, body?.proxy_checks);
    if (!grouped.size) return { ok: true, skipped: true, chunks: 0 };

    await this.state.storage.transaction(async (txn) => {
      for (const [chunk, incoming] of grouped) {
        const key = chunkKey(agentId, chunk);
        const existing = await txn.get(key) || emptyBuffer(agentId, chunk);
        await txn.put(key, compactBuffer(mergeBuffer(existing, incoming, agentId, chunk, CHUNK_SEC)));
      }
    });
    return { ok: true, agent_id: agentId, chunks: grouped.size };
  }

  // Existing installs still hold the current hour of points in their former
  // per-Agent buffer DO. Migrate that data once per Agent on first use so live
  // reads never lose the transition window.
  async ensureLegacyBufferMigrated(rawAgentId) {
    const agentId = sanitizeAgentId(rawAgentId);
    if (!agentId || !this.env.TELEMETRY_BUFFER) return;
    if (String(this.state?.id?.name || '') !== agentMetricsStreamInstance(this.env)) return;
    if (this.migratedAgents.has(agentId)) return;
    const flagKey = `migrated:${agentId}`;
    try {
      if (await this.state.storage.get(flagKey)) {
        this.migratedAgents.add(agentId);
        return;
      }
    } catch (_) {}
    try {
      const legacy = this.env.TELEMETRY_BUFFER.get(this.env.TELEMETRY_BUFFER.idFromName(`agent:${agentId}`));
      const response = await legacy.fetch('https://nie-sla.internal/read?since=0', { headers: internalRequestHeaders(this.env) });
      if (response.ok) {
        const body = await response.json().catch(() => null);
        const points = Array.isArray(body?.points) ? body.points : [];
        const pings = Array.isArray(body?.pings) ? body.pings : [];
        const proxyChecks = Array.isArray(body?.proxy_checks) ? body.proxy_checks : [];
        if (points.length || pings.length || proxyChecks.length) {
          await this.appendLocal({ agent_id: agentId, points, pings, proxy_checks: proxyChecks });
        }
        await legacy.fetch('https://nie-sla.internal/delete', { method: 'POST', headers: internalRequestHeaders(this.env) }).catch(() => {});
      }
    } catch (error) {
      console.error('telemetry buffer migration deferred:', String(error?.message || error));
      return;
    }
    await this.state.storage.put(flagKey, nowSec()).catch(() => {});
    this.migratedAgents.add(agentId);
  }

  async purgePendingAgentLocked(agentId) {
    const storage = this.state.storage;
    const rows = await this.listStorageEntries(PENDING_REPORT_PREFIX);
    for (const [key, value] of rows) {
      if (!value || typeof value !== 'object') continue;
      if (sanitizeAgentId(String(value.agent_id || '')) !== agentId) continue;
      await storage.delete(key);
    }
    const markers = await this.listStorageEntries(PENDING_REPORT_DEDUP_PREFIX);
    for (const [key, value] of markers) {
      if (sanitizeAgentId(String(value?.agent_id || '')) !== agentId) continue;
      await storage.delete(key);
    }
    // Force the next enqueue/drain to recount the durable queue from storage.
    this.pendingLoaded = false;
  }

  async deleteAgentBuffer(rawAgentId) {
    const agentId = sanitizeAgentId(rawAgentId);
    if (!agentId) return { ok: false, error: 'Agent ID 无效' };
    return this.withPendingLock(() => this.withBufferLock(async () => {
    let deleted = 0;
    const prefix = `${CHUNK_PREFIX}${agentId}:`;
    for (const [key] of await this.listStorageEntries(prefix)) {
      await this.state.storage.delete(key);
      deleted += 1;
    }
    for (const [key, value] of await this.listStorageEntries(EXPORT_PREFIX)) {
      if (sanitizeAgentId(value?.agent_id) !== agentId) continue;
      await this.state.storage.delete(key);
      deleted += 1;
    }
    await this.state.storage.delete(`migrated:${agentId}`).catch(() => {});
    await this.state.storage.delete(lastSeenKey(agentId)).catch(() => {});
    this.memLastSeen.delete(agentId);
    this.migratedAgents.delete(agentId);
    this.memReports = this.memReports.filter((report) => sanitizeAgentId(String(report?.agent_id || '')) !== agentId);
    this.recountMemReportsBytes();
    await this.purgePendingAgentLocked(agentId);
    return { ok: true, agent_id: agentId, deleted };
    }));
  }

  async readFleetLatestStates() {
    const rows = await this.listStorageEntries(LATEST_STATE_PREFIX);
    const states = {};
    for (const [key, value] of rows) {
      const agentId = sanitizeAgentId(String(key).slice(LATEST_STATE_PREFIX.length));
      if (agentId && value && typeof value === 'object' && !Array.isArray(value)) states[agentId] = value;
    }
    // Storage persists latest states at most once per LATEST_PERSIST_THROTTLE_SEC,
    // so fleet readers (status snapshot, alerts, admin) could briefly see an
    // older row while this instance already holds a fresher report in memory.
    // In-memory states are never older than their persisted copy: overlay them.
    for (const [key, value] of this.memLatest || []) {
      const agentId = sanitizeAgentId(value?.agent_id || key);
      if (!agentId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const current = states[agentId];
      if (!current || agentStateTimestamp(value.updated_at) >= agentStateTimestamp(current.updated_at)) {
        states[agentId] = value;
      }
    }
    const lastSeenRows = await this.listStorageEntries(LAST_SEEN_PREFIX);
    const lastSeen = {};
    for (const [key, value] of lastSeenRows) {
      const agentId = sanitizeAgentId(String(key).slice(LAST_SEEN_PREFIX.length));
      const at = Math.floor(Number(value) || 0);
      if (agentId && at > 0) lastSeen[agentId] = at;
    }
    // The in-memory heartbeat is always at least as fresh as its persisted copy.
    for (const [agentId, at] of this.memLastSeen || []) {
      const id = sanitizeAgentId(agentId);
      if (id && Number(at) > Number(lastSeen[id] || 0)) lastSeen[id] = Math.floor(Number(at));
    }
    return { ok: true, states, last_seen: lastSeen };
  }

  async readControlSnapshot(agentId = '') {
    const scopedAgentId = sanitizeAgentId(agentId);
    const now = nowSec();
    const cacheKey = scopedAgentId ? `control:ping:${scopedAgentId}` : 'control:ping';
    let cached = this.memControl.get(cacheKey);
    if (!cached) {
      cached = await this.state.storage.get(cacheKey);
      if (cached) this.memControl.set(cacheKey, cached);
    }
    const ttl = Math.max(60, Math.min(3600, Number(this.env.PROBE_CONTROL_CACHE_SEC || 300)));
    const materialize = async (internal) => {
      if (!internal) return null;
      // report_interval_sec is viewer-gated and must not be frozen inside the
      // DO-storage control snapshot; it is computed fresh on every ack from the
      // short-TTL viewer cache. Drop any value cached by an older build.
      const { proxy_targets_internal: _proxyRows, report_interval_sec: _staleReportInterval, ...control } = internal;
      let proxyTargets = [];
      try {
        proxyTargets = await getCachedProxyControl(this.env, _proxyRows || [], scopedAgentId);
      } catch (error) {
        console.error('read WSS proxy control failed:', String(error?.message || error));
      }
      const reportIntervalSec = await getAdaptiveReportInterval(this.env);
      return {
        ...control,
        ...(reportIntervalSec == null ? {} : { report_interval_sec: reportIntervalSec }),
        proxy_targets: proxyTargets,
        proxy_canary_host: String(this.env.PROXY_CANARY_HOST || 'example.com').trim() || 'example.com',
        proxy_canary_port: Math.max(1, Math.min(65535, Number(this.env.PROXY_CANARY_PORT || 443) || 443)),
      };
    };
    if (cached?.control && Number(cached.fetched_at || 0) + ttl > now) return materialize(cached.control);
    try {
      const rows = await this.env.DB?.prepare(`SELECT id, target, enabled, expected_status FROM ping_targets WHERE enabled = 1 ORDER BY name LIMIT 500`).all();
      const targets = (rows?.results || []).map(row => ({
        id: String(row.id || '').slice(0, 128),
        target: String(row.target || '').slice(0, 2048),
        enabled: Number(row.enabled || 0) === 1,
        protocol: pingTargetProtocol(row.target),
        expected_status: row.expected_status == null || row.expected_status === '' ? null : String(row.expected_status).slice(0, 128),
      })).filter(row => row.id && row.target && ['tcp', 'http'].includes(row.protocol));
      let trafficCorrections = {};
      try {
        trafficCorrections = await listTrafficCorrections(this.env);
      } catch (_) {}
      let proxyTargetsInternal = [];
      try {
        proxyTargetsInternal = await getProxyControlRows(this.env, scopedAgentId);
      } catch (_) {
        // The proxy tables are additive; keep existing Agent control working
        // while an older database is being upgraded or has no proxy targets.
      }
      const control = { ping_interval_sec: await getPingIntervalSec(this.env), ping_targets: targets, proxy_targets_internal: proxyTargetsInternal, traffic_corrections: trafficCorrections };
      const snapshot = { fetched_at: now, control };
      await this.state.storage.put(cacheKey, snapshot);
      this.memControl.set(cacheKey, snapshot);
      return materialize(control);
    } catch (error) {
      console.error('read WSS control snapshot failed:', String(error?.message || error));
      return materialize(cached?.control || null);
    }
  }

  async read(since, until, rawAgentId = null) {
    const start = Number.isFinite(since) ? Math.floor(since) : 0;
    const end = Number.isFinite(until) ? Math.floor(until) : nowSec();
    const scopedAgentId = rawAgentId ? sanitizeAgentId(rawAgentId) : null;
    if (scopedAgentId) await this.ensureLegacyBufferMigrated(scopedAgentId).catch(() => {});
    const rows = await this.bufferRows();
    const points = [];
    const pings = [];
    const proxyChecks = [];
    for (const value of rows.values()) {
      if (scopedAgentId && sanitizeAgentId(value?.agent_id) !== scopedAgentId) continue;
      for (const point of bufferPoints(value)) {
        const ts = Number(point?.ts || 0);
        if (ts >= start && ts <= end) points.push(point);
      }
      for (const ping of bufferPings(value)) {
        const ts = Number(ping?.ts || 0);
        if (ts >= start && ts <= end) pings.push(ping);
      }
      for (const check of bufferProxyChecks(value)) {
        const ts = Number(check?.ts || 0);
        if (ts >= start && ts <= end) proxyChecks.push(check);
      }
    }
    points.sort((a, b) => Number(a.ts) - Number(b.ts));
    pings.sort((a, b) => Number(a.ts) - Number(b.ts) || String(a.target_id).localeCompare(String(b.target_id)));
    proxyChecks.sort((a, b) => Number(a.ts) - Number(b.ts) || String(a.target_id).localeCompare(String(b.target_id)));
    // Cap the response so a wide range cannot be materialized bindlessly;
    // keeping the tail preserves the most recent points.
    const tail = (list) => (list.length > MAX_BUFFER_READ_POINTS ? list.slice(-MAX_BUFFER_READ_POINTS) : list);
    return { ok: true, points: tail(points), pings: tail(pings), proxy_checks: tail(proxyChecks) };
  }

  async flushCompletedHours(currentAt) {
    return this.withBufferLock(() => this.flushCompletedHoursLocked(currentAt));
  }

  async flushCompletedHoursLocked(currentAt) {
    const flushInterval = telemetryFlushIntervalSec(this.env);
    const flushBefore = Number(currentAt) - FLUSH_GRACE_SEC;
    const rows = await this.bufferRows();
    const completed = new Map();
    for (const [key, value] of rows) {
      const start = bufferedStart(key);
      const hour = hourStart(start);
      const agentId = sanitizeAgentId(value?.agent_id);
      if (!agentId || !Number.isFinite(start) || hour + flushInterval > flushBefore) continue;
      const groupKey = `${agentId}|${hour}`;
      const item = completed.get(groupKey) || { agentId, hour, keys: [], buffers: [] };
      item.keys.push(key);
      item.buffers.push(value);
      completed.set(groupKey, item);
    }
    let retry = false;
    let remainingRows = rows.size;
    for (const item of completed.values()) {
      try {
        let merged = emptyBuffer(item.agentId, item.hour);
        for (const value of item.buffers) merged = mergeBuffer(merged, value, item.agentId, item.hour, HOUR_SEC);
        await flushHour(this.env, merged);
        await this.queueExport(item.agentId, item.hour);
        for (const key of item.keys) await this.state.storage.delete(key);
        remainingRows = Math.max(0, remainingRows - item.keys.length);
      } catch (error) {
        retry = true;
        console.error('telemetry buffer flush failed:', String(error?.message || error));
      }
    }
    await this.flushPendingExports(currentAt);
    if (retry) {
      this.nextBufferFlushAtSec = 0;
      await this.scheduleAlarmIfSooner(5 * 60 * 1000);
    } else if (remainingRows > 0) {
      this.nextBufferFlushAtSec = hourStart(currentAt) + flushInterval + FLUSH_GRACE_SEC + 30;
      await this.scheduleFlush();
    } else {
      this.nextBufferFlushAtSec = 0;
    }
  }

  async queueExport(rawAgentId, hour) {
    if (!timeseriesExportEnabled(this.env)) return;
    this.exportsPending = true;
    const agentId = sanitizeAgentId(rawAgentId);
    const key = `${EXPORT_PREFIX}${agentId}:${hourStart(hour)}`;
    const current = normalizeExportAttempt(await this.state.storage.get(key));
    await this.state.storage.put(key, { agent_id: agentId, hour: hourStart(hour), ...current });
  }

  async flushPendingExports(currentAt) {
    if (!timeseriesExportEnabled(this.env)) { this.exportsPending = false; return; }
    const rows = await this.listStorageEntries(EXPORT_PREFIX);
    let retry = false;
    for (const [key, value] of rows) {
      const hour = hourStart(value?.hour || String(key).slice(String(key).lastIndexOf(':') + 1));
      const nextAt = Number(value?.next_at || 0);
      if (nextAt > currentAt) { retry = true; continue; }
      try {
        const object = await readR2Object(this.env.ARCHIVE, telemetryKey(this.env, sanitizeAgentId(value?.agent_id), hour));
        if (!object) { await this.state.storage.delete(key); continue; }
        await exportTelemetryHour(this.env, value.agent_id, hour, pingsFromPayload(object?.pings));
        await this.state.storage.delete(key);
      } catch (error) {
        const attempt = normalizeExportAttempt(value);
        const attempts = attempt.attempts + 1;
        if (attempts >= maxExportAttempts) {
          console.error('time-series export dropped after retry limit:', String(error?.message || error));
          await this.state.storage.delete(key);
          continue;
        }
        const delay = Math.min(3600, 300 * (2 ** Math.min(attempts - 1, 3)));
        await this.state.storage.put(key, {
          agent_id: value.agent_id,
          hour,
          attempts,
          last_error: normalizeExportAttempt({ last_error: error?.message || error }).last_error,
          next_at: currentAt + delay,
        });
        retry = true;
      }
    }
    this.exportsPending = retry;
    if (retry) await this.scheduleAlarmIfSooner(5 * 60 * 1000);
  }

  async scheduleAlarmIfSooner(delayMs) {
    const at = Date.now() + delayMs;
    const existing = await this.state.storage.getAlarm();
    if (existing == null || existing > at) await this.state.storage.setAlarm(at);
  }

  async scheduleFlush() {
    const flushInterval = telemetryFlushIntervalSec(this.env);
    const alarmAt = (hourStart(nowSec()) + flushInterval + FLUSH_GRACE_SEC + 30) * 1000;
    const current = await this.state.storage.getAlarm();
    if (current == null || current > alarmAt) await this.state.storage.setAlarm(alarmAt);
  }

  async listStorageEntries(prefix, pageLimit = STORAGE_LIST_PAGE_LIMIT) {
    const entries = new Map();
    let startAfter;
    while (true) {
      const page = await this.state.storage.list(startAfter
        ? { prefix, limit: pageLimit, startAfter }
        : { prefix, limit: pageLimit });
      const before = entries.size;
      for (const [key, value] of page) if (!entries.has(key)) entries.set(key, value);
      if (page.size < pageLimit || entries.size === before) break;
      const lastKey = [...page.keys()].pop();
      if (!lastKey || lastKey === startAfter) break;
      startAfter = lastKey;
    }
    return entries;
  }

  async bufferRows(limit = null) {
    const chunks = limit == null
      ? await this.listStorageEntries(CHUNK_PREFIX)
      : await this.state.storage.list({ prefix: CHUNK_PREFIX, limit });
    if (limit != null && chunks.size >= limit) return chunks;
    const legacy = limit == null
      ? await this.listStorageEntries(LEGACY_BUFFER_PREFIX)
      : await this.state.storage.list({ prefix: LEGACY_BUFFER_PREFIX, limit: limit - chunks.size });
    return new Map([...chunks, ...legacy]);
  }
}

function parseJsonMessage(text) {
  if (text.length > MAX_AGENT_PAYLOAD_BYTES) throw new Error('metrics 数据过大');
  return JSON.parse(text);
}

async function reportFingerprint(agentId, lifecycleEpoch, message) {
  const prefix = new TextEncoder().encode(`${agentId}|${Number(lifecycleEpoch || 0)}|`);
  const body = typeof message === 'string'
    ? new TextEncoder().encode(message)
    : message instanceof ArrayBuffer
      ? new Uint8Array(message)
      : ArrayBuffer.isView(message)
        ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
        : new TextEncoder().encode(String(message));
  const bytes = new Uint8Array(prefix.length + body.length);
  bytes.set(prefix, 0);
  bytes.set(body, prefix.length);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  let hash = 0x811c9dc5;
  for (const value of bytes) {
    hash ^= value;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv-${bytes.length}-${hash.toString(16).padStart(8, '0')}`;
}

function parseBinaryMessage(message) {
  const bytes = message instanceof ArrayBuffer
    ? new Uint8Array(message)
    : ArrayBuffer.isView(message)
      ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
      : null;
  if (!bytes) return decodeAgentMetricsProtobuf(message);
  if (bytes.byteLength > MAX_AGENT_PAYLOAD_BYTES) throw new Error('metrics 数据过大');
  if (bytes[0] === 0x7b || bytes[0] === 0x5b) return parseJsonMessage(new TextDecoder().decode(bytes));
  return decodeAgentMetricsProtobuf(bytes);
}

export async function appendBufferedAgentTelemetry(env, agentId, points, pings, proxyChecks = []) {
  if (!env.TELEMETRY_BUFFER) return null;
  const id = sanitizeAgentId(agentId);
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const response = await stub.fetch('https://nie-sla.internal/append', {
    method: 'POST',
    headers: internalRequestHeaders(env),
    body: JSON.stringify({ agent_id: id, points, pings, proxy_checks: proxyChecks }),
  });
  if (!response.ok) throw new Error(`遥测缓冲写入失败：HTTP ${response.status}`);
  return response.json();
}

export async function readPublicAgentMetrics(env, sourceUrl) {
  const agentId = sanitizeAgentId(sourceUrl.searchParams.get('agent_id') || env.DEFAULT_AGENT_ID || 'vps');
  let shard = 0;
  for (let i = 0; i < agentId.length; i++) shard = (shard * 31 + agentId.charCodeAt(i)) % PUBLIC_METRICS_READER_SHARDS;
  // A fixed pool bounds instances for guessed IDs and keeps expensive public
  // reads off the shared instance that accepts Agent reports and heartbeats.
  const id = env.TELEMETRY_BUFFER.idFromName(`public-metrics-reader-v1-${shard}`);
  const stub = env.TELEMETRY_BUFFER.get(id);
  const url = new URL('https://nie-sla.internal/public-metrics');
  url.search = sourceUrl.search;
  return stub.fetch(url.toString(), { headers: internalRequestHeaders(env) });
}

export async function readBufferedAgentTelemetry(env, agentId, since, until) {
  if (!env.TELEMETRY_BUFFER) return { points: [], pings: [], proxy_checks: [] };
  const id = sanitizeAgentId(agentId);
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const url = new URL('https://nie-sla.internal/read');
  url.searchParams.set('agent_id', id);
  url.searchParams.set('since', String(Math.floor(Number(since) || 0)));
  url.searchParams.set('until', String(Math.floor(Number(until) || nowSec())));
  const response = await stub.fetch(url.toString(), { headers: internalRequestHeaders(env) });
  if (!response.ok) return { points: [], pings: [], proxy_checks: [] };
  const body = await response.json().catch(() => ({}));
  return {
    points: Array.isArray(body?.points) ? body.points : [],
    pings: Array.isArray(body?.pings) ? body.pings : [],
    proxy_checks: Array.isArray(body?.proxy_checks) ? body.proxy_checks : [],
  };
}

export async function readBufferedAgentLatestState(env, agentId) {
  if (!env.TELEMETRY_BUFFER) return null;
  const id = sanitizeAgentId(agentId);
  if (!id) return null;
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const url = new URL('https://nie-sla.internal/latest');
  url.searchParams.set('agent_id', id);
  const response = await stub.fetch(url.toString(), { headers: internalRequestHeaders(env) });
  if (!response.ok) return null;
  const body = await response.json().catch(() => ({}));
  return body?.state && typeof body.state === 'object' && !Array.isArray(body.state) ? body.state : null;
}

export async function readFleetLatestSnapshot(env, options = {}) {
  // Default shape stays { states, lastSeen } for compatibility. Alert
  // evaluation opts into `withStatus` so it can tell a failed/unavailable
  // fleet read apart from a genuinely empty fleet (the D1 mirror fallback
  // must never be mistaken for a failed-heartbeat answer).
  const withStatus = options?.withStatus === true;
  const empty = () => (withStatus ? { states: {}, lastSeen: {}, available: false } : { states: {}, lastSeen: {} });
  if (!env.TELEMETRY_BUFFER) return empty();
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const response = await stub.fetch('https://nie-sla.internal/fleet/latest', { headers: internalRequestHeaders(env) });
  if (!response.ok) return empty();
  const body = await response.json().catch(() => null);
  const valid = Boolean(body && typeof body === 'object' && body.ok === true);
  const states = valid && body.states && typeof body.states === 'object' && !Array.isArray(body.states) ? body.states : {};
  const lastSeen = valid && body.last_seen && typeof body.last_seen === 'object' && !Array.isArray(body.last_seen) ? body.last_seen : {};
  if (!withStatus) return { states, lastSeen };
  return { states, lastSeen, available: valid };
}

export async function readFleetLatestAgentStates(env) {
  return (await readFleetLatestSnapshot(env)).states;
}

// HTTP-fallback reports never touch the DO latest state, so record their
// arrival as a heartbeat. Best effort: a failed touch must not fail the report.
export async function touchBufferedAgentLastSeen(env, agentId, seenAt = nowSec()) {
  if (!env.TELEMETRY_BUFFER) return false;
  const id = sanitizeAgentId(agentId);
  if (!id) return false;
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const response = await stub.fetch('https://nie-sla.internal/last-seen', {
    method: 'POST',
    headers: internalRequestHeaders(env),
    body: JSON.stringify({ agent_id: id, seen_at: Math.floor(Number(seenAt) || 0) || nowSec() }),
  });
  return response.ok;
}

export async function deleteBufferedAgentLatestState(env, agentId) {
  if (!env.TELEMETRY_BUFFER) return { ok: true, skipped: true };
  const id = sanitizeAgentId(agentId);
  if (!id) return { ok: true, skipped: true };
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const url = new URL('https://nie-sla.internal/latest');
  url.searchParams.set('agent_id', id);
  const response = await stub.fetch(url.toString(), { method: 'DELETE', headers: internalRequestHeaders(env) });
  if (!response.ok) throw new Error(`Agent latest state 删除失败：HTTP ${response.status}`);
  return response.json();
}

export async function deleteBufferedAgentTelemetry(env, agentId) {
  if (!env.TELEMETRY_BUFFER) return { ok: true, skipped: true };
  const id = sanitizeAgentId(agentId);
  if (!id) return { ok: true, skipped: true };
  await deleteBufferedAgentLatestState(env, id);
  const url = new URL('https://nie-sla.internal/delete-agent');
  url.searchParams.set('agent_id', id);
  const stub = env.TELEMETRY_BUFFER.get(env.TELEMETRY_BUFFER.idFromName(agentMetricsStreamInstance(env)));
  const response = await stub.fetch(url.toString(), { method: 'POST', headers: internalRequestHeaders(env) });
  if (!response.ok) throw new Error(`遥测缓冲删除失败：HTTP ${response.status}`);
  return response.json();
}

function groupByChunk(points, pings, proxyChecks) {
  const grouped = new Map();
  const bucket = (ts) => {
    const chunk = chunkStart(ts);
    const value = grouped.get(chunk) || { points: [], pings: [], proxy_checks: [] };
    grouped.set(chunk, value);
    return value;
  };
  for (const point of Array.isArray(points) ? points : []) {
    const ts = Number(point?.ts || 0);
    if (ts > 0) bucket(ts).points.push(point);
  }
  for (const ping of Array.isArray(pings) ? pings : []) {
    const ts = Number(ping?.ts || 0);
    if (ts > 0 && ping?.target_id) bucket(ts).pings.push(ping);
  }
  for (const check of Array.isArray(proxyChecks) ? proxyChecks : []) {
    const ts = Number(check?.ts || 0);
    if (ts > 0 && check?.target_id) bucket(ts).proxy_checks.push(check);
  }
  return grouped;
}

function mergeBuffer(existing, incoming, agentId, start, duration) {
  const byPoint = new Map();
  for (const point of [...bufferPoints(existing), ...bufferPoints(incoming)]) {
    const ts = Number(point?.ts || 0);
    if (ts >= start && ts < start + duration) byPoint.set(ts, point);
  }
  const byPing = new Map();
  for (const ping of [...bufferPings(existing), ...bufferPings(incoming)]) {
    const ts = Number(ping?.ts || 0);
    const targetId = String(ping?.target_id || '');
    if (targetId && ts >= start && ts < start + duration) byPing.set(`${targetId}:${ts}`, ping);
  }
  const byProxyCheck = new Map();
  for (const check of [...bufferProxyChecks(existing), ...bufferProxyChecks(incoming)]) {
    const ts = Number(check?.ts || 0);
    const targetId = String(check?.target_id || '');
    if (targetId && ts >= start && ts < start + duration) byProxyCheck.set(`${targetId}:${ts}`, check);
  }
  return {
    schema: duration === CHUNK_SEC ? 'nie-sla-telemetry-buffer-v2' : 'nie-sla-telemetry-buffer-v1',
    agent_id: agentId,
    chunk: start,
    hour: hourStart(start),
    points: [...byPoint.values()].sort((a, b) => Number(a.ts) - Number(b.ts)),
    pings: [...byPing.values()].sort((a, b) => Number(a.ts) - Number(b.ts) || String(a.target_id).localeCompare(String(b.target_id))),
    proxy_checks: [...byProxyCheck.values()].sort((a, b) => Number(a.ts) - Number(b.ts) || String(a.target_id).localeCompare(String(b.target_id))),
  };
}

async function flushHour(env, buffered) {
  if (!env.ARCHIVE) throw new Error('缺少 R2 的 ARCHIVE 绑定');
  const agentId = sanitizeAgentId(buffered?.agent_id);
  const hour = hourStart(buffered?.hour);
  const key = telemetryKey(env, agentId, hour);
  const existing = await readR2Object(env.ARCHIVE, key);
  const merged = mergeBuffer({
    points: metricsFromPayload(existing?.metrics),
    pings: pingsFromPayload(existing?.pings),
    proxy_checks: proxyChecksFromPayload(existing?.proxy_checks),
  }, buffered, agentId, hour, HOUR_SEC);
  const dayHour = utcDayHour(hour);
  const { body, bytes, encoding } = await encodeJsonBody({
    schema: 'nie-sla-agent-telemetry-hour-v1',
    agent_id: agentId,
    day: dayHour.day,
    hour: dayHour.hour,
    updated_at: new Date().toISOString(),
    metrics: { schema: 'nie-sla-agent-metrics-hour-v2', series: metricPointsToColumns(merged.points) },
    pings: { schema: 'nie-sla-agent-pings-hour-v2', series: pingPointsToSeries(merged.pings) },
    proxy_checks: { schema: 'nie-sla-proxy-checks-hour-v1', series: proxyChecksToSeries(merged.proxy_checks) },
  });
  await env.ARCHIVE.put(key, body, {
    httpMetadata: httpMetadataFor(encoding),
    customMetadata: { schema: 'nie-sla-agent-telemetry-hour-v1', agent_id: agentId, day: dayHour.day, hour: dayHour.hour, encoding: encoding || 'none' },
  });
  if (typeof env.ARCHIVE.head === 'function') {
    const verify = await env.ARCHIVE.head(key);
    if (!verify) throw new Error(`R2 telemetry hour write did not persist (${agentId} ${dayHour.day}/${dayHour.hour})`);
    if (Number.isFinite(Number(verify.size)) && Number(verify.size) !== bytes) throw new Error(`R2 telemetry hour size mismatch (${agentId} ${dayHour.day}/${dayHour.hour} expected ${bytes}, got ${verify.size})`);
  }
  const persisted = await readR2Object(env.ARCHIVE, key);
  if (persisted?.schema !== 'nie-sla-agent-telemetry-hour-v1'
    || String(persisted.agent_id || '') !== agentId
    || String(persisted.day || '') !== dayHour.day
    || String(persisted.hour || '') !== dayHour.hour
    || !persisted.metrics || !persisted.pings || !persisted.proxy_checks) {
    throw new Error(`R2 telemetry hour readback validation failed (${agentId} ${dayHour.day}/${dayHour.hour})`);
  }
  // Materialize the bounded public projections in the same write path. Public
  // readers consume these day rollups instead of decoding raw hourly history.
  await storePublicMetricRollupHour(env, agentId, hour, merged.points);
  await storePublicPingRollupHour(env, agentId, hour, merged.pings);
}

async function readR2Object(bucket, key) {
  const result = await readR2JsonResult({ ARCHIVE: bucket }, key);
  if (!result.ok) throw new Error(`R2 telemetry read failed (${key}): ${result.error}`);
  if (!result.found) return null;
  if (!result.value || typeof result.value !== 'object' || Array.isArray(result.value)) {
    throw new Error(`R2 telemetry object is invalid (${key})`);
  }
  return result.value;
}

function metricsFromPayload(payload) {
  if (Array.isArray(payload?.points)) return payload.points;
  const series = payload?.series;
  if (!series || !Array.isArray(series.dt)) return [];
  const fields = Array.isArray(series.fields) ? series.fields : Object.keys(series.values || {});
  const temperatureSensors = Array.isArray(series.temperature_sensors) ? series.temperature_sensors : [];
  return series.dt.map((delta, index) => {
    const point = { ts: Number(series.t0 || 0) + Number(delta || 0) };
    for (const field of fields) point[field] = Number(series.values?.[field]?.[index] || 0);
    const sensors = temperatureSensors.flatMap(sensor => {
      const normalized = normalizeBufferedTemperatureSensor({ ...sensor, temp_c: sensor?.temp_c?.[index] });
      return normalized ? [normalized] : [];
    });
    if (sensors.length) point.temperature_sensors = sensors;
    return point;
  });
}

function pingsFromPayload(payload) {
  if (Array.isArray(payload?.pings)) return payload.pings;
  if (!Array.isArray(payload?.series)) return [];
  const out = [];
  for (const series of payload.series) {
    for (let index = 0; index < (series?.dt || []).length; index++) {
      out.push({
        target_id: String(series.target_id || ''),
        ts: Number(series.t0 || 0) + Number(series.dt[index] || 0),
        latency_ms: series.latency_ms?.[index] == null ? null : Number(series.latency_ms[index]),
        ok: Number(series.ok?.[index] || 0),
      });
    }
  }
  return out;
}

function telemetryKey(env, agentId, hour) {
  const prefix = String(env.AGENT_METRICS_R2_PREFIX || 'agent-metrics-v1').replace(/^\/+|\/+$/g, '');
  const dayHour = utcDayHour(hour);
  return `${prefix}/${agentId}/${dayHour.day}/${dayHour.hour}/telemetry.json`;
}

function emptyBuffer(agentId, start) {
  return { agent_id: agentId, chunk: start, hour: hourStart(start), points: [], pings: [], proxy_checks: [] };
}

function compactBuffer(buffer) {
  return {
    schema: 'nie-sla-telemetry-buffer-v2',
    agent_id: buffer.agent_id,
    chunk: buffer.chunk,
    hour: buffer.hour,
    metric_series: metricPointsToColumns(buffer.points),
    ping_series: pingPointsToSeries(buffer.pings),
    proxy_check_series: proxyChecksToSeries(buffer.proxy_checks),
  };
}

function bufferPoints(value) {
  if (Array.isArray(value?.points)) return value.points;
  return metricsFromPayload({ series: value?.metric_series });
}

function bufferPings(value) {
  if (Array.isArray(value?.pings)) return value.pings;
  return pingsFromPayload({ series: value?.ping_series });
}

function bufferProxyChecks(value) {
  if (Array.isArray(value?.proxy_checks)) return value.proxy_checks;
  return proxyChecksFromPayload({ series: value?.proxy_check_series });
}

function chunkKey(agentId, chunk) {
  return `${CHUNK_PREFIX}${sanitizeAgentId(agentId)}:${chunkStart(chunk)}`;
}

function bufferedStart(key) {
  const text = String(key);
  if (!text.startsWith(CHUNK_PREFIX) && !text.startsWith(LEGACY_BUFFER_PREFIX)) return NaN;
  return Number(text.slice(text.lastIndexOf(':') + 1));
}

function telemetryFlushIntervalSec(env) {
  const raw = Number(env?.TELEMETRY_FLUSH_INTERVAL_SEC ?? DEFAULT_FLUSH_SEC);
  if (!Number.isFinite(raw)) return DEFAULT_FLUSH_SEC;
  return Math.max(MIN_FLUSH_SEC, Math.min(MAX_FLUSH_SEC, Math.floor(raw)));
}

function hourStart(value) {
  return Math.floor(Number(value || 0) / HOUR_SEC) * HOUR_SEC;
}

function chunkStart(value) {
  return Math.floor(Number(value || 0) / CHUNK_SEC) * CHUNK_SEC;
}

function metricPointsToColumns(points) {
  const list = [...(points || [])].sort((a, b) => Number(a.ts) - Number(b.ts));
  const fields = [...new Set(list.flatMap(point => Object.keys(point).filter(key => key !== 'ts' && key !== 'temperature_sensors')))];
  const t0 = Number(list[0]?.ts || 0);
  const values = Object.fromEntries(fields.map(field => [field, []]));
  const dt = [];
  for (const point of list) {
    dt.push(Number(point.ts) - t0);
    for (const field of fields) values[field].push(Number(point[field] || 0));
  }
  const temperatureSensors = temperatureSensorSeries(list);
  return {
    t0,
    dt,
    fields,
    values,
    ...(temperatureSensors.length ? { temperature_sensors: temperatureSensors } : {}),
  };
}

function normalizeBufferedTemperatureSensor(sensor) {
  const id = String(sensor?.id || '').trim().slice(0, 64);
  const label = String(sensor?.label || '').trim().slice(0, 128);
  const rawTemp = sensor?.temp_c;
  const temp = Number(rawTemp);
  if (!id || !label || rawTemp == null || rawTemp === '' || typeof rawTemp === 'boolean' || !Number.isFinite(temp)) return null;
  const kind = String(sensor?.kind || '');
  return {
    id,
    label,
    kind: ['cpu', 'gpu', 'motherboard', 'disk', 'chipset', 'other'].includes(kind) ? kind : 'other',
    temp_c: Math.max(-100, Math.min(1_000, temp)),
  };
}

function temperatureSensorSeries(points) {
  const sensors = new Map();
  for (const point of points || []) {
    for (const sensor of Array.isArray(point?.temperature_sensors) ? point.temperature_sensors.slice(0, 16) : []) {
      const normalized = normalizeBufferedTemperatureSensor(sensor);
      if (normalized && !sensors.has(normalized.id)) sensors.set(normalized.id, {
        id: normalized.id,
        label: normalized.label,
        kind: normalized.kind,
      });
    }
  }
  return [...sensors.values()].map(sensor => ({
    ...sensor,
    temp_c: (points || []).map(point => {
      const match = (point?.temperature_sensors || []).find(item => String(item?.id || '').trim() === sensor.id);
      return normalizeBufferedTemperatureSensor(match)?.temp_c ?? null;
    }),
  }));
}

function pingPointsToSeries(pings) {
  const grouped = new Map();
  for (const ping of pings || []) {
    const targetId = String(ping?.target_id || '');
    if (!targetId) continue;
    const list = grouped.get(targetId) || [];
    list.push(ping);
    grouped.set(targetId, list);
  }
  return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([targetId, list]) => {
    list.sort((a, b) => Number(a.ts) - Number(b.ts));
    const t0 = Number(list[0]?.ts || 0);
    return {
      target_id: targetId,
      t0,
      dt: list.map(point => Number(point.ts) - t0),
      latency_ms: list.map(point => point.latency_ms == null ? null : Number(point.latency_ms)),
      ok: list.map(point => Number(point.ok || 0)),
    };
  });
}

function proxyChecksToSeries(checks) {
  const grouped = new Map();
  for (const check of checks || []) {
    const targetId = String(check?.target_id || '');
    if (!targetId) continue;
    const list = grouped.get(targetId) || [];
    list.push(check);
    grouped.set(targetId, list);
  }
  return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([targetId, list]) => {
    list.sort((a, b) => Number(a.ts) - Number(b.ts));
    const t0 = Number(list[0]?.ts || 0);
    return {
      target_id: targetId,
      name: String(list[0]?.name || targetId).slice(0, 96),
      protocol: String(list[0]?.protocol || '').slice(0, 24),
      t0,
      dt: list.map(check => Number(check.ts) - t0),
      latency_ms: list.map(check => check.latency_ms == null ? null : Number(check.latency_ms)),
      handshake_ms: list.map(check => check.handshake_ms == null ? null : Number(check.handshake_ms)),
      first_byte_ms: list.map(check => check.first_byte_ms == null ? null : Number(check.first_byte_ms)),
      total_ms: list.map(check => check.total_ms == null ? null : Number(check.total_ms)),
      ok: list.map(check => Number(check.ok || 0)),
      stage: list.map(check => String(check.stage || '').slice(0, 32)),
      error: list.map(check => check.error == null ? null : String(check.error).slice(0, 64)),
    };
  });
}

function proxyChecksFromPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload.checks)) return payload.checks;
  if (!Array.isArray(payload.series)) return [];
  const out = [];
  for (const series of payload.series) {
    const targetId = String(series?.target_id || '');
    const t0 = Number(series?.t0 || 0);
    if (!targetId || !t0) continue;
    const dt = Array.isArray(series.dt) ? series.dt : [];
    for (let index = 0; index < dt.length; index += 1) {
      out.push({
        target_id: targetId,
        name: String(series.name || targetId),
        protocol: String(series.protocol || ''),
        ts: t0 + Number(dt[index] || 0),
        latency_ms: series.latency_ms?.[index] == null ? null : Number(series.latency_ms[index]),
        handshake_ms: series.handshake_ms?.[index] == null ? null : Number(series.handshake_ms[index]),
        first_byte_ms: series.first_byte_ms?.[index] == null ? null : Number(series.first_byte_ms[index]),
        total_ms: series.total_ms?.[index] == null ? null : Number(series.total_ms[index]),
        ok: Number(series.ok?.[index] || 0),
        stage: String(series.stage?.[index] || ''),
        error: series.error?.[index] == null ? null : String(series.error[index]),
      });
    }
  }
  return out;
}

function utcDayHour(ts) {
  const iso = new Date(hourStart(ts) * 1000).toISOString();
  return { day: iso.slice(0, 10), hour: iso.slice(11, 13) };
}
