import { describe, expect, it } from 'vitest';
import { BENCH_DB_NAME_RE, BENCH_DB_USER_RE, grantDbPattern, redactGrant } from '../../bench/admin-sql';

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
});
