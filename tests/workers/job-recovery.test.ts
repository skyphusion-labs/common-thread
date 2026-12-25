import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseClient } from '../../implementation/db';
import { completeIngestJob } from '../../implementation/ingest/jobs';
import { completeAttributionJob } from '../../implementation/attribution/jobs';
import { recordJobHeartbeat, recoverStalledJobs, withJobHeartbeat } from '../../implementation/workers/job-recovery';
import { createInvestigation } from '../helpers/db';
import { beginExtractorRun } from '../../implementation/extractors/run-record';
import { testDb } from '../helpers/test-env';
import { applyTestSchema, testMysqlUrl } from '../helpers/mysql';
import { deleteEndedWorkflowKeyHandoffs, HANDOFF_SWEEP_BATCH_SIZE } from '../../implementation/crypto/workflow-handoff';

// This file has its own database. Its sweeps and its lock tests need rows that
// no other test file writes (#559, #567): a sweep of another file, with the real
// clock, expired the queue entry of the 2001 test below.
const sharedUrl = process.env.TEST_MYSQL_URL;
beforeAll(async () => {
  const url = new URL(testMysqlUrl());
  url.pathname = `${url.pathname}_job_recovery`;
  process.env.TEST_MYSQL_URL = url.toString();
  await applyTestSchema();
}, 60_000);
afterAll(() => {
  if (sharedUrl === undefined) delete process.env.TEST_MYSQL_URL;
  else process.env.TEST_MYSQL_URL = sharedUrl;
});

