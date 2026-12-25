/**
 * Batched feature and provenance writes (paper §3.1, §6.1.2, §6.3, §8.1; #378).
 *
 * One batch is one SQL transaction on one connection. The transaction does this,
 * in order:
 *
 *   1. lockIngestWrite: the investigation row lock and, for a tracked ingest, the
 *      running-job check. This is the same check that guarded each single-row
 *      write in v0.7.0 (feature-write-policy.ts). It runs once per batch, on the
 *      connection that writes the rows, so the seal protects the batch as a unit:
 *      a batch commits whole or not at all, and a batch that starts after a seal
 *      writes nothing. A batch that is written again row by row (see Identity)
 *      commits one row and its provenance at a time.
 *   2. Supersede the active rows with the same identity (§6.1.2). Rows are
 *      superseded, never deleted (§8.1). Every statement carries an
 *      `investigation_id` predicate.
 *   3. One multi-row INSERT for the features.
 *   4. Read the new row ids back by natural key, in the same transaction, and
 *      check that each input row matches exactly one new row.
 *   5. One multi-row INSERT for the provenance of those ids (§6.3).
 *
 * Provenance never uses `insertId + i`. Step 4 links each provenance row to its
 * feature by identity, so a wrong link fails the batch instead of writing a wrong
 * chain of custody.
 *
 * A batch holds at most FEATURE_BATCH_ROWS rows and, over all of its rows, at
 * most FEATURE_BATCH_PROVENANCE_ROWS provenance rows. The row lock is held for
 * one batch at a time, so a seal waits for at most one batch of statements. A
 * feature row and all of its provenance rows are always in the same batch.
 *
 * Identity: two identities that the table collation finds equal are one
 * identity. `Alice` and `alice` are one account, as in seed_accounts. The later
 * row supersedes the earlier one, and nothing is deleted. mysql-schema.sql
 * creates utf8mb4_0900_ai_ci; a database made another way can differ, for
 * example on trailing spaces. JavaScript cannot compute a collation, so the
 * database decides: two active rows of one identity in a batch roll the batch
 * back (`feature_identity_collision`), and the rows of that batch are then
 * written again, one row for each transaction, in order. The later row wins in
 * every batch split. The fold that splits batches only avoids most retries.
 *
 * Errors: a failed batch throws FeatureBatchWriteError, which carries only the
 * driver error codes. Driver messages and SQL text can hold feature values. The
 * extractor run and the job store the error message as plaintext (docs/PRIVACY.md
 * section 6), so no value may reach it. A seal refusal (InvestigationAccessError)
 * and a refusal of an ended run (ExtractorRunRefusedError) pass through unchanged.
 */

import type { PairInputState } from './run-state';
import type { DatabaseClient } from '../db';
import { errorCodes } from '../error-codes';
import { InvestigationAccessError } from '../investigations/access';
import {
  supersedeFeatureRows,
  withFeatureWriteTransaction,
  type FeatureWritePolicyOptions,
} from './feature-write-policy';
import type { ArtifactProvenance } from './pair-provenance';
import { ExtractorRunRefusedError } from './run-lock';

/** Most rows in one batch transaction. It bounds how long a seal waits. */
export const FEATURE_BATCH_ROWS = 50;

/**
 * Most provenance rows in one batch transaction. A feature row is never split
 * from its provenance, so one row with more than this is written alone.
 */
export const FEATURE_BATCH_PROVENANCE_ROWS = 1000;

/** Two rows of one batch are one identity to the database. */
export const IDENTITY_COLLISION = 'feature_identity_collision';

/** Most provenance rows in one INSERT statement. */
const PROVENANCE_STATEMENT_ROWS = 200;

export class FeatureBatchWriteError extends Error {
  constructor(readonly driver: { code: string; errno: number | null }) {
    super(`Feature batch write failed (${driver.code}).`);
    this.name = 'FeatureBatchWriteError';
  }
}

export interface PackedFeatureValue {
  feature_value_text: string | null;
  feature_value_numeric: number | null;
  feature_value_json: string | null;
}

export interface FeatureBatchRow {
  /** Identity values, in the order of the table's identity columns. */
  identity: string[];
  packed: PackedFeatureValue;
  confidenceFlag: string | null;
  /** Pair rows only (#546). Omitted writes NULL, which reads as degraded. */
  inputState?: PairInputState;
  provenance: ArtifactProvenance[];
}

export interface FeatureBatchContext extends FeatureWritePolicyOptions {
  investigationId: string;
  ingestJobId?: string;
  extractorName: string;
  extractorVersion: string;
  extractorRunId: number;
  /** Fewer rows per batch than FEATURE_BATCH_ROWS. It never raises the limit. */
  maxRows?: number;
}

interface TableSpec {
  table: 'account_features' | 'pair_features';
  identityColumns: readonly string[];
  provenanceTable: string;
  provenanceKey: string;
  provenanceInsert: string;
}

