/**
 * One-shot admin Worker for the ingest benchmark (bench/README.md).
 *
 * It does the database setup and teardown through Hyperdrive, so the
 * origin firewall never opens to a client IP. Deploy it for one step,
 * call it, and delete it. It is not a product Worker.
 *
 * Bindings (each optional; a route that needs a missing one returns 409):
 * - ADMIN_DB  Hyperdrive config that logs in as a user with CREATE USER
 *             and GRANT OPTION (the server admin). Used for the user only.
 * - BENCH_DB  Hyperdrive config that logs in as the bench user. Used for
 *             the schema and for verification.
 *
 * Vars: BENCH_DB_NAME, BENCH_DB_USER. Secret: ADMIN_SECRET (header
 * x-admin-secret). Without ADMIN_SECRET every route returns 404.
 *
 * Routes:
 * - POST /create-user  body {"password": "..."}; creates the user, grants
 *   ALL on BENCH_DB_NAME.* only, and SELECT on the one performance_schema
 *   table that the bench reads for per-user statement counts.
 * - POST /migrate      applies mysql-schema.sql to BENCH_DB, statement by
 *   statement (no multi-statement queries through Hyperdrive).
 *   The schema uses plain CREATE TABLE, so run it once, on an empty database.
 * - GET  /verify       schema_version, table count and grants, as the bench user.
 * - POST /drop-user    drops the bench user.
 *
 * The database itself is created and dropped outside this Worker, through
 * the cloud provider's control plane.
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { createMysqlConnection, hyperdriveToConfig } from '../implementation/db';
import { timingSafeEqual } from '../implementation/crypto/timing-safe';
import schemaSql from '../mysql-schema.sql';
import { schemaStatements } from './schema-split';

interface AdminEnv {
  ADMIN_DB?: Hyperdrive;
  BENCH_DB?: Hyperdrive;
  BENCH_DB_NAME?: string;
  BENCH_DB_USER?: string;
  ADMIN_SECRET?: string;
}

const IDENT = /^[a-z][a-z0-9_]{2,31}$/;
const PERF_TABLE = 'performance_schema.events_statements_summary_by_user_by_event_name';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function names(env: AdminEnv): { db: string; user: string } {
  const db = env.BENCH_DB_NAME ?? '';
  const user = env.BENCH_DB_USER ?? '';
  if (!IDENT.test(db) || !IDENT.test(user)) {
    throw new Error('BENCH_DB_NAME and BENCH_DB_USER must match ^[a-z][a-z0-9_]{2,31}$');
  }
  return { db, user };
}

async function withConn<T>(
  hd: Hyperdrive,
  fn: (q: <R extends RowDataPacket[] | ResultSetHeader>(sql: string, v?: unknown[]) => Promise<R>) => Promise<T>
): Promise<T> {
  const conn = await createMysqlConnection(hyperdriveToConfig(hd));
  try {
    return await fn(async (sql, v) => (await conn.query(sql, v))[0] as never);
  } finally {
    await conn.end();
  }
}

async function createUser(env: AdminEnv, request: Request): Promise<Response> {
  if (!env.ADMIN_DB) return json({ error: 'ADMIN_DB is not bound' }, 409);
  const { db, user } = names(env);
  const body = (await request.json().catch(() => null)) as { password?: unknown } | null;
  const password = typeof body?.password === 'string' ? body.password : '';
  if (password.length < 24) return json({ error: 'password must be at least 24 characters' }, 400);

  const perfGrant = await withConn(env.ADMIN_DB, async (q) => {
    await q(`CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY ?`, [user, password]);
    await q(`GRANT ALL PRIVILEGES ON \`${db}\`.* TO ?@'%'`, [user]);
    // A managed server can refuse grants on performance_schema. The bench
    // then has no per-user statement counts; timings still work.
    try {
      await q(`GRANT SELECT ON ${PERF_TABLE} TO ?@'%'`, [user]);
      return { granted: true };
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      return { granted: false, code: typeof code === 'string' ? code : 'unknown' };
    }
  });
  return json({ created: user, database: db, performance_schema_select: perfGrant });
}

async function dropUser(env: AdminEnv): Promise<Response> {
  if (!env.ADMIN_DB) return json({ error: 'ADMIN_DB is not bound' }, 409);
  const { user } = names(env);
  await withConn(env.ADMIN_DB, async (q) => {
    await q(`DROP USER IF EXISTS ?@'%'`, [user]);
  });
  return json({ dropped: user });
}

async function migrate(env: AdminEnv): Promise<Response> {
  if (!env.BENCH_DB) return json({ error: 'BENCH_DB is not bound' }, 409);
  const { db } = names(env);
  if (env.BENCH_DB.database !== db) {
    return json({ error: `BENCH_DB points at ${env.BENCH_DB.database}, not ${db}` }, 409);
  }
  const statements = schemaStatements(schemaSql);
  await withConn(env.BENCH_DB, async (q) => {
    for (const stmt of statements) await q(stmt);
  });
  return json({ applied: statements.length, database: db });
}

async function verify(env: AdminEnv): Promise<Response> {
  if (!env.BENCH_DB) return json({ error: 'BENCH_DB is not bound' }, 409);
  const result = await withConn(env.BENCH_DB, async (q) => {
    await q('START TRANSACTION');
    const version = await q<RowDataPacket[]>(
      "SELECT value FROM schema_metadata WHERE `key` = 'schema_version'"
    );
    const tables = await q<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()'
    );
    const grants = await q<RowDataPacket[]>('SHOW GRANTS FOR CURRENT_USER()');
    await q('COMMIT');
    return {
      database: env.BENCH_DB!.database,
      user: env.BENCH_DB!.user,
      schema_version: version[0]?.value ?? null,
      tables: Number(tables[0]?.n ?? 0),
      grants: grants.map((r) => Object.values(r)[0]),
    };
  });
  return json(result);
}

export default {
  async fetch(request: Request, env: AdminEnv): Promise<Response> {
    const secret = request.headers.get('x-admin-secret') ?? '';
    if (!env.ADMIN_SECRET || !timingSafeEqual(secret, env.ADMIN_SECRET)) {
      return json({ error: 'Not found' }, 404);
    }
    const { pathname } = new URL(request.url);
    const route = `${request.method} ${pathname}`;
    try {
      if (route === 'POST /create-user') return await createUser(env, request);
      if (route === 'POST /drop-user') return await dropUser(env);
      if (route === 'POST /migrate') return await migrate(env);
      if (route === 'GET /verify') return await verify(env);
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      // Log the detail for `wrangler tail`; return only the MySQL error code
      // (for example ER_DBACCESS_DENIED_ERROR), never a message or stack.
      // Never log the request body: it holds a password.
      console.error(`admin-worker ${route} failed:`, err);
      const code = (err as { code?: unknown })?.code;
      return json({ error: 'failed', code: typeof code === 'string' ? code : 'internal_error' }, 500);
    }
  },
};
