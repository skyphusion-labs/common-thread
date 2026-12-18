import { readRequestBytes } from '../implementation/workers/request-body';

const PREFIX = '/auth/apify/';
const CALLBACK = PREFIX + 'callback';
const CLIENT_DOCUMENT = PREFIX + 'client.json';
const ISSUER = 'https://console-backend.apify.com';
const AUTHORIZE = 'https://console.apify.com/authorize/oauth';
const TOKEN = ISSUER + '/oauth/apps/token';
const SCOPE = 'full_api_access';
const STATE_COOKIE = '__Host-ct-apify-state';
const SESSION_COOKIE = '__Host-ct-apify-session';
const STATE_SECONDS = 600;
const SESSION_SECONDS = 3600;
const MAX_ACCESS_TOKEN_LENGTH = 2700;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function oauthConfig(env, origin) {
  if (env.APIFY_OAUTH_ORIGIN !== origin || !origin.startsWith('https://')) return null;
  if (!/^[a-fA-F0-9]{64}$/.test(env.APIFY_OAUTH_SESSION_SECRET ?? '')) return null;
  // Apify supports a public Client ID Metadata Document. A registered client
  // also works for deployments where Apify cannot read the metadata document.
  const registered = env.APIFY_OAUTH_CLIENT_ID?.trim();
  if (env.APIFY_OAUTH_CLIENT_SECRET && !registered) return null;
  return {
    clientId: registered || origin + CLIENT_DOCUMENT,
    clientSecret: env.APIFY_OAUTH_CLIENT_SECRET,
    redirectUri: origin + CALLBACK,
    key: Uint8Array.from(env.APIFY_OAUTH_SESSION_SECRET.match(/../g), (pair) => parseInt(pair, 16)),
  };
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function randomSecret() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

function cookieValue(request, name) {
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const pair = part.trim();
    if (pair.startsWith(name + '=')) return pair.slice(name.length + 1);
  }
  return '';
}

function cookie(name, value, maxAge, sameSite) {
  return name + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=' + sameSite + '; Max-Age=' + maxAge;
}

function cookieAlgorithm(config, name, iv) {
  return { name: 'AES-GCM', iv, additionalData: encoder.encode(name + '\n' + config.redirectUri + '\n' + config.clientId) };
}

async function sealCookie(config, name, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', config.key, 'AES-GCM', false, ['encrypt']);
  const value = await crypto.subtle.encrypt(cookieAlgorithm(config, name, iv), key, encoder.encode(JSON.stringify(data)));
  const bytes = new Uint8Array(iv.length + value.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(value), iv.length);
  return b64url(bytes);
}

async function openCookie(config, request, name) {
  const value = cookieValue(request, name);
  if (!/^[A-Za-z0-9_-]{40,3900}$/.test(value)) return null;
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', config.key, 'AES-GCM', false, ['decrypt']);
    const json = await crypto.subtle.decrypt(cookieAlgorithm(config, name, bytes.subarray(0, 12)), key, bytes.subarray(12));
    const data = JSON.parse(decoder.decode(json));
    return Number.isSafeInteger(data.expiresAt) && data.expiresAt > Date.now() ? data : null;
  } catch {
    return null;
  }
}

function validAccessToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/=-]+$/.test(value) && value.length <= MAX_ACCESS_TOKEN_LENGTH;
}

export async function apifySessionToken(request, env) {
  const config = oauthConfig(env, new URL(request.url).origin);
  if (!config) return null;
  const session = await openCookie(config, request, SESSION_COOKIE);
  return validAccessToken(session?.accessToken) ? session.accessToken : null;
}

function responseHeaders() {
  return new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  });
}

function json(data, status = 200, headers = responseHeaders()) {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

function redirect(location, headers) {
  headers.set('Location', location);
  return new Response(null, { status: 303, headers });
}

async function start(config) {
  const state = randomSecret();
  const verifier = randomSecret();
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: config.redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: SCOPE,
    state,
  }).toString();
  const pending = await sealCookie(config, STATE_COOKIE, { state, verifier, expiresAt: Date.now() + STATE_SECONDS * 1000 });
  const headers = responseHeaders();
  headers.append('Set-Cookie', cookie(STATE_COOKIE, pending, STATE_SECONDS, 'Lax'));
  return redirect(url.href, headers);
}

