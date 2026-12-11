/**
 * Enqueue + dispatch an async attribution job.
 *
 * Mirrors the INSERT-then-dispatch shape of ingest (implementation/ingest/
 * apify-ingest.ts). Inserts a queued attribution_jobs row, then hands it to the
 * executor over VPC. If dispatch fails while the job is queued, record the
 * failure. Once the executor claims the job it owns the terminal write.
 *
 * No AI credential is ever written to the row: options carries only non-secret
 * run parameters, and the executor uses its own server-side AI credentials.
 * Investigation encryption key material (#246) is sent only in the VPC handoff
 * body -- never in options_json / attribution_jobs.
 */

import { resolveDatabase } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import { dispatchAttributionJob, type AttributionDispatchEnv } from './dispatch';
import type { AttributionJobOptions } from './handoff';
import { failAttributionJob } from './jobs';

export interface AttributionEnqueueEnv extends AttributionDispatchEnv {
  DB: Hyperdrive;
}

export interface EnqueuedAttributionJob {
  jobId: string;
  status: 'queued';
}

export async function enqueueAttributionJob(
  env: AttributionEnqueueEnv,
  investigationId: string,
  options: AttributionJobOptions,
  /**
   * Transient encryption key material for encrypted investigations (#246).
   * Passed only to the VPC handoff; never written to the jobs table.
   */
  encryptionKeyMaterial?: string
): Promise<EnqueuedAttributionJob> {
  const jobId = `attrjob_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  const db = resolveDatabase(env.DB);
  // The insert gates on the origin status in the same statement (§3.1), so a
  // seal that commits after the route's check still refuses the job (#376).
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

  let dispatchResponse: Response;
  try {
    dispatchResponse = await dispatchAttributionJob(env, {
      jobId,
      investigationId,
      options: options ?? {},
      encryptionKeyMaterial,
    });
  } catch (err) {
    await failAttributionJob(db, jobId, 'Attribution worker dispatch error', null);
    throw err;
  }

  if (!dispatchResponse.ok) {
    const reason = `Attribution worker dispatch failed: ${dispatchResponse.status}`;
    await failAttributionJob(db, jobId, reason, null);
    throw new Error(reason);
  }

  return { jobId, status: 'queued' };
}
