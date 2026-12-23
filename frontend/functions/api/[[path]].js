const API_BASE_KEYS = ['NIE_SLA_API_BASE', 'NSTATUS_API_BASE', 'API_BASE', 'WORKER_URL'];

function getApiBase(env) {
  for (const key of API_BASE_KEYS) {
    const value = String(env?.[key] || '').trim().replace(/\/+$/, '');
    if (value) return value;
  }
  return '';
}

// Fail closed with a machine-readable body: a missing API base must never be
// turned into a pass-through (context.next()) or an empty OK response.
function failClosed(status, message, extra = {}) {
  return Response.json({ ok: false, error: message, ...extra }, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

// Rebuilding a Headers object from an iteration can collapse multiple
// Set-Cookie values into one combined header, which broke the OAuth state
// cookie and session rotation when login went through the Pages proxy.
function forwardedHeaders(source) {
  const headers = new Headers(source);
  const cookies = typeof source.getSetCookie === 'function' ? source.getSetCookie() : [];
  if (cookies.length) {
    headers.delete('set-cookie');
    for (const cookie of cookies) headers.append('set-cookie', cookie);
  }
  return headers;
}

function appendVary(headers, value) {
  const existing = String(headers.get('Vary') || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  if (!existing.some(item => item.toLowerCase() === value.toLowerCase())) existing.push(value);
  headers.set('Vary', existing.join(', '));
}

function withCors(response, request) {
  if (response?.status === 101 || response?.webSocket) return response;
  const headers = forwardedHeaders(response.headers);
  const origin = request.headers.get('Origin');
  const upstreamAcao = String(response.headers.get('Access-Control-Allow-Origin') || '').trim();
  if (upstreamAcao === '*') headers.set('Access-Control-Allow-Origin', '*');
  else if (origin && origin === new URL(request.url).origin) headers.set('Access-Control-Allow-Origin', origin);
  else headers.delete('Access-Control-Allow-Origin');
  appendVary(headers, 'Origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function onRequestOptions({ request }) {
  const headers = new Headers();
  const origin = request.headers.get('Origin');
  if (origin && origin === new URL(request.url).origin) headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Authorization,Content-Type,x-admin-session,x-theme-sha256');
  headers.set('Access-Control-Max-Age', '86400');
  headers.set('Vary', 'Origin');
  return new Response(null, { status: 204, headers });
}

function proxiedRequestFor(targetUrl, source, headers) {
  const init = {
    method: source.method,
    headers,
    body: ['GET', 'HEAD'].includes(source.method) ? undefined : source.body,
    redirect: 'manual',
  };
  try {
    return new Request(targetUrl, init);
  } catch (error) {
    // Workers streams request bodies directly, while undici (tests and local
    // runtimes) demands an explicit duplex hint before it accepts one.
    if (!init.body || !/duplex/i.test(String(error?.message))) throw error;
    return new Request(targetUrl, { ...init, duplex: 'half' });
  }
}

export async function onRequest(context) {
  const apiBase = getApiBase(context.env);
  if (!apiBase) return failClosed(500, 'Pages API proxy is missing NIE_SLA_API_BASE');

  const sourceUrl = new URL(context.request.url);
  let baseUrl;
  try { baseUrl = new URL(apiBase); } catch (_) { return failClosed(500, 'Pages API proxy has an invalid NIE_SLA_API_BASE'); }
  // A protocol-relative path (`//evil.example/x`) would override the base host
  // when resolved by WHATWG URL. Keep exactly one leading slash and verify the
  // origin again after resolution so this proxy can never become an open relay.
  if (sourceUrl.pathname.startsWith('//')) return failClosed(400, 'Pages API proxy path escapes the configured API origin');
  const relativePath = `/${sourceUrl.pathname.replace(/^\/+/, '')}`;
  const targetUrl = new URL(relativePath + sourceUrl.search, baseUrl);
  if (targetUrl.origin !== baseUrl.origin) return failClosed(400, 'Pages API proxy path escapes the configured API origin');
  const headers = new Headers(context.request.headers);
  headers.set('Host', targetUrl.host);

  const proxiedRequest = proxiedRequestFor(targetUrl, context.request, headers);

  try {
    const response = await fetch(proxiedRequest);
    return withCors(response, context.request);
  } catch (err) {
    return withCors(failClosed(502, 'Pages API proxy upstream request failed', {
      detail: String(err?.message || err),
    }), context.request);
  }
}
