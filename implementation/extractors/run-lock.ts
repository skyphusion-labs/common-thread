/**
 * The row lock on an extractor run, and the refusal that goes with it (#543).
 *
 * Lock order for every caller: investigation, ingest job, extractor run. Take
 * the first two before you call lockRunningExtractorRun.
 */

import type { TransactionHandle } from '../db';

/** The run is not `running`: it ended, or a later attempt of its step replaced it. */
export class ExtractorRunRefusedError extends Error {
  readonly code = 'extractor_run_not_running';
  constructor() {
    super('Extractor run is not running (extractor_run_not_running).');
    this.name = 'ExtractorRunRefusedError';
  }
}

export interface LockedExtractorRun {
  id: number;
  ingest_job_id: string | null;
  step_key: string | null;
  attempt: number;
}

/**
 * Lock the run row and refuse unless it is `running`, belongs to the
 * investigation and is linked to the ingest job that the caller locked.
 */
export async function lockRunningExtractorRun(
  transaction: TransactionHandle,
  investigationId: string,
  ingestJobId: string | undefined,
  extractorRunId: number
): Promise<LockedExtractorRun> {
  const run = await transaction.prepare(
    `SELECT id, ingest_job_id, step_key, attempt, status FROM extractor_runs
      WHERE id = ? AND investigation_id = ? AND ingest_job_id <=> ? FOR UPDATE`
  ).bind(extractorRunId, investigationId, ingestJobId ?? null)
    .first<LockedExtractorRun & { status: string }>();
  if (run?.status !== 'running') throw new ExtractorRunRefusedError();
  return run;
}
