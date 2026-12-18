/**
 * Worker error-hygiene tests (#67).
 *
 * Runs in the NODE project: the worker imports the mysql2 DB layer, which
 * cannot load under the workers pool. These cases call worker.fetch directly:
 *
 *   - A malformed JSON body must yield 400 + a typed code, not a generic 500.
 *   - An unexpected internal failure must yield a generic 500 that does NOT
 *     echo the underlying error string (which can carry SQL/driver internals).
 *
 * The PDF failure case seeds a synthetic investigation and attribution run.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../../implementation/workers/index';
import { DEFAULT_MAX_JSON_BODY_BYTES } from '../../implementation/ingest/collect-limit';
import { createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: {} as unknown as Hyperdrive,
    ARCHIVE: {} as unknown as R2Bucket,
    ENVIRONMENT: 'test',
    ...overrides,
  } as Env;
}

describe('worker error hygiene (#67)', () => {
  it('blocks direct API creation in hosted maintenance mode', async () => {
    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'maintenance-check', name: 'Synthetic check' }),
      }),
      baseEnv({ HOSTED_MAINTENANCE: '1', PUBLIC_BYOK_ONLY: '1' })
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'hosted_maintenance' });
  });

  it.each([undefined, '', 'off', '2', 'false', 'no'])(
    'fails closed in production when HOSTED_MAINTENANCE is %j (#398)',
    async (flag) => {
      const res = await worker.fetch(
        new Request('http://localhost/investigations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'closed-check', name: 'Synthetic check' }),
        }),
        baseEnv({ ENVIRONMENT: 'production', HOSTED_MAINTENANCE: flag })
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'hosted_maintenance' });
    }
  );

  it.each(['0', 0])('opens creation in production on an explicit %j (#398)', async (flag) => {
    // No id: a request that passes the gate stops at validation (400), before any DB use.
    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'no id' }),
      }),
      baseEnv({ ENVIRONMENT: 'production', HOSTED_MAINTENANCE: flag })
    );
    expect(res.status).toBe(400);
  });

  it.each([undefined, '', '0', 0, 'off'])(
    'leaves self-host creation open outside production when HOSTED_MAINTENANCE is %j (#398)',
    async (flag) => {
      const res = await worker.fetch(
        new Request('http://localhost/investigations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'no id' }),
        }),
        baseEnv({ ENVIRONMENT: 'development', HOSTED_MAINTENANCE: flag })
      );
      expect(res.status).toBe(400);
    }
  );

  it('rejects an oversized declared JSON body before reading it', async () => {
    const request = new Request('http://localhost/investigations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(DEFAULT_MAX_JSON_BODY_BYTES + 1),
      },
      body: '{}',
    });
    const res = await worker.fetch(request, baseEnv());

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'body_too_large' });
    expect(request.bodyUsed).toBe(false);
  });

  it('caps a streaming body without trusting its declared size', async () => {
    const canceled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(DEFAULT_MAX_JSON_BODY_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel: canceled,
    });
    const res = await worker.fetch(new Request('http://localhost/investigations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
      body: stream,
      duplex: 'half',
    } as RequestInit), baseEnv());

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      code: 'body_too_large',
      attempted: DEFAULT_MAX_JSON_BODY_BYTES + 1,
    });
    expect(canceled).toHaveBeenCalledOnce();
  });

  it('returns 400 invalid_json_body on a malformed JSON body (not a 500)', async () => {
    // POST /investigations parses the body before any DB work, so a malformed
    // body is rejected without touching env.DB.
    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ this is not valid json',
      }),
      baseEnv()
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.code).toBe('invalid_json_body');
    expect(body.error).toBe('Request body must be valid JSON');
  });

  it('returns 400 invalid_json_body on an empty body where JSON is required', async () => {
    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
      baseEnv()
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('invalid_json_body');
  });

  it('returns a generic 500 without leaking the underlying error detail', async () => {
    // Any property read on env.DB throws with a message carrying sensitive
    // connection detail; the old code echoed err.message into the 500 body.
    const secret = 'host=192.0.2.9 user=root password=hunter2';
    const throwingDb = new Proxy(
      {},
      {
        get() {
          throw new Error(`driver failure: ${secret}`);
        },
      }
    ) as unknown as Hyperdrive;

    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'e2e-500', name: 'boom' }),
      }),
      baseEnv({ DB: throwingDb })
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.error).toBe('Internal server error');
    expect(body.code).toBe('internal_error');

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('driver failure');
    expect(serialized).not.toContain('192.0.2.9');
  });
});

describe('worker error logging (WS6, fc#2689 sprint fc1204)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs only code, errno and sqlState of a mysql2-shaped error, never err.sql', async () => {
    // mysql2 attaches err.sql with the VALUES interpolated, plus a message
    // with the same detail. Neither may reach the log.
    const driverErr = Object.assign(
      new Error("Access denied for user 'pfa_x'@'10.0.0.9' (using password: YES)"),
      {
        code: 'ER_ACCESS_DENIED_ERROR',
        errno: 1045,
        sqlState: '28000',
        sql: "CREATE USER 'pfa_x'@'%' IDENTIFIED BY 'hunter2-pw'",
      }
    );
    const throwingDb = new Proxy(
      {},
      {
        get() {
          throw driverErr;
        },
      }
    ) as unknown as Hyperdrive;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'log-1', name: 'boom' }),
      }),
      baseEnv({ DB: throwingDb })
    );

    expect(res.status).toBe(500);
    expect(spy).toHaveBeenCalled();
    // Serialize everything the worker handed to console.error, recursively
    // enough to see enumerable and own non-enumerable properties of Errors.
    const logged = spy.mock.calls
      .flat()
      .map((a) => (a instanceof Error ? JSON.stringify(a, Object.getOwnPropertyNames(a)) : JSON.stringify(a)))
      .join(' ');
    expect(logged).toContain('ER_ACCESS_DENIED_ERROR');
    expect(logged).toContain('1045');
    expect(logged).toContain('28000');
    expect(logged).not.toContain('hunter2-pw');
    expect(logged).not.toContain('IDENTIFIED BY');
    expect(logged).not.toContain('Access denied');
    expect(logged).not.toContain('10.0.0.9');
    for (const arg of spy.mock.calls.flat()) expect(arg).not.toBeInstanceOf(Error);
  });
});

it('reports PDF renderer failure without copying its response body', async () => {
  const db = testDb();
  const { id, accessToken } = await createInvestigation(db, {
    id: `pdf-error-${crypto.randomUUID()}`,
  });
  const now = new Date().toISOString();
  const run = await db.prepare(
    `INSERT INTO attribution_runs (
       investigation_id, account_a, account_b, platform_a, platform_b,
       model_name, model_version, reasoning_prompt_version, input_feature_count,
       confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
     ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
       'test-model', 'test', 'test', 0, 'insufficient', 'Synthetic test run', '{}', ?, ?, 'test')`
  ).bind(id, now, now).run();
  const fetch = vi.fn(async () => new Response('Synthetic renderer failure details', { status: 500 }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/packet/${run.meta.last_row_id}?format=pdf`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      }),
      {
        ...env,
        VPC_PDF: { fetch } as unknown as Fetcher,
        PDF_WORKER_URL: 'https://pdf.test/render',
        PDF_SECRET: 'synthetic-test-secret',
      }
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'PDF renderer failed', code: 'pdf_render_failed' });
    expect(log.mock.calls).toEqual([['PDF renderer failed:', { status: 500 }]]);
  } finally {
    log.mockRestore();
  }
});
