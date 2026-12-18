import { describe, expect, it, vi } from 'vitest';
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
