/**
 * One extractor run row for each attempt of a step (#543, #539, migration 0027;
 * paper sections 3.4, 6.1.2 and 8.1). Real MySQL. Synthetic data only.
 *
 * The N numbers are the requirements in the threat model of #545.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DatabaseClient, PreparedStatement } from '../../implementation/db';
import { collectArtifact } from '../../implementation/archive/example';
import { runEngagementPairExtractors } from '../../implementation/extractors/engagement-pair-runner';
import { runEventExtractors } from '../../implementation/extractors/event-runner';
import { writeAccountFeatureBatch, type FeatureBatchRow } from '../../implementation/extractors/feature-batch';
import { runPairExtractors } from '../../implementation/extractors/pair-runner';
import {
  beginExtractorRun, beginKeyedExtractorRun, completeExtractorRun,
} from '../../implementation/extractors/run-record';
import { runAccountExtractors } from '../../implementation/extractors/runner';
import { TwitterAccountMetadataExtractor } from '../../implementation/extractors/account-metadata/twitter';
import { HandleReuseExtractor } from '../../implementation/extractors/cross-platform/handle-reuse';
import { CoEngagementTimingExtractor } from '../../implementation/extractors/network/co-engagement-timing';
import { TwitterEngagementEventExtractor } from '../../implementation/extractors/network/engagement-events';
import { runResponseLatencyExtraction } from '../../implementation/extractors/temporal/response-latency';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { recoverStalledJobs } from '../../implementation/workers/job-recovery';
import { addSeedAccount, createInvestigation, insertAccountFeature, unscoped } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

const X = 'operator2024';
const Y = 'operator2025';
const STEP = 'extract 0:twitter';
const REFUSED = { code: 'extractor_run_not_running' };

type FeatureTable = 'account_features' | 'pair_features' | 'event_features';
interface RunnerEnv { DB: DatabaseClient; ARCHIVE: R2Bucket }
interface Fixture { id: string; jobId: string; accessToken: string; hashes: Record<string, string[]> }
interface Runner {
  name: string;
  extractorName: string;
  table: FeatureTable;
  /** Runs whose features this one reads. */
  needs: string[];
  run(runnerEnv: RunnerEnv, f: Fixture, inline?: boolean): Promise<unknown>;
}

const keyed = (f: Fixture, inline = false) =>
  inline ? { investigationId: f.id } : { investigationId: f.id, ingestJobId: f.jobId, stepKey: STEP };
const accountExtractor = new TwitterAccountMetadataExtractor();
const eventExtractor = new TwitterEngagementEventExtractor();
const pairExtractor = new HandleReuseExtractor();
const engagementExtractor = new CoEngagementTimingExtractor();

const RUNNERS: Runner[] = [
  {
    name: 'account', extractorName: accountExtractor.name, table: 'account_features', needs: [],
    run: (e, f, inline) => runAccountExtractors(e, { ...keyed(f, inline), extractors: [accountExtractor] }),
  },
  {
    name: 'event', extractorName: eventExtractor.name, table: 'event_features', needs: [],
    run: (e, f, inline) => runEventExtractors(e, { ...keyed(f, inline), extractors: [eventExtractor] }),
  },
  {
    name: 'response latency', extractorName: 'response_latency_temporal', table: 'account_features', needs: [],
    run: (e, f, inline) => runResponseLatencyExtraction(e, keyed(f, inline)),
  },
  {
    name: 'pair', extractorName: pairExtractor.name, table: 'pair_features', needs: ['account'],
    run: (e, f, inline) => runPairExtractors(e, { ...keyed(f, inline), extractors: [pairExtractor] }),
  },
  {
    name: 'engagement pair', extractorName: engagementExtractor.name, table: 'pair_features', needs: ['event'],
    run: (e, f, inline) => runEngagementPairExtractors(e, { ...keyed(f, inline), extractors: [engagementExtractor] }),
  },
];
const ARTIFACT_RUNNERS = RUNNERS.slice(0, 3);
const byName = (name: string) => RUNNERS.find((r) => r.name === name)!;

