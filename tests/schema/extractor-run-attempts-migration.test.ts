/**
 * Migration 0027 on a database at 0026 that already has keyed extractor runs
 * (#543). It uses its own database on the test server and drops it at the end.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testMysqlConfig, testMysqlUrl } from '../helpers/mysql';

const root = join(__dirname, '..', '..');
const database = `ct_m0027_${crypto.randomUUID().replaceAll('-', '')}`;
let connection: mysql.Connection;

const INSERT_0026 = `INSERT INTO extractor_runs
  (investigation_id, ingest_job_id, step_key, extractor_name, extractor_version, manifest_hash_at_run, started_at, status)
  VALUES ('inv', ?, ?, 'x', '1', 'h', 't', 'failed')`;

const createTable = async (table = 'extractor_runs') => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
  return String(rows[0]['Create Table']).replace(/ AUTO_INCREMENT=\d+/, '');
};

beforeAll(async () => {
  const { host, port, user, password } = testMysqlConfig();
  connection = await mysql.createConnection({ host, port, user, password, multipleStatements: true });
  await connection.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci; USE ${database}`);
  await connection.query(readFileSync(join(root, 'mysql-schema.sql'), 'utf8')
    .replace(/CREATE DATABASE IF NOT EXISTS[\s\S]*?;/i, '').replace(/USE common_thread\s*;/i, ''));
}, 60_000);

afterAll(async () => {
  await connection.query(`DROP DATABASE IF EXISTS ${database}`);
  await connection.end();
});

describe('migration 0027', () => {
  it('gives existing rows attempt 1, allows a second attempt, and ends in the fresh schema', async () => {
    const fresh = await createTable();
    const freshPairs = await createTable('pair_features');
    // Back to 0026: the state that migration 0024 made.
    await connection.query(`ALTER TABLE extractor_runs DROP INDEX uniq_extractor_runs_job_step, DROP COLUMN attempt,
      ADD UNIQUE KEY uniq_extractor_runs_job_step (ingest_job_id, step_key);
      ALTER TABLE pair_features DROP CHECK chk_pair_features_input_state, DROP COLUMN input_state;
      UPDATE schema_metadata SET value = '0026' WHERE \`key\` = 'schema_version';
      INSERT INTO investigations (id, name, status, created_at, updated_at, access_token_hash) VALUES ('inv', 'n', 'active', 't', 't', 'h')`);
    await connection.query(INSERT_0026, ['job', 'k1']);
    await connection.query(INSERT_0026, ['job', 'k2']);
    await connection.query(INSERT_0026, [null, null]);
    await connection.query(INSERT_0026, [null, null]);

    const url = new URL(testMysqlUrl());
    url.pathname = `/${database}`;
    await promisify(execFile)('node', ['scripts/apply-mysql-migrations.mjs'], {
      cwd: root, env: { ...process.env, MYSQL_URL: url.toString() },
    });

    const [rows] = await connection.query<mysql.RowDataPacket[]>('SELECT step_key, attempt FROM extractor_runs ORDER BY id');
    expect(rows.map((r) => [r.step_key, r.attempt])).toEqual([['k1', 1], ['k2', 1], [null, 1], [null, 1]]);
    expect(await createTable()).toBe(fresh);
    // Migration 0028 runs too: it ends in the fresh pair table (#546).
    expect(await createTable('pair_features')).toBe(freshPairs);

    // An insert that does not name the attempt (the previous Worker) still works, and a repeat is refused.
    await connection.query(INSERT_0026, ['job', 'k3']);
    await expect(connection.query(INSERT_0026, ['job', 'k3'])).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await connection.query(
      `INSERT INTO extractor_runs
         (investigation_id, ingest_job_id, step_key, attempt, extractor_name, extractor_version, manifest_hash_at_run, started_at, status)
       VALUES ('inv', 'job', 'k1', 2, 'x', '1', 'h', 't', 'running')`);
  }, 60_000);
});
