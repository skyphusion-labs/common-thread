/**
 * Seal an investigation (§3.1, §3.1.1) and close its manifest (#376).
 *
 * Order, inside one SQL transaction that holds the investigation row lock:
 *
 *   1. Lock the row with the access token the request was authorized with, and
 *      read its status and archive generation. A request that was authorized
 *      for an earlier use of the id finds no row and is refused (like purge).
 *   2. Ask the manifest coordinator to seal. It waits for an append that is
 *      already in flight, then refuses every later append for this generation.
 *   3. Set `status = 'sealed'` and commit.
 *
 * The coordinator closes first. A caller that lost its connection cannot land
 * a manifest write after the seal answers. If step 3 fails, the manifest is
 * closed and the row is still `active`. Calling seal again repeats step 2
 * (idempotent) and finishes step 3. Calling seal on a row that is already
 * `sealed` repeats step 2 too, so a seal that an older version left half done
 * is completed.
 *
 * With `archive`, the SHA-256 of the closed manifest is stored on the row
 * (`sealed_manifest_sha256`) in the same transaction. Later signing compares
 * the manifest to that value, which lives outside the bucket. A row sealed
 * before migration 0025 has no value; a repeat seal stores the manifest hash
 * as it is then (trust on first use).
 *
 * Limit: with no MANIFEST_COORDINATOR binding, only the SQL lock orders a seal
 * against a manifest append.
 */

import { deleteWorkflowKeyHandoffsForInvestigation } from '../crypto/workflow-handoff';
import { resolveDatabase, type DatabaseClient } from '../db';
import { callManifestCoordinator, LEGACY_GENERATION } from '../archive/manifest-coordinator-client';
import { InvestigationAccessError } from './access';
import { manifestSha256 } from '../archive/signing';
import type { R2BucketLike } from '../archive/store';

export interface SealOptions {
  coordinator?: DurableObjectNamespace;
  /** Longest wait, in ms, for the coordinator. Default 10000. */
  lockBoundMs?: number;
  /** Bucket that holds the manifest. When set, seal stores its hash. */
  archive?: R2BucketLike;
}

export interface SealOutcome {
  /** True when this call moved the row from active to sealed. */
  sealed: boolean;
  status: string;
  updatedAt: string;
  /** Manifest hash stored at seal (null without `archive` or on a legacy row). */
  manifestSha256: string | null;
}

export async function sealInvestigation(
  db: Hyperdrive | DatabaseClient,
  investigationId: string,
  expectedAccessTokenHash: string,
  now: string,
  options: SealOptions = {}
): Promise<SealOutcome> {
  const client = 'prepare' in db ? db : resolveDatabase(db);
  return client.withTransaction(async (transaction) => {
    // A purge holds the row lock until it ends. Read the status without a lock
    // first, so a seal on a `purging` row is refused at once and does not wait.
    const peek = await transaction.prepare('SELECT status FROM investigations WHERE id = ?')
      .bind(investigationId).first<{ status: string }>();
    if (peek?.status === 'purging') {
      throw new InvestigationAccessError(
        'read_only',
        'Investigation is purging and cannot be sealed. Call DELETE again to finish the purge.'
      );
    }
    const row = await transaction.prepare(
      'SELECT status, updated_at, archive_generation, sealed_manifest_sha256 FROM investigations WHERE id = ? AND CAST(access_token_hash AS BINARY) = ? FOR UPDATE'
    ).bind(investigationId, expectedAccessTokenHash)
      .first<{ status: string; updated_at: string; archive_generation: string | null; sealed_manifest_sha256: string | null }>();
    if (!row) {
      throw new InvestigationAccessError('invalid_token', 'Invalid investigation access token.');
    }
    if (row.status === 'purging') {
      throw new InvestigationAccessError(
        'read_only',
        'Investigation is purging and cannot be sealed. Call DELETE again to finish the purge.'
      );
    }

    if (options.coordinator && (row.status === 'active' || row.status === 'sealed')) {
      await callManifestCoordinator(
        options.coordinator,
        { op: 'seal', investigationId, generation: row.archive_generation || LEGACY_GENERATION },
        options.lockBoundMs
      );
    }
    if (row.status !== 'active') {
      let anchor = row.sealed_manifest_sha256;
      if (row.status === 'sealed' && !anchor && options.archive) {
        // Sealed before migration 0025: trust on first use.
        anchor = await manifestSha256(options.archive, investigationId);
        await transaction.prepare(
          'UPDATE investigations SET sealed_manifest_sha256 = ? WHERE id = ? AND sealed_manifest_sha256 IS NULL'
        ).bind(anchor, investigationId).run();
      }
      // Make every Workflow key handoff of this investigation dead in the same
      // transaction as the seal (#379). A repeated seal runs it again. It runs
      // after the manifest read: when there is no salt, this DELETE locks a gap
      // until the commit, and a new salt of another investigation waits (#555).
      await deleteWorkflowKeyHandoffsForInvestigation(transaction, investigationId);
      return { sealed: false, status: row.status, updatedAt: row.updated_at, manifestSha256: anchor };
    }

    const anchor = options.archive ? await manifestSha256(options.archive, investigationId) : null;
    // The salts die with the seal, after the manifest read, as above.
    await deleteWorkflowKeyHandoffsForInvestigation(transaction, investigationId);
    const result = await transaction.prepare(
      "UPDATE investigations SET status = 'sealed', updated_at = ?, sealed_manifest_sha256 = ? WHERE id = ? AND status = 'active'"
    ).bind(now, anchor, investigationId).run();
    return { sealed: result.meta.changes === 1, status: 'sealed', updatedAt: now, manifestSha256: anchor };
  });
}
