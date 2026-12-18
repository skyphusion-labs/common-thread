import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_JSON_BODY_BYTES } from '../../implementation/ingest/collect-limit';
import worker from '../../web/worker.js';

const limit = DEFAULT_MAX_JSON_BODY_BYTES;
const proxy = 'http://localhost/api/proxy/investigations/test/ingest/apify';

describe('web proxy request body size', () => {
  it('forwards the body unchanged at the limit', async () => {
    const payload = '[]'.padEnd(limit);
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('Content-Type')).toBe('application/json');
      expect(await request.text()).toBe(payload);
      return new Response(null, { status: 204 });
    });
    const response = await worker.fetch(new Request(proxy, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(limit) },
      body: payload,
    }), { BACKEND: { fetch } });

    expect(response.status).toBe(204);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects an oversized declared length before forwarding', async () => {
    const fetch = vi.fn();
    const response = await worker.fetch(new Request(proxy, {
      method: 'POST',
      headers: { 'Content-Length': String(limit + 1) },
      body: '[]',
    }), { BACKEND: { fetch } });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'body_too_large', limit });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('counts multipart bytes even when the declared length is smaller', async () => {
    const form = new FormData();
    form.append('file', new Blob(['[]'.padEnd(limit)]), 'fixture.json');
    const fetch = vi.fn();
    const response = await worker.fetch(new Request(proxy, {
      method: 'POST',
      headers: { 'Content-Length': String(limit) },
      body: form,
    }), { BACKEND: { fetch } });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'body_too_large', limit });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('forwards an OpenAI key only to attribution on a trusted backend', async () => {
  const origin = 'http://localhost/api/proxy/investigations/example';
  const fetch = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
  const options = { method: 'POST', headers: { 'X-OpenAI-Api-Key': 'fixture-key' } };
  const request = new Request(origin + '/attribute', options);
  expect((await worker.fetch(request, { BACKEND: { fetch } })).status).toBe(204);
  expect(fetch.mock.lastCall?.[0].headers.get('X-OpenAI-Api-Key')).toBe('fixture-key');
  expect(fetch.mock.lastCall?.[0].redirect).toBe('manual');

  const ingest = new Request(origin + '/ingest/apify', options);
  expect((await worker.fetch(ingest, { BACKEND: { fetch } })).status).toBe(204);
  expect(fetch.mock.lastCall?.[0].headers.has('X-OpenAI-Api-Key')).toBe(false);

  expect((await worker.fetch(new Request(origin + '/attribute', options), {
    DEFAULT_BACKEND_URL: 'http://backend.example.com',
  })).status).toBe(403);
});

it('rejects an attribution redirect before returning it to the browser', async () => {
  const request = new Request('http://localhost/api/proxy/investigations/example/attribute', {
    method: 'POST',
    headers: { 'X-OpenAI-Api-Key': 'fixture-key' },
  });
  const fetch = vi.fn(async () => Response.redirect('https://other.example'));
  const response = await worker.fetch(request, { BACKEND: { fetch } });
  expect(fetch).toHaveBeenCalledOnce();
  expect(response.status).toBe(502);
  expect(response.headers.get('location')).toBeNull();
});

it('rejects a redirect on every proxied route so the investigation token is never replayed', async () => {
  const request = new Request('http://localhost/api/proxy/investigations/example/runs', {
    headers: { 'X-Investigation-Token': 'fixture-token', Authorization: 'Bearer fixture' },
  });
  const fetch = vi.fn(async (_request: Request) => Response.redirect('https://other.example'));
  const response = await worker.fetch(request, { BACKEND: { fetch } });
  expect(fetch.mock.lastCall?.[0].redirect).toBe('manual');
  expect(response.status).toBe(502);
  expect(response.headers.get('location')).toBeNull();
});