it.each(['ingest_jobs', 'attribution_jobs'] as const)('recovers only stale claims and expired queue entries in %s', async (table) => {
  const db = testDb();
  const investigationId = `recovery-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  // Set the sweep worker's clock far behind MySQL. Running jobs use MySQL time.
  const now = new Date('2001-01-02T00:00:00.000Z');
  const old = '2001-01-01T23:00:00.000Z';
  const recent = '2001-01-01T23:58:00.000Z';
  const prefix = crypto.randomUUID();
  const rows = [
    ['lost', 'running', old, recent],
    ['healthy', 'running', old, old],
    ['legacy', 'running', old, null],
    ['never-started', 'queued', old, null],
    ['new-queue-entry', 'queued', recent, null],
  ] as const;
  const providerColumn = table === 'ingest_jobs' ? ', provider' : '';
  const providerValue = table === 'ingest_jobs' ? ", 'twitter'" : '';
  for (const [name, status, createdAt, heartbeat] of rows) {
    await db.prepare(
      `INSERT INTO ${table} (job_id, investigation_id, status, created_at, heartbeat_at, container_name${providerColumn})
       VALUES (?, ?, ?, ?, ?, 'executor'${providerValue})`
    ).bind(`${prefix}-${name}`, investigationId, status, createdAt, heartbeat).run();
  }

  expect(await recordJobHeartbeat(db, table, `${prefix}-healthy`)).toBe(true);
  await recoverStalledJobs(db, now);
  await recoverStalledJobs(db, now);
  expect(await recordJobHeartbeat(db, table, `${prefix}-lost`)).toBe(false);

  if (table === 'ingest_jobs') {
    await expect(completeIngestJob(db, `${prefix}-lost`, []))
      .rejects.toThrow('Ingest job lost its running claim.');
    await completeIngestJob(db, `${prefix}-healthy`, []);
  } else {
    expect(await completeAttributionJob(db, `${prefix}-lost`, 1, 'executor')).toBe(false);
    expect(await completeAttributionJob(db, `${prefix}-healthy`, 1, 'executor')).toBe(true);
  }

  const { results } = await db.prepare(
    `SELECT job_id, status, error_message FROM ${table} WHERE investigation_id = ?`
  ).bind(investigationId).all<{ job_id: string; status: string; error_message: string | null }>();
  const byName = Object.fromEntries((results ?? []).map(row => [
    row.job_id.slice(prefix.length + 1), [row.status, row.error_message],
  ]));
  expect(byName).toEqual({
    lost: ['failed', 'Job stopped reporting progress. Retry the request.'],
    healthy: ['completed', null],
    legacy: ['running', null],
    'never-started': ['failed', 'Job did not start before its dispatch deadline.'],
    'new-queue-entry': ['queued', null],
  });
});

it('renews a live busy job and stops its timer when work ends', async () => {
  vi.useFakeTimers();
  const job = Promise.withResolvers<string>();
  const run = vi.fn(async () => ({ meta: { changes: 1 } }));
  const bind = vi.fn(() => ({ run }));
  const db = { prepare: () => ({ bind }) } as unknown as DatabaseClient;
  try {
    const result = withJobHeartbeat(db, 'ingest_jobs', 'synthetic-job', () => job.promise);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bind).toHaveBeenCalledWith('synthetic-job');
    expect(run).toHaveBeenCalledOnce();

    job.resolve('completed');
    await expect(result).resolves.toBe('completed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('reconciles only unfinished extractor runs owned by a failed ingest job', async () => {
  const db = testDb();
  const investigationId = `recovery-extractor-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  const lost = `lost-${crypto.randomUUID()}`;
  const healthy = `healthy-${crypto.randomUUID()}`;
  for (const [jobId, heartbeat] of [[lost, '2001-01-01T00:00:00.000Z'], [healthy, new Date().toISOString()]]) {
    await db.prepare(
      `INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at, heartbeat_at)
       VALUES (?, ?, 'twitter', 'running', ?, ?)`
    ).bind(jobId, investigationId, heartbeat, heartbeat).run();
  }
  const opts = {
    investigationId, extractorName: 'fixture', extractorVersion: '1',
    manifestHash: 'f'.repeat(64), startedAt: new Date().toISOString(),
  };
  const stale = await beginExtractorRun(db, { ...opts, ingestJobId: lost });
  const completed = await beginExtractorRun(db, { ...opts, ingestJobId: lost });
  const live = await beginExtractorRun(db, { ...opts, ingestJobId: healthy });
  const standalone = await beginExtractorRun(db, opts);
  await db.prepare("UPDATE extractor_runs SET status = 'completed' WHERE id = ?").bind(completed).run();

  await recoverStalledJobs(db);
  await recoverStalledJobs(db);
  await expect(beginExtractorRun(db, { ...opts, ingestJobId: lost })).rejects.toThrow('no longer running');

  const { results } = await db.prepare(
    'SELECT id, status, ingest_job_id FROM extractor_runs WHERE investigation_id = ? ORDER BY id'
  ).bind(investigationId).all();
  expect(results).toEqual([
    { id: stale, status: 'failed', ingest_job_id: lost },
    { id: completed, status: 'completed', ingest_job_id: lost },
    { id: live, status: 'running', ingest_job_id: healthy },
    { id: standalone, status: 'running', ingest_job_id: null },
  ]);
});

