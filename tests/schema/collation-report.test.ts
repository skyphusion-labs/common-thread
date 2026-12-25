/**
 * The collation report of the migration script (#536). It uses its own
 * databases on the test server and drops them at the end.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testMysqlConfig, testMysqlUrl } from '../helpers/mysql';

const root = join(__dirname, '..', '..');
const prefix = `ct_coll_${crypto.randomUUID().replaceAll('-', '')}`;
const older = `${prefix}_unicode`;
const stated = `${prefix}_0900`;
let connection: mysql.Connection;

const collations = async (database: string) => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    `SELECT DISTINCT TABLE_COLLATION AS name FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? ORDER BY 1`,
    [database]
  );
  return rows.map((row) => String(row.name));
};

const migrate = async (database: string) => {
  const url = new URL(testMysqlUrl());
  url.pathname = `/${database}`;
  return promisify(execFile)('node', ['scripts/apply-mysql-migrations.mjs'], {
    cwd: root, env: { ...process.env, MYSQL_URL: url.toString() },
  });
};

beforeAll(async () => {
  const { host, port, user, password } = testMysqlConfig();
  connection = await mysql.createConnection({ host, port, user, password, multipleStatements: true, charset: 'utf8mb4' });
  const schema = readFileSync(join(root, 'mysql-schema.sql'), 'utf8')
    .replace(/CREATE DATABASE IF NOT EXISTS[\s\S]*?;/i, '').replace(/USE common_thread\s*;/i, '');
  for (const [database, collation] of [[older, 'utf8mb4_unicode_ci'], [stated, 'utf8mb4_0900_ai_ci']]) {
    await connection.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE ${collation}; USE ${database}`);
    await connection.query(schema);
  }
}, 120_000);

afterAll(async () => {
  await connection.query(`DROP DATABASE IF EXISTS ${older}; DROP DATABASE IF EXISTS ${stated}`);
  await connection.end();
});

describe('collation report of the migration script (#536)', () => {
  it('reports utf8mb4_unicode_ci, changes nothing and continues', async () => {
    const { stdout, stderr } = await migrate(older);
    expect(stderr).toContain('Collation report: expected utf8mb4_0900_ai_ci. Nothing was changed.');
    expect(stderr).toContain(`database ${older}: utf8mb4_unicode_ci`);
    expect(stderr).toContain('table seed_accounts: utf8mb4_unicode_ci');
    expect(stdout).toContain('Schema at');
    expect(await collations(older)).toEqual(['utf8mb4_unicode_ci']);
  }, 60_000);

  it('reports nothing for the stated collation, and then one table that differs', async () => {
    expect((await migrate(stated)).stderr).not.toContain('Collation');

    await connection.query(`CREATE TABLE ${stated}.other (v VARCHAR(8)) COLLATE utf8mb4_unicode_ci`);
    const { stderr } = await migrate(stated);
    expect(stderr).toContain('table other: utf8mb4_unicode_ci');
    expect(stderr).not.toContain('database ');
    expect(stderr).not.toContain('table seed_accounts');
  }, 60_000);

  // The two differences that docs/DEPLOYMENT.md states.
  it.each([
    ['a trailing space', 'name', 'name '],
    ['an emoji', 'n\u{1F600}', 'n\u{1F601}'],
  ])('joins %s on utf8mb4_unicode_ci and not on utf8mb4_0900_ai_ci', async (_, first, second) => {
    const equalIn = async (database: string) => {
      const table = `${database}.identity_probe`;
      await connection.query(`CREATE TABLE IF NOT EXISTS ${table} (v VARCHAR(255))`);
      await connection.query(`DELETE FROM ${table}`);
      await connection.query(`INSERT INTO ${table} VALUES (?)`, [first]);
      const [rows] = await connection.query<mysql.RowDataPacket[]>(`SELECT v FROM ${table} WHERE v = ?`, [second]);
      return rows.length === 1;
    };
    expect(await equalIn(older)).toBe(true);
    expect(await equalIn(stated)).toBe(false);
  });
});
