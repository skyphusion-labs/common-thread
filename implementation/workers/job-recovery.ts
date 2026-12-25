import { deleteEndedWorkflowKeyHandoffs } from '../crypto/workflow-handoff';
import { type DatabaseClient, withDatabaseConnection } from '../db';
import { errorCodes, runAllThenThrowFirst } from '../error-codes';

type JobTable = 'ingest_jobs' | 'attribution_jobs';

/**
 * Who a Workflow says it is when it writes a job row (#528): its investigation
 * and the executor name in `container_name` (null for a job not yet claimed).
 * Inline callers leave it out.
 */
export interface JobOwner {
  investigationId: string;
  containerName: string | null;
}

const JOB_TABLES: readonly JobTable[] = ['ingest_jobs', 'attribution_jobs'];
const HEARTBEAT_INTERVAL_MS = 60_000;
const QUEUED_TIMEOUT_MS = 30 * 60_000;
const RECOVERY_BATCH_SIZE = 100;

function isoUtcSql(timestamp: string): string {
  return `CONCAT(LEFT(DATE_FORMAT(${timestamp}, '%Y-%m-%dT%H:%i:%s.%f'), 23), 'Z')`;
}

// Match the stored ISO timestamp format so existing heartbeats sort correctly.
export const JOB_UTC_TIMESTAMP_SQL = isoUtcSql('UTC_TIMESTAMP(3)');
export const RUNNING_CUTOFF_SQL = isoUtcSql('UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE');

