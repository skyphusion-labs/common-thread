#!/usr/bin/env node
/**
 * Drive the ingest benchmark Worker (bench/worker.ts) and summarize timings.
 *
 * Usage:
 *   BENCH_URL=https://common-thread-bench.<subdomain>.workers.dev \
 *   BENCH_SECRET="$(cat ~/credentials/ct-bench-secret)" \
 *   node scripts/bench/ingest-bench.mjs [--label default] [--iterations 5] \
 *        [--accounts 1,4,8] [--concurrency 1] [--probe 20] [--idle-seconds 30]
 *        [--out bench-results] [--timeout-minutes 60]
 *
 * Each run creates an investigation, posts the synthetic Twitter corpus
 * (twitter_scrapes/, the first N account timelines) to
 * POST /investigations/:id/ingest/apify-twitter, and deletes the
 * investigation. Inline ingest returns 200 when the pipeline is done, so the
 * POST time is the end-to-end ingest time.
 *
 * The bench database user's statement counters (performance_schema, per
 * user, so other workloads on a shared server do not leak in) are read
 * before and after each ingest through /__bench/status. With --concurrency
 * above 1, runs overlap and the per-run counts are not attributable; only
 * timings are reported.
 *
 * Before the runs, the driver checks that the counters record at all (a
 * status read must count its own statements, or it exits 2), and measures
 * statements the Hyperdrive pool runs on its own over an idle window. The
 * summary reports that as background_per_ingest, the error bar on counts.
 *
 * Results: one JSON line per run in <out>/<label>-<timestamp>.jsonl, and a
 * summary table on stdout.
 */

import { readFileSync, readdirSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Agent, setGlobalDispatcher } from 'undici';

const { values: args } = parseArgs({
  options: {
    label: { type: 'string', default: 'default' },
    iterations: { type: 'string', default: '5' },
    accounts: { type: 'string', default: '1,4,8' },
    concurrency: { type: 'string', default: '1' },
    probe: { type: 'string', default: '20' },
    'idle-seconds': { type: 'string', default: '30' },
    out: { type: 'string', default: 'bench-results' },
    keep: { type: 'boolean', default: false },
    'timeout-minutes': { type: 'string', default: '60' },
  },
});

// Inline ingest answers only when the pipeline is done. Node's fetch gives up
// after 300 s without response headers (UND_ERR_HEADERS_TIMEOUT), and an
// ingest far from the database runs longer than that, so raise the limit.
const timeoutMs = Number(args['timeout-minutes']) * 60_000;
setGlobalDispatcher(new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs }));

const BASE = process.env.BENCH_URL?.replace(/\/$/, '');
const SECRET = process.env.BENCH_SECRET;
if (!BASE || !SECRET) {
  console.error('Set BENCH_URL and BENCH_SECRET.');
  process.exit(1);
}
// The secret rides on every request: refuse plain http except to a local
// wrangler dev, and refuse redirects below (ernst N6).
{
  const u = new URL(BASE);
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
    console.error('BENCH_URL must be https (http only for localhost or 127.0.0.1).');
    process.exit(1);
  }
}

const iterations = Number(args.iterations);
const accountSteps = args.accounts.split(',').map(Number);
const concurrency = Number(args.concurrency);
const probeN = Number(args.probe);

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = join(here, '..', '..', 'twitter_scrapes');
const timelines = readdirSync(corpusDir)
  .filter((f) => f.startsWith('timeline_') && f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(corpusDir, f), 'utf8')));

