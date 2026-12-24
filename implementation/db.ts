/**
 * Database access for Hyperdrive (MySQL).
 *
 * Exposes a small prepare/bind API used by extractors, the reasoner,
 * and tests. Production connects via Hyperdrive; tests use the same
 * client with a direct mysql2 connection string (TEST_MYSQL_URL).
 *
 * Hyperdrive does not support COM_STMT_PREPARE -- use query(), not execute().
 */

import mysql from 'mysql2/promise';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';

interface MysqlQueryable {
  query<T extends RowDataPacket[] | ResultSetHeader>(
    sql: string,
    values?: unknown[]
  ): Promise<[T, unknown]>;
  end(): Promise<void>;
  destroy(): void;
}

/** Result shape returned by prepare().run() / .all(). */
export interface DbResult<T = Record<string, unknown>> {
  success: boolean;
  meta: {
    changes: number;
    last_row_id: number;
    duration: number;
  };
  results?: T[];
}

/**
 * Marks the handle that `withTransaction` passes to its callback. A function
 * that must run on the transaction's connection (a locking read, or a read
 * that must not come from the Hyperdrive cache) takes a TransactionHandle, so
 * a plain client does not type-check there and is refused at run time too.
 */
export const TRANSACTION_BRAND: unique symbol = Symbol.for('common-thread.transaction-handle');

export type TransactionHandle = Pick<DatabaseClient, 'prepare'> & { readonly [TRANSACTION_BRAND]: true };

export function isTransactionHandle(value: unknown): value is TransactionHandle {
  return typeof value === 'object' && value !== null
    && (value as Record<symbol, unknown>)[TRANSACTION_BRAND] === true;
}

export interface DatabaseClient {
  prepare(query: string): PreparedStatement;
  withTransaction<T>(run: (db: TransactionHandle) => Promise<T>): Promise<T>;
}

export interface PreparedStatement {
  bind(...values: unknown[]): PreparedStatement;
  run(): Promise<DbResult>;
  all<T = Record<string, unknown>>(): Promise<DbResult<T>>;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
}

export interface MysqlConnectionConfig {
  host: string;
  user: string;
  password: string;
  database: string;
  port: number;
}

export function hyperdriveToConfig(hyperdrive: Hyperdrive): MysqlConnectionConfig {
  return {
    host: hyperdrive.host,
    user: hyperdrive.user,
    password: hyperdrive.password,
    database: hyperdrive.database,
    port: hyperdrive.port,
  };
}

/** Parse a mysql:// or mysql2:// connection URL. */
export function parseMysqlUrl(url: string): MysqlConnectionConfig {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\//, ''),
  };
}

export function resolveDatabase(hyperdrive: Hyperdrive): DatabaseClient {
  return createDatabaseClient(hyperdriveToConfig(hyperdrive));
}

export function createDatabaseClient(config: MysqlConnectionConfig): DatabaseClient {
  return new MysqlDatabase(config);
}

export async function createMysqlConnection(
  config: MysqlConnectionConfig
): Promise<MysqlQueryable> {
  return mysql.createConnection({
    host: config.host,
    user: config.user,
    password: config.password,
    database: config.database,
    port: config.port,
    disableEval: true,
  }) as unknown as MysqlQueryable;
}

export async function execute(hyperdrive: Hyperdrive, sql: string, params: unknown[] = []) {
  const conn = await createMysqlConnection(hyperdriveToConfig(hyperdrive));
  try {
    const [result] = await conn.query(sql, params);
    return result;
  } finally {
    await conn.end();
  }
}

export async function query<T = Record<string, unknown>>(
  hyperdrive: Hyperdrive,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const conn = await createMysqlConnection(hyperdriveToConfig(hyperdrive));
  try {
    const [rows] = await conn.query<RowDataPacket[]>(sql, params);
    return rows as T[];
  } finally {
    await conn.end();
  }
}

export async function queryOne<T = Record<string, unknown>>(
  hyperdrive: Hyperdrive,
  sql: string,
  params: unknown[] = []
): Promise<T | null> {
  const rows = await query<T>(hyperdrive, sql, params);
  return rows.length > 0 ? rows[0] : null;
}

/**
 * Read a single row's committed value with an origin (uncached) read.
 *
 * Hyperdrive serves ordinary read-only SELECTs from its query cache (a
 * configured TTL), so a plain query() can return a stale value for the TTL
 * after a committed write. A query issued inside an explicit transaction is not
 * served from that cache. No Cloudflare page states this rule in words. The
 * Hyperdrive metrics page lists `transaction` as a cache status of its own,
 * next to `hit` and `miss`, which supports it:
 * https://developers.cloudflare.com/hyperdrive/observability/metrics/
 * `SELECT ... FOR UPDATE` is a locking read that must reach the origin (and
 * serializes against a concurrent UPDATE of the same row).
 * This helper wraps such a read so write-time guards observe committed state
 * rather than a cached copy. Returns null when the row does not exist.
 */
