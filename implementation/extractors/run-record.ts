import type { DatabaseClient } from '../db';
import { lockActiveInvestigation } from '../investigations/write-guard';
import { errorCodes } from '../error-codes';
import { FeatureBatchWriteError } from './feature-batch';

interface ExtractorRunStart {
  investigationId: string;
  ingestJobId?: string;
  extractorName: string;
  extractorVersion: string;
  manifestHash: string;
  startedAt: string;
  configuration?: unknown;
}

/** Record run provenance and link it to the live ingest claim when available (§3.4). */
export async function beginExtractorRun(db: DatabaseClient, run: ExtractorRunStart): Promise<number> {
  const ingestJobId = run.ingestJobId;
  const insert = async (connection: Pick<DatabaseClient, 'prepare'>) => {
    const result = await connection.prepare(
      `INSERT INTO extractor_runs (
         investigation_id, ingest_job_id, extractor_name, extractor_version,
         manifest_hash_at_run, started_at, status, configuration_json
       ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`
    ).bind(
      run.investigationId, ingestJobId ?? null, run.extractorName, run.extractorVersion,
      run.manifestHash, run.startedAt, run.configuration ? JSON.stringify(run.configuration) : null
    ).run();
    return result.meta.last_row_id;
  };

  return db.withTransaction(async (transaction) => {
    // Take the investigation lock first, in the same order as purge (§3.1.1).
    // Every run record takes it, with or without an ingest job (#376).
    await lockActiveInvestigation(transaction, run.investigationId);
    if (ingestJobId) {
      const job = await transaction.prepare(
        'SELECT status FROM ingest_jobs WHERE job_id = ? AND investigation_id = ? FOR UPDATE'
      ).bind(ingestJobId, run.investigationId).first<{ status: string }>();
      if (job?.status !== 'running') throw new Error('Ingest job is no longer running.');
    }
    return insert(transaction);
  });
}

/** The outcome of beginning a keyed run (#379). */
export type KeyedExtractorRun =
  | { state: 'started'; id: number }
  | { state: 'done'; id: number; status: string; inputArtifactCount: number; outputFeatureCount: number };

/**
 * Begin a run that a Workflow step may begin again (#379). `stepKey` names the
 * run inside its ingest job. Under the investigation and job locks:
 *
 *   - no row for the key: insert one, as beginExtractorRun does;
 *   - a completed or partial row: report `done`, and the caller skips the extractor;
 *   - a running or failed row, left by an attempt that stopped part way: supersede
 *     the feature rows of that run (never delete them, paper section 8.1), reset
 *     the row and report `started`. The extractor then writes its rows again and
 *     the active rows equal those of a clean run. The earlier attempt's rows stay
 *     as superseded history.
 */
