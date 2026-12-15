const API_BASE_KEYS = ['NIE_SLA_API_BASE', 'NSTATUS_API_BASE', 'API_BASE', 'WORKER_URL'];
// Legacy Pages deployments resolve the admin entry from Pages project env.
// Keep this list in sync with worker/src/admin-path.js: the anonymous
// /api/auth/config response never discloses the Worker/D1 admin path, and a
// D1 override does not propagate to Pages.
const ADMIN_PATH_KEYS = ['ADMIN_PATH', 'NIE_SLA_ADMIN_PATH'];
const DEFAULT_ADMIN_PATH = '/admin';
const ADMIN_HTML_PATH = '/admin.html';
const ADMIN_CANDIDATE = /^\/[A-Za-z0-9][A-Za-z0-9_-]{2,63}\/?$/;
const RESERVED_ADMIN_SEGMENTS = new Set([
  'api', 'assets', 'bin', 'cdn-cgi', 'functions', 'index', 'tests',
  'cftz', 'version', 'js', 'themes', 'vendor', 'favicon', '404',
  'release-build-id',
]);

function getApiBase(env) {
  for (const key of API_BASE_KEYS) {
    const value = String(env?.[key] || '').trim().replace(/\/+$/, '');
    if (value) return value;
  }
  return '';
}

// Normalize like the Worker: trim, collapse the leading slash, then reject
// anything that is not a single safe segment or that would shadow a built-in
// Pages route (api, assets, js, ...). Invalid values fail back to /admin.
function normalizedAdminPath(value) {
  const source = String(value ?? '').trim();
  if (!source) return DEFAULT_ADMIN_PATH;
  const segment = source.replace(/^\/+|\/+$/g, '');
  const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(segment)
    && !RESERVED_ADMIN_SEGMENTS.has(segment.toLowerCase());
  return valid ? `/${segment}` : DEFAULT_ADMIN_PATH;
}

function getAdminPath(env) {
  for (const key of ADMIN_PATH_KEYS) {
    const value = String(env?.[key] ?? '').trim();
    if (value) return normalizedAdminPath(value);
  }
  return DEFAULT_ADMIN_PATH;
}

// Every path that may resolve to the admin entry must fail closed. Falling
// back to context.next() served the static /admin page whenever the auth
// config could not be read, which silently re-exposed the default admin entry
// on deployments that moved it to a secret ADMIN_PATH. A loud 503 makes the
// misconfiguration visible instead of degrading into a bypass.
function failClosed(message) {
  return Response.json({ ok: false, error: message }, {
    status: 503,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
    },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!['GET', 'HEAD'].includes(request.method)) return context.next();
  const url = new URL(request.url);
  const pathname = url.pathname;
  const candidate = pathname === ADMIN_HTML_PATH
    || pathname === DEFAULT_ADMIN_PATH
    || pathname === `${DEFAULT_ADMIN_PATH}/`
    || ADMIN_CANDIDATE.test(pathname);
  if (!candidate) return context.next();

  const apiBase = getApiBase(env);
  if (!apiBase) return failClosed('Pages admin router is missing NIE_SLA_API_BASE');
  try {
    const response = await fetch(`${apiBase}/api/auth/config`, {
      headers: { accept: 'application/json' },
      cf: { cacheTtl: 0 },
    });
    if (!response.ok) return failClosed(`Pages admin router could not read the auth config (HTTP ${response.status})`);
    // Parsing only validates that the Worker is reachable and healthy. The
    // response never carries the admin path and must not influence routing.
    await response.json();
  } catch (_) {
    return failClosed('Pages admin router could not read the auth config');
  }

  const adminPath = getAdminPath(env);
  if (pathname === `${adminPath}/`) {
    url.pathname = adminPath;
    return Response.redirect(url.toString(), 308);
  }
  if (pathname === adminPath) return adminAsset(context);
  if (adminPath !== DEFAULT_ADMIN_PATH && isLegacyAdminPath(pathname)) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  return context.next();
}

function isLegacyAdminPath(pathname) {
  return pathname === DEFAULT_ADMIN_PATH
    || pathname === `${DEFAULT_ADMIN_PATH}/`
    || pathname === ADMIN_HTML_PATH;
}

async function adminAsset(context) {
  const assetUrl = new URL(context.request.url);


  assetUrl.pathname = DEFAULT_ADMIN_PATH;
  assetUrl.search = '';
  const assetRequest = new Request(assetUrl, context.request);
  const response = context.env?.ASSETS
    ? await context.env.ASSETS.fetch(assetRequest)
    : await context.next(assetRequest);
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  headers.set('x-frame-options', 'DENY');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