export async function readCommittedRow<T = Record<string, unknown>>(
  hyperdrive: Hyperdrive,
  sql: string,
  params: unknown[] = []
): Promise<T | null> {
  const conn = await createMysqlConnection(hyperdriveToConfig(hyperdrive));
  try {
    await conn.query<ResultSetHeader>('START TRANSACTION');
    let rows: RowDataPacket[];
    try {
      [rows] = await conn.query<RowDataPacket[]>(sql, params);
      await conn.query<ResultSetHeader>('COMMIT');
    } catch (err) {
      await conn.query<ResultSetHeader>('ROLLBACK').catch(() => {});
      throw err;
    }
    return rows.length > 0 ? (rows[0] as T) : null;
  } finally {
    await conn.end();
  }
}

type UseMysqlConnection = <T>(query: (conn: MysqlQueryable) => Promise<T>) => Promise<T>;

/**
 * Reuse one connection for a sequential group of calls. Each transaction in
 * the group still commits or rolls back independently. Await each call before
 * starting the next. Inside a transaction, use only its transaction handle.
 * Using the outer scoped handle there also uses the transaction's connection.
 */
export function withDatabaseConnection<T>(
  db: DatabaseClient,
  run: (db: DatabaseClient) => Promise<T>
): Promise<T> {
  return db instanceof MysqlDatabase ? db.withConnection(run) : run(db);
}

class MysqlDatabase implements DatabaseClient {
  private connectionInvalid = false;

  constructor(
    private config: MysqlConnectionConfig,
    private connection?: MysqlQueryable
  ) {}

  private async useConnection<T>(run: (connection: MysqlQueryable) => Promise<T>): Promise<T> {
    if (this.connectionInvalid) throw new Error('Scoped MySQL connection is unusable');
    if (this.connection) return run(this.connection);
    const connection = await createMysqlConnection(this.config);
    try {
      return await run(connection);
    } finally {
      await connection.end();
    }
  }

  async withConnection<T>(run: (db: DatabaseClient) => Promise<T>): Promise<T> {
    if (this.connection) return run(this);
    const connection = await createMysqlConnection(this.config);
    const scoped = new MysqlDatabase(this.config, connection);
    try {
      return await run(scoped);
    } finally {
      if (!scoped.connectionInvalid) await connection.end();
    }
  }

  prepare(sql: string): PreparedStatement {
    return new MysqlPreparedStatement(sql, (query) => this.useConnection(query));
  }

  async withTransaction<T>(run: (db: TransactionHandle) => Promise<T>): Promise<T> {
    return this.useConnection(async (connection) => {
      await connection.query('START TRANSACTION');
      try {
        const result = await run({
          prepare: (sql) => new MysqlPreparedStatement(sql, (query) => query(connection)),
          [TRANSACTION_BRAND]: true,
        });
        await connection.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await connection.query('ROLLBACK');
        } catch {
          if (this.connection) {
            this.connectionInvalid = true;
            connection.destroy();
          }
        }
        throw err;
      }
    });
  }
}

class MysqlPreparedStatement implements PreparedStatement {
  private bindings: unknown[] = [];

  constructor(
    private sql: string,
    private useConnection: UseMysqlConnection
  ) {}

  bind(...values: unknown[]): PreparedStatement {
    this.bindings = values;
    return this;
  }

  async run(): Promise<DbResult> {
    return this.useConnection(async (connection) => {
      const [result] = await connection.query(this.sql, this.bindings);
      const header = result as ResultSetHeader;
      return {
        success: true,
        meta: {
          changes: header.affectedRows,
          last_row_id: header.insertId,
          duration: 0,
        },
        results: [],
      };
    });
  }

  async all<T = Record<string, unknown>>(): Promise<DbResult<T>> {
    return this.useConnection(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>(this.sql, this.bindings);
      return {
        success: true,
        meta: {
          changes: 0,
          last_row_id: 0,
          duration: 0,
        },
        results: rows as T[],
      };
    });
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const res = await this.all<T>();
    const row = res.results?.[0] ?? null;
    if (!row) return null;
    if (colName && typeof row === 'object') {
      return (row as Record<string, unknown>)[colName] as T;
    }
    return row;
  }
}