const ACCOUNT_SPEC: TableSpec = {
  table: 'account_features',
  identityColumns: ['platform', 'account_identifier', 'feature_category', 'feature_name'],
  provenanceTable: 'account_feature_provenance',
  provenanceKey: 'account_feature_id',
  provenanceInsert: 'INSERT INTO',
};

const PAIR_SPEC: TableSpec = {
  table: 'pair_features',
  identityColumns: [
    'platform_a', 'platform_b', 'account_a', 'account_b', 'feature_category', 'feature_name',
  ],
  provenanceTable: 'pair_feature_provenance',
  provenanceKey: 'pair_feature_id',
  provenanceInsert: 'INSERT IGNORE INTO',
};

/**
 * Split rows into batches. A batch has at most `max` rows, at most
 * FEATURE_BATCH_PROVENANCE_ROWS provenance rows, and no repeated identity, so
 * every row of a batch gets its own new feature id. A single row over the
 * provenance limit gets a batch of its own.
 */
export function chunkFeatureRows<T extends { identity: string[]; provenance?: readonly unknown[] }>(
  rows: readonly T[],
  max: number = FEATURE_BATCH_ROWS
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let seen = new Set<string>();
  let provenance = 0;
  for (const row of rows) {
    const key = foldedIdentityKey(row.identity);
    const count = row.provenance?.length ?? 0;
    const full = current.length >= max || provenance + count > FEATURE_BATCH_PROVENANCE_ROWS;
    if (current.length > 0 && (full || seen.has(key))) {
      chunks.push(current);
      current = [];
      seen = new Set();
      provenance = 0;
    }
    current.push(row);
    seen.add(key);
    provenance += count;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The exact identity, to link a read-back row to the row that was written. */
function identityKey(identity: readonly string[]): string {
  return identity.join('\0');
}

/**
 * A key that is equal for many identities that a table collation finds equal:
 * case, accents and other marks, compatibility forms, ignorable characters, kana
 * type and trailing spaces. It is not complete. It only decides where batches
 * split; the database decides what one identity is.
 */
function foldedIdentityKey(identity: readonly string[]): string {
  return identityKey(identity.map((part) => part
    .normalize('NFKD')
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '')
    .toUpperCase()
    .toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60))
    .replace(/ +$/, '')));
}

export function writeAccountFeatureBatch(
  db: DatabaseClient,
  context: FeatureBatchContext,
  rows: readonly FeatureBatchRow[]
): Promise<number> {
  return writeFeatureBatches(db, ACCOUNT_SPEC, context, rows);
}

export function writePairFeatureBatch(
  db: DatabaseClient,
  context: FeatureBatchContext,
  rows: readonly FeatureBatchRow[]
): Promise<number> {
  return writeFeatureBatches(db, PAIR_SPEC, context, rows);
}

async function writeFeatureBatches(
  db: DatabaseClient,
  spec: TableSpec,
  context: FeatureBatchContext,
  rows: readonly FeatureBatchRow[]
): Promise<number> {
  let written = 0;
  // Anything but an integer of 1 or more (NaN, 0, -1) means the default.
  const asked = context.maxRows ?? FEATURE_BATCH_ROWS;
  const maxRows = Number.isInteger(asked) && asked >= 1
    ? Math.min(asked, FEATURE_BATCH_ROWS)
    : FEATURE_BATCH_ROWS;
  for (const chunk of chunkFeatureRows(rows, maxRows)) {
    try {
      await writeTransaction(db, spec, context, chunk);
    } catch (err) {
      const collided = err instanceof FeatureBatchWriteError
        && err.driver.code === IDENTITY_COLLISION;
      if (!collided || chunk.length === 1) throw err;
      // The database joined two rows that the split kept together. The batch
      // rolled back. One row at a time, the later row supersedes the earlier.
      for (const row of chunk) await writeTransaction(db, spec, context, [row]);
    }
    written += chunk.length;
  }
  return written;
}

async function writeTransaction(
  db: DatabaseClient,
  spec: TableSpec,
  context: FeatureBatchContext,
  rows: readonly FeatureBatchRow[]
): Promise<void> {
  try {
    await withFeatureWriteTransaction(db, context.investigationId, context.ingestJobId, context.extractorRunId,
      (transaction) => writeChunk(transaction, spec, context, rows));
  } catch (err) {
    // The seal refusal, a lost running claim and an ended run are product messages.
    if (
      err instanceof InvestigationAccessError || err instanceof ExtractorRunRefusedError
      || err instanceof FeatureBatchWriteError
    ) throw err;
    throw new FeatureBatchWriteError(errorCodes(err));
  }
}

function tuplePlaceholders(width: number, count: number): string {
  const tuple = `(${Array.from({ length: width }, () => '?').join(', ')})`;
  return Array.from({ length: count }, () => tuple).join(', ');
}