it('refuses credentials on a non-HTTPS non-loopback backend', async () => {
  const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchSpy);
  try {
    for (const header of ['X-Anthropic-Api-Key', 'X-Investigation-Token']) {
      const response = await worker.fetch(new Request('http://localhost/api/proxy/investigations/example/runs', {
        headers: { [header]: 'fixture' },
      }), { DEFAULT_BACKEND_URL: 'http://backend.example.com' });
      expect(response.status).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('web proxy Apify credential handling', () => {
  const headers = { 'X-Apify-Api-Token': 'test-apify-credential' };
  const fetch = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));

  it('passes the credential on the import route and rejects downstream redirects', async () => {
    const res = await worker.fetch(new Request(proxy + '-run', { method: 'POST', headers }), { BACKEND: { fetch } });
    expect(res.status).toBe(204);
    const forwarded = fetch.mock.lastCall![0];
    expect(forwarded.headers.get('X-Apify-Api-Token')).toBe(headers['X-Apify-Api-Token']);
    expect(forwarded.redirect).toBe('manual');
  });

  it('drops the credential for ordinary upload requests', async () => {
    const res = await worker.fetch(new Request(proxy, { method: 'POST', headers }), { BACKEND: { fetch } });
    expect(res.status).toBe(204);
    expect(fetch.mock.lastCall![0].headers.has('X-Apify-Api-Token')).toBe(false);
  });

  it('refuses a remote HTTP backend for the import route', async () => {
    const res = await worker.fetch(new Request(proxy + '-run', { method: 'POST', headers }), {
      DEFAULT_BACKEND_URL: 'http://backend.example.com',
    });
    expect(res.status).toBe(403);
  });
});

describe('web Apify sign-in', () => {
  const origin = 'https://common-thread.test';
  const auth = origin + '/auth/apify/';
  const importUrl = origin + '/api/proxy/investigations/test/ingest/apify-run';
  const environment = { APIFY_OAUTH_ORIGIN: origin, APIFY_OAUTH_SESSION_SECRET: '01'.repeat(32) };
  const oauthToken = 'fixture-oauth-token.' + 'A'.repeat(550);
  const code = 'one-time-fixture-code';

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function cookiePair(response: Response, name: string) {
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith(name + '='));
    expect(cookie).toBeDefined();
    return cookie!.split(';', 1)[0];
  }

  async function begin(env = environment) {
    const response = await worker.fetch(new Request(auth + 'start'), env);
    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const toApify = new URL(response.headers.get('Location')!);
    expect(toApify.origin + toApify.pathname).toBe('https://console.apify.com/authorize/oauth');
    expect(toApify.searchParams.get('code_challenge_method')).toBe('S256');
    expect(toApify.searchParams.get('scope')).toBe('full_api_access');
    expect(response.headers.getSetCookie()[0]).toContain('HttpOnly; Secure; SameSite=Lax');
    return {
      toApify,
      pending: cookiePair(response, '__Host-ct-apify-state'),
      callback: auth + 'callback?' + new URLSearchParams({
        code, state: toApify.searchParams.get('state')!, iss: 'https://console-backend.apify.com',
      }),
    };
  }

  async function connect(expiresIn = 1800) {
    const { pending, callback, toApify } = await begin();
    const exchange = vi.fn(async (url: string, options: RequestInit) => {
      expect(url).toBe('https://console-backend.apify.com/oauth/apps/token');
      expect(options.redirect).toBe('manual');
      const body = options.body as URLSearchParams;
      expect(Object.fromEntries(body)).toMatchObject({
        client_id: auth + 'client.json', redirect_uri: auth + 'callback', code,
        grant_type: 'authorization_code',
      });
      const verifier = body.get('code_verifier')!;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      expect(Buffer.from(digest).toString('base64url')).toBe(toApify.searchParams.get('code_challenge'));
      return Response.json({
        access_token: oauthToken, token_type: 'Bearer', scope: 'full_api_access',
        expires_in: expiresIn, refresh_token: 'fixture-refresh-must-not-be-retained',
      });
    });
    vi.stubGlobal('fetch', exchange);
    const response = await worker.fetch(new Request(callback, { headers: { Cookie: pending } }), environment);
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe('/auth/apify/result');
    expect(exchange).toHaveBeenCalledOnce();
    expect(response.headers.getSetCookie().join(' ')).toContain('HttpOnly; Secure; SameSite=Strict; Max-Age=' + Math.min(expiresIn, 3600));
    expect(response.headers.getSetCookie().join(' ')).toContain('__Host-ct-apify-state=;');
    expect(response.headers.getSetCookie().join(' ')).not.toContain(oauthToken);
    expect(await response.text()).toBe('');
    return cookiePair(response, '__Host-ct-apify-session');
  }

  function importRequest(session: string, extraHeaders?: Record<string, string>, path = importUrl) {
    return new Request(path, {
      method: 'POST',
      headers: {
        Origin: origin, Cookie: session, 'X-Apify-Connection': 'oauth',
        Authorization: 'Bearer fixture-investigation', ...extraHeaders,
      },
    });
  }

  it('serves client metadata and forwards the encrypted session token only on an explicit import', async () => {
    const metadata = await worker.fetch(new Request(auth + 'client.json'), environment);
    expect(await metadata.json()).toMatchObject({
      client_id: auth + 'client.json', redirect_uris: [auth + 'callback'],
      grant_types: ['authorization_code'], token_endpoint_auth_method: 'none',
    });
    const session = await connect();
    const status = await worker.fetch(new Request(auth + 'status', { headers: { Cookie: session } }), environment);
    expect(await status.json()).toEqual({ configured: true, connected: true });
    expect(status.headers.get('Cache-Control')).toBe('no-store');
    const backend = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
    const env = { ...environment, BACKEND: { fetch: backend } };

    expect((await worker.fetch(importRequest(session), env)).status).toBe(204);
    const first = backend.mock.lastCall![0];
    expect(first.headers.get('Authorization')).toBe('Bearer fixture-investigation');
    expect(first.headers.get('X-Apify-Api-Token')).toBe(oauthToken);
    expect(first.headers.has('Cookie')).toBe(false);
    expect(first.headers.has('X-Apify-Connection')).toBe(false);
    expect(first.redirect).toBe('manual');

    const ordinaryUpload = importUrl.replace(/-run$/, '');
    expect((await worker.fetch(importRequest(session, {}, ordinaryUpload), env)).status).toBe(204);
    expect(backend.mock.lastCall![0].headers.has('X-Apify-Api-Token')).toBe(false);
    const fallback = 'manual-fixture-token';
    expect((await worker.fetch(importRequest(session, { 'X-Apify-Api-Token': fallback }), env)).status).toBe(204);
    expect(backend.mock.lastCall![0].headers.get('X-Apify-Api-Token')).toBe(fallback);
  });

  it('keeps manual import available when the deployer has not enabled OAuth', async () => {
    const fetch = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
    const env = { BACKEND: { fetch } };
    const status = await worker.fetch(new Request(auth + 'status'), env);
    expect(await status.json()).toEqual({ configured: false, connected: false });
    expect((await worker.fetch(new Request(auth + 'start'), env)).status).toBe(404);
    expect((await worker.fetch(importRequest('', { 'X-Apify-Api-Token': 'manual-fixture' }), env)).status).toBe(204);
    expect(fetch.mock.lastCall![0].headers.get('X-Apify-Api-Token')).toBe('manual-fixture');
  });

  it('refuses OAuth requests made across origins or through a backend override', async () => {
    const session = await connect();
    const backend = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
    expect((await worker.fetch(importRequest(session, { Origin: 'https://elsewhere.test' }), {
      ...environment, BACKEND: { fetch: backend },
    })).status).toBe(403);

    const override = importUrl + '?backend=' + encodeURIComponent('https://custom.test');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await worker.fetch(importRequest(session, {}, override), {
      ...environment, BACKEND_ORIGIN_ALLOWLIST: 'https://custom.test',
    })).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    expect(backend).not.toHaveBeenCalled();
  });

  it('rejects callbacks with missing or mismatched state and handles denied consent without an exchange', async () => {
    const { callback, pending } = await begin();
    const exchange = vi.fn();
    vi.stubGlobal('fetch', exchange);
    const wrongState = new URL(callback);
    wrongState.searchParams.set('state', 'mismatched');
    const wrongIssuer = new URL(callback);
    wrongIssuer.searchParams.set('iss', 'https://elsewhere.test');
    for (const [url, state] of [[callback, ''], [wrongState.href, pending], [wrongIssuer.href, pending]]) {
      const res = await worker.fetch(new Request(url, { headers: { Cookie: state } }), environment);
      expect(res.headers.get('Location')).toBe('/auth/apify/result?failed=1');
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    const denied = await worker.fetch(new Request(callback + '&error=access_denied&error_description=provider+detail', {
      headers: { Cookie: pending },
    }), environment);
    expect(denied.headers.get('Location')).toBe('/auth/apify/result?failed=1');
    expect(denied.headers.getSetCookie().join(' ')).toContain('__Host-ct-apify-state=;');
    expect(exchange).not.toHaveBeenCalled();
  });

  it('expires sessions, rejects tampered cookies, and clears the browser connection on disconnect', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const session = await connect(1);
    const tampered = session.slice(0, -3) + (session.endsWith('abc') ? 'xyz' : 'abc');
    const backend = vi.fn();
    const env = { ...environment, BACKEND: { fetch: backend } };
    expect((await worker.fetch(importRequest(tampered), env)).status).toBe(401);
    const disconnect = await worker.fetch(new Request(auth + 'disconnect', {
      method: 'POST', headers: { Origin: origin, Cookie: session },
    }), env);
    expect(disconnect.headers.getSetCookie().join(' ')).toContain('__Host-ct-apify-session=;');
    expect(disconnect.headers.getSetCookie().join(' ')).toContain('Max-Age=0');
    expect(await disconnect.json()).toEqual({ configured: true, connected: false });
    vi.setSystemTime(Date.now() + 1001);
    expect((await worker.fetch(importRequest(session), env)).status).toBe(401);
    expect(backend).not.toHaveBeenCalled();
  });

  it('can use a registered client without exposing its secret to the browser', async () => {
    const registered = { ...environment, APIFY_OAUTH_CLIENT_ID: 'registered-fixture', APIFY_OAUTH_CLIENT_SECRET: 'fixture-client-secret' };
    const { pending, callback, toApify } = await begin(registered);
    expect(toApify.searchParams.get('client_id')).toBe('registered-fixture');
    expect(toApify.toString()).not.toContain(registered.APIFY_OAUTH_CLIENT_SECRET);
    expect((await worker.fetch(new Request(auth + 'client.json'), registered)).status).toBe(404);
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      expect((options.body as URLSearchParams).get('client_secret')).toBe(registered.APIFY_OAUTH_CLIENT_SECRET);
      return Response.json({ error: 'invalid_grant', error_description: 'do not show provider details' }, { status: 400 });
    });
    const response = await worker.fetch(new Request(callback, { headers: { Cookie: pending } }), registered);
    expect(response.headers.get('Location')).toBe('/auth/apify/result?failed=1');
    expect(await response.text()).toBe('');
  });
});

it('returns 502 for a 3xx on both the Apify and attribution routes through the merged proxy', async () => {
  const base = 'http://localhost/api/proxy/investigations/example';
  const cases: Array<[string, Record<string, string>]> = [
    ['/ingest/apify-run', { 'X-Apify-Api-Token': 'fixture-apify' }],
    ['/attribute', { 'X-OpenAI-Api-Key': 'fixture-key' }],
  ];
  for (const [path, headers] of cases) {
    const fetch = vi.fn(async (_request: Request) => Response.redirect('https://other.example'));
    const response = await worker.fetch(new Request(base + path, { method: 'POST', headers, body: '{}' }), { BACKEND: { fetch } });
    expect(fetch.mock.lastCall?.[0].redirect).toBe('manual');
    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
  }
});