export async function beginKeyedExtractorRun(
  db: DatabaseClient,
  run: ExtractorRunStart & { ingestJobId: string; stepKey: string }
): Promise<KeyedExtractorRun> {
  return db.withTransaction(async (transaction) => {
    await lockActiveInvestigation(transaction, run.investigationId);
    const job = await transaction.prepare(
      'SELECT status FROM ingest_jobs WHERE job_id = ? AND investigation_id = ? FOR UPDATE'
    ).bind(run.ingestJobId, run.investigationId).first<{ status: string }>();
    if (job?.status !== 'running') throw new Error('Ingest job is no longer running.');

    const existing = await transaction.prepare(
      `SELECT id, status, input_artifact_count, output_feature_count FROM extractor_runs
        WHERE ingest_job_id = ? AND step_key = ? AND investigation_id = ? FOR UPDATE`
    ).bind(run.ingestJobId, run.stepKey, run.investigationId).first<{
      id: number; status: string; input_artifact_count: number | null; output_feature_count: number | null;
    }>();

    if (!existing) {
      const result = await transaction.prepare(
        `INSERT INTO extractor_runs (
           investigation_id, ingest_job_id, step_key, extractor_name, extractor_version,
           manifest_hash_at_run, started_at, status, configuration_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`
      ).bind(
        run.investigationId, run.ingestJobId, run.stepKey, run.extractorName, run.extractorVersion,
        run.manifestHash, run.startedAt, run.configuration ? JSON.stringify(run.configuration) : null
      ).run();
      return { state: 'started', id: result.meta.last_row_id as number };
    }
    if (existing.status === 'completed' || existing.status === 'partial') {
      return {
        state: 'done', id: existing.id, status: existing.status,
        inputArtifactCount: Number(existing.input_artifact_count ?? 0),
        outputFeatureCount: Number(existing.output_feature_count ?? 0),
      };
    }

    const now = new Date().toISOString();
    for (const table of ['account_features', 'pair_features', 'event_features']) {
      await transaction.prepare(
        `UPDATE ${table} SET superseded_at = ?
          WHERE investigation_id = ? AND extractor_run_id = ? AND superseded_at IS NULL`
      ).bind(now, run.investigationId, existing.id).run();
    }
    await transaction.prepare(
      `UPDATE extractor_runs SET status = 'running', started_at = ?, completed_at = NULL,
         manifest_hash_at_run = ?, error_message = NULL,
         input_artifact_count = NULL, output_feature_count = NULL
       WHERE id = ? AND investigation_id = ?`
    ).bind(run.startedAt, run.manifestHash, existing.id, run.investigationId).run();
    return { state: 'started', id: existing.id };
  });
}

/** The key of one extractor's run inside a Workflow step. Undefined for the inline path. */
export function extractorStepKey(stepKey: string | undefined, extractorName: string): string | undefined {
  return stepKey === undefined ? undefined : `${stepKey}:${extractorName}`;
}

/**
 * beginExtractorRun for both modes. With a step key and an ingest job the run is
 * keyed and a replayed step finds its row (#379); otherwise it is the plain insert.
 */
export async function beginRun(
  db: DatabaseClient,
  run: ExtractorRunStart,
  stepKey: string | undefined
): Promise<KeyedExtractorRun> {
  if (stepKey !== undefined && run.ingestJobId) {
    return beginKeyedExtractorRun(db, { ...run, ingestJobId: run.ingestJobId, stepKey });
  }
  return { state: 'started', id: await beginExtractorRun(db, run) };
}

interface ExtractorRunFailure {
  id: number;
  investigationId: string;
  inputCount: number | null;
  outputCount: number | null;
}

/** A driver or application code that is safe to store. Anything else is dropped. */
function failureCode(cause: unknown): string {
  const code = cause instanceof FeatureBatchWriteError ? cause.driver.code : errorCodes(cause).code;
  return /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'internal_error';
}

/**
 * Mark a running extractor run as failed (paper section 3.4).
 *
 * Pass the client that entered the runner, not the connection-scoped one: a
 * failed ROLLBACK makes the scoped client refuse every later statement, and the
 * run would stay `running`.
 *
 * The stored message is fixed text and a code. It never holds the text of the
 * thrown error, which can quote a value (the rule in feature-batch.ts).
 *
 * This never throws, so the caller can throw its original error again.
 */
export async function recordExtractorRunFailure(
  db: Pick<DatabaseClient, 'prepare'>,
  run: ExtractorRunFailure,
  cause: unknown
): Promise<void> {
  try {
    await db.prepare(
      `UPDATE extractor_runs SET
         completed_at = ?, status = 'failed',
         input_artifact_count = ?, output_feature_count = ?,
         error_message = ?
       WHERE id = ? AND investigation_id = ? AND status = 'running'`
    ).bind(
      new Date().toISOString(), run.inputCount, run.outputCount,
      `Extractor run failed (${failureCode(cause)}).`, run.id, run.investigationId
    ).run();
  } catch (writeError) {
    console.error('Extractor failure record not written:', JSON.stringify(errorCodes(writeError)));
  }
}