describe('#528 N8: every sweep statement runs, and the first error is the one thrown', () => {
  /** An ended job of each kind whose key salt is still there. */
  async function endedJobsWithSalt() {
    const db = testDb();
    const investigationId = `recovery-salt-${crypto.randomUUID()}`;
    await createInvestigation(db, { id: investigationId });
    const now = new Date().toISOString();
    for (const kind of ['ingest', 'attribution'] as const) {
      const jobId = `${kind}-${crypto.randomUUID()}`;
      await db.prepare(
        `INSERT INTO ${kind}_jobs (job_id, investigation_id, status, created_at${kind === 'ingest' ? ', provider' : ''})
         VALUES (?, ?, 'failed', ?${kind === 'ingest' ? ", 'twitter'" : ''})`
      ).bind(jobId, investigationId, now).run();
      await db.prepare(
        'INSERT INTO workflow_key_handoffs (job_id, workflow_kind, investigation_id, job_salt, created_at) VALUES (?, ?, ?, ?, ?)'
      ).bind(jobId, kind, investigationId, 'c2FsdA==', now).run();
    }
    return async () => ((await db.prepare(
      'SELECT workflow_kind FROM workflow_key_handoffs WHERE investigation_id = ? ORDER BY workflow_kind'
    ).bind(investigationId).all<{ workflow_kind: string }>()).results ?? []).map((r) => r.workflow_kind);
  }

  /** Throws the given error once for the first statement that matches each pattern. */
  function failing(...faults: Array<[RegExp, Error]>): DatabaseClient {
    const real = testDb();
    const left = [...faults];
    return {
      prepare: (sql) => {
        throwOnMatch(sql);
        return real.prepare(sql);
      },
      withTransaction: (run) => real.withTransaction((tx) => run({
        ...tx,
        prepare: (sql) => {
          throwOnMatch(sql);
          return tx.prepare(sql);
        },
      })),
    };
    function throwOnMatch(sql: string): void {
      const i = left.findIndex(([pattern]) => pattern.test(sql));
      if (i >= 0) throw left.splice(i, 1)[0][1];
    }
  }

  const boom = (text: string, code: string) => Object.assign(new Error(text), { code });

  it('the reconcile throws: the salts still go, and its error is thrown', async () => {
    const salts = await endedJobsWithSalt();
    expect(await salts()).toEqual(['attribution', 'ingest']);
    await expect(recoverStalledJobs(failing([/extractor_runs/, boom('reconcile', 'ER_A')]))).rejects.toThrow('reconcile');
    expect(await salts()).toEqual([]);
  });

  it('a job statement throws: the salts still go, and its error is thrown', async () => {
    const salts = await endedJobsWithSalt();
    await expect(recoverStalledJobs(failing([/SELECT job_id FROM ingest_jobs/, boom('update', 'ER_A')]))).rejects.toThrow('update');
    expect(await salts()).toEqual([]);
  });

  it('a job statement and a salt delete throw: the first error wins, the second is logged as codes only', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(recoverStalledJobs(failing(
        [/SELECT job_id FROM ingest_jobs/, boom('update', 'ER_A')],
        [/ORDER BY h\.created_at/, boom('delete secret-value', 'ER_LOCK_DEADLOCK')]
      ))).rejects.toThrow('update');
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).toContain('ER_LOCK_DEADLOCK');
      expect(logged).not.toContain('secret-value');
    } finally {
      error.mockRestore();
    }
  });

  it('one UPDATE by job id throws: the other tables, the reconcile and the salt delete still run', async () => {
    const salts = await endedJobsWithSalt();
    const base = failing([/UPDATE .*ingest_jobs/, boom('one update', 'ER_A')]);
    const seen: string[] = [];
    const db: DatabaseClient = {
      prepare: (sql) => {
        seen.push(sql);
        return base.prepare(sql);
      },
      withTransaction: (run) => base.withTransaction((tx) => run({
        ...tx,
        prepare: (sql) => {
          seen.push(sql);
          const statement = tx.prepare(sql);
          // Add an id to the first read, so that an UPDATE by job id always runs.
          if (!sql.includes("FROM ingest_jobs WHERE status = 'queued'")) return statement;
          const added: typeof statement = {
            ...statement,
            bind: (...values) => {
              statement.bind(...values);
              return added;
            },
            all: async <T>() => {
              const read = await statement.all<T>();
              return { ...read, results: [{ job_id: 'no-such-job' } as T, ...(read.results ?? [])] };
            },
          };
          return added;
        },
      })),
    };

    await expect(recoverStalledJobs(db)).rejects.toThrow('one update');

    for (const later of [
      "FROM ingest_jobs WHERE status = 'running'",
      "FROM attribution_jobs WHERE status = 'queued'",
      "FROM attribution_jobs WHERE status = 'running'",
      'FROM extractor_runs r JOIN ingest_jobs',
      'ORDER BY h.created_at',
    ]) {
      expect(seen.some((sql) => sql.includes(later)), later).toBe(true);
    }
    expect(await salts()).toEqual([]);
  });

  it('one stale job that always fails does not stop the later jobs of its batch (#559)', async () => {
    const db = testDb();
    const investigationId = `recovery-one-${crypto.randomUUID()}`;
    await createInvestigation(db, { id: investigationId });
    // The two oldest queued jobs, so the first UPDATE is the one for `first`.
    const first = await addJob('ingest_jobs', investigationId, 'queued', '2000-01-01T00:00:00.000Z', null);
    const later = await addJob('ingest_jobs', investigationId, 'queued', '2000-01-02T00:00:00.000Z', null);
    const status = async (jobId: string) => (await db.prepare('SELECT status FROM ingest_jobs WHERE job_id = ?')
      .bind(jobId).first<{ status: string }>())?.status;

    await expect(recoverStalledJobs(failing([/UPDATE .*ingest_jobs/, boom('first job', 'ER_A')])))
      .rejects.toThrow('first job');

    expect([await status(first), await status(later)]).toEqual(['queued', 'failed']);
    await recoverStalledJobs(db);
  });

  it('the salt delete of one kind throws: the other kind still loses its salts', async () => {
    const salts = await endedJobsWithSalt();
    await expect(recoverStalledJobs(failing([/ORDER BY h\.created_at/, boom('delete', 'ER_A')]))).rejects.toThrow('delete');
    // The ingest salt can be gone too: a sweep of another test file can delete it at any time.
    expect(await salts()).not.toContain('attribution');
    await recoverStalledJobs(testDb());
    expect(await salts()).toEqual([]);
  });
});

