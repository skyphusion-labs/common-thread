import type { DatabaseClient, TransactionHandle } from '../db';
import { lockActiveInvestigation } from '../investigations/write-guard';
import { errorCodes } from '../error-codes';
import { lockIngestWrite } from '../ingest/jobs';
import { InvestigationAccessError } from '../investigations/access';
import { ManifestClosedError } from '../archive/manifest-coordinator-client';
import { FeatureBatchWriteError, IDENTITY_COLLISION } from './feature-batch';
import { ExtractorRunRefusedError, lockRunningExtractorRun } from './run-lock';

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
 * Begin a run that a Workflow step may begin again (#379, #543). `stepKey` names
 * the run inside its ingest job, and each try of the step has its own row with an
 * attempt number (migration 0027). Under the investigation, job and run locks,
 * the latest attempt decides:
 *
 *   - no row for the key: insert attempt 1;
 *   - completed or partial: report `done`, and the caller skips the extractor;
 *   - running or failed, left by an attempt that stopped part way: a running row
 *     becomes `failed`, and a new row with the next attempt number is inserted.
 *
 * No feature row changes here. A row of the earlier attempt stays active, and tied
 * to the record of that attempt (paper sections 3.4 and 8.1), until the new attempt
 * writes the same feature or completeExtractorRun ends the new attempt.
 *
 * The latest attempt is found with a plain read, and then locked by primary key.
 * A locking read of the (job, step, attempt) index also locks the gap in which the
 * new row goes. Starts of two jobs in two investigations can share that gap, and
 * each insert then waits for the other: a deadlock. The plain read is safe because
 * every insert of a keyed run holds the job lock. The two reads before it are
 * locking reads, so it sees each attempt that committed before this transaction
 * got the job lock. The status comes from the locked row: the failure record and
 * the recovery sweep change it without the job lock.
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

    const found = await transaction.prepare(
      `SELECT id FROM extractor_runs
        WHERE ingest_job_id = ? AND step_key = ? AND investigation_id = ?
        ORDER BY attempt DESC LIMIT 1`
    ).bind(run.ingestJobId, run.stepKey, run.investigationId).first<{ id: number }>();
    const latest = found && await transaction.prepare(
      `SELECT id, attempt, status, input_artifact_count, output_feature_count FROM extractor_runs
        WHERE id = ? AND investigation_id = ? FOR UPDATE`
    ).bind(found.id, run.investigationId).first<{
      id: number; attempt: number; status: string;
      input_artifact_count: number | null; output_feature_count: number | null;
    }>();

    if (latest?.status === 'completed' || latest?.status === 'partial') {
      return {
        state: 'done', id: latest.id, status: latest.status,
        inputArtifactCount: Number(latest.input_artifact_count ?? 0),
        outputFeatureCount: Number(latest.output_feature_count ?? 0),
      };
    }
    if (latest?.status === 'running') {
      await transaction.prepare(
        `UPDATE extractor_runs SET status = 'failed', completed_at = ?, error_message = ?
          WHERE id = ? AND investigation_id = ?`
      ).bind(
        new Date().toISOString(), 'Extractor run failed (replaced_by_later_attempt).',
        latest.id, run.investigationId
      ).run();
    }

    const result = await transaction.prepare(
      `INSERT INTO extractor_runs (
         investigation_id, ingest_job_id, step_key, attempt, extractor_name, extractor_version,
         manifest_hash_at_run, started_at, status, configuration_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`
    ).bind(
      run.investigationId, run.ingestJobId, run.stepKey, Number(latest?.attempt ?? 0) + 1,
      run.extractorName, run.extractorVersion,
      run.manifestHash, run.startedAt, run.configuration ? JSON.stringify(run.configuration) : null
    ).run();
    return { state: 'started', id: result.meta.last_row_id as number };
  });
}

/**
 * True when this step has a run row. Undefined key or job: false. The read runs
 * in a transaction, so it cannot come from the Hyperdrive cache.
 *
 * The read takes no lock. It does not see an attempt that has not committed its
 * run row yet. Such an attempt can still write and complete later. Its feature
 * rows then name its own run, so their record is correct.
 */
