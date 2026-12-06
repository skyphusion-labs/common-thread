import type { DatabaseClient } from '../db';
import { errorCodes } from '../error-codes';

type JobTable = 'ingest_jobs' | 'attribution_jobs';

const JOB_TABLES: readonly JobTable[] = ['ingest_jobs', 'attribution_jobs'];
const HEARTBEAT_INTERVAL_MS = 60_000;
const QUEUED_TIMEOUT_MS = 30 * 60_000;
const RECOVERY_BATCH_SIZE = 100;

function isoUtcSql(timestamp: string): string {
  return `CONCAT(LEFT(DATE_FORMAT(${timestamp}, '%Y-%m-%dT%H:%i:%s.%f'), 23), 'Z')`;
}

// Match the stored ISO timestamp format so existing heartbeats sort correctly.
export const JOB_UTC_TIMESTAMP_SQL = isoUtcSql('UTC_TIMESTAMP(3)');
const RUNNING_CUTOFF_SQL = isoUtcSql('UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE');

/** Update a live claim. Terminal rows cannot be brought back by a late heartbeat. */
export async function recordJobHeartbeat(
  db: DatabaseClient,
  table: JobTable,
  jobId: string
): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE ${table} SET heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL} WHERE job_id = ? AND status = 'running'`
  ).bind(jobId).run();
  return result.meta.changes === 1;
}

/** Keep a claim alive while its caller is running. At most one heartbeat is in flight. */
export async function withJobHeartbeat<T>(
  db: DatabaseClient,
  table: JobTable,
  jobId: string,
  run: () => Promise<T>
): Promise<T> {
  let done = false;
  let timer: ReturnType<typeof setTimeout>;
  const tick = async () => {
    try {
      if (!await recordJobHeartbeat(db, table, jobId)) return;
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

/** Fail stale jobs without redispatching or touching evidence from a partial run. */
export async function recoverStalledJobs(db: DatabaseClient, now = new Date()): Promise<number> {
  const completedAt = now.toISOString();
  const queuedBefore = new Date(now.getTime() - QUEUED_TIMEOUT_MS).toISOString();
  let recovered = 0;
  for (const table of JOB_TABLES) {
    const queued = await db.prepare(
      `UPDATE ${table} SET status = 'failed', completed_at = ?, error_message = ?
       WHERE status = 'queued' AND created_at < ?
       ORDER BY created_at LIMIT ${RECOVERY_BATCH_SIZE}`
    ).bind(completedAt, 'Job did not start before its dispatch deadline.', queuedBefore).run();

    // A null heartbeat denotes a legacy executor. It never opted in to expiry.
    const running = await db.prepare(
      `UPDATE ${table} SET status = 'failed', completed_at = ${JOB_UTC_TIMESTAMP_SQL}, error_message = ?
       WHERE status = 'running' AND heartbeat_at < ${RUNNING_CUTOFF_SQL}
       ORDER BY heartbeat_at LIMIT ${RECOVERY_BATCH_SIZE}`
    ).bind('Job stopped reporting progress. Retry the request.').run();
    recovered += queued.meta.changes + running.meta.changes;
  }
  return recovered;
}
