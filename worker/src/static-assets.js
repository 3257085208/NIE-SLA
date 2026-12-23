import { DEFAULT_ADMIN_PATH, getAdminPath } from './admin-path.js';
import { rateLimitByIp } from './ratelimit.js';

// Internal build metadata is not part of the public site surface. It remains
// available to server-side ASSETS.fetch() calls (app-update / diagnostics).
const PRIVATE_STATIC_PATHS = new Set(['/release-build-id.txt', '/build-provenance.json', '/update-manifest.json']);

const ADMIN_HTML_PATH = '/admin.html';
const ADMIN_CANDIDATE = /^\/[A-Za-z0-9][A-Za-z0-9_-]{2,63}\/?$/;

function normalizeStaticPathname(rawPathname) {
  let decoded = String(rawPathname || '/');
  try { decoded = decodeURIComponent(decoded); } catch (_) { return null; }
  return decoded.replace(/\/{2,}/g, '/');
}

export async function routeStaticAssets(request, env) {
  if (!env?.ASSETS || !['GET', 'HEAD'].includes(request.method)) return null;
  const url = new URL(request.url);
  const rawPathname = url.pathname;
  const pathname = normalizeStaticPathname(rawPathname);
  if (pathname == null) {
    return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
  }
  const lowerPathname = pathname.toLowerCase();
  if (lowerPathname === '/favicon.ico') {
    const iconUrl = new URL(request.url);
    iconUrl.pathname = '/favicon.svg';
    iconUrl.search = '';
    const iconRes = await env.ASSETS.fetch(new Request(iconUrl, request));
    if (iconRes.status !== 404) return iconRes;
  }
  if (PRIVATE_STATIC_PATHS.has(lowerPathname)) {
    return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
  }
  const legacyAdminMatch = isLegacyAdminPath(lowerPathname);
  const candidateProbe = legacyAdminMatch || ADMIN_CANDIDATE.test(pathname);
  // Candidate single-segment paths need a cheap edge rate limit so an
  // anonymous scanner cannot use response/status differences to enumerate a
  // hidden admin path at high rate before API rate limiting runs.
  if (candidateProbe && !await rateLimitByIp(request, env, 60, 60, { bestEffort: true, keyPrefix: 'admin-path-probe' })) {
    return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
  }
  const shouldResolveAdminPath = legacyAdminMatch || ADMIN_CANDIDATE.test(pathname);

  if (shouldResolveAdminPath && !legacyAdminMatch) {
    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) return assetResponse;
  }

  if (shouldResolveAdminPath) {
    // Reuse the shared configuration cache so setAdminPath() invalidates every
    // reader in this isolate, not just a private copy held here.
    const adminPath = await getAdminPath(env);
    if (pathname === `${adminPath}/`) {
      url.pathname = adminPath;
      return Response.redirect(url.toString(), 308);
    }
    if (pathname === adminPath) return adminAssetResponse(request, env);
    if (adminPath !== DEFAULT_ADMIN_PATH && legacyAdminMatch) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  }

  return env.ASSETS.fetch(request);
}

function isLegacyAdminPath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return lower === DEFAULT_ADMIN_PATH
    || lower === `${DEFAULT_ADMIN_PATH}/`
    || lower === ADMIN_HTML_PATH;
}

async function adminAssetResponse(request, env) {
  const assetUrl = new URL(request.url);


  assetUrl.pathname = DEFAULT_ADMIN_PATH;
  assetUrl.search = '';
  const response = await env.ASSETS.fetch(new Request(assetUrl, request));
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
