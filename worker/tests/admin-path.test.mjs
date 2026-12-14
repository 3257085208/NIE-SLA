import assert from 'node:assert/strict';
import { getAdminPath, normalizeAdminPath, setAdminPath } from '../src/admin-path.js';
import { routeStaticAssets } from '../src/static-assets.js';

function memoryDb() {
  const meta = new Map();
  return {
    meta,
    prepare(sql) {
      return {
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() {
          if (/SELECT value FROM app_meta/i.test(sql)) {
            const value = meta.get(String(this.values[0]));
            return value === undefined ? null : { value };
          }
          return null;
        },
        async run() {
          if (/INSERT INTO app_meta/i.test(sql)) meta.set(String(this.values[0]), String(this.values[1]));
          return { success: true };
        },
      };
    },
  };
}

assert.equal(normalizeAdminPath(' console-7f3a/ '), '/console-7f3a');
assert.equal(normalizeAdminPath('/api'), '/admin');
assert.throws(() => normalizeAdminPath('/api', { strict: true }), /保留路径/);
assert.throws(() => normalizeAdminPath('/ab', { strict: true }), /3-64/);
for (const reserved of ['cftz', 'VERSION', 'js', 'themes', 'vendor', '404', 'favicon']) {
  assert.equal(normalizeAdminPath('/' + reserved), '/admin', `${reserved} must be reserved`);
  assert.throws(() => normalizeAdminPath('/' + reserved, { strict: true }), /保留路径/);
}

const DB = memoryDb();
const env = {
  DB,
  ADMIN_PATH: '/from-env',
  ASSETS: {
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/admin.html') {
        return new Response(null, { status: 307, headers: { location: '/admin' } });
      }
      if (pathname === '/from-env' || pathname === '/console-7f3a' || pathname === '/console-7f3a/') {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(pathname, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  },
};

assert.equal(await getAdminPath(env), '/from-env');
const initialAdmin = await routeStaticAssets(new Request('https://status.example/from-env'), env);
assert.equal(initialAdmin.status, 200, 'warm the static asset admin path cache');
assert.equal(await initialAdmin.text(), '/admin');
assert.equal(await setAdminPath(env, '/console-7f3a'), '/console-7f3a');
assert.equal(await getAdminPath(env), '/console-7f3a');

const custom = await routeStaticAssets(new Request('https://status.example/console-7f3a'), env);
assert.equal(custom.status, 200);
assert.equal(await custom.text(), '/admin');
assert.equal(custom.headers.get('location'), null, 'admin routing must not return the Static Assets canonical redirect');
assert.equal(custom.headers.get('cache-control'), 'no-store');
assert.equal(custom.headers.get('x-frame-options'), 'DENY');
const oldImmediately = await routeStaticAssets(new Request('https://status.example/from-env'), env);
assert.equal(oldImmediately.status, 404, 'the previous admin path must stop working immediately');

const trailing = await routeStaticAssets(new Request('https://status.example/console-7f3a/'), env);
assert.equal(trailing.status, 308);
assert.equal(trailing.headers.get('location'), 'https://status.example/console-7f3a');

for (const legacy of ['/admin', '/admin/', '/admin.html']) {
  const response = await routeStaticAssets(new Request(`https://status.example${legacy}`), env);
  assert.equal(response.status, 404, `${legacy} must be hidden after changing the admin path`);
}

const stylesheet = await routeStaticAssets(new Request('https://status.example/style.css'), env);
assert.equal(await stylesheet.text(), '/style.css');

let unexpectedDatabaseReads = 0;
const assetFirstEnv = {
  DB: { prepare() { unexpectedDatabaseReads += 1; throw new Error('D1 should not be needed for a real static asset'); } },
  ASSETS: { async fetch() { return new Response('real static asset', { status: 200 }); } },
};
const genericAsset = await routeStaticAssets(new Request('https://status.example/favicon'), assetFirstEnv);
assert.equal(genericAsset.status, 200);
assert.equal(await genericAsset.text(), 'real static asset');
assert.equal(unexpectedDatabaseReads, 0, 'existing single-segment assets must bypass custom-admin D1 lookup');

console.log('admin path tests passed');
