/**
 * Start an ingest Workflow instance for a queued job (#379, PR B2).
 *
 * Order, which TM-CT1211-ERNST MUST 9 and 10 fix:
 *   1. The caller has already authenticated the token, checked the seal, stored
 *      the raw export and inserted the queued ingest_jobs row. That insert gates
 *      on the original investigation (§3.1), so a seal that committed first
 *      refuses the job.
 *   2. Encrypted investigation: seal the key for this job (migration 0022). The
 *      insert gates on the active investigation and the queued job again. No
 *      usable key means no job: the row is failed and nothing is created.
 *   3. Only then create the Workflow instance, with id = jobId (server random).
 *
 * The params hold the job id, the investigation id and the sealed blob. The
 * provider, the raw export hash and the item count stay in ingest_jobs. Do not
 * call this inside a transaction that later takes FOR UPDATE on the
 * investigation row: the handoff insert holds a shared lock on it.
 */

import { createWorkflowKeyHandoff } from '../crypto/workflow-handoff';
import type { DatabaseClient } from '../db';
import { GENERIC_JOB_ERROR } from '../workers/job-error';
import { failIngestJob } from './jobs';
import type { IngestWorkflowParams } from './workflow-steps';

export interface IngestDispatchEnv {
  /**
   * Workflow binding (`[[workflows]]` in wrangler.toml.example). Ingest runs as
   * an instance of IngestWorkflow. Absent in local dev and in tests: ingest then
   * runs inline in the request.
   */
  INGEST_WORKFLOW?: Workflow<IngestWorkflowParams>;
  /** Wraps the investigation key for the instance params. Required when encrypted. */
  WORKFLOW_HANDOFF_SECRET?: string;
}

/** True when the Workflow binding is present. */
export function ingestWorkflowEnabled(env: IngestDispatchEnv): boolean {
  return Boolean(env.INGEST_WORKFLOW);
}

export async function startIngestWorkflow(
  env: IngestDispatchEnv,
  db: DatabaseClient,
  job: {
    jobId: string;
    investigationId: string;
    /** Set for an encrypted investigation: the verified access token. Never stored. */
    encryptedWith?: { accessToken: string };
  }
): Promise<void> {
  const workflow = env.INGEST_WORKFLOW;
  if (!workflow) throw new Error('INGEST_WORKFLOW binding is not configured');
  const params: IngestWorkflowParams = { jobId: job.jobId, investigationId: job.investigationId };
  try {
    if (job.encryptedWith) {
      if (!env.WORKFLOW_HANDOFF_SECRET) throw new Error('WORKFLOW_HANDOFF_SECRET is not configured');
      params.sealedKey = await createWorkflowKeyHandoff(
        db, env.WORKFLOW_HANDOFF_SECRET, job.encryptedWith.accessToken,
        { investigationId: job.investigationId, jobId: job.jobId, kind: 'ingest' }
      );
    }
    await workflow.create({ id: job.jobId, params });
  } catch (err) {
    // failIngestJob also deletes the salt row, so a blob that was never used is dead.
    await failIngestJob(db, job.jobId, GENERIC_JOB_ERROR, 'queued', job.investigationId, null).catch(() => undefined);
    throw err;
  }
}
