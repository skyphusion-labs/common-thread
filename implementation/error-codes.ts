/**
 * The only parts of a driver error that are safe to log or return: no
 * message, no stack, no err.sql (which holds interpolated values).
 */
export function errorCodes(err: unknown): { code: string; errno: number | null; sqlState: string | null } {
  const e = (err ?? {}) as { code?: unknown; errno?: unknown; sqlState?: unknown };
  return {
    code: typeof e.code === 'string' ? e.code : 'internal_error',
    errno: typeof e.errno === 'number' ? e.errno : null,
    sqlState: typeof e.sqlState === 'string' ? e.sqlState : null,
  };
}