/** A second connection that holds locks on one row until release() is called. */
async function holdRow(table: string, id: string | number, key = 'job_id') {
  const locked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const done = testDb().withTransaction(async (tx) => {
    await tx.prepare(`SELECT ${key} FROM ${table} WHERE ${key} = ? FOR UPDATE`).bind(id).all();
    locked.resolve();
    await held.promise;
  });
  await Promise.race([locked.promise, done]);
  return async () => { held.resolve(); await done; };
}

async function addJob(
  table: 'ingest_jobs' | 'attribution_jobs',
  investigationId: string,
  status: string,
  createdAt: string,
  heartbeat: string | null
): Promise<string> {
  const jobId = `recovery-lock-${crypto.randomUUID()}`;
  const ingest = table === 'ingest_jobs';
  await testDb().prepare(
    `INSERT INTO ${table} (job_id, investigation_id, status, created_at, heartbeat_at${ingest ? ', provider' : ''})
     VALUES (?, ?, ?, ?, ?${ingest ? ", 'twitter'" : ''})`
  ).bind(jobId, investigationId, status, createdAt, heartbeat).run();
  return jobId;
}

async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, ms, false); });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Who holds what, read while a statement is still blocked (#567). Row locks,
 * pending metadata locks and the running statements. It reads lock data and
 * statement text of the test database only.
 */
async function lockReport(): Promise<string> {
  const queries = {
    rowLockWaits: `SELECT r.OBJECT_NAME AS table_name, r.INDEX_NAME AS index_name,
        r.LOCK_MODE AS wants, r.LOCK_DATA AS on_data, k.LOCK_MODE AS holds, k.LOCK_DATA AS holds_data,
        COALESCE(rs.SQL_TEXT, '') AS waiter_sql, COALESCE(ks.SQL_TEXT, '') AS holder_last_sql
      FROM performance_schema.data_lock_waits w
      JOIN performance_schema.data_locks r ON r.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
      JOIN performance_schema.data_locks k ON k.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
      LEFT JOIN performance_schema.events_statements_current rs ON rs.THREAD_ID = w.REQUESTING_THREAD_ID
      LEFT JOIN performance_schema.events_statements_current ks ON ks.THREAD_ID = w.BLOCKING_THREAD_ID`,
    metadataLockWaits: `SELECT OBJECT_TYPE, OBJECT_NAME, LOCK_TYPE, OWNER_THREAD_ID
      FROM performance_schema.metadata_locks
      WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_STATUS = 'PENDING'`,
    running: `SELECT ID, COMMAND, TIME, STATE, LEFT(INFO, 300) AS info
      FROM information_schema.PROCESSLIST WHERE DB = DATABASE() AND ID <> CONNECTION_ID()`,
  };
  const report: Record<string, unknown> = {};
  for (const [name, sql] of Object.entries(queries)) {
    try {
      report[name] = (await testDb().prepare(sql).all()).results;
    } catch (err) {
      report[name] = `not read: ${(err as { code?: string }).code ?? 'unknown error'}`;
    }
  }
  return JSON.stringify(report);
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe('#549: the sweep does not wait for a live job', () => {
  // Each held job is just inside its limit, so it is the first row past the
  // range that the sweep reads in the status index.
  it.each([
    ['ingest_jobs', 'queued'], ['ingest_jobs', 'running'],
    ['attribution_jobs', 'queued'], ['attribution_jobs', 'running'],
  ] as const)('%s: a held live %s job stops neither the sweep nor a new job', async (table, status) => {
    const db = testDb();
    const investigationId = `recovery-held-${crypto.randomUUID()}`;
    await createInvestigation(db, { id: investigationId });
    const live = await addJob(table, investigationId, status,
      minutesAgo(29), status === 'running' ? minutesAgo(14) : null);
    const release = await holdRow(table, live);
    let sweep: Promise<number> | undefined;
    let added: Promise<string> | undefined;
    try {
      sweep = recoverStalledJobs(db);
      const swept = await settlesWithin(sweep, 2_000);
      // A sweep that waits also holds locks that a new job can wait for.
      added = addJob(table, investigationId, 'queued', minutesAgo(0), null);
      const inTime = await settlesWithin(added, 2_000);
      // Name the holder while it still holds, so that a CI failure shows it.
      const report = swept && inTime ? '' : await lockReport();
      expect({ swept, added: inTime }, report).toEqual({ swept: true, added: true });
    } finally {
      await release();
      await Promise.all([sweep, added]);
    }
  }, 30_000);

  it.each([
    ['ingest_jobs', 'running', 'reports progress', 'running'],
    ['ingest_jobs', 'running', 'completes', 'completed'],
    ['attribution_jobs', 'running', 'completes', 'completed'],
    ['ingest_jobs', 'queued', 'is claimed', 'running'],
    ['attribution_jobs', 'running', 'reports progress', 'running'],
    ['attribution_jobs', 'queued', 'is claimed', 'running'],
  ] as const)('%s: a stale %s job that %s after the read is not failed', async (table, status, event, after) => {
    const real = testDb();
    const investigationId = `recovery-race-${crypto.randomUUID()}`;
    await createInvestigation(real, { id: investigationId });
    const jobId = await addJob(table, investigationId, status,
      minutesAgo(120), status === 'running' ? minutesAgo(60) : null);
    let readSawJob = false;
    // Change the job on a second connection, after the sweep read its id and
    // before the sweep updates it.
    const db: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: async (run) => {
        let ours = false;
        const result = await real.withTransaction((tx) => run({
          ...tx,
          prepare: (sql) => {
            ours = sql.includes(`FROM ${table} WHERE status = '${status}'`);
            return tx.prepare(sql);
          },
        }));
        const rows = (result as { results?: Array<{ job_id: string }> }).results ?? [];
        if (ours && rows.some((row) => row.job_id === jobId)) {
          readSawJob = true;
          // A job that completes keeps its old heartbeat. Only the status
          // condition can then protect it.
          const beats = event !== 'completes';
          await testDb().prepare(
            `UPDATE ${table} SET status = ?${beats ? ', heartbeat_at = ?' : ''} WHERE job_id = ?`
          ).bind(after, ...(beats ? [new Date().toISOString()] : []), jobId).run();
        }
        return result;
      },
    };

    await recoverStalledJobs(db);

    expect(readSawJob, `the sweep read the job before it ${event}`).toBe(true);
    expect(await real.prepare(`SELECT status, error_message FROM ${table} WHERE job_id = ?`).bind(jobId).first())
      .toEqual({ status: after, error_message: null });
  });
});

describe('#559: a full batch is logged as a count, with no ids', () => {
  it.each(['ingest', 'attribution'] as const)('%s jobs and key salts', async (kind) => {
    const db = testDb();
    const table = `${kind}_jobs` as const;
    const investigationId = `recovery-full-${crypto.randomUUID()}`;
    await createInvestigation(db, { id: investigationId });
    await recoverStalledJobs(db);
    for (let i = 0; i < HANDOFF_SWEEP_BATCH_SIZE; i++) {
      const jobId = await addJob(table, investigationId, 'queued', minutesAgo(31), null);
      await db.prepare(
        'INSERT INTO workflow_key_handoffs (job_id, workflow_kind, investigation_id, job_salt, created_at) VALUES (?, ?, ?, ?, ?)'
      ).bind(jobId, kind, investigationId, 'c2FsdA==', new Date().toISOString()).run();
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await recoverStalledJobs(db);
      expect(warn.mock.calls).toEqual([
        ['Stalled job recovery: full batch', JSON.stringify({ table, status: 'queued', count: 100 })],
        ['Workflow key salt sweep: full batch', JSON.stringify({ kind, count: 100 })],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('recovery-lock-');
      // A batch that is not full is not logged.
      warn.mockClear();
      await addJob(table, investigationId, 'queued', minutesAgo(31), null);
      await recoverStalledJobs(db);
      await deleteEndedWorkflowKeyHandoffs(db);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('#555: the extractor run reconcile does not wait for a live run', () => {
  it('30 runs of a failed job and 3 live runs, one of them locked', async () => {
    const db = testDb();
    const investigationId = `recovery-runs-${crypto.randomUUID()}`;
    await createInvestigation(db, { id: investigationId });
    // With few other rows, the optimizer scanned the whole primary key for the id list.
    await db.prepare('DELETE FROM extractor_runs').run();
    const dead = await addJob('ingest_jobs', investigationId, 'failed', minutesAgo(0), null);
    const live = await addJob('ingest_jobs', investigationId, 'queued', minutesAgo(0), null);
    const addRun = async (jobId: string) => Number((await db.prepare(
      `INSERT INTO extractor_runs (investigation_id, ingest_job_id, extractor_name, extractor_version, status, started_at, manifest_hash_at_run)
       VALUES (?, ?, 'e', '1', 'running', ?, 'h')`
    ).bind(investigationId, jobId, minutesAgo(0)).run()).meta.last_row_id);
    for (let i = 0; i < 30; i++) await addRun(dead);
    const liveRuns = [await addRun(live), await addRun(live), await addRun(live)];
    await db.prepare('ANALYZE TABLE extractor_runs').all();

    const release = await holdRow('extractor_runs', liveRuns[2], 'id');
    let sweep: Promise<unknown> | undefined;
    try {
      sweep = recoverStalledJobs(db);
      expect(await settlesWithin(sweep, 2_000)).toBe(true);
    } finally {
      await release();
      await sweep;
    }
    const { results } = await db.prepare(
      'SELECT status, COUNT(*) AS n FROM extractor_runs WHERE investigation_id = ? GROUP BY status ORDER BY status'
    ).bind(investigationId).all<{ status: string; n: number }>();
    expect((results ?? []).map((r) => [r.status, Number(r.n)])).toEqual([['failed', 30], ['running', 3]]);
  }, 30_000);
});
