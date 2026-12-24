/**
 * Enqueue an async attribution job and start its Workflow instance (#379, PR B1).
 *
 * Order, which TM-CT1211-ERNST MUST 9 and 10 fix:
 *   1. The caller has already authenticated the token and checked the seal.
 *   2. Insert a queued attribution_jobs row. The insert gates on an active
 *      investigation at the origin (§3.1), so a seal that committed first
 *      refuses the job.
 *   3. Encrypted investigation: seal the key for this job (migration 0022). The
 *      insert gates on the active investigation and the queued job again. No
 *      usable key means no job: the row is failed and nothing is created.
 *   4. Only then create the Workflow instance, with id = jobId (server random).
 *
 * No AI credential is written to the row or passed to the instance. The
 * Workflow params hold the job id, the investigation id and the sealed blob.
 * Do not call this inside a transaction that later takes FOR UPDATE on the
 * investigation row: the handoff insert holds a shared lock on it.
 */

import { createWorkflowKeyHandoff } from '../crypto/workflow-handoff';
import { resolveDatabase } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import type { AttributionDispatchEnv } from './dispatch';
import type { AttributionJobOptions } from './handoff';
import { failAttributionJob } from './jobs';
import type { AttributionWorkflowParams } from './workflow-steps';

export interface AttributionEnqueueEnv extends AttributionDispatchEnv {
  DB: Hyperdrive;
  /** Wraps the investigation key for the instance params. Required when encrypted. */
  WORKFLOW_HANDOFF_SECRET?: string;
}

export interface EnqueuedAttributionJob {
  jobId: string;
  status: 'queued';
}

/** An encrypted investigation cannot start a job without a key to hand over. */
export class AttributionKeyRequiredError extends Error {
  constructor() {
    super('Encrypted investigation requires the access token and WORKFLOW_HANDOFF_SECRET for async attribution.');
    this.name = 'AttributionKeyRequiredError';
  }
}

export async function enqueueAttributionJob(
  env: AttributionEnqueueEnv,
  investigationId: string,
  options: AttributionJobOptions,
  /** Set for an encrypted investigation: the verified access token. Never stored. */
  encryptedWith?: { accessToken: string }
): Promise<EnqueuedAttributionJob> {
  const workflow = env.ATTRIBUTION_WORKFLOW;
  if (!workflow) throw new Error('ATTRIBUTION_WORKFLOW binding is not configured');
  if (encryptedWith && (!encryptedWith.accessToken || !env.WORKFLOW_HANDOFF_SECRET)) {
    throw new AttributionKeyRequiredError();
  }

  const jobId = `attrjob_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  const db = resolveDatabase(env.DB);
  const inserted = await db.prepare(
    `INSERT INTO attribution_jobs
     (job_id, investigation_id, status, options_json, created_at)
     SELECT ?, id, 'queued', ?, ? FROM investigations
     WHERE id = ? AND status = 'active'`
  ).bind(jobId, JSON.stringify(options ?? {}), now, investigationId).run();
  if (inserted.meta.changes !== 1) {
    throw new InvestigationAccessError(
      'read_only',
      'Investigation is not active and cannot be modified. Unseal is not supported; create a new investigation to continue work.'
    );
  }

  const params: AttributionWorkflowParams = { jobId, investigationId };
  try {
    if (encryptedWith) {
      params.sealedKey = await createWorkflowKeyHandoff(
        db,
        env.WORKFLOW_HANDOFF_SECRET!,
        encryptedWith.accessToken,
        { investigationId, jobId, kind: 'attribution' }
      );
    }
    await workflow.create({ id: jobId, params });
  } catch (err) {
    // failAttributionJob also deletes the salt row, so a blob that was never used is dead.
    await failAttributionJob(db, jobId, 'Attribution workflow could not start', null, investigationId);
    throw err;
  }

  return { jobId, status: 'queued' };
}
