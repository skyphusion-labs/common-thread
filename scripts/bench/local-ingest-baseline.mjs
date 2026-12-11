#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';

const rawUrl = process.env.BENCH_MYSQL_URL;
if (!rawUrl) throw new Error('Set BENCH_MYSQL_URL for the disposable local benchmark database.');
const url = new URL(rawUrl);
if (
  url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' ||
  url.pathname !== '/common_thread_bench' || !url.port
) {
  throw new Error('Use a loopback MySQL URL for the common_thread_bench database.');
}

const checkout = resolve(process.argv[2] ?? '.');
const fromCheckout = (path) => pathToFileURL(resolve(checkout, path)).href;
const { default: worker } = await import(fromCheckout('implementation/workers/index.ts'));
const { createFakeR2 } = await import(fromCheckout('tests/helpers/fake-r2.ts'));

function createInput(accounts) {
  return Array.from({ length: accounts * 12 }, (_, i) => {
    const author = `fixture${Math.floor(i / 12) + 1}`;
    const id = String(i + 1);
    return {
      type: 'tweet', id, url: `https://x.com/${author}/status/${id}`,
      author: { userName: author },
      text: `Synthetic post ${i % 12} about a public event.`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    };
  });
}

function request(path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`http://localhost${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Report server-observed durations from the arrival of the first command
// through the arrival of the last. They exclude client-side setup.
function summarize(events) {
  const connected = new Map();
  const started = new Map();
  const connectionsMs = [];
  const transactionsMs = [];
  let connections = 0;
  let statements = 0;
  let inserts = 0;
  for (const row of events) {
    const thread = row.thread_id;
    const stamp = Number(row.elapsed_us) / 1_000;
    if (row.command_type === 'Connect') {
      connected.set(thread, stamp);
      connections++;
    }
    if (!connected.has(thread)) continue;
    if (row.command_type === 'Quit') {
      connectionsMs.push(stamp - connected.get(thread));
      connected.delete(thread);
    }
    if (row.command_type !== 'Query') continue;
    statements++;
    const command = row.keyword;
    if (command === 'INSERT') inserts++;
    if (command === 'START') started.set(thread, stamp);
    if ((command === 'COMMIT' || command === 'ROLLBACK') && started.has(thread)) {
      transactionsMs.push(stamp - started.get(thread));
      started.delete(thread);
    }
  }
  return {
    connections, statements, inserts, transactions: transactionsMs.length,
    connectionP50Ms: median(connectionsMs), transactionP50Ms: median(transactionsMs),
  };
}

const diagnostics = await mysql.createConnection({ uri: rawUrl, dateStrings: true });
try {
  const [[settings]] = await diagnostics.query(
    'SELECT @@global.general_log AS enabled, @@global.log_output AS destination'
  );
  if (!settings.enabled || !String(settings.destination).includes('TABLE')) {
    throw new Error('Start the disposable MySQL server with --general-log=ON --log-output=TABLE.');
  }
  // The sample uses neither a model nor remote media. Treat any attempted
  // outgoing fetch as a benchmark error.
  globalThis.fetch = async () => { throw new Error('Outbound fetch is disabled in the local benchmark.'); };

  const accountCounts = (process.env.BENCH_ACCOUNTS ?? '1,4,8').split(',').map(Number);
  for (const accounts of accountCounts) {
    for (let iteration = 1; iteration <= 3; iteration++) {
      const id = `bench-${crypto.randomUUID()}`;
      const env = {
        DB: {
          host: url.hostname, port: Number(url.port),
          user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
          database: url.pathname.slice(1), connectionString: rawUrl,
        },
        ARCHIVE: createFakeR2(),
      };
      const created = await worker.fetch(request('/investigations', { id, name: 'Synthetic benchmark' }), env);
      if (created.status !== 201) throw new Error(`Investigation create returned HTTP ${created.status}.`);
      const { access_token } = await created.json();
      const items = createInput(accounts);

      const [[start]] = await diagnostics.query("SELECT DATE_FORMAT(NOW(6), '%Y-%m-%d %H:%i:%s.%f') AS stamp");
      const t0 = performance.now();
      const response = await worker.fetch(request(`/investigations/${id}/ingest/apify-twitter`, items, access_token), env);
      const ingestMs = performance.now() - t0;
      if (response.status !== 200) throw new Error(`Inline ingest returned HTTP ${response.status}.`);
      const result = await response.json();
      if (result.uniqueAccounts !== accounts || result.tweetsProcessed !== items.length) {
        throw new Error('Ingest did not process the requested synthetic sample.');
      }
      const [events] = await diagnostics.query(
        `SELECT thread_id, command_type,
                CASE WHEN command_type = 'Query'
                  THEN UPPER(REGEXP_SUBSTR(CONVERT(argument USING utf8mb4), '[[:alpha:]]+'))
                END AS keyword,
                TIMESTAMPDIFF(MICROSECOND, ?, event_time) AS elapsed_us
         FROM mysql.general_log
         WHERE event_time >= ? AND thread_id <> CONNECTION_ID()
         ORDER BY event_time`,
        [start.stamp, start.stamp]
      );
      const stats = summarize(events);
      if (!stats.connections || !stats.transactions) throw new Error('The benchmark captured no database activity.');
      console.log(JSON.stringify({ accounts, iteration, items: items.length, ingestMs, ...stats }));
    }
  }
} finally {
  await diagnostics.end();
}
