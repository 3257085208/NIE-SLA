import assert from 'node:assert/strict';
import { StatusStream, compactStatusEvents } from '../src/status-stream.js';
import { internalRequestHeaders } from '../src/auth.js';

const events = compactStatusEvents([
  {
    target_id: 'VPS-A',
    saved: {
      state_update: {
        target_id: 'VPS-A',
        checked_at: 100,
        ok: 1,
        latency_ms: 20,
        daily: { '2026-08-21': { total: 99 } },
      },
    },
  },
  {
    target_id: 'vps-a',
    checked_at: 90,
    ok: 0,
  },
]);
assert.equal(events.length, 1, 'status events must deduplicate target updates');
assert.equal(events[0].target_id, 'VPS-A');
assert.equal(events[0].checked_at, 100);
assert.equal('daily' in events[0], false, 'status events must not carry the full daily history');

const sockets = [
  { messages: [], send(value) { this.messages.push(JSON.parse(value)); } },
  { messages: [], send(value) { this.messages.push(JSON.parse(value)); } },
];
const env = { INTERNAL_CRON_SECRET: 'status-stream-test-secret' };
const state = {
  getWebSockets() { return sockets; },
  acceptWebSocket() {},
};
const stream = new StatusStream(state, env);
const published = await stream.broadcast(events);
assert.deepEqual(published, { ok: true, delivered: 2, events: 1 });
assert.equal(sockets[0].messages[0].type, 'status_update');
assert.equal(sockets[0].messages[0].events[0].latency_ms, 20);

const response = await stream.fetch(new Request('https://nie-sla.internal/publish', {
  method: 'POST',
  headers: { ...internalRequestHeaders(env), 'content-type': 'application/json' },
  body: JSON.stringify({ events: [] }),
}));
assert.equal(response.status, 200);
assert.deepEqual(await response.json(), { ok: true, skipped: true, reason: 'no_events', delivered: 0 });

// Read-only pings must not serialize the Durable Object attachment once per
// message.  We make the existing timestamp old enough to need one refresh and
// then send a burst: exactly one write may happen, while the connection stays
// outside the idle sweep afterwards.
const writes = { count: 0 };
const liveSocket = {
  sent: [],
  attachment: { channel: 'public-status', protocol: 1, ip: '203.0.113.9', opened_at: Date.now() - 40_000, last_seen_at: Date.now() - 40_000 },
  send(value) { this.sent.push(JSON.parse(value)); },
  deserializeAttachment() { return structuredClone(this.attachment); },
  serializeAttachment(value) { writes.count += 1; this.attachment = structuredClone(value); },
  close() { this.closed = true; },
};
const pingState = { getWebSockets() { return [liveSocket]; }, acceptWebSocket() {} };
const pingStream = new StatusStream(pingState, env);
for (let index = 0; index < 20; index += 1) pingStream.webSocketMessage(liveSocket, 'ping');
assert.equal(writes.count, 1, 'a ping burst must persist last_seen_at at most once per throttle interval');
assert.equal(liveSocket.sent.filter((message) => message.type === 'pong').length, 20);
const touchedAt = liveSocket.attachment.last_seen_at;
assert.ok(touchedAt > Date.now() - 5_000, 'the persisted heartbeat must keep the connection alive');
for (let index = 0; index < 20; index += 1) pingStream.webSocketMessage(liveSocket, JSON.stringify({ type: 'ping' }));
assert.equal(writes.count, 1, 'JSON ping frames must also stay inside the same throttle window');
pingStream.sweepExpiredSockets();
assert.equal(liveSocket.closed, undefined, 'an active throttled connection must not be swept');

console.log('status stream tests passed');
