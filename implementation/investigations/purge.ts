/**
 * Hard-delete an active investigation and its MySQL graph (§3.1 cleanup).
 *
 * Sealed and archived investigations are immutable evidence records and cannot
 * be deleted through this path. Content-addressed R2 blobs are global dedup
 * storage. Archive cleanup removes per-investigation objects.
 *
 * Order (#376). R2 deletes are not transactional, so purge cannot roll them
 * back with SQL. It uses two transactions and a durable marker between them:
 *
 *   1. Short SQL transaction: lock the row, check the capability, set status
 *      `purging`, delete the Workflow key handoff rows, commit. From here seal,
 *      ingest and every other write refuse the row (they require `active`), and
 *      no handoff blob of this investigation opens again, even when step 2
 *      fails.
 *   2. One SQL transaction that holds the row lock until it ends: lock the row
 *      again with the same token and the generation step 1 marked, then close
 *      and delete the manifest through the coordinator (when bound), delete the
 *      archive objects, delete the MySQL graph, retire the archive generation
 *      and delete the row.
 *
 * Step 2 holds the lock across R2, but only on a `purging` row. Seal refuses a
 * `purging` row with a plain read and does not wait. A write that needs the
 * row lock waits for the purge to end, then finds no row (or a new use with
 * another token) and is refused. A second DELETE with the old token waits at
 * the same lock; when it gets it, the row is gone or belongs to a later use, so
 * it touches neither R2 nor the coordinator. The coordinator also refuses a
 * generation that is retired or is not the one it holds.
 *
 * If step 2 fails, the transaction rolls back and the row stays `purging`.
 * Nothing can seal or write to it. The owner calls DELETE again with the same
 * token; step 2 is idempotent and finishes the purge.
 */

import { resolveDatabase, type DatabaseClient } from '../db';
import type { R2BucketLike } from '../archive/store';
import { callManifestCoordinator } from '../archive/manifest-coordinator-client';
import { purgeInvestigationArchive } from './archive-purge';
import { InvestigationAccessError } from './access';
import { lockPurgeableInvestigation } from './write-guard';

const CHILD_TABLES = [
  'workflow_key_handoffs',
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
    // The job salts go with the marker (#529). Step 2 can fail and roll back.
    await transaction.prepare('DELETE FROM workflow_key_handoffs WHERE investigation_id = ?')
      .bind(investigationId)
      .run();
    return locked;
  });

  // Step 2. Idempotent, so a repeated purge call can finish it. The lock is
  // taken again with the token, and the generation must be the one step 1 marked.
  // A DELETE that was overtaken (the row is gone, or the id was created again)
  // fails here, before it touches the coordinator or R2.
  const archive = await client.withTransaction(async (transaction) => {
    const locked = await lockPurgeableInvestigation(transaction, investigationId, expectedAccessTokenHash);
    if (locked.generation !== generation) {
      throw new InvestigationAccessError('invalid_token', 'Invalid investigation access token.');
    }

    if (options.coordinator) {
      await callManifestCoordinator(
        options.coordinator,
        { op: 'purge', investigationId, generation },
        options.lockBoundMs
      );
    }
    // The coordinator deletes the manifest and its signatures when bound.
    const removed = await purgeInvestigationArchive(bucket, investigationId, {
      skipManifest: Boolean(options.coordinator),
    });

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
    return removed;
  });

  return {
    tablesPurged: [...CHILD_TABLES, 'investigations'],
    archiveKeysDeleted: archive.deletedKeys,
  };
}
