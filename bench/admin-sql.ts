/** Pure helpers for bench/admin-worker.ts, kept apart so node tests can load them. */

// Names come from Worker vars only, and must carry the bench prefixes, so a
// wrong var on a shared server cannot aim the admin login at another
// workload's account or database (ernst N2).
export const BENCH_DB_NAME_RE = /^common_thread_bench(_[a-z0-9]{1,12})?$/;
export const BENCH_DB_USER_RE = /^ct_bench(_[a-z0-9]{1,16})?$/;

/**
 * Escape `_` and `%` for a database-level GRANT. Unescaped, `_` matches any
 * one character, so the grant would cover look-alike databases (ernst N1).
 */
export function grantDbPattern(db: string): string {
  return db.replace(/[_%]/g, (c) => `\\${c}`);
}

/** MariaDB's SHOW GRANTS includes the password hash; never return it. */
export function redactGrant(grant: string): string {
  return grant.replace(/IDENTIFIED (BY PASSWORD|VIA \w+ USING) '[^']*'/gi, "IDENTIFIED BY PASSWORD '<redacted>'");
}
