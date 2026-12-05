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
  await db.prepare(
    `INSERT INTO attribution_jobs
     (job_id, investigation_id, status, options_json, created_at)
     VALUES (?, ?, 'queued', ?, ?)`
  ).bind(jobId, investigationId, JSON.stringify(options ?? {}), now).run();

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
