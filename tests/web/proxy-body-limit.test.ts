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
