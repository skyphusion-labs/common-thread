import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { renderHtmlToPdfA } from '../../containers/pdf-worker/render-pdfa';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

vi.mock('../../containers/pdf-worker/render-pdfa', () => ({
  renderHtmlToPdfA: vi.fn(),
}));

async function withRenderServer(run: (render: () => Promise<Response>) => Promise<void>) {
  vi.resetModules();
  vi.stubEnv('PORT', '0');
  vi.stubEnv('PDF_SECRET', 'synthetic-test-secret');

  let server: Awaited<typeof import('../../containers/pdf-worker/server')>['server'] | undefined;
  try {
    ({ server } = await import('../../containers/pdf-worker/server'));
    if (!server.listening) await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server is not listening on TCP');
    await run(() => fetch(`http://127.0.0.1:${address.port}/render`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer synthetic-test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ investigationId: 'fixture', attributionRunId: 1, html: '<p>Fixture</p>' }),
    }));
  } finally {
    vi.unstubAllEnvs();
    const listeningServer = server;
    if (listeningServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        listeningServer.close((err) => err ? reject(err) : resolve());
      });
    }
  }
}

it.each([
  {
    failure: Object.assign(new Error('synthetic renderer detail'), { code: 'RENDER_FAILED' }),
    loggedCode: 'RENDER_FAILED',
  },
  {
    failure: Object.assign(new Error('synthetic timeout detail'), { killed: true, signal: 'SIGKILL' }),
    loggedCode: 'internal_error',
  },
])('returns the fixed render error and logs $loggedCode', async ({ failure, loggedCode }) => {
  vi.mocked(renderHtmlToPdfA).mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await withRenderServer(async (render) => {
      const response = await render();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'PDF render failed', code: 'pdf_render_failed' });
      expect(log.mock.calls).toEqual([
        ['[pdf] render failed: %s', JSON.stringify({ code: loggedCode, errno: null, sqlState: null })],
      ]);
    });
  } finally {
    log.mockRestore();
  }
});

it('returns the PDF and filename for a numeric attribution run id', async () => {
  const pdf = new TextEncoder().encode('%PDF-fixture');
  vi.mocked(renderHtmlToPdfA).mockResolvedValueOnce(pdf);
  await withRenderServer(async (render) => {
    const response = await render();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toBe('inline; filename="common-thread-fixture-run-1.pdf"');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf);
  });
});

it.each(['wkhtmltopdf', 'gs'])('bounds the %s process and propagates a timeout', async (timedOutProcess) => {
  vi.resetModules();
  vi.stubEnv('PDFA_SRGB_ICC_PROFILE', fileURLToPath(import.meta.url));
  const timeoutError = Object.assign(new Error('synthetic timeout'), { killed: true, signal: 'SIGKILL' as const });
  const runProcess = vi.mocked(execFile);
  let workDir = '';
  let workDirMode = 0;
  runProcess.mockImplementation((file, args, _options, callback) => {
    if (file === 'wkhtmltopdf') {
      workDir = dirname((args as string[]).at(-1) as string);
      workDirMode = statSync(workDir).mode & 0o777;
    }
    callback?.(file === timedOutProcess ? timeoutError : null, '', '');
    return {} as ReturnType<typeof execFile>;
  });
  try {
    const renderer = await vi.importActual<typeof import('../../containers/pdf-worker/render-pdfa')>(
      '../../containers/pdf-worker/render-pdfa'
    );
    await expect(renderer.renderHtmlToPdfA('<p>Fixture</p>')).rejects.toBe(timeoutError);
    const commands = timedOutProcess === 'gs' ? ['wkhtmltopdf', 'gs'] : ['wkhtmltopdf'];
    expect(runProcess.mock.calls.map(([file]) => file)).toEqual(commands);
    for (const file of commands) {
      expect(runProcess).toHaveBeenCalledWith(
        file, expect.any(Array), expect.objectContaining({ timeout: 30_000, killSignal: 'SIGKILL' }),
        expect.any(Function),
      );
    }
    // The render files live in a private directory, and a failure removes it.
    expect(dirname(workDir)).toBe(tmpdir());
    expect(basename(workDir)).toMatch(/^ct-packet-/);
    expect(workDirMode).toBe(0o700);
    expect(existsSync(workDir)).toBe(false);
  } finally {
    runProcess.mockReset();
    vi.unstubAllEnvs();
  }
});
