/**
 * Hard-delete an active investigation and its MySQL graph (§3.1 cleanup).
 *
 * Sealed and archived investigations are immutable evidence records and cannot
 * be deleted through this path. Content-addressed R2 blobs are global dedup
 * storage. Archive cleanup removes per-investigation objects.
 *
 * Order (#376). R2 deletes are not transactional, so purge cannot roll them
 * back with SQL. It uses three steps and a durable marker between them:
 *
 *   1. Short SQL transaction: lock the row, check the capability, set status
 *      `purging`, commit. From here seal, ingest and every other write refuse
 *      the row (they require `active`). The lock is not held across R2.
 *   2. Close and delete the manifest through the coordinator (when bound), then
 *      delete the archive objects. A late append cannot recreate the manifest
 *      (§3.1.1).
 *   3. Short SQL transaction: delete the MySQL graph, retire the archive
 *      generation, delete the row, commit.
 *
 * If step 2 or 3 fails, the row stays `purging`. Nothing can seal or write to
 * it. The owner calls DELETE again with the same token; steps 2 and 3 are
 * idempotent and finish the purge. A failed COMMIT in step 3 has the same
 * result.
 */

import { resolveDatabase, type DatabaseClient } from '../db';
import type { R2BucketLike } from '../archive/store';
import { callManifestCoordinator } from '../archive/manifest-coordinator-client';
import { purgeInvestigationArchive } from './archive-purge';
import { InvestigationAccessError } from './access';
import { lockPurgeableInvestigation } from './write-guard';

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

export interface PurgeOptions {
  /** MANIFEST_COORDINATOR binding. When present, the manifest is purged through it. */
  coordinator?: DurableObjectNamespace;
  /** Longest wait, in ms, for the coordinator. Default 10000. */
  lockBoundMs?: number;
}

export async function purgeInvestigation(
  db: Hyperdrive | DatabaseClient,
  bucket: R2BucketLike,
  investigationId: string,
  expectedAccessTokenHash: string,
  options: PurgeOptions = {}
): Promise<{ tablesPurged: string[]; archiveKeysDeleted: string[] }> {
  const client = 'prepare' in db ? db : resolveDatabase(db);

  // Step 1. The request may have authorized a previous use of this public ID.
  // Verify the same capability under the lock before changing anything.
  const { generation } = await client.withTransaction(async (transaction) => {
    const locked = await lockPurgeableInvestigation(transaction, investigationId, expectedAccessTokenHash);
    await transaction.prepare(
      "UPDATE investigations SET status = 'purging' WHERE id = ? AND status IN ('active', 'purging')"
    ).bind(investigationId).run();
    return locked;
  });

  // Step 2. Idempotent, so a repeated purge call can finish it.
  if (options.coordinator) {
    await callManifestCoordinator(
      options.coordinator,
      { op: 'purge', investigationId, generation },
      options.lockBoundMs
    );
  }
  const archive = await purgeInvestigationArchive(bucket, investigationId);

  // Step 3.
  await client.withTransaction(async (transaction) => {
    await lockPurgeableInvestigation(transaction, investigationId, expectedAccessTokenHash);

    for (const table of CHILD_TABLES) {
      await transaction.prepare(`DELETE FROM ${table} WHERE investigation_id = ?`)
        .bind(investigationId)
        .run();
    }

    // Paper §3.1. Retain the opaque generation after the investigation row
    // is gone so recovery can target the retired archive independently of its ID.
    await transaction.prepare(
      `INSERT IGNORE INTO retired_archive_generations (archive_generation)
       SELECT archive_generation FROM investigations
       WHERE id = ? AND archive_generation IS NOT NULL`
    ).bind(investigationId).run();

    const result = await transaction.prepare("DELETE FROM investigations WHERE id = ? AND status = 'purging'")
      .bind(investigationId)
      .run();
    if (result.meta.changes !== 1) {
      throw new InvestigationAccessError('not_found', `Investigation not found: ${investigationId}`);
    }
  });

  return {
    tablesPurged: [...CHILD_TABLES, 'investigations'],
    archiveKeysDeleted: archive.deletedKeys,
  };
}
