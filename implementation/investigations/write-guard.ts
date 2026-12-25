/**
 * Write-time enforcement of investigation seal status (paper §3.1, §3.1.1).
 *
 * The capability guard (investigations/access.ts) authorizes a request by
 * reading investigations.status. In production that read is served through
 * Hyperdrive query caching, which can return a stale `active` for the cache
 * TTL after an investigation has been sealed. A guard that trusts the cached
 * read can therefore admit a mutation to an already-sealed investigation,
 * violating the immutable-archival / read-only-when-sealed contract that the
 * evidentiary framework rests on (§3.1 Chain of custody; §3.1.1 Immutable
 * archival before any transformation).
 *
 * This module enforces status at WRITE time, where the check cannot be
 * satisfied by the read cache:
 *
 *   - Discrete single-statement mutations gate on status inside the write
 *     statement itself (`INSERT ... SELECT`, `UPDATE ... WHERE status = active`).
 *     A write is never served from cache, so MySQL evaluates the predicate at
 *     the origin against committed state, atomically with the mutation.
 *   - Multi-statement / long-running mutations (attribution, ingest) that have
 *     no single gating statement call assertInvestigationActiveForWrite first,
 *     which reads committed status through readCommittedRow (an in-transaction
 *     `SELECT ... FOR UPDATE`, never cached).
 *
 * Conservative failure mode (house style): any non-active or missing status
 * refuses the mutation.
 */

import { execute, readCommittedRow, resolveDatabase, type DatabaseClient, type DbResult } from '../db';
import { InvestigationAccessError } from './access';
import { LEGACY_GENERATION } from '../archive/manifest-coordinator-client';

/**
 * Throw InvestigationAccessError unless the investigation is committed-active.
 * Used by mutations that cannot be expressed as one status-gated statement.
 */
export async function assertInvestigationActiveForWrite(
  db: Hyperdrive,
  investigationId: string
): Promise<void> {
  const row = await readCommittedRow<{ status: string }>(
    db,
    'SELECT status FROM investigations WHERE id = ? FOR UPDATE',
    [investigationId]
  );
  requireActiveInvestigation(row, investigationId);
}

/** Archive generation of a locked investigation row (§3.1.1, §3.1.2). */
export interface LockedInvestigation {
  /** The row generation, or LEGACY_GENERATION for a row created before migration 0019. */
  generation: string;
}

/** Check and lock the investigation on the caller's write transaction (§3.1). */
export async function lockActiveInvestigation(
  transaction: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  expectedAccessTokenHash?: string
): Promise<LockedInvestigation> {
  return lockInvestigationRow(transaction, investigationId, expectedAccessTokenHash, ['active']);
}

/**
 * Lock an investigation that purge may act on: active, or `purging` after an
 * earlier purge stopped part way (#376). Every other write path uses
 * lockActiveInvestigation, so a `purging` row refuses it.
 */
export async function lockPurgeableInvestigation(
  transaction: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  expectedAccessTokenHash?: string
): Promise<LockedInvestigation> {
  return lockInvestigationRow(transaction, investigationId, expectedAccessTokenHash, ['active', 'purging']);
}

async function lockInvestigationRow(
  transaction: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  expectedAccessTokenHash: string | undefined,
  allowed: readonly string[]
): Promise<LockedInvestigation> {
  const statement = expectedAccessTokenHash === undefined
    ? transaction.prepare('SELECT status, archive_generation FROM investigations WHERE id = ? FOR UPDATE')
      .bind(investigationId)
    : transaction.prepare(
      'SELECT status, archive_generation FROM investigations WHERE id = ? AND CAST(access_token_hash AS BINARY) = ? FOR UPDATE'
    ).bind(investigationId, expectedAccessTokenHash);
  const row = await statement.first<{ status: string; archive_generation: string | null }>();
  if (!row && expectedAccessTokenHash !== undefined) {
    throw new InvestigationAccessError('invalid_token', 'Invalid investigation access token.');
  }
  requireInvestigationStatus(row, investigationId, allowed);
  return { generation: row?.archive_generation || LEGACY_GENERATION };
}

function requireInvestigationStatus(
  row: { status: string } | null,
  investigationId: string,
  allowed: readonly string[]
): void {
  if (!row) {
    throw new InvestigationAccessError(
      'not_found',
      `Investigation not found: ${investigationId}`
    );
  }
  if (!allowed.includes(row.status)) {
    throw new InvestigationAccessError(
      'read_only',
      `Investigation is ${row.status} and cannot be modified. Unseal is not supported; create a new investigation to continue work.`
    );
  }
}

