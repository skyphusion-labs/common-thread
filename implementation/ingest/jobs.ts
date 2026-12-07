import type { DatabaseClient } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import { lockActiveInvestigation } from '../investigations/write-guard';
import { sanitizeJobErrorMessage } from '../workers/job-error';
import { JOB_UTC_TIMESTAMP_SQL } from '../workers/job-recovery';

/** Serialize an ingest write with purge, seal, and the job's terminal transition (§3.1). */
export async function lockIngestWrite(
  tx: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string
): Promise<void> {
  await lockActiveInvestigation(tx, investigationId, expectedAccessTokenHash);
  if (runningIngestJobId !== undefined) {
    await lockRunningIngestJob(tx, investigationId, runningIngestJobId);
  }
}

/** Check the original job under the investigation lock (paper §3.1). */
async function lockRunningIngestJob(
  tx: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  jobId: string
): Promise<void> {
  const job = await tx.prepare(
    "SELECT job_id FROM ingest_jobs WHERE job_id = ? AND investigation_id = ? AND status = 'running' FOR UPDATE"
  ).bind(jobId, investigationId).first();
  if (!job) throw new InvestigationAccessError('not_found', 'Running ingest job not found.');
}

export async function claimIngestJob(
  db: DatabaseClient,
  jobId: string,
  containerName?: string
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = 'running', started_at = ${JOB_UTC_TIMESTAMP_SQL}, heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}, container_name = COALESCE(?, container_name)
       WHERE job_id = ? AND status = 'queued'`
    )
    .bind(containerName ?? null, jobId)
    .run();
  return result.meta.changes === 1;
}

export async function completeIngestJob(
  db: DatabaseClient,
  jobId: string,
  manifestHashes: string[],
  requireRunningJob = true
): Promise<void> {
  const now = new Date().toISOString();
  const manifestHashesJson = manifestHashes.length ? JSON.stringify(manifestHashes) : null;
  const result = await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = 'completed',
           completed_at = ?,
           manifest_hashes = COALESCE(?, manifest_hashes),
           error_message = NULL
       WHERE job_id = ? AND status = 'running'`
    )
    .bind(now, manifestHashesJson, jobId)
    .run();
  if (requireRunningJob && result.meta.changes !== 1) {
    throw new Error('Ingest job lost its running claim.');
  }
}

export async function failIngestJob(
  db: DatabaseClient,
  jobId: string,
  errorMessage: string,
  expectedStatus: 'queued' | 'running' = 'running'
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = 'failed', completed_at = ?, error_message = ?
       WHERE job_id = ? AND status = ?`
    )
    .bind(now, sanitizeJobErrorMessage(errorMessage), jobId, expectedStatus)
    .run();
}
