/**
 * Workers pool (workerd). Covers the server-side fetch sites whose redirect
 * behaviour was only exercised in the Node pool (#499). Each stub builds a real
 * `Request` from the init, so workerd validates the redirect mode itself: a
 * regression to `redirect: 'error'` makes the stub throw here as it would in
 * production, and a regression to the default (follow) shows as a second call.
 * The Apify import, the OAuth token exchange and the web proxy are covered in
 * tests/ingest/apify-redirect-workers.test.ts.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { fetchUrlImageFeatures } from '../../implementation/collection/image-decode';
import { callLLM } from '../../implementation/reasoner/ai-gateway';
import { dispatchPdfRender } from '../../implementation/reporting/pdf-dispatch';

afterEach(() => vi.unstubAllGlobals());

function redirectingFetch() {
  const calls: string[] = [];
  const fetcher = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    calls.push(request.url);
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
  });
  return { calls, fetcher };
}

it('image fetch: a 3xx is not followed and yields null', async () => {
  const { calls, fetcher } = redirectingFetch();
  vi.stubGlobal('fetch', fetcher);
  expect(await fetchUrlImageFeatures('https://pbs.twimg.com/media/a.jpg')).toBeNull();
  // One request: the stub throws on 'error' (zero calls) and a follow adds a second.
  expect(calls).toEqual(['https://pbs.twimg.com/media/a.jpg']);
});

it('LLM gateway: a 3xx is rejected, not followed and not retried', async () => {
  const { calls, fetcher } = redirectingFetch();
  vi.stubGlobal('fetch', fetcher);
  await expect(callLLM({
    apiKey: 'sk-test',
    gatewayUrl: 'https://gateway.test/anthropic',
    model: 'claude-haiku-4-5',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    maxTokens: 256,
    maxRetries: 3,
  })).rejects.toThrow(/HTTP 302/);
  expect(calls).toEqual(['https://gateway.test/anthropic/v1/messages']);
});

it('PDF dispatch: the VPC fetch uses redirect manual and a 3xx is returned unfollowed', async () => {
  const seen: Request[] = [];
  const VPC_PDF = {
    fetch: vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
      const request = new Request(input instanceof Request ? input : String(input), init);
      seen.push(request);
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
    }),
  } as unknown as Fetcher;
  const response = await dispatchPdfRender(
    { VPC_PDF, PDF_WORKER_URL: 'http://json-pdf/render', PDF_SECRET: 'fixture-secret' },
    { investigationId: 'inv', attributionRunId: 1, html: '<p>x</p>', pdfaProfile: '2b' } as never
  );
  expect(seen).toHaveLength(1);
  expect(seen[0].redirect).toBe('manual');
  expect(response.ok).toBe(false);
  expect(response.status).toBe(302);
});
