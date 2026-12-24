/**
 * attribution_jobs status-transition helpers.
 *
 * Mirrors implementation/ingest/jobs.ts. The executor claims a queued job,
 * then marks it completed or failed. Partial work is preserved regardless: the
 * reasoner writes one attribution_runs row per pair as it goes (per-pair
 * isolation, #96/#88), so a mid-run failure still leaves the finished pairs
 * behind. The job row records only the terminal outcome.
 */

import type { DatabaseClient } from '../db';
import { deleteWorkflowKeyHandoff } from '../crypto/workflow-handoff';
import { sanitizeJobErrorMessage } from '../workers/job-error';
import { JOB_UTC_TIMESTAMP_SQL } from '../workers/job-recovery';

/** Claim only a queued job that belongs to the handoff investigation. */
export async function claimAttributionJob(
  db: DatabaseClient,
  jobId: string,
  investigationId: string,
  containerName: string
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE attribution_jobs
       SET status = 'running', started_at = ${JOB_UTC_TIMESTAMP_SQL}, heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}, container_name = ?
       WHERE job_id = ? AND investigation_id = ? AND status = 'queued'`
    )
    .bind(containerName, jobId, investigationId)
    .run();
  return result.meta.changes === 1;
}

/**
 * Complete a running job owned by this container. A Workflow passes its
 * investigation too, and a transaction handle, so the status change and the
 * salt delete commit together (#528).
 */
export async function completeAttributionJob(
  db: Pick<DatabaseClient, 'prepare'>,
  jobId: string,
  pairCount: number,
  containerName: string,
  investigationId?: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE attribution_jobs
       SET status = 'completed',
           completed_at = ?,
           pair_count = ?,
           error_message = NULL
       WHERE job_id = ? AND status = 'running' AND container_name = ?${
         investigationId === undefined ? '' : ' AND investigation_id = ?'}`
    )
    .bind(now, pairCount, jobId, containerName, ...(investigationId === undefined ? [] : [investigationId]))
    .run();
  if (result.meta.changes === 1) await deleteWorkflowKeyHandoff(db, jobId, investigationId);
  return result.meta.changes === 1;
}

/**
 * Fail an owned running job. Use null for an unclaimed dispatch failure. Never
 * takes the investigation lock: a job of a sealed investigation must still end.
 */
export async function failAttributionJob(
  db: Pick<DatabaseClient, 'prepare'>,
  jobId: string,
  errorMessage: string,
  containerName: string | null,
  investigationId?: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE attribution_jobs
       SET status = 'failed', completed_at = ?, error_message = ?
       WHERE job_id = ? AND status = ? AND container_name <=> ?${
         investigationId === undefined ? '' : ' AND investigation_id = ?'}`
    )
    .bind(
      now,
      sanitizeJobErrorMessage(errorMessage),
      jobId,
      containerName === null ? 'queued' : 'running',
      containerName,
      ...(investigationId === undefined ? [] : [investigationId])
    )
    .run();
  if (result.meta.changes === 1) await deleteWorkflowKeyHandoff(db, jobId, investigationId);
  return result.meta.changes === 1;
}
