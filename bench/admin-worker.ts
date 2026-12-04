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
 * - POST /create-user  body {"password": "..."}; creates the user (fails if
 *   it already exists) with MAX_USER_CONNECTIONS, grants BENCH_PRIVILEGES on
 *   BENCH_DB_NAME.* only (`_` escaped, so no wildcard match), and SELECT on
 *   the one performance_schema table that the bench reads for per-user
 *   statement counts. That table lists every account on the server with its
 *   statement counts by type (no statement text, no data).
 *
 * BENCH_DB_NAME must start with common_thread_bench and BENCH_DB_USER with
 * ct_bench; anything else is refused before a connection is opened.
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
import { errorCodes } from './error-codes';
import { BENCH_DB_NAME_RE, BENCH_DB_USER_RE, grantDbPattern, redactGrant } from './admin-sql';

interface AdminEnv {
  ADMIN_DB?: Hyperdrive;
  BENCH_DB?: Hyperdrive;
  BENCH_DB_NAME?: string;
  BENCH_DB_USER?: string;
  ADMIN_SECRET?: string;
}

// Server-side connection cap for the bench user, above the bench Hyperdrive
// config's origin limit (20), so the cap also lives on the server (ernst N4).
const MAX_USER_CONNECTIONS = 25;
// What migrate and ingest need. Not ALL: that would add EVENT, TRIGGER and
// CREATE ROUTINE, which could leave stored code on a shared server (ernst N5).
const BENCH_PRIVILEGES = 'SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES';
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
  if (!BENCH_DB_NAME_RE.test(db) || !BENCH_DB_USER_RE.test(user)) {
    throw new Error('BENCH_DB_NAME must start with common_thread_bench and BENCH_DB_USER with ct_bench');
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
    // Plain CREATE USER: if the account already exists this fails with
    // ER_CANNOT_USER (1396) instead of answering `created` for an account
    // whose password is not the one the operator minted (ernst N2).
    await q(`CREATE USER ?@'%' IDENTIFIED BY ? WITH MAX_USER_CONNECTIONS ${MAX_USER_CONNECTIONS}`, [
      user,
      password,
    ]);
    // `_` is a wildcard in a database-level GRANT; escape it so the grant
    // covers this database only, not look-alike names (ernst N1).
    await q(`GRANT ${BENCH_PRIVILEGES} ON \`${grantDbPattern(db)}\`.* TO ?@'%'`, [user]);
    // A managed server can refuse grants on performance_schema. The bench
    // then has no per-user statement counts; timings still work.
    try {
      await q(`GRANT SELECT ON ${PERF_TABLE} TO ?@'%'`, [user]);
      return { granted: true };
    } catch (err) {
      return { granted: false, ...errorCodes(err) };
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
  const statements = schemaStatements(schemaSql);
  // Ask the server which database this connection is in. A deployed
  // Hyperdrive binding's `.database` is the config id, not the origin
  // database name, so it cannot be compared to BENCH_DB_NAME.
  const current = await withConn(env.BENCH_DB, async (q) => {
    const rows = await q<RowDataPacket[]>('SELECT DATABASE() AS db');
    const cur = rows[0]?.db == null ? null : String(rows[0].db);
    if (cur !== db) return cur;
    for (const stmt of statements) await q(stmt);
    return cur;
  });
  if (current !== db) {
    return json({ error: `BENCH_DB connects to database ${current}, not ${db}` }, 409);
  }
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
    const who = await q<RowDataPacket[]>('SELECT DATABASE() AS db, CURRENT_USER() AS user');
    await q('COMMIT');
    return {
      // From the server, not the binding: a deployed binding's fields are
      // Hyperdrive's, not the origin's.
      database: who[0]?.db ?? null,
      user: who[0]?.user ?? null,
      schema_version: version[0]?.value ?? null,
      tables: Number(tables[0]?.n ?? 0),
      grants: grants.map((r) => redactGrant(String(Object.values(r)[0]))),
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
      // Never log or return the error object. mysql2 attaches the statement
      // with its values interpolated (err.sql), so a failed CREATE USER would
      // carry the password into wrangler tail and Workers Logs. The message
      // can quote it too. Log and return only the codes.
      const fields = errorCodes(err);
      console.error(`admin-worker ${route} failed`, JSON.stringify(fields));
      return json({ error: 'failed', ...fields }, 500);
    }
  },
};
