/**
 * Runs in the Workers pool (not the node project). workerd rejects
 * `redirect: 'error'` unless the fetch_redirect_error compatibility flag is on,
 * and the deployed compatibility date has no such flag. Each stub below builds
 * a real `Request` from the init, so workerd itself validates the redirect mode;
 * a regression to 'error' makes the call throw here as it would in production.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { prepareCompletedApifyRun } from '../../implementation/ingest/apify-run-import';
import { handleApifyOAuth } from '../../web/apify-oauth.js';
import worker from '../../web/worker.js';

afterEach(() => vi.unstubAllGlobals());

function redirecting() {
  const calls: string[] = [];
  const fetcher = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    calls.push(request.url);
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
  });
  vi.stubGlobal('fetch', fetcher);
  return { calls, fetcher };
}

it('workerd refuses redirect error without the compatibility flag (guards the premise)', () => {
  expect(() => new Request('https://api.apify.com/x', { redirect: 'error' })).toThrow(/fetch_redirect_error/);
});

it('rejects a 3xx from Apify and never requests the redirect target', async () => {
  const { calls } = redirecting();
  const scope = { platform: 'bluesky', handles: new Set(['example.bsky.social']), start: 0, end: 1, identity: '[]' } as never;
  await expect(prepareCompletedApifyRun('FixtureRun', 'fixture-token', scope, 10))
    .rejects.toMatchObject({ code: 'apify_unavailable', status: 502 });
  expect(calls).toEqual(['https://api.apify.com/v2/actor-runs/FixtureRun']);
});

const origin = 'https://common-thread.test';
const environment = { APIFY_OAUTH_ORIGIN: origin, APIFY_OAUTH_SESSION_SECRET: '01'.repeat(32) };

async function beginSignIn() {
  const start = await worker.fetch(new Request(origin + '/auth/apify/start'), environment);
  expect(start.status).toBe(303);
  const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
  const pending = start.headers.getSetCookie().find((value) => value.startsWith('__Host-ct-apify-state='))!.split(';', 1)[0];
  return new Request(origin + '/auth/apify/callback?' + new URLSearchParams({
    code: 'one-time-fixture-code', state, iss: 'https://console-backend.apify.com',
  }), { headers: { Cookie: pending } });
}

it('rejects a 3xx from the OAuth token endpoint without following it or opening a session', async () => {
  const callback = await beginSignIn();
  const { calls } = redirecting();
  const response = await worker.fetch(callback, environment);
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe('/auth/apify/result?failed=1');
  expect(response.headers.getSetCookie().join(' ')).not.toContain('__Host-ct-apify-session=');
  expect(calls).toEqual(['https://console-backend.apify.com/oauth/apps/token']);
});

it('completes the OAuth exchange on a 200 under workerd (positive control)', async () => {
  const callback = await beginSignIn();
  vi.stubGlobal('fetch', vi.fn(async (input: URL | string, init?: RequestInit) => {
    new Request(String(input), init);
    return Response.json({ access_token: 'fixture-oauth-token', token_type: 'Bearer', scope: 'full_api_access', expires_in: 600 });
  }));
  const response = await worker.fetch(callback, environment);
  expect(response.headers.get('Location')).toBe('/auth/apify/result');
  expect(response.headers.getSetCookie().join(' ')).toContain('__Host-ct-apify-session=');
});

it('returns 502 and never relays a backend redirect on the Apify import route', async () => {
  const backend = vi.fn(async (request: Request) => {
    expect(request.redirect).toBe('manual');
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
  });
  const response = await worker.fetch(new Request(origin + '/api/proxy/investigations/test/ingest/apify-run', {
    method: 'POST', headers: { 'X-Apify-Api-Token': 'fixture-credential' },
  }), { BACKEND: { fetch: backend } } as never);
  expect(backend).toHaveBeenCalledOnce();
  expect(response.status).toBe(502);
  expect(response.headers.get('Location')).toBeNull();
});
