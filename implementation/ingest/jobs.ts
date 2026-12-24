import type { DatabaseClient } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import { lockActiveInvestigation, type LockedInvestigation } from '../investigations/write-guard';
import { deleteWorkflowKeyHandoff } from '../crypto/workflow-handoff';
import { sanitizeJobErrorMessage } from '../workers/job-error';
import { JOB_UTC_TIMESTAMP_SQL, type JobOwner } from '../workers/job-recovery';

/** Serialize an ingest write with purge, seal, and the job's terminal transition (§3.1). */
export async function lockIngestWrite(
  tx: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string
): Promise<LockedInvestigation> {
  const locked = await lockActiveInvestigation(tx, investigationId, expectedAccessTokenHash);
  if (runningIngestJobId !== undefined) {
    await lockRunningIngestJob(tx, investigationId, runningIngestJobId);
  }
  return locked;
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

/**
 * Record the manifest hashes of an ingest job. The statement gates on the origin
 * status of the investigation (§3.1), so a seal that committed during ingest
 * cannot be followed by a change to the job row (#376).
 */
export async function recordIngestManifestHashes(
  db: DatabaseClient,
  jobId: string,
  investigationId: string,
  manifestHashes: string[]
): Promise<void> {
  const result = await db
    .prepare(
      `UPDATE ingest_jobs SET manifest_hashes = ?
       WHERE job_id = ? AND investigation_id = ?
         AND EXISTS (SELECT 1 FROM investigations WHERE id = ? AND status = 'active')`
    )
    .bind(JSON.stringify(manifestHashes), jobId, investigationId, investigationId)
    .run();
  if (result.meta.changes !== 1) {
    throw new InvestigationAccessError('read_only', 'Investigation is not active or the ingest job is gone.');
  }
}

/**
 * The same record from a Workflow step (#528). One transaction: the seal check,
 * the running job, then an UPDATE that also names the executor, so an instance
 * cannot write the row of an inline job.
 */
export async function recordWorkflowManifestHashes(
  db: DatabaseClient,
  jobId: string,
  owner: JobOwner,
  manifestHashes: string[]
): Promise<void> {
  await db.withTransaction(async (tx) => {
    await lockIngestWrite(tx, owner.investigationId, undefined, jobId);
    const result = await tx.prepare(
      `UPDATE ingest_jobs SET manifest_hashes = ?
       WHERE job_id = ? AND investigation_id = ? AND status = 'running' AND container_name = ?`
    ).bind(JSON.stringify(manifestHashes), jobId, owner.investigationId, owner.containerName).run();
    if (result.meta.changes !== 1) {
      throw new InvestigationAccessError('not_found', 'Running ingest job not found.');
    }
  });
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
  db: Pick<DatabaseClient, 'prepare'>,
  jobId: string,
  manifestHashes: string[],
  requireRunningJob = true,
  /** Set by the Workflow: the job must also belong to this investigation and executor. */
  owner?: JobOwner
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
       WHERE job_id = ? AND status = 'running'${
         owner ? ' AND investigation_id = ? AND container_name <=> ?' : ''}`
    )
    .bind(now, manifestHashesJson, jobId, ...(owner ? [owner.investigationId, owner.containerName] : []))
    .run();
  if (requireRunningJob && result.meta.changes !== 1) {
    throw new Error('Ingest job lost its running claim.');
  }
  if (result.meta.changes === 1) await deleteWorkflowKeyHandoff(db, jobId, owner?.investigationId);
}

export async function failIngestJob(
  db: Pick<DatabaseClient, 'prepare'>,
  jobId: string,
  errorMessage: string,
  expectedStatus: 'queued' | 'running' = 'running',
  /** When set, the job must also belong to this investigation. */
  investigationId?: string,
  /** Set by the Workflow: the executor that must own the row, or null for an unclaimed job. */
  containerName?: string | null
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = 'failed', completed_at = ?, error_message = ?
       WHERE job_id = ? AND status = ? AND (? IS NULL OR investigation_id = ?)${
         containerName === undefined ? '' : ' AND container_name <=> ?'}`
    )
    .bind(
      now, sanitizeJobErrorMessage(errorMessage), jobId, expectedStatus,
      investigationId ?? null, investigationId ?? null,
      ...(containerName === undefined ? [] : [containerName])
    )
    .run();
  if (result.meta.changes === 1) await deleteWorkflowKeyHandoff(db, jobId, investigationId);
  return result.meta.changes === 1;
}
