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

/**
 * Run every task in order, also when an earlier one throws. The first error is
 * thrown again at the end. A later error is logged as codes only and never
 * replaces the first.
 */
export async function runAllThenThrowFirst(
  label: string,
  tasks: ReadonlyArray<() => Promise<void>>
): Promise<void> {
  let first: { err: unknown } | undefined;
  for (const task of tasks) {
    try {
      await task();
    } catch (err) {
      if (first) console.error(label, JSON.stringify(errorCodes(err)));
      else first = { err };
    }
  }
  if (first) throw first.err;
}
