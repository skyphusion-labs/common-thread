import type { DatabaseClient } from '../db';
import { sanitizeJobErrorMessage } from '../workers/job-error';

export async function claimIngestJob(
  db: DatabaseClient,
  jobId: string,
  containerName?: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = 'running', started_at = ?, heartbeat_at = ?, container_name = COALESCE(?, container_name)
       WHERE job_id = ? AND status = 'queued'`
    )
    .bind(now, now, containerName ?? null, jobId)
    .run();
  return result.meta.changes === 1;
}

export async function completeIngestJob(
  db: DatabaseClient,
  jobId: string,
  manifestHashes: string[]
): Promise<void> {
  const now = new Date().toISOString();
  if (manifestHashes.length === 0) {
    await db
      .prepare(
        `UPDATE ingest_jobs
         SET status = 'completed',
             completed_at = ?,
             error_message = NULL
         WHERE job_id = ? AND status = 'running'`
      )
      .bind(now, jobId)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = 'completed',
           completed_at = ?,
           manifest_hashes = ?,
           error_message = NULL
       WHERE job_id = ? AND status = 'running'`
    )
    .bind(now, JSON.stringify(manifestHashes), jobId)
    .run();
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
