/**
 * Hard-delete an active investigation and its MySQL graph (§3.1 cleanup).
 *
 * Sealed and archived investigations are immutable evidence records and cannot
 * be deleted through this path. Content-addressed R2 blobs are global dedup
 * storage; archive-purge.ts removes only the per-investigation manifest keys.
 */

import { resolveDatabase } from '../db';
import type { R2BucketLike } from '../archive/store';
import { purgeInvestigationArchive } from './archive-purge';
import { InvestigationAccessError } from './access';
import { lockActiveInvestigation } from './write-guard';

const CHILD_TABLES = [
  'account_features',
  'pair_features',
  'event_features',
  'extractor_runs',
  'attribution_runs',
  'ingest_jobs',
  'attribution_jobs',
  'seed_accounts',
] as const;

/**
 * Delete the MySQL graph atomically. Hold the active-row lock through archive
 * cleanup so a concurrent seal cannot commit while its R2 objects are removed.
 * R2 deletes are idempotent and can be retried if a purge fails.
 */
export async function purgeInvestigation(
  db: Hyperdrive,
  bucket: R2BucketLike,
  investigationId: string
): Promise<{ tablesPurged: string[]; archiveKeysDeleted: string[] }> {
  return resolveDatabase(db).withTransaction(async (transaction) => {
    await lockActiveInvestigation(transaction, investigationId);

    for (const table of CHILD_TABLES) {
      await transaction.prepare(`DELETE FROM ${table} WHERE investigation_id = ?`)
        .bind(investigationId)
        .run();
    }

    const result = await transaction.prepare("DELETE FROM investigations WHERE id = ? AND status = 'active'")
      .bind(investigationId)
      .run();
    if (result.meta.changes !== 1) {
      throw new InvestigationAccessError('not_found', `Investigation not found: ${investigationId}`);
    }

    // Defer archive deletion until all SQL statements succeed. An R2 error
    // rolls back the SQL transaction, keeping the token usable for a retry.
    const archive = await purgeInvestigationArchive(bucket, investigationId);
    return {
      tablesPurged: [...CHILD_TABLES, 'investigations'],
      archiveKeysDeleted: archive.deletedKeys,
    };
  });
}