/** Update a live claim. Terminal rows cannot be brought back by a late heartbeat. */
export async function recordJobHeartbeat(
  db: DatabaseClient,
  table: JobTable,
  jobId: string,
  owner?: JobOwner
): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE ${table} SET heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL} WHERE job_id = ? AND status = 'running'${
      owner ? ' AND investigation_id = ? AND container_name <=> ?' : ''}`
  ).bind(jobId, ...(owner ? [owner.investigationId, owner.containerName] : [])).run();
  return result.meta.changes === 1;
}

/** Keep a claim alive while its caller is running. At most one heartbeat is in flight. */
export async function withJobHeartbeat<T>(
  db: DatabaseClient,
  table: JobTable,
  jobId: string,
  run: () => Promise<T>,
  owner?: JobOwner
): Promise<T> {
  let done = false;
  let timer: ReturnType<typeof setTimeout>;
  const tick = async () => {
    try {
      if (!await recordJobHeartbeat(db, table, jobId, owner)) return;
    } catch (err) {
      console.error('Could not update job heartbeat:', JSON.stringify(errorCodes(err)));
    }
    if (!done) timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);
  };
  timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);
  try {
    return await run();
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

/** When a job of one state is stale, and what recovery writes on it. */
interface StaleRule {
  status: 'queued' | 'running';
  where: string;
  values: unknown[];
  orderBy: 'created_at' | 'heartbeat_at';
  completedAt: string;
  completedAtValues: unknown[];
  message: string;
}

/**
 * Fail at most RECOVERY_BATCH_SIZE stale jobs of one table. Later passes take
 * the rest. A full batch is logged as a count. A failed UPDATE does not skip the
 * later ids: each one is tried, then the first error is thrown (#559).
 *
 * An UPDATE that finds its rows through a status index also locks the first row
 * past its range. That row can be a live job. The UPDATE then waits for it and
 * meanwhile stops inserts of new jobs (#549). So read the ids with no lock, in
 * a transaction so Hyperdrive cannot serve them from its cache. Then update
 * each id by its primary key. The UPDATE checks the rule again, because a job
 * can report progress or end after the read. Returns the number of rows changed.
 */
async function failStaleJobs(db: DatabaseClient, table: JobTable, rule: StaleRule): Promise<number> {
  return withDatabaseConnection(db, async (scoped) => {
    const { results } = await scoped.withTransaction((tx) => tx.prepare(
      `SELECT job_id FROM ${table} WHERE ${rule.where}
       ORDER BY ${rule.orderBy} LIMIT ${RECOVERY_BATCH_SIZE}`
    ).bind(...rule.values).all<{ job_id: string }>());
    const ids = results ?? [];
    if (ids.length === RECOVERY_BATCH_SIZE) {
      console.warn('Stalled job recovery: full batch', JSON.stringify({ table, status: rule.status, count: ids.length }));
    }
    let changed = 0;
    await runAllThenThrowFirst('Another stale job update failed:', ids.map(({ job_id }) => async () => {
      // The hint keeps the optimizer off the status indexes.
      const result = await scoped.prepare(
        `UPDATE /*+ INDEX(${table} PRIMARY) */ ${table}
         SET status = 'failed', completed_at = ${rule.completedAt}, error_message = ?
         WHERE job_id = ? AND ${rule.where}`
      ).bind(...rule.completedAtValues, rule.message, job_id, ...rule.values).run();
      changed += result.meta.changes;
    }));
    return changed;
  });
}

/**
 * Fail stale jobs without redispatching or touching evidence from a partial run.
 *
 * Every task runs even when an earlier one throws, so a failed job UPDATE or
 * reconcile cannot keep the key salts of ended jobs alive (#528). One task
 * fails the stale jobs of one table in one state. The salt
 * delete stays last, after the stale jobs were failed. No transaction holds two
 * of the writes, and the salt delete locks no job row (#555).
 */
export async function recoverStalledJobs(db: DatabaseClient, now = new Date()): Promise<number> {
  const completedAt = now.toISOString();
  const queuedBefore = new Date(now.getTime() - QUEUED_TIMEOUT_MS).toISOString();
  let recovered = 0;
  const tasks: Array<() => Promise<void>> = [];
  for (const table of JOB_TABLES) {
    tasks.push(async () => {
      recovered += await failStaleJobs(db, table, {
        status: 'queued',
        where: "status = 'queued' AND created_at < ?",
        values: [queuedBefore],
        orderBy: 'created_at',
        completedAt: '?',
        completedAtValues: [completedAt],
        message: 'Job did not start before its dispatch deadline.',
      });
    });

    // A null heartbeat denotes a legacy executor. It never opted in to expiry.
    tasks.push(async () => {
      recovered += await failStaleJobs(db, table, {
        status: 'running',
        where: `status = 'running' AND heartbeat_at < ${RUNNING_CUTOFF_SQL}`,
        values: [],
        orderBy: 'heartbeat_at',
        completedAt: JOB_UTC_TIMESTAMP_SQL,
        completedAtValues: [],
        message: 'Job stopped reporting progress. Retry the request.',
      });
    });
  }
  tasks.push(() => reconcileExtractorRuns(db));
  // A job that ended on any path loses its Workflow key salt (#379).
  tasks.push(async () => { await deleteEndedWorkflowKeyHandoffs(db); });
  await runAllThenThrowFirst('Another stalled job recovery statement failed:', tasks);
  return recovered;
}

/** Close only unfinished runs whose owning ingest job failed. Keep partial features. */
async function reconcileExtractorRuns(db: DatabaseClient): Promise<void> {
  const { results } = await db.prepare(
    `SELECT r.id FROM extractor_runs r JOIN ingest_jobs j
       ON j.job_id = r.ingest_job_id AND j.investigation_id = r.investigation_id
     WHERE r.status = 'running' AND j.status = 'failed'
     ORDER BY r.id LIMIT ${RECOVERY_BATCH_SIZE}`
  ).all<{ id: number }>();
  const ids = (results ?? []).map(row => row.id);
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  // Without the hint the optimizer can scan the whole primary key for the id
  // list. That locks live runs and stops new ones (#555).
  await db.prepare(
    `UPDATE /*+ INDEX(extractor_runs PRIMARY) */ extractor_runs SET status = 'failed', completed_at = ${JOB_UTC_TIMESTAMP_SQL},
       error_message = 'Ingest job stopped before this extractor completed.'
     WHERE status = 'running' AND id IN (${placeholders})`
  ).bind(...ids).run();
}