async function collect(f: Fixture, account: string, index: number): Promise<void> {
  const metadata = { investigationId: f.id, account, toolVersion: '1.0.0', mimeType: 'application/json' };
  // The investigation id keeps the bytes unique: plaintext artifacts share one content-addressed namespace.
  const put = async (value: unknown, source: string, tool: string) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    await collectArtifact(env, bytes, { ...metadata, source, tool });
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    (f.hashes[account] ??= []).push([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''));
  };
  await put({ id: `${f.id}-${index}`, username: account, name: 'Fixture', followersCount: 1 },
    `https://twitter.com/${account}`, 'twitter-scraper');
  await put([{
    id: `${f.id}-post-${index}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 12, index)).toISOString(),
    inReplyToId: 'shared-post', inReplyToUsername: 'news_outlet', text: 'Fixture reply',
  }], `https://twitter.com/${account}/timeline`, 'apify-twitter-timeline');
}

async function fixture(opts: { artifacts?: boolean; triggers?: boolean } = {}): Promise<Fixture> {
  const id = `attempts-${crypto.randomUUID()}`;
  const { accessToken } = await createInvestigation(testDb(), {
    id,
    metadata: opts.triggers === false
      ? {} : { triggering_events: [{ id: 'fixture', timestamp: '2026-01-01T00:00:00.000Z' }] },
  });
  const jobId = `job_${crypto.randomUUID()}`;
  await testDb().prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'running', ?)"
  ).bind(jobId, id, new Date().toISOString()).run();
  const f: Fixture = { id, jobId, accessToken, hashes: {} };
  for (const [index, account] of [X, Y].entries()) {
    await addSeedAccount(testDb(), { investigationId: id, platform: 'twitter', account });
    if (opts.artifacts !== false) await collect(f, account, index);
  }
  return f;
}

const realEnv = (): RunnerEnv => ({ DB: testDb(), ARCHIVE: env.ARCHIVE });

async function runNeeds(runner: Runner, f: Fixture): Promise<void> {
  for (const name of runner.needs) await byName(name).run(realEnv(), f);
}

/**
 * A primary key locking read of a row that is first on its InnoDB leaf page also
 * locks the end (`supremum`) of the page before it. Measured on MySQL 8.0.46:
 * of the ids 1 to 40, with 1,500 byte rows, exactly 5, 14, 23 and 32 did this,
 * each first on its page. The test files share one table, so any run row can be
 * that row. Only this one lock is expected: a `supremum` lock on a secondary
 * index is a range lock of our own.
 */
const PREVIOUS_PAGE_END = 'PRIMARY X supremum pseudo-record';

/**
 * The record locks of this transaction on extractor_runs, as `index mode data`.
 * Found by transaction, not by thread: when another connection splits a page,
 * InnoDB reports the moved lock under the thread of that connection.
 */
async function runLocks(tx: Pick<DatabaseClient, 'prepare'>): Promise<string[]> {
  const { results } = await tx.prepare(
    `SELECT CONCAT(INDEX_NAME, ' ', LOCK_MODE, ' ', COALESCE(LOCK_DATA, '?')) AS text FROM performance_schema.data_locks
      WHERE ENGINE_TRANSACTION_ID = (SELECT ENGINE_TRANSACTION_ID FROM performance_schema.data_locks
              WHERE THREAD_ID = PS_CURRENT_THREAD_ID() AND LOCK_TYPE = 'TABLE' LIMIT 1)
        AND OBJECT_SCHEMA = DATABASE() AND OBJECT_NAME = 'extractor_runs' AND LOCK_TYPE = 'RECORD'`
  ).all<{ text: string }>();
  return (results ?? []).map((row) => row.text);
}

/** Throws once, when a statement that matches is prepared, in or out of a transaction. */
function crashOnce(pattern: RegExp): DatabaseClient {
  const real = testDb();
  let fired = false;
  const check = (sql: string) => {
    if (!fired && pattern.test(sql)) {
      fired = true;
      throw Object.assign(new Error('injected: collected-value'), { code: 'ER_SYNTHETIC', errno: 9999 });
    }
  };
  return {
    prepare: (sql) => { check(sql); return real.prepare(sql); },
    withTransaction: (run) => real.withTransaction((tx) => run({
      ...tx, prepare: (sql: string) => { check(sql); return tx.prepare(sql); },
    })),
  };
}

/** The statement that ends a run. The failure record names its status as a literal. */
const COMPLETION = /UPDATE extractor_runs SET\s+completed_at = \?, status = (\?|'completed')/;

/** Attempt 1 writes every row, then stops before its run ends. */
async function stoppedAttempt(runner: Runner, f: Fixture): Promise<void> {
  await expect(runner.run({ DB: crashOnce(COMPLETION), ARCHIVE: env.ARCHIVE }, f)).rejects.toThrow();
}

