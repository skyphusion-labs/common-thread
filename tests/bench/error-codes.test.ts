import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorCodes } from '../../implementation/error-codes';

const require = createRequire(import.meta.url);
const mysql = require('mysql2');
// Internals are not in mysql2's exports map; load them by file path.
const mysql2Dir = dirname(require.resolve('mysql2'));
const Query = require(join(mysql2Dir, 'lib/commands/query.js'));
const Packet = require(join(mysql2Dir, 'lib/packets/packet.js'));

/**
 * Run a CREATE USER through mysql2's own Query command and feed it a server
 * ERR packet, so the error object is the one the driver really builds:
 * Packet.asError() for code, errno, sqlState and message, and
 * Command.execute() attaching err.sql with the values interpolated.
 */
function driverError(statement: string, values: unknown[], errno: number, sqlState: string, message: string) {
  const sql = mysql.format(statement, values);
  let captured: (Error & Record<string, unknown>) | null = null;
  const cmd = new Query({ sql }, (err: Error & Record<string, unknown>) => {
    captured = err;
  });
  cmd.next = () => null; // skip the send step; the reply is all we test
  const body = Buffer.concat([
    Buffer.from([0xff, errno & 0xff, errno >> 8]),
    Buffer.from(`#${sqlState}${message}`, 'utf8'),
  ]);
  const buf = Buffer.concat([Buffer.alloc(4), body]);
  cmd.execute(new Packet(1, buf, 0, buf.length), { clientEncoding: 'utf8', _resetSequenceId() {} });
  if (!captured) throw new Error('mysql2 did not report an error');
  return captured as Error & Record<string, unknown>;
}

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

  it('drops the password from an error mysql2 itself builds', () => {
    const secret = 'Driver-Built-Secret-Password-456';
    const err = driverError(
      "CREATE USER ?@'%' IDENTIFIED BY ? WITH MAX_USER_CONNECTIONS 25",
      ['ct_bench', secret],
      1396,
      'HY000',
      "Operation CREATE USER failed for 'ct_bench'@'%'"
    );
    // Positive control: the raw driver error does carry the password.
    expect(String(err.sql)).toContain(secret);
    expect(err.code).toBe('ER_CANNOT_USER');

    const out = errorCodes(err);
    expect(out).toEqual({ code: 'ER_CANNOT_USER', errno: 1396, sqlState: 'HY000' });
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it('falls back safely for non-driver errors', () => {
    expect(errorCodes(new Error('boom'))).toEqual({ code: 'internal_error', errno: null, sqlState: null });
    expect(errorCodes(undefined)).toEqual({ code: 'internal_error', errno: null, sqlState: null });
    expect(errorCodes({ code: 42 })).toEqual({ code: 'internal_error', errno: null, sqlState: null });
  });
});
