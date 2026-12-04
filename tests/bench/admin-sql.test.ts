import { describe, expect, it } from 'vitest';
import { applySchemaIfDatabase, BENCH_DB_NAME_RE, BENCH_DB_USER_RE, grantDbPattern, redactGrant } from '../../bench/admin-sql';

describe('bench admin SQL helpers', () => {
  it('escapes GRANT wildcards in the database name', () => {
    expect(grantDbPattern('common_thread_bench')).toBe('common\\_thread\\_bench');
    expect(grantDbPattern('a%b')).toBe('a\\%b');
  });

  it('accepts only bench-prefixed names', () => {
    expect(BENCH_DB_NAME_RE.test('common_thread_bench')).toBe(true);
    expect(BENCH_DB_NAME_RE.test('common_thread_bench_2')).toBe(true);
    for (const bad of ['wordpress', 'pfa_main', 'common_thread', 'common_thread_bench;', 'common_thread_benchx']) {
      expect(BENCH_DB_NAME_RE.test(bad)).toBe(false);
    }
    expect(BENCH_DB_USER_RE.test('ct_bench')).toBe(true);
    for (const bad of ['wpadmin', 'root', 'ct_benchx', "ct_bench'"]) {
      expect(BENCH_DB_USER_RE.test(bad)).toBe(false);
    }
  });

  it('redacts a MariaDB password hash from SHOW GRANTS output', () => {
    const raw =
      "GRANT USAGE ON *.* TO `ct_bench`@`%` IDENTIFIED BY PASSWORD '*AEA24B62D9887EDF45D3FBD15B3BFDD97C1F1A7F' WITH MAX_USER_CONNECTIONS 25";
    const out = redactGrant(raw);
    expect(out).not.toContain('AEA24B');
    expect(out).toContain('WITH MAX_USER_CONNECTIONS 25');
    const mysql8 = 'GRANT SELECT ON `common\\_thread\\_bench`.* TO `ct_bench`@`%`';
    expect(redactGrant(mysql8)).toBe(mysql8);
  });

  describe('applySchemaIfDatabase (/migrate guard)', () => {
    const stub = (current: string | null) => {
      const ran: string[] = [];
      const q = async <R>(sql: string): Promise<R> => {
        ran.push(sql);
        return (sql === 'SELECT DATABASE() AS db' ? [{ db: current }] : []) as R;
      };
      return { q, ran };
    };
    const schema = ['CREATE TABLE a (x int)', 'CREATE TABLE b (y int)'];

    it('runs no schema statement when the server is in another database', async () => {
      const { q, ran } = stub('other_db');
      expect(await applySchemaIfDatabase(q, 'common_thread_bench', schema)).toBe('other_db');
      expect(ran).toEqual(['SELECT DATABASE() AS db']);
    });

    it('runs no schema statement when no database is selected', async () => {
      const { q, ran } = stub(null);
      expect(await applySchemaIfDatabase(q, 'common_thread_bench', schema)).toBeNull();
      expect(ran).toEqual(['SELECT DATABASE() AS db']);
    });

    it('applies every statement, in order, in the right database', async () => {
      const { q, ran } = stub('common_thread_bench');
      expect(await applySchemaIfDatabase(q, 'common_thread_bench', schema)).toBe('common_thread_bench');
      expect(ran).toEqual(['SELECT DATABASE() AS db', ...schema]);
    });
  });
});