export async function hasKeyedExtractorRun(
  db: DatabaseClient,
  investigationId: string,
  ingestJobId: string | undefined,
  stepKey: string | undefined
): Promise<boolean> {
  if (stepKey === undefined || !ingestJobId) return false;
  return db.withTransaction(async (transaction) => {
    const row = await transaction.prepare(
      `SELECT id FROM extractor_runs
        WHERE ingest_job_id = ? AND step_key = ? AND investigation_id = ? LIMIT 1`
    ).bind(ingestJobId, stepKey, investigationId).first<{ id: number }>();
    return Boolean(row);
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

/** An account that has at least one artifact the run could not read. */
export interface UnreadAccount {
  platform: string;
  account: string;
}

export interface ExtractorRunCompletion {
  id: number;
  investigationId: string;
  ingestJobId: string | undefined;
  inputCount: number;
  outputCount: number;
  /** Replaces the stored configuration. Omit it to keep what the run began with. */
  configuration?: Record<string, unknown>;
  /** One entry for each artifact that the archive did not return. Any entry makes the run `partial`. */
  unread?: readonly UnreadAccount[];
}

/** The columns that name the accounts of a feature row, one pair for each account. */
const FEATURE_ACCOUNT_COLUMNS = [
  { table: 'account_features', accounts: ['(platform, account_identifier)'] },
  { table: 'pair_features', accounts: ['(platform_a, account_a)', '(platform_b, account_b)'] },
  { table: 'event_features', accounts: ['(platform, account_identifier)'] },
] as const;

/** The most accounts, or row ids, that one supersede statement names. */
const SUPERSEDE_PART_SIZE = 1_000;

/** A completion that the database refused. Codes only: a driver message can quote a value. */
export class ExtractorRunCompletionError extends Error {
  readonly code: string;
  readonly errno: number | null;
  constructor(cause: unknown) {
    const code = failureCode(cause);
    super(`Extractor run completion failed (${code}).`);
    this.name = 'ExtractorRunCompletionError';
    this.code = code;
    this.errno = errorCodes(cause).errno;
  }
}

/**
 * End a run as `completed` or `partial` (#543, paper sections 3.4 and 8.1). This
 * is the only function that does so. One transaction, with the locks in the
 * order investigation, job, run:
 *
 *   - refused, with no change, when the investigation is not active, the job is
 *     not running or the run is not running;
 *   - for a keyed run, the active feature rows of the earlier attempts of the
 *     same step are superseded, never deleted;
 *   - a `partial` run keeps the earlier rows of each account with an artifact it
 *     could not read, and its message states how many rows it kept.
 *
 * The database compares the accounts, because its collation decides which
 * identifiers are one account.
 */
export async function completeExtractorRun(
  db: DatabaseClient,
  completion: ExtractorRunCompletion
): Promise<void> {
  try {
    await db.withTransaction(async (transaction) => {
      const { investigationId, ingestJobId, id } = completion;
      await lockIngestWrite(transaction, investigationId, undefined, ingestJobId);
      const run = await lockRunningExtractorRun(transaction, investigationId, ingestJobId, id);

      const unread = completion.unread ?? [];
      const notes: string[] = [];
      if (unread.length > 0) {
        notes.push(`${unread.length} artifact(s) referenced by the manifest were not found in the archive (possible archive key mismatch)`);
      }
      const kept = run.step_key === null
        ? null
        : await supersedeEarlierAttempts(transaction, investigationId, run.ingest_job_id, run.step_key, run.attempt, unread);
      if (unread.length > 0 && kept !== null) {
        notes.push(`${kept} feature row(s) of earlier attempts kept for accounts with a missing artifact`);
      }

      const result = await transaction.prepare(
        `UPDATE extractor_runs SET
           completed_at = ?, status = ?,
           input_artifact_count = ?, output_feature_count = ?,
           configuration_json = COALESCE(?, configuration_json),
           error_message = ?
         WHERE id = ? AND investigation_id = ? AND status = 'running'`
      ).bind(
        new Date().toISOString(), unread.length > 0 ? 'partial' : 'completed',
        completion.inputCount, completion.outputCount,
        completion.configuration ? JSON.stringify(completion.configuration) : null,
        notes.length > 0 ? notes.join('; ') : null, id, investigationId
      ).run();
      if (result.meta.changes !== 1) throw new ExtractorRunRefusedError();
    });
  } catch (err) {
    if (err instanceof InvestigationAccessError || err instanceof ExtractorRunRefusedError) throw err;
    throw new ExtractorRunCompletionError(err);
  }
}

/**
 * Supersede what the earlier attempts of a step left active, except the rows of
 * the unread accounts. Returns the number of rows kept, or null when the step
 * has no earlier attempt.
 *
 * The earlier attempts are found with a plain read. The caller holds the job lock,
 * which every start and every feature write of this job takes, so no attempt is
 * added and no earlier attempt can write. A locking read of the index range would
 * also block the start of a job in another investigation.
 */
async function supersedeEarlierAttempts(
  transaction: TransactionHandle,
  investigationId: string,
  ingestJobId: string | null,
  stepKey: string,
  attempt: number,
  unread: readonly UnreadAccount[]
): Promise<number | null> {
  const earlier = await transaction.prepare(
    `SELECT id FROM extractor_runs
      WHERE ingest_job_id = ? AND step_key = ? AND investigation_id = ? AND attempt < ?`
  ).bind(ingestJobId, stepKey, investigationId, attempt).all<{ id: number }>();
  const runIds = (earlier.results ?? []).map(({ id }) => id);
  if (runIds.length === 0) return null;

  const active = `investigation_id = ? AND superseded_at IS NULL
        AND extractor_run_id IN (${runIds.map(() => '?').join(', ')})`;
  // One entry for each account, also when several of its artifacts are missing.
  const accounts = [...new Map(unread.map((u) => [JSON.stringify([u.platform, u.account]), u])).values()];
  const now = new Date().toISOString();
  let kept = 0;
  for (const { table, accounts: columns } of FEATURE_ACCOUNT_COLUMNS) {
    if (accounts.length === 0) {
      await transaction.prepare(`UPDATE ${table} SET superseded_at = ? WHERE ${active}`)
        .bind(now, investigationId, ...runIds).run();
      continue;
    }
    // The unread list has no upper bound, so no statement names all of it (#553).
    // Each part finds the rows to keep. A `NOT IN` of one part would supersede
    // the rows that another part keeps.
    const keep = new Set<number>();
    for (const part of partsOf(accounts)) {
      const tuples = part.map(() => '(?, ?)').join(', ');
      const { results } = await transaction.prepare(
        `SELECT id FROM ${table} WHERE ${active}
           AND (${columns.map((c) => `${c} IN (${tuples})`).join(' OR ')})`
      ).bind(investigationId, ...runIds, ...columns.flatMap(() => part.flatMap((u) => [u.platform, u.account])))
        .all<{ id: number }>();
      for (const { id } of results ?? []) keep.add(id);
    }
    // The job lock keeps this set of rows as it is until the commit.
    const { results } = await transaction.prepare(`SELECT id FROM ${table} WHERE ${active}`)
      .bind(investigationId, ...runIds).all<{ id: number }>();
    const rest = (results ?? []).map(({ id }) => id).filter((id) => !keep.has(id));
    for (const part of partsOf(rest)) {
      // The hint keeps the lock on these rows: a scan would lock other rows too.
      await transaction.prepare(
        `UPDATE /*+ INDEX(${table} PRIMARY) */ ${table} SET superseded_at = ?
          WHERE id IN (${part.map(() => '?').join(', ')}) AND superseded_at IS NULL`
      ).bind(now, ...part).run();
    }
    kept += keep.size;
  }
  return kept;
}

/** The items in parts of at most SUPERSEDE_PART_SIZE. */
function partsOf<T>(items: readonly T[]): T[][] {
  const parts: T[][] = [];
  for (let start = 0; start < items.length; start += SUPERSEDE_PART_SIZE) {
    parts.push(items.slice(start, start + SUPERSEDE_PART_SIZE));
  }
  return parts;
}

interface ExtractorRunFailure {
  id: number;
  investigationId: string;
  inputCount: number | null;
  outputCount: number | null;
}

/**
 * A code that is safe to store (#537). It is taken only from a driver error,
 * which has a numeric `errno`, or from a known application error class. A `code`
 * on any other thrown object is dropped.
 */
function failureCode(cause: unknown): string {
  if (
    cause instanceof ExtractorRunRefusedError || cause instanceof ExtractorRunCompletionError
    || cause instanceof InvestigationAccessError || cause instanceof ManifestClosedError
  ) return cause.code;
  if (cause instanceof FeatureBatchWriteError && cause.driver.code === IDENTITY_COLLISION) {
    return IDENTITY_COLLISION;
  }
  const { code, errno } = errorCodes(cause instanceof FeatureBatchWriteError ? cause.driver : cause);
  return errno !== null && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'internal_error';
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
