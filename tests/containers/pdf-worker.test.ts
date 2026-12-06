import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { renderHtmlToPdfA } from '../../containers/pdf-worker/render-pdfa';

vi.mock('../../containers/pdf-worker/render-pdfa', () => ({
  renderHtmlToPdfA: vi.fn(),
}));

it('returns a fixed render error and logs only the error codes', async () => {
  const failure = Object.assign(new Error('synthetic renderer detail'), { code: 'RENDER_FAILED' });
  vi.mocked(renderHtmlToPdfA).mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('PORT', '0');
  vi.stubEnv('PDF_SECRET', 'synthetic-test-secret');

  let server: Awaited<typeof import('../../containers/pdf-worker/server')>['server'] | undefined;
  try {
    ({ server } = await import('../../containers/pdf-worker/server'));
    if (!server.listening) await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server is not listening on TCP');
    const response = await fetch(`http://127.0.0.1:${address.port}/render`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer synthetic-test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ investigationId: 'fixture', attributionRunId: 1, html: '<p>Fixture</p>' }),
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'PDF render failed', code: 'pdf_render_failed' });
    expect(log.mock.calls).toEqual([
      ['[pdf] render failed: %s', '{"code":"RENDER_FAILED","errno":null,"sqlState":null}'],
    ]);
  } finally {
    vi.unstubAllEnvs();
    log.mockRestore();
    const listeningServer = server;
    if (listeningServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        listeningServer.close((err) => err ? reject(err) : resolve());
      });
    }
  }
});
