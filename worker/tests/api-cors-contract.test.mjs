import assert from 'node:assert/strict';
import { corsPreflight, json } from '../src/auth.js';
import { onRequestOptions as pagesPreflight } from '../../frontend/functions/api/[[path]].js';

const workerEnv = { PUBLIC_SITE_ORIGIN: 'https://status.example.com' };
const allowedMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

const preflight = corsPreflight(workerEnv);
assert.equal(preflight.status, 204);
assert.equal(preflight.headers.get('access-control-allow-origin'), workerEnv.PUBLIC_SITE_ORIGIN);
const workerMethods = preflight.headers.get('access-control-allow-methods').split(',').map(value => value.trim());
for (const method of allowedMethods) assert.ok(workerMethods.includes(method), `Worker OPTIONS must allow ${method}`);

const normal = json({ ok: true }, 200, workerEnv);
const normalMethods = normal.headers.get('access-control-allow-methods').split(',').map(value => value.trim());
for (const method of allowedMethods) assert.ok(normalMethods.includes(method), `Worker JSON responses must advertise ${method}`);

// The admin saves theme values with PUT /api/themes/:id/config. A browser
// calling a cross-origin Worker or the same-origin Pages API proxy sends a
// preflight, which must advertise PUT or the save is blocked before routing.
const pages = await pagesPreflight({
  request: new Request('https://status.example.com/api/themes/demo/config', {
    method: 'OPTIONS',
    headers: { origin: 'https://status.example.com' },
  }),
});
assert.equal(pages.status, 204);
assert.equal(pages.headers.get('access-control-allow-origin'), 'https://status.example.com');
const pagesMethods = pages.headers.get('access-control-allow-methods').split(',').map(value => value.trim());
for (const method of allowedMethods) assert.ok(pagesMethods.includes(method), `Pages API proxy OPTIONS must allow ${method}`);
const pagesHeaders = pages.headers.get('access-control-allow-headers').toLowerCase().split(',').map(value => value.trim());
for (const header of ['authorization', 'content-type', 'x-admin-session', 'x-theme-sha256']) {
  assert.ok(pagesHeaders.includes(header), `Pages API proxy OPTIONS must allow ${header}`);
}

console.log('API CORS method contract tests passed');