mkdirSync(args.out, { recursive: true });
const outFile = join(args.out, `${args.label}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
writeFileSync(outFile, '');
const record = (row) => appendFileSync(outFile, JSON.stringify({ label: args.label, ...row }) + '\n');

async function bench(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { 'x-bench-secret': SECRET }, redirect: 'error' });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

async function timed(method, path, { token, body } = {}) {
  const headers = { 'content-type': 'application/json', 'x-bench-secret': SECRET };
  if (token) headers.authorization = `Bearer ${token}`;
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  const text = await res.text();
  const ms = performance.now() - t0;
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return { ms, json };
}

function delta(before, after) {
  const d = {};
  for (const k of Object.keys(after.counters)) d[k] = after.counters[k] - (before.counters[k] ?? 0);
  return d;
}

function metricsBetween(before, after, observer) {
  const transactions = after.transactions - before.transactions - observer.transactions;
  const transactionUs = after.transaction_us - before.transaction_us - observer.transaction_us;
  const connections = after.origin_connections !== null && before.origin_connections !== null
    ? after.origin_connections - before.origin_connections
    : null;
  return {
    origin_connections: connections !== null && connections >= 0 ? connections : null,
    transactions: transactions >= 0 ? transactions : null,
    mean_transaction_ms: transactions > 0 && transactionUs >= 0
      ? transactionUs / transactions / 1000
      : null,
  };
}

let seq = 0;
async function oneRun(accounts, attributable) {
  const id = `bench-${args.label}-${Date.now().toString(36)}-${seq++}`;
  const items = timelines.slice(0, accounts).flat();

  const created = await timed('POST', '/investigations', { body: { id, name: `bench ${args.label}` } });
  const token = created.json.access_token;

  let ingest;
  let before;
  let after;
  let error = null;
  try {
    before = attributable ? await bench('/__bench/status') : null;
    ingest = await timed('POST', `/investigations/${id}/ingest/apify-twitter`, { token, body: items });
    after = attributable ? await bench('/__bench/status') : null;
  } catch (err) {
    error = String(err.message ?? err);
  }

  let del = null;
  let deleteError = null;
  if (!args.keep) {
    try {
      del = await timed('DELETE', `/investigations/${id}`, { token });
    } catch (err) {
      deleteError = String(err.message ?? err);
      console.error(`  delete failed for ${id}: ${deleteError}`);
    }
  }

  const row = {
    at: new Date().toISOString(),
    accounts,
    items: items.length,
    create_ms: Math.round(created.ms),
    ingest_ms: ingest ? Math.round(ingest.ms) : null,
    delete_ms: del ? Math.round(del.ms) : null,
    run_colo: before?.run_colo ?? null,
    counters_delta: before && after ? delta(before, after) : null,
    database_metrics: before && after ? metricsBetween(before, after, observer) : null,
    error,
    delete_error: deleteError,
  };
  record(row);
  return row;
}

function summarize(values) {
  const s = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (s.length === 0) return { n: 0 };
  const pick = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { n: s.length, min: s[0], p50: pick(0.5), p95: pick(0.95), max: s[s.length - 1] };
}

// --- Probe: per-statement connect cost vs reused connection -------------------
const probe = await bench(`/__bench/probe?n=${probeN}`);
record({ kind: 'probe', ...probe });
console.log(
  `probe (${args.label}): ingress=${probe.ingress_colo} run=${probe.run_colo} ` +
    `per-statement p50=${probe.per_statement_connection.p50.toFixed(1)}ms ` +
    `reused p50=${probe.reused_connection.p50.toFixed(1)}ms`
);

// --- Status-read overhead (two back-to-back reads) ---------------------------
const s1 = await bench('/__bench/status');
const s2 = await bench('/__bench/status');
const statusOverhead = delta(s1, s2).total;
const observer = {
  transactions: s2.transactions - s1.transactions,
  transaction_us: s2.transaction_us - s1.transaction_us,
};
record({ kind: 'status_overhead', statements: statusOverhead, ...observer });

// Positive control. The status read runs START TRANSACTION, SELECT and
// COMMIT as the bench user, so a zero means the instrument is blind
// (statement instrumentation off, or the performance_schema grant refused).
// Stop rather than report 0 statements per ingest as a measurement.
if (!(statusOverhead > 0)) {
  console.error(
    'status_overhead is 0: per-user statement counters are not recording. ' +
      'Check the performance_schema SELECT grant (/create-user granted:false) and statement instrumentation.'
  );
  process.exit(2);
}

if (concurrency === 1 && (!(observer.transactions > 0) || !(observer.transaction_us > 0)
    || !(s2.origin_connections > 0))) {
  console.error('Performance Schema is missing per-user connections or timed transactions. Check its grants and instrumentation.');
  process.exit(2);
}

// Background rate. Hyperdrive's pool can run statements of its own as the
// bench user (session resets, pings). Measure them over an idle window and
// report them as the error bar on per-ingest counts.
const idleSeconds = Number(args['idle-seconds']);
let backgroundPerSecond = null;
if (idleSeconds > 0) {
  const i1 = await bench('/__bench/status');
  await new Promise((r) => setTimeout(r, idleSeconds * 1000));
  const i2 = await bench('/__bench/status');
  const background = delta(i1, i2).total - statusOverhead;
  backgroundPerSecond = Math.round((background / idleSeconds) * 100) / 100;
  record({ kind: 'idle_background', seconds: idleSeconds, statements: background, per_second: backgroundPerSecond });
  console.log(`idle background: ${background} statements in ${idleSeconds}s (${backgroundPerSecond}/s)`);
}

// --- Ingest runs ---------------------------------------------------------------
const summary = [];
for (const accounts of accountSteps) {
  const rows = [];
  for (let i = 0; i < iterations; i += concurrency) {
    const batch = Math.min(concurrency, iterations - i);
    // allSettled: one failed run must not abandon the others mid-flight,
    // which would leave their investigations undeleted.
    const settled = await Promise.allSettled(
      Array.from({ length: batch }, () => oneRun(accounts, concurrency === 1))
    );
    const results = settled.map((r) =>
      r.status === 'fulfilled'
        ? r.value
        : { accounts, items: null, ingest_ms: null, counters_delta: null, error: String(r.reason?.message ?? r.reason) }
    );
    for (const r of settled) {
      if (r.status === 'rejected') record({ kind: 'run_failed', accounts, error: String(r.reason?.message ?? r.reason) });
    }
    rows.push(...results);
    for (const r of results) {
      process.stdout.write(
        `  accounts=${accounts} items=${r.items} ingest=${r.ingest_ms ?? 'ERR'}ms` +
          (r.counters_delta ? ` statements=${r.counters_delta.total - statusOverhead}` : '') +
          (r.error ? ` error=${r.error}` : '') +
          '\n'
      );
    }
  }
  const t = summarize(rows.map((r) => r.ingest_ms));
  const q = summarize(
    rows.filter((r) => r.counters_delta).map((r) => r.counters_delta.total - statusOverhead)
  );
  summary.push({
    label: args.label,
    accounts,
    items: rows.find((r) => r.items)?.items ?? null,
    ...Object.fromEntries(Object.entries(t).map(([k, v]) => [`ingest_${k}`, v])),
    statements_p50: q.p50 ?? null,
    origin_connections_p50: summarize(rows.map((r) => r.database_metrics?.origin_connections)).p50 ?? null,
    transactions_p50: summarize(rows.map((r) => r.database_metrics?.transactions)).p50 ?? null,
    mean_transaction_ms_p50: summarize(rows.map((r) => r.database_metrics?.mean_transaction_ms)).p50 ?? null,
    // Error bar: idle background statements expected during one p50 ingest.
    background_per_ingest:
      backgroundPerSecond !== null && t.p50 ? Math.round(backgroundPerSecond * (t.p50 / 1000) * 10) / 10 : null,
    ms_per_statement: q.p50 && t.p50 ? Math.round((t.p50 / q.p50) * 10) / 10 : null,
    errors: rows.filter((r) => r.error).length,
    failed_deletes: rows.filter((r) => r.delete_error).length,
  });
}

record({ kind: 'summary', rows: summary });
console.table(summary);
console.log(`results: ${outFile}`);
