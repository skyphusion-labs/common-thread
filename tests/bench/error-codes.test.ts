import { describe, expect, it } from 'vitest';
import { errorCodes } from '../../bench/error-codes';

describe('bench errorCodes', () => {
  it('keeps only code, errno and sqlState from a mysql2 error', () => {
    // Shape mysql2 produces: err.sql holds the statement with values
    // interpolated client-side (lib/commands/command.js), and the message
    // can quote it.
    const secret = 'Sup3r-Secret-Bench-Password-123';
    const err = Object.assign(new Error(`Your password does not satisfy the current policy requirements ${secret}`), {
      code: 'ER_NOT_VALID_PASSWORD',
      errno: 1819,
      sqlState: 'HY000',
      sql: `CREATE USER IF NOT EXISTS 'ct_bench'@'%' IDENTIFIED BY '${secret}'`,
    });
    const out = errorCodes(err);
    expect(out).toEqual({ code: 'ER_NOT_VALID_PASSWORD', errno: 1819, sqlState: 'HY000' });
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it('falls back safely for non-driver errors', () => {
    expect(errorCodes(new Error('boom'))).toEqual({ code: 'internal_error', errno: null, sqlState: null });
    expect(errorCodes(undefined)).toEqual({ code: 'internal_error', errno: null, sqlState: null });
    expect(errorCodes({ code: 42 })).toEqual({ code: 'internal_error', errno: null, sqlState: null });
  });
});