function requireActiveInvestigation(
  row: { status: string } | null,
  investigationId: string
): void {
  requireInvestigationStatus(row, investigationId, ['active']);
}

/**
 * Seal the investigation only if it is currently committed-active.
 * Returns true when this call performed the active -> sealed transition,
 * false when the row was already non-active (idempotent re-seal / concurrent
 * seal). The `WHERE status = active` predicate makes the transition atomic.
 */
/**
 * Persist investigation metadata only if the row is committed-active (#283).
 * The `WHERE status = 'active'` predicate is the write-time seal gate: a
 * stale-active capability read cannot mutate a sealed investigation.
 * Returns true when a row was updated.
 */
export async function updateInvestigationMetadataIfActive(
  db: Hyperdrive,
  investigationId: string,
  metadataJson: string | null,
  now: string
): Promise<boolean> {
  const result = (await execute(
    db,
    `UPDATE investigations SET metadata_json = ?, updated_at = ?
     WHERE id = ? AND status = 'active'`,
    [metadataJson, now, investigationId]
  )) as unknown as { affectedRows?: number };
  return (result.affectedRows ?? 0) > 0;
}

export async function sealInvestigationIfActive(
  db: Hyperdrive,
  investigationId: string,
  now: string
): Promise<boolean> {
  const result = (await execute(
    db,
    `UPDATE investigations SET status = 'sealed', updated_at = ?
     WHERE id = ? AND status = 'active'`,
    [now, investigationId]
  )) as unknown as { affectedRows?: number };
  return (result.affectedRows ?? 0) > 0;
}

export interface InsertSeedParams {
  investigationId: string;
  platform: string;
  account: string;
  basis: string;
  now: string;
  addedBy: string | null;
  isControl: number;
}

/**
 * Apply the §5.1 seed identity and the §3.1 write gate on the database origin.
 * Return false when an active seed already exists or the investigation is read-only.
 * FOR SHARE makes the write wait for a seal or a purge that holds the
 * investigation row, at each isolation level (#540).
 */
export async function insertSeedIfActive(
  db: Hyperdrive | Pick<DatabaseClient, 'prepare'>,
  p: InsertSeedParams
): Promise<boolean> {
  const client = 'prepare' in db ? db : resolveDatabase(db);
  try {
    const result = await client.prepare(
      `INSERT INTO seed_accounts (
         investigation_id, platform, account_identifier, basis_statement,
         added_at, added_by, is_control
       )
       SELECT ?, ?, ?, ?, ?, ?, ?
       FROM investigations
       WHERE id = ? AND status = 'active'
       FOR SHARE`
    ).bind(
      p.investigationId,
      p.platform,
      p.account,
      p.basis,
      p.now,
      p.addedBy,
      p.isControl,
      p.investigationId
    ).run();
    return result.meta.changes > 0;
  } catch (err) {
    // Migration 0015 resolves competing registrations with uniq_active_seed.
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ER_DUP_ENTRY') return false;
    throw err;
  }
}

export interface SoftDeleteSeedParams {
  investigationId: string;
  platform: string;
  account: string;
  now: string;
  reason: string;
}

/**
 * Soft-delete a seed (§5.1) only if the investigation is committed-active.
 * The `EXISTS (... status = active)` predicate gates the write at the origin.
 * Returns the number of rows updated; 0 means either no matching active seed
 * or the investigation is not active. Callers that have already confirmed an
 * active seed exists treat 0 as a seal refusal.
 * The subquery reads with FOR SHARE, as insertSeedIfActive does (#540). This
 * statement locks the seed row first and the investigation row second.
 */
export async function softDeleteSeedIfActive(
  db: Hyperdrive | Pick<DatabaseClient, 'prepare'>,
  p: SoftDeleteSeedParams
): Promise<number> {
  const dbClient = 'prepare' in db ? db : resolveDatabase(db);
  const result: DbResult = await dbClient
    .prepare(
      `UPDATE seed_accounts
       SET removed_at = ?, removed_reason = ?
       WHERE investigation_id = ?
         AND platform = ?
         AND account_identifier = ?
         AND removed_at IS NULL
         AND EXISTS (
           SELECT 1 FROM investigations i
           WHERE i.id = ? AND i.status = 'active'
           FOR SHARE
         )`
    )
    .bind(
      p.now,
      p.reason,
      p.investigationId,
      p.platform,
      p.account,
      p.investigationId
    )
    .run();
  return result.meta.changes;
}
