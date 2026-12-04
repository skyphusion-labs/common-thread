/**
 * Parse a mysql:// connection URL into mysql2 connection options.
 *
 * TLS: add `?ssl=true` (or `?ssl-mode=REQUIRED`) for a server that enforces
 * secure transport, such as a managed MySQL with require_secure_transport=ON.
 * The server certificate is verified against Node's bundled CA store.
 * Without the parameter, the connection is plain TCP (local Docker MySQL).
 */

const TLS_ON = new Set(['true', '1', 'required', 'verify_ca', 'verify_identity']);

export function parseMysqlUrl(url) {
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  if (!database) {
    throw new Error('MYSQL_URL must include a database path, e.g. mysql://user@host:3306/common_thread');
  }

  const tlsParam = (parsed.searchParams.get('ssl') ?? parsed.searchParams.get('ssl-mode') ?? '').toLowerCase();
  const config = {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
  if (TLS_ON.has(tlsParam)) {
    config.ssl = { rejectUnauthorized: true, minVersion: 'TLSv1.2' };
  }

  return { database, config };
}