async function writeChunk(
  transaction: Pick<DatabaseClient, 'prepare'>,
  spec: TableSpec,
  context: FeatureBatchContext,
  rows: readonly FeatureBatchRow[]
): Promise<void> {
  const { investigationId } = context;
  const identityList = `(${spec.identityColumns.join(', ')})`;
  const identityTuples = tuplePlaceholders(spec.identityColumns.length, rows.length);
  const identityValues = rows.flatMap((row) => row.identity);
  const extractedAt = new Date().toISOString();

  // Supersede by primary key (§6.1.2, §8.1): select the active rows with the
  // same identity, then update those ids, both scoped to this investigation.
  const prior = await transaction.prepare(
    `SELECT id FROM ${spec.table}
     WHERE investigation_id = ?
       AND superseded_at IS NULL
       AND extractor_name = ?
       AND (? OR extractor_version = ?)
       AND ${identityList} IN (${identityTuples})`
  ).bind(
    investigationId,
    context.extractorName,
    context.replacePriorVersions === true,
    context.extractorVersion,
    ...identityValues
  ).all<{ id: number }>();
  await supersedeFeatureRows(
    transaction, spec.table, investigationId, (prior.results ?? []).map(({ id }) => id)
  );

  const columns = [
    'investigation_id', ...spec.identityColumns,
    'feature_value_text', 'feature_value_numeric', 'feature_value_json',
    'extracted_at', 'extractor_name', 'extractor_version', 'extractor_run_id',
    'confidence_flag',
    ...(spec.table === 'pair_features' ? ['input_state'] : []),
  ];
  await transaction.prepare(
    `INSERT INTO ${spec.table} (${columns.join(', ')})
     VALUES ${tuplePlaceholders(columns.length, rows.length)}`
  ).bind(
    ...rows.flatMap((row) => [
      investigationId,
      ...row.identity,
      row.packed.feature_value_text,
      row.packed.feature_value_numeric,
      row.packed.feature_value_json,
      extractedAt,
      context.extractorName,
      context.extractorVersion,
      context.extractorRunId,
      row.confidenceFlag,
      ...(spec.table === 'pair_features' ? [row.inputState ?? null] : []),
    ])
  ).run();

  // The rows of this batch: the run id, the timestamp and the "not superseded"
  // predicate select exactly the rows above.
  const thisBatch = `investigation_id = ?
       AND extractor_run_id = ?
       AND extractor_name = ?
       AND extractor_version = ?
       AND extracted_at = ?
       AND superseded_at IS NULL
       AND ${identityList} IN (${identityTuples})`;
  const thisBatchValues = [
    investigationId,
    context.extractorRunId,
    context.extractorName,
    context.extractorVersion,
    extractedAt,
    ...identityValues,
  ];

  // The database decides what one identity is. Two active rows of one identity
  // roll the whole batch back.
  const collision = await transaction.prepare(
    `SELECT 1 AS found FROM ${spec.table}
     WHERE ${thisBatch}
     GROUP BY ${spec.identityColumns.join(', ')}
     HAVING COUNT(*) > 1
     LIMIT 1`
  ).bind(...thisBatchValues).first();
  if (collision) {
    throw new FeatureBatchWriteError({ code: IDENTITY_COLLISION, errno: null });
  }

  if (rows.every((row) => row.provenance.length === 0)) return;

  // Link provenance by natural key, inside this transaction.
  const inserted = await transaction.prepare(
    `SELECT id, ${spec.identityColumns.join(', ')} FROM ${spec.table}
     WHERE ${thisBatch}`
  ).bind(...thisBatchValues).all<Record<string, string | number>>();

  const idByIdentity = new Map<string, number>();
  for (const row of inserted.results ?? []) {
    idByIdentity.set(
      identityKey(spec.identityColumns.map((column) => String(row[column]))),
      Number(row.id)
    );
  }
  if (idByIdentity.size !== rows.length) {
    throw new Error('Feature batch read-back did not match the rows written.');
  }

  const provenanceRows: unknown[][] = [];
  for (const row of rows) {
    const id = idByIdentity.get(identityKey(row.identity));
    if (id === undefined) throw new Error('Feature batch read-back did not match the rows written.');
    for (const { artifact_hash, manifest_entry_hash } of row.provenance) {
      provenanceRows.push([id, artifact_hash, manifest_entry_hash]);
    }
  }
  for (let offset = 0; offset < provenanceRows.length; offset += PROVENANCE_STATEMENT_ROWS) {
    const slice = provenanceRows.slice(offset, offset + PROVENANCE_STATEMENT_ROWS);
    await transaction.prepare(
      `${spec.provenanceInsert} ${spec.provenanceTable} (
         ${spec.provenanceKey}, artifact_hash, manifest_entry_hash
       ) VALUES ${tuplePlaceholders(3, slice.length)}`
    ).bind(...slice.flat()).run();
  }
}