/** Calls `hook` with the key before each object read; `null` from it means the object is missing. */
function hookedArchive(hook: (key: string) => Promise<null | void>): R2Bucket {
  return new Proxy(env.ARCHIVE as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'get') {
        return async (key: string, ...rest: unknown[]) =>
          (await hook(key)) === null ? null : (value as (...a: unknown[]) => unknown).call(target, key, ...rest);
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as R2Bucket;
}

const isArtifactOf = (f: Fixture, account: string, key: string) => f.hashes[account].some((hash) => key.includes(hash));
const missing = (f: Fixture, account: string) =>
  hookedArchive(async (key) => (isArtifactOf(f, account, key) ? null : undefined));

interface RunRow {
  id: number; attempt: number; status: string; manifest_hash_at_run: string;
  started_at: string; completed_at: string | null; error_message: string | null;
}

async function attempts(f: Fixture, extractorName: string): Promise<RunRow[]> {
  const { results } = await testDb().prepare(
    `SELECT id, attempt, status, manifest_hash_at_run, started_at, completed_at, error_message
       FROM extractor_runs WHERE investigation_id = ? AND extractor_name = ? ORDER BY id`
  ).bind(f.id, extractorName).all<RunRow>();
  return results ?? [];
}

async function count(sql: string, ...values: unknown[]): Promise<number> {
  return Number((await testDb().prepare(sql).bind(...values).first<{ c: number }>())?.c);
}

const activeOf = (table: FeatureTable, runId: number, account?: string) => account === undefined
  ? count(`SELECT COUNT(*) AS c FROM ${table} WHERE extractor_run_id = ? AND superseded_at IS NULL`, runId)
  : count(`SELECT COUNT(*) AS c FROM ${table} WHERE extractor_run_id = ? AND superseded_at IS NULL AND account_identifier = ?`, runId, account);

/** What a reader sees: identity and value of each active row, in a stable order. */
async function activeRows(f: Fixture, table: FeatureTable, extractorName: string): Promise<string[]> {
  const columns = {
    account_features: 'platform, account_identifier, feature_category, feature_name, feature_value_text, feature_value_numeric, feature_value_json, confidence_flag',
    pair_features: 'platform_a, account_a, platform_b, account_b, feature_category, feature_name, feature_value_text, feature_value_numeric, feature_value_json, confidence_flag',
    event_features: 'platform, account_identifier, event_timestamp, event_type, event_data_json',
  }[table];
  const { results } = await testDb().prepare(
    `SELECT ${columns} FROM ${table} WHERE investigation_id = ? AND extractor_name = ? AND superseded_at IS NULL`
  ).bind(f.id, extractorName).all();
  return (results ?? []).map((row) => JSON.stringify(row)).sort();
}

const allRows = (f: Fixture, table: FeatureTable, extractorName: string) =>
  count(`SELECT COUNT(*) AS c FROM ${table} WHERE investigation_id = ? AND extractor_name = ?`, f.id, extractorName);

/** A row that only attempt 1 wrote, so no write of attempt 2 has its identity. */
async function rowOnlyIn(runId: number, f: Fixture, runner: Runner, account: string): Promise<void> {
  if (runner.table === 'event_features') {
    await testDb().prepare(
      `INSERT INTO event_features (investigation_id, platform, account_identifier, event_timestamp, event_type,
         event_data_json, extracted_at, extractor_name, extractor_version, extractor_run_id)
       VALUES (?, 'twitter', ?, '2025-01-01T00:00:00.000Z', 'only_first', '{}', ?, ?, '1.0.0', ?)`
    ).bind(f.id, account, new Date().toISOString(), runner.extractorName, runId).run();
    return;
  }
  await insertAccountFeature(testDb(), {
    investigationId: f.id, platform: 'twitter', account, category: 'temporal', name: 'only_first',
    value: { kind: 'numeric', value: 1 }, extractorName: runner.extractorName, extractorRunId: runId,
  });
}

const begin = (
  f: Fixture, extractorName = 'synthetic', manifestHash = 'a'.repeat(64), db: DatabaseClient = testDb()
) =>
  beginKeyedExtractorRun(db, {
    investigationId: f.id, ingestJobId: f.jobId, stepKey: `${STEP}:${extractorName}`, extractorName,
    extractorVersion: '1', manifestHash, startedAt: new Date().toISOString(),
  });

const write = (f: Fixture, runId: number, name: string, account = X, db: DatabaseClient = testDb()) => {
  const row: FeatureBatchRow = {
    identity: ['twitter', account, 'synthetic', name],
    packed: { feature_value_text: null, feature_value_numeric: 1, feature_value_json: null },
    confidenceFlag: null,
    provenance: [{ artifact_hash: '1'.repeat(64), manifest_entry_hash: null }],
  };
  return writeAccountFeatureBatch(db, {
    investigationId: f.id, ingestJobId: f.jobId, extractorName: 'synthetic', extractorVersion: '1', extractorRunId: runId,
  }, [row]);
};

const complete = (f: Fixture, id: number, over: Partial<Parameters<typeof completeExtractorRun>[1]> = {}, db: DatabaseClient = testDb()) =>
  completeExtractorRun(db, { id, investigationId: f.id, ingestJobId: f.jobId, inputCount: 1, outputCount: 1, ...over });

const status = async (id: number) => (await testDb().prepare('SELECT status FROM extractor_runs WHERE id = ?')
  .bind(id).first<{ status: string }>())?.status;

describe('N1, SM-13: the handle of an earlier attempt', () => {
  it('cannot write or complete after a retry began, and changes nothing', async () => {
    const f = await fixture({ artifacts: false });
    const first = await begin(f);
    await write(f, first.id, 'A');
    const second = await begin(f);
    expect(second.id).not.toBe(first.id);

    await expect(write(f, first.id, 'B')).rejects.toMatchObject(REFUSED);
    await expect(complete(f, first.id)).rejects.toMatchObject(REFUSED);

    expect(await count("SELECT COUNT(*) AS c FROM account_features WHERE investigation_id = ? AND feature_name = 'B'", f.id)).toBe(0);
    expect(await activeOf('account_features', first.id)).toBe(1);
    expect(await status(second.id)).toBe('running');
    const rows = await attempts(f, 'synthetic');
    expect(rows.map((r) => [r.attempt, r.status])).toEqual([[1, 'failed'], [2, 'running']]);
    expect(rows[0].completed_at).not.toBeNull();
    expect(rows[0].error_message).toBe('Extractor run failed (replaced_by_later_attempt).');
  });
});

/** Ends every running run of the investigation outside the runner. */
const endRuns = (f: Fixture) => testDb().prepare(
  "UPDATE extractor_runs SET status = 'completed' WHERE investigation_id = ? AND status = 'running'"
).bind(f.id).run();

/** Runs `hook` before the pair runners read the control flags: after the run began, before any write. */
function hookedControlFlags(hook: () => Promise<unknown>): DatabaseClient {
  const real = testDb();
  const wrap = (statement: PreparedStatement): PreparedStatement => ({
    bind: (...values) => wrap(statement.bind(...values)),
    run: () => statement.run(),
    first: (...args) => statement.first(...args),
    all: async () => { await hook(); return statement.all(); },
  });
  return {
    prepare: (sql) => (sql.includes('MAX(is_control)') ? wrap(real.prepare(sql)) : real.prepare(sql)),
    withTransaction: (run) => real.withTransaction(run),
  };
}

/** Two jobs in two investigations whose run rows are neighbours in the (job, step, attempt) index. */
async function neighbours(): Promise<[Fixture, Fixture]> {
  const pair: [Fixture, Fixture] = [await fixture({ artifacts: false }), await fixture({ artifacts: false })];
  const prefix = `job_${crypto.randomUUID()}`;
  for (const [index, f] of pair.entries()) {
    const jobId = `${prefix}_${index}`;
    await testDb().prepare('UPDATE ingest_jobs SET job_id = ? WHERE job_id = ?').bind(jobId, f.jobId).run();
    f.jobId = jobId;
  }
  return pair;
}

/** Awaits `hook` before a statement that matches runs inside a transaction. */
function before(pattern: RegExp, hook: (tx: Pick<DatabaseClient, 'prepare'>) => Promise<void>): DatabaseClient {
  const real = testDb();
  return {
    prepare: (sql) => real.prepare(sql),
    withTransaction: (run) => real.withTransaction((tx) => run({
      ...tx,
      prepare: (sql: string) => {
        const statement = tx.prepare(sql);
        if (!pattern.test(sql)) return statement;
        const wrap = (inner: PreparedStatement): PreparedStatement => ({
          bind: (...values) => wrap(inner.bind(...values)),
          run: async () => { await hook(tx); return inner.run(); },
          all: async () => { await hook(tx); return inner.all(); },
          first: async (...args) => { await hook(tx); return inner.first(...args); },
        });
        return wrap(statement);
      },
    })),
  };
}

/**
 * Start a run of `f` while the transaction `holder` is open. 'waited' means that
 * MySQL reported a lock wait of the start on a lock of `holder`. A slow start,
 * or a wait on a lock of another test file, is not 'waited'.
 */
async function startWhile(holder: Pick<DatabaseClient, 'prepare'>, f: Fixture): Promise<'started' | 'waited'> {
  const own = await holder.prepare(
    `SELECT ENGINE_TRANSACTION_ID AS id FROM performance_schema.data_locks
      WHERE THREAD_ID = PS_CURRENT_THREAD_ID() AND LOCK_TYPE = 'TABLE' LIMIT 1`
  ).first<{ id: number }>();
  let thread: number | undefined;
  let outcome: { error?: unknown } | undefined;
  void begin(f, 'synthetic', 'a'.repeat(64), before(/./, async (tx) => {
    thread ??= (await tx.prepare('SELECT PS_CURRENT_THREAD_ID() AS id').first<{ id: number }>())?.id;
  })).then(() => { outcome = {}; }, (error: unknown) => { outcome = { error }; });
  while (!outcome) {
    if (thread !== undefined) {
      const waits = await testDb().prepare(
        `SELECT COUNT(*) AS c FROM performance_schema.data_lock_waits
          WHERE REQUESTING_THREAD_ID = ? AND BLOCKING_ENGINE_TRANSACTION_ID = ?`
      ).bind(thread, own?.id).first<{ c: number }>();
      if (Number(waits?.c) > 0) return 'waited';
    }
    await new Promise((done) => setTimeout(done, 10));
  }
  if (outcome.error) throw outcome.error;
  return 'started';
}

describe('starts of jobs in two investigations, on two connections', () => {
  it.each([
    { name: 'a retry and a first attempt', retry: true, attempt: 2 },
    { name: 'two first attempts', retry: false, attempt: 1 },
  ])('$name do not deadlock', async ({ retry, attempt }) => {
    const [a, b] = await neighbours();
    if (retry) await begin(a);
    // Each start waits here until both have done their reads and hold their locks.
    let arrived = 0;
    let open!: () => void;
    const both = new Promise<void>((done) => { open = done; });
    const db = before(/INSERT INTO extractor_runs/, async () => {
      if (++arrived === 2) open();
      await both;
    });
    const outcomes = await Promise.all([a, b].map((f) =>
      begin(f, 'synthetic', 'a'.repeat(64), db).then((run) => run.state, (err: { code?: string }) => err.code)));
    expect(arrived).toBe(2);
    expect(outcomes).toEqual(['started', 'started']);
    expect((await attempts(a, 'synthetic')).at(-1)).toMatchObject({ attempt, status: 'running' });
    expect(await attempts(b, 'synthetic')).toMatchObject([{ attempt: 1, status: 'running' }]);
  });

  it('a completion locks run rows only, and no gap between them', async () => {
    const f = await fixture({ artifacts: false });
    const first = await begin(f);
    await write(f, first.id, 'A');
    const second = await begin(f);
    // The optimizer can choose either index, so read the locks themselves.
    let modes: string[] = [];
    await complete(f, second.id, {}, before(/UPDATE extractor_runs SET/, async (tx) => {
      modes = (await runLocks(tx)).filter((lock) => lock !== PREVIOUS_PAGE_END).map((lock) => lock.split(' ')[1]);
    }));
    expect(modes).toEqual(['X,REC_NOT_GAP']);
    expect(await activeOf('account_features', first.id)).toBe(0);
  });

  // The lock is found and used in one transaction: other test files write to the
  // table, so the page of a row can change after a commit.
  it('the lock on the end of the previous page blocks no start in another investigation', async () => {
    const f = await fixture({ artifacts: false });
    const other = await fixture({ artifacts: false });
    // Complete large run rows until the lock read of one also locks the previous page end.
    let start: 'started' | 'waited' | undefined;
    for (let attempt = 1; attempt <= 100 && start === undefined; attempt++) {
      const inserted = await testDb().prepare(
        `INSERT INTO extractor_runs (investigation_id, ingest_job_id, step_key, attempt, extractor_name,
           extractor_version, manifest_hash_at_run, started_at, status, configuration_json)
         VALUES (?, ?, ?, ?, 'synthetic', '1', 'h', ?, 'running', ?)`
      ).bind(f.id, f.jobId, STEP, attempt, new Date().toISOString(), 'c'.repeat(5000)).run();
      await complete(f, inserted.meta.last_row_id as number, {}, before(/UPDATE extractor_runs SET/, async (tx) => {
        if ((await runLocks(tx)).includes(PREVIOUS_PAGE_END)) start = await startWhile(tx, other);
      }));
    }
    expect(start).toBe('started');
  }, 60_000);

  it('a retry takes the status from the locked row, not from the read that found it', async () => {
    const f = await fixture({ artifacts: false });
    const first = await begin(f);
    // The failure record and the sweep change a run without the job lock.
    const db = before(/SELECT id, attempt, status[^;]* FOR UPDATE/, async () => {
      await testDb().prepare("UPDATE extractor_runs SET status = 'failed', error_message = 'swept' WHERE id = ?").bind(first.id).run();
    });
    await begin(f, 'synthetic', 'a'.repeat(64), db);
    const rows = await attempts(f, 'synthetic');
    expect(rows.map((r) => [r.attempt, r.status, r.error_message])).toEqual([[1, 'failed', 'swept'], [2, 'running', null]]);
  });

  it('a start that waited for the locks sees the attempt that committed before it', async () => {
    const f = await fixture({ artifacts: false });
    let waiting: Promise<unknown> | undefined;
    const db = before(/INSERT INTO extractor_runs/, async () => {
      waiting = begin(f);
      await new Promise((done) => setTimeout(done, 500));
    });
    await begin(f, 'synthetic', 'a'.repeat(64), db);
    await waiting;
    expect((await attempts(f, 'synthetic')).map((r) => [r.attempt, r.status])).toEqual([[1, 'failed'], [2, 'running']]);
  });
});

describe('N2, SM-13: a write under a run that ended', () => {
  it.each(RUNNERS)('$name writer adds no row', async (runner) => {
    const f = await fixture();
    await runNeeds(runner, f);
    const runnerEnv = {
      DB: hookedControlFlags(() => endRuns(f)),
      ARCHIVE: hookedArchive(async () => { await endRuns(f); }),
    };
    await expect(runner.run(runnerEnv, f)).rejects.toMatchObject(REFUSED);
    expect(await allRows(f, runner.table, runner.extractorName)).toBe(0);
  });

  it('a run of another investigation or another job is refused', async () => {
    const [f, other] = [await fixture({ artifacts: false }), await fixture({ artifacts: false })];
    const run = await begin(other);
    await expect(write(f, run.id, 'A')).rejects.toMatchObject(REFUSED);
    await expect(complete(f, run.id)).rejects.toMatchObject(REFUSED);
    await expect(complete(other, run.id, { ingestJobId: undefined })).rejects.toMatchObject(REFUSED);
    expect(await status(run.id)).toBe('running');
  });
});

describe('N3: one completion, in one transaction', () => {
  it('a supersede statement that fails leaves the run running and every row active', async () => {
    const f = await fixture({ artifacts: false });
    const first = await begin(f);
    await write(f, first.id, 'A');
    const second = await begin(f);
    // The last of the three tables: the account rows are already updated in the transaction.
    const failed = await complete(f, second.id, {}, crashOnce(/UPDATE event_features SET superseded_at/))
      .then(() => null, (err: Error) => err);
    expect(failed).toMatchObject({ code: 'ER_SYNTHETIC', errno: 9999 });
    expect(failed?.message).toBe('Extractor run completion failed (ER_SYNTHETIC).');
    expect(await status(second.id)).toBe('running');
    expect(await activeOf('account_features', first.id)).toBe(1);

    await complete(f, second.id);
    expect(await status(second.id)).toBe('completed');
    expect(await activeOf('account_features', first.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM account_features WHERE extractor_run_id = ?', first.id)).toBe(1);
  });

  it('no other source file updates a run row', () => {
    const root = join(__dirname, '..', '..', 'implementation');
    const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      if (name === 'node_modules' || name === 'target') return [];
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.[cm]?[jt]sx?$/.test(name) ? [path] : [];
    });
    const updates = sources(root).flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/UPDATE\s+(?:\/\*\+[^*]*\*\/\s+)?`?extractor_runs`?\s+(?:\w+\s+)?SET[^`]*/gi)]
        .map((match) => ({ file: relative(root, path), sql: match[0] })));
    expect([...new Set(updates.map((u) => u.file))].sort())
      .toEqual(['extractors/run-record.ts', 'workers/job-recovery.ts']);
    // Only one of them can set a status other than the literal 'failed'.
    expect(updates.filter((u) => !/status = 'failed'/.test(u.sql))).toHaveLength(1);
  });

  it.each([
    { name: 'pair', triggers: true },
    { name: 'engagement pair', triggers: true },
    { name: 'response latency', triggers: false },
  ])('the early end of the $name runner ends the earlier attempt too', async ({ name, triggers }) => {
    const runner = byName(name);
    const f = await fixture({ triggers });
    const first = await begin(f, runner.extractorName);
    await rowOnlyIn(first.id, f, { ...runner, table: 'account_features' }, X);

    await runner.run(realEnv(), f);

    const rows = await attempts(f, runner.extractorName);
    expect(rows.map((r) => [r.attempt, r.status])).toEqual([[1, 'failed'], [2, 'completed']]);
    expect(await activeOf('account_features', first.id)).toBe(0);
  });

  it('the response latency pass with no triggers and no earlier attempt writes no run', async () => {
    const f = await fixture({ triggers: false });
    await byName('response latency').run(realEnv(), f);
    expect(await attempts(f, 'response_latency_temporal')).toEqual([]);
  });

  it('an inline run completes and supersedes nothing of another run', async () => {
    const f = await fixture({ artifacts: false });
    const start = () => beginExtractorRun(testDb(), {
      investigationId: f.id, extractorName: 'inline', extractorVersion: '1',
      manifestHash: 'a'.repeat(64), startedAt: new Date().toISOString(),
    });
    const [first, second] = [await start(), await start()];
    await insertAccountFeature(testDb(), {
      investigationId: f.id, platform: 'twitter', account: X, category: 'c', name: 'n',
      value: { kind: 'numeric', value: 1 }, extractorRunId: first,
    });
    await complete(f, second, { ingestJobId: undefined });
    expect(await status(second)).toBe('completed');
    expect(await activeOf('account_features', first)).toBe(1);
  });
});

describe('N4, SM-13: the job or the investigation ended after the last write', () => {
  const ENDS = [
    {
      name: 'a stalled job that recovery failed',
      error: { code: 'not_found' },
      end: async (f: Fixture) => {
        await testDb().prepare("UPDATE ingest_jobs SET heartbeat_at = '2000-01-01 00:00:00' WHERE job_id = ?").bind(f.jobId).run();
        await recoverStalledJobs(testDb());
      },
    },
    {
      name: 'a seal',
      error: { code: 'read_only' },
      end: async (f: Fixture) => {
        const out = await sealInvestigation(testDb(), f.id, await hashAccessToken(f.accessToken), new Date().toISOString());
        expect(out.sealed).toBe(true);
      },
    },
  ];

  it.each(ENDS)('$name: completion is refused, no row changes, the run ends failed', async ({ end, error }) => {
    const runner = byName('account');
    const f = await fixture();
    await stoppedAttempt(runner, f);
    const [first] = await attempts(f, runner.extractorName);
    await rowOnlyIn(first.id, f, runner, X);

    // The last read finds no artifact, so the next thing the runner does is complete.
    let atEnd: string[] | undefined;
    const archive = hookedArchive(async (key) => {
      if (!isArtifactOf(f, Y, key)) return undefined;
      if (atEnd) return null; // the archive can try more than one key for an artifact
      await end(f);
      atEnd = await activeRows(f, runner.table, runner.extractorName);
      return null;
    });
    await expect(runner.run({ DB: testDb(), ARCHIVE: archive }, f)).rejects.toMatchObject(error);

    expect(atEnd?.length).toBeGreaterThan(0);
    expect(await activeRows(f, runner.table, runner.extractorName)).toEqual(atEnd);
    const rows = await attempts(f, runner.extractorName);
    expect(rows.map((r) => [r.attempt, r.status])).toEqual([[1, 'failed'], [2, 'failed']]);
    expect(await activeOf(runner.table, rows[0].id)).toBeGreaterThan(0);
    expect(await activeOf(runner.table, rows[1].id)).toBeGreaterThan(0);
  });
});

describe('N5, SM-14: a partial attempt supersedes only what it read', () => {
  it.each(ARTIFACT_RUNNERS)('$name runner keeps the earlier rows of the unread account', async (runner) => {
    const f = await fixture();
    await stoppedAttempt(runner, f);
    const [first] = await attempts(f, runner.extractorName);
    await rowOnlyIn(first.id, f, runner, X);
    await rowOnlyIn(first.id, f, runner, Y);
    const keptRows = await activeOf(runner.table, first.id, Y);
    expect(keptRows).toBeGreaterThan(1);

    await runner.run({ DB: testDb(), ARCHIVE: missing(f, Y) }, f);

    // The event extractor reads the profile and the timeline; the others read one artifact of an account.
    const missed = runner.name === 'event' ? 2 : 1;
    const [, second] = await attempts(f, runner.extractorName);
    expect(second).toMatchObject({ attempt: 2, status: 'partial' });
    expect(await activeOf(runner.table, first.id, X)).toBe(0);
    expect(await activeOf(runner.table, first.id, Y)).toBe(keptRows);
    expect(await activeOf(runner.table, second.id, X)).toBeGreaterThan(0);
    expect(second.error_message).toBe(
      `${missed} artifact(s) referenced by the manifest were not found in the archive (possible archive key mismatch); `
      + `${keptRows} feature row(s) of earlier attempts kept for accounts with a missing artifact`
    );
  });

  it('the database decides which identifier is the unread account', async () => {
    const f = await fixture({ artifacts: false });
    const first = await begin(f);
    await write(f, first.id, 'A', 'Alice');
    await write(f, first.id, 'A', 'bob');
    const second = await begin(f);
    await complete(f, second.id, { unread: [{ platform: 'twitter', account: 'alice' }] });
    expect(await activeOf('account_features', first.id, 'alice')).toBe(1);
    expect(await activeOf('account_features', first.id, 'bob')).toBe(0);
  });
});

describe('N6, SM-14: each active row leads to the attempt that wrote it', () => {
  it('the record of attempt 1 keeps its manifest hash and start time after attempt 2 failed', async () => {
    const runner = byName('account');
    const f = await fixture();
    await stoppedAttempt(runner, f);
    const [before] = await attempts(f, runner.extractorName);

    await collect(f, 'operator2026', 2);
    await expect(runner.run({ DB: crashOnce(/INSERT INTO account_features/), ARCHIVE: env.ARCHIVE }, f)).rejects.toThrow();

    const rows = await attempts(f, runner.extractorName);
    expect(rows).toHaveLength(2);
    expect(rows[1].status).toBe('failed');
    expect(rows[1].manifest_hash_at_run).not.toBe(before.manifest_hash_at_run);
    const { results } = await testDb().prepare(
      `SELECT DISTINCT r.id, r.manifest_hash_at_run, r.started_at FROM account_features f
         JOIN extractor_runs r ON r.id = f.extractor_run_id
        WHERE f.investigation_id = ? AND f.superseded_at IS NULL`
    ).bind(f.id).all();
    expect(results).toEqual([{
      id: before.id, manifest_hash_at_run: before.manifest_hash_at_run, started_at: before.started_at,
    }]);
  });
});

describe('#539: seal and repeat', () => {
  it('a seal after the first retry row refuses the next row, and each stored row has its provenance', async () => {
    const f = await fixture({ artifacts: false });
    const first = await begin(f);
    await write(f, first.id, 'A');
    await write(f, first.id, 'B');
    const second = await begin(f);
    await write(f, second.id, 'A');
    const out = await sealInvestigation(testDb(), f.id, await hashAccessToken(f.accessToken), new Date().toISOString());
    expect(out.sealed).toBe(true);

    await expect(write(f, second.id, 'B')).rejects.toMatchObject({ code: 'read_only' });

    const { results } = await testDb().prepare(
      `SELECT f.feature_name AS name, r.attempt, f.superseded_at IS NULL AS active, COUNT(p.id) AS provenance
         FROM account_features f JOIN extractor_runs r ON r.id = f.extractor_run_id
         LEFT JOIN account_feature_provenance p ON p.account_feature_id = f.id
        WHERE f.investigation_id = ? GROUP BY f.id, f.feature_name, r.attempt, f.superseded_at ORDER BY f.id`
    ).bind(f.id).all();
    expect(results).toEqual([
      { name: 'A', attempt: 1, active: 0, provenance: 1 },
      { name: 'B', attempt: 1, active: 1, provenance: 1 },
      { name: 'A', attempt: 2, active: 1, provenance: 1 },
    ]);
  });

  it('a feature row and its provenance commit together', async () => {
    const f = await fixture({ artifacts: false });
    await begin(f);
    const second = await begin(f);
    await expect(write(f, second.id, 'A', X, crashOnce(/INSERT INTO account_feature_provenance/))).rejects.toThrow();
    expect(await activeOf('account_features', second.id)).toBe(0);
  });

  it.each(RUNNERS.flatMap((runner) => [false, true].map((inline) => ({
    runner, inline, name: runner.name, mode: inline ? 'a second inline run' : 'a retry of a step',
  }))))('$name: $mode with the same input ends in the same active rows and deletes none', async ({ runner, inline }) => {
    const f = await fixture();
    await runNeeds(runner, f);
    if (inline) await runner.run(realEnv(), f, true);
    else await stoppedAttempt(runner, f);
    const before = await activeRows(f, runner.table, runner.extractorName);
    expect(before.length).toBeGreaterThan(0);

    await runner.run({ DB: unscoped(testDb()), ARCHIVE: env.ARCHIVE }, f, inline);

    expect(await activeRows(f, runner.table, runner.extractorName)).toEqual(before);
    expect(await allRows(f, runner.table, runner.extractorName)).toBe(2 * before.length);
    const rows = await attempts(f, runner.extractorName);
    expect(rows.map((r) => r.status)).toEqual([inline ? 'completed' : 'failed', 'completed']);
    expect(await activeOf(runner.table, rows[0].id)).toBe(0);
  });
});