async function exchange(config, code, verifier) {
  const payload = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
  });
  if (config.clientSecret) payload.set('client_secret', config.clientSecret);
  const response = await fetch(TOKEN, {
    method: 'POST',
    body: payload,
    headers: { Accept: 'application/json' },
    // 'error' throws on Workers without the fetch_redirect_error flag; reject 3xx explicitly instead.
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.type === 'opaqueredirect' || response.status === 0 || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.ok) return null;
  const bytes = await readRequestBytes(response, 16 * 1024);
  if (bytes instanceof Response) return null;
  const token = JSON.parse(decoder.decode(bytes));
  if (!validAccessToken(token.access_token) || token.token_type?.toLowerCase() !== 'bearer') return null;
  if (typeof token.scope === 'string' && !token.scope.split(/\s+/).includes(SCOPE)) return null;
  const expiry = token.expires_in ?? SESSION_SECONDS;
  if (!Number.isSafeInteger(expiry) || expiry <= 0) return null;
  return { accessToken: token.access_token, seconds: Math.min(expiry, SESSION_SECONDS) };
}

async function callback(config, request, url) {
  const headers = responseHeaders();
  const pending = await openCookie(config, request, STATE_COOKIE);
  const code = url.searchParams.get('code');
  const issuer = url.searchParams.get('iss');
  if (!pending || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== pending.state
      || (issuer !== null && issuer !== ISSUER)) {
    return redirect(PREFIX + 'result?failed=1', headers);
  }
  headers.append('Set-Cookie', cookie(STATE_COOKIE, '', 0, 'Lax'));
  if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1
      || !code || !/^[!-~]{1,2048}$/.test(code)) {
    return redirect(PREFIX + 'result?failed=1', headers);
  }
  try {
    const grant = await exchange(config, code, pending.verifier);
    if (grant) {
      const session = await sealCookie(config, SESSION_COOKIE, {
        accessToken: grant.accessToken, expiresAt: Date.now() + grant.seconds * 1000,
      });
      headers.append('Set-Cookie', cookie(SESSION_COOKIE, session, grant.seconds, 'Strict'));
      return redirect(PREFIX + 'result', headers);
    }
  } catch {
    // Exchange errors can include provider response details. Keep them out of
    // the browser, logs, and investigation records.
  }
  return redirect(PREFIX + 'result?failed=1', headers);
}

export async function handleApifyOAuth(request, env, url) {
  if (!url.pathname.startsWith(PREFIX)) return null;
  const config = oauthConfig(env, url.origin);
  if (url.pathname === PREFIX + 'status' && request.method === 'GET') {
    return json({ configured: Boolean(config), connected: Boolean(await apifySessionToken(request, env)) });
  }
  if (!config) return json({ error: 'Apify sign-in is unavailable. Use an API token.' }, 404);

  if (url.pathname === CLIENT_DOCUMENT && request.method === 'GET' && config.clientId === url.origin + CLIENT_DOCUMENT) {
    return json({
      client_id: config.clientId,
      client_name: 'Common Thread',
      client_uri: url.origin + '/',
      redirect_uris: [config.redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    });
  }
  if (url.pathname === PREFIX + 'start' && request.method === 'GET') {
    if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: 'Start sign-in from Common Thread.' }, 403);
    return start(config);
  }
  if (url.pathname === CALLBACK && request.method === 'GET') return callback(config, request, url);
  if (url.pathname === PREFIX + 'disconnect' && request.method === 'POST') {
    if (request.headers.get('Origin') !== url.origin) return json({ error: 'Open Common Thread to disconnect.' }, 403);
    const headers = responseHeaders();
    headers.append('Set-Cookie', cookie(STATE_COOKIE, '', 0, 'Lax'));
    headers.append('Set-Cookie', cookie(SESSION_COOKIE, '', 0, 'Strict'));
    return json({ configured: true, connected: false }, 200, headers);
  }
  if (url.pathname === PREFIX + 'result' && request.method === 'GET') {
    const success = !url.searchParams.has('failed') && Boolean(await apifySessionToken(request, env));
    const headers = responseHeaders();
    headers.set('Content-Type', 'text/html; charset=utf-8');
    // After a cross-site OAuth redirect, the browser may withhold the Strict
    // cookie on this navigation. The callback sets the cookie before redirect.
    const message = url.searchParams.has('failed')
      ? 'Apify sign-in did not finish. Return to Common Thread to try again or use an API token.'
      : success ? 'Apify is connected. Return to Common Thread.'
        : 'Return to Common Thread to check your Apify connection.';
    return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect Apify</title><p>' + message + '</p></html>', { headers });
  }
  return json({ error: 'Apify connection route not found.' }, 404);
}
