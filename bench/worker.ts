/**
 * Benchmark entry for the ingest database path (Hyperdrive -> MySQL).
 *
 * This Worker wraps the production Worker unchanged and adds two
 * read-only routes under /__bench/. It is for a throwaway bench deploy.
 * Do not deploy it as a product Worker.
 *
 * - GET /__bench/probe?n=20  times n `SELECT 1` statements two ways:
 *   one new connection per statement (the pattern in implementation/db.ts)
 *   and one reused connection. The gap is the per-statement connect cost.
 * - GET /__bench/status  returns MySQL global statement counters and the
 *   colo the Worker runs in. The driver diffs two reads around an ingest
 *   to count statements per ingest.
 *
 * Both routes require the BENCH_SECRET header. Without BENCH_SECRET set,
 * the routes return 404.
 */

import worker, { type Env } from '../implementation/workers/index';
import { createMysqlConnection, hyperdriveToConfig } from '../implementation/db';
import type { RowDataPacket } from 'mysql2/promise';
import { timingSafeEqual } from '../implementation/crypto/timing-safe';

export { ManifestCoordinator } from '../implementation/archive/manifest-coordinator';

interface BenchEnv extends Env {
  BENCH_SECRET?: string;
}

const STATUS_COUNTERS = [
  'Questions',
  'Com_select',
  'Com_insert',
  'Com_update',
  'Com_delete',
  'Com_replace',
  'Com_begin',
  'Com_commit',
  'Connections',
  'Threads_connected',
  'Threads_running',
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const pick = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: s[0],
    p50: pick(0.5),
    p95: pick(0.95),
    max: s[s.length - 1],
    mean: Math.round((sum / s.length) * 10) / 10,
    total: Math.round(sum * 10) / 10,
  };
}

/** The colo that runs this Worker. With placement, it differs from the ingress colo. */
async function runColo(): Promise<string | null> {
  try {
    const res = await fetch('https://cloudflare.com/cdn-cgi/trace');
    const text = await res.text();
    return /^colo=(\w+)$/m.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function probe(env: BenchEnv, n: number) {
  const config = hyperdriveToConfig(env.DB);

  const perStatement: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const conn = await createMysqlConnection(config);
    try {
      await conn.query('SELECT 1');
    } finally {
      await conn.end();
    }
    perStatement.push(performance.now() - t0);
  }

  const reused: number[] = [];
  const conn = await createMysqlConnection(config);
  try {
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      await conn.query('SELECT 1');
      reused.push(performance.now() - t0);
    }
  } finally {
    await conn.end();
  }

  return { per_statement_connection: stats(perStatement), reused_connection: stats(reused) };
}

async function status(env: BenchEnv) {
  const conn = await createMysqlConnection(hyperdriveToConfig(env.DB));
  try {
    // A transaction keeps Hyperdrive from serving the counters from cache.
    await conn.query('START TRANSACTION');
    const [rows] = await conn.query<RowDataPacket[]>(
      `SHOW GLOBAL STATUS WHERE Variable_name IN (${STATUS_COUNTERS.map(() => '?').join(',')})`,
      STATUS_COUNTERS
    );
    await conn.query('COMMIT');
    const counters: Record<string, number> = {};
    for (const row of rows as unknown as Array<{ Variable_name: string; Value: string }>) {
      counters[row.Variable_name] = Number(row.Value);
    }
    return counters;
  } finally {
    await conn.end();
  }
}

export default {
  async fetch(request: Request, env: BenchEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/__bench/')) {
      return worker.fetch(request, env);
    }

    const secret = request.headers.get('x-bench-secret') ?? '';
    if (!env.BENCH_SECRET || !timingSafeEqual(secret, env.BENCH_SECRET)) {
      return json({ error: 'Not found', code: 'not_found' }, 404);
    }

    const ingressColo = (request.cf as { colo?: string } | undefined)?.colo ?? null;

    if (url.pathname === '/__bench/probe') {
      const n = Math.max(1, Math.min(200, Number(url.searchParams.get('n') ?? '20') || 20));
      const t0 = performance.now();
      const result = await probe(env, n);
      return json({
        ingress_colo: ingressColo,
        run_colo: await runColo(),
        wall_ms: Math.round(performance.now() - t0),
        ...result,
      });
    }

    if (url.pathname === '/__bench/status') {
      return json({
        ingress_colo: ingressColo,
        run_colo: await runColo(),
        at: new Date().toISOString(),
        counters: await status(env),
      });
    }

    return json({ error: 'Not found', code: 'not_found' }, 404);
  },
};
