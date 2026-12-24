/**
 * §6.1.2 extractor version write policy.
 *
 * Signal rows from prior extractor versions remain valid. A new version INSERTs
 * alongside them by default. Superseding rows written by a *different*
 * extractor_version requires an explicit `replacePriorVersions` operation.
 *
 * Same-version re-runs are idempotent: matching rows for the incoming version
 * are superseded before insert. Paper §8.1: keep cited rows and provenance.
 */

import type { DatabaseClient } from '../db';
import { lockIngestWrite } from '../ingest/jobs';
import { lockRunningExtractorRun } from './run-lock';

/**
 * Publish a §6.1.2 replacement and its §8.1 provenance together. Refused, with
 * nothing written, when the extractor run is not `running` (#543): a late writer
 * of an ended or replaced attempt cannot add a row.
 */
export async function withFeatureWriteTransaction(
  db: DatabaseClient,
  investigationId: string,
  ingestJobId: string | undefined,
  extractorRunId: number,
  write: (transaction: Pick<DatabaseClient, 'prepare'>) => Promise<void>
): Promise<void> {
  await db.withTransaction(async (transaction) => {
    // Paper §3.1: serialize feature writes with seal and purge.
    await lockIngestWrite(transaction, investigationId, undefined, ingestJobId);
    await lockRunningExtractorRun(transaction, investigationId, ingestJobId, extractorRunId);
    await write(transaction);
  });
}

export interface FeatureWritePolicyOptions {
  /**
   * Explicit §6.1.2 operation: supersede rows for this extractor_name that share
   * the logical feature identity but were written by a *different*
   * extractor_version, then allow the new insert.
   */
  replacePriorVersions?: boolean;
}

export interface AccountFeatureIdentity {
  investigationId: string;
  platform: string;
  accountIdentifier: string;
  featureCategory: string;
  featureName: string;
  extractorName: string;
  extractorVersion: string;
}

export interface PairFeatureIdentity {
  investigationId: string;
  platformA: string;
  platformB: string;
  accountA: string;
  accountB: string;
  featureCategory: string;
  featureName: string;
  extractorName: string;
  extractorVersion: string;
}

export interface EventFeatureIdentity {
  investigationId: string;
  platform: string;
  accountIdentifier: string;
  eventTimestamp: string;
  eventType: string;
  extractorName: string;
  extractorVersion: string;
}

type FeatureWriter = Pick<DatabaseClient, 'prepare'>;
type FeatureTable = 'account_features' | 'pair_features' | 'event_features';

/**
 * Supersede by primary key under the investigation lock. The statement also
 * names the investigation, so an id from another investigation changes no row
 * (paper §3.1, §8.1; #378). Rows are superseded, never deleted.
 */
export async function supersedeFeatureRows(
  db: FeatureWriter,
  table: FeatureTable,
  investigationId: string,
  ids: number[]
): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  await db.prepare(
    `UPDATE ${table} SET superseded_at = ? WHERE investigation_id = ? AND id IN (${placeholders})`
  ).bind(new Date().toISOString(), investigationId, ...ids).run();
}

/** Supersedes same-version rows under §6.1.2, or all versions on explicit replacement. */
export async function prepareAccountFeatureWrite(
  db: FeatureWriter,
  identity: AccountFeatureIdentity,
  options: FeatureWritePolicyOptions = {}
): Promise<void> {
  const rows = await db.prepare(
    `SELECT id FROM account_features
     WHERE investigation_id = ?
       AND superseded_at IS NULL
       AND platform = ?
       AND account_identifier = ?
       AND feature_category = ?
       AND feature_name = ?
       AND extractor_name = ?
       AND (? OR extractor_version = ?)`
  ).bind(
    identity.investigationId,
    identity.platform,
    identity.accountIdentifier,
    identity.featureCategory,
    identity.featureName,
    identity.extractorName,
    options.replacePriorVersions === true,
    identity.extractorVersion
  ).all<{ id: number }>();
  await supersedeFeatureRows(db, 'account_features', identity.investigationId, (rows.results ?? []).map(({ id }) => id));
}

export async function preparePairFeatureWrite(
  db: FeatureWriter,
  identity: PairFeatureIdentity,
  options: FeatureWritePolicyOptions = {}
): Promise<void> {
  const rows = await db.prepare(
    `SELECT id FROM pair_features
     WHERE investigation_id = ?
       AND superseded_at IS NULL
       AND platform_a = ? AND platform_b = ? AND account_a = ? AND account_b = ?
       AND feature_category = ?
       AND feature_name = ?
       AND extractor_name = ?
       AND (? OR extractor_version = ?)`
  ).bind(
    identity.investigationId,
    identity.platformA,
    identity.platformB,
    identity.accountA,
    identity.accountB,
    identity.featureCategory,
    identity.featureName,
    identity.extractorName,
    options.replacePriorVersions === true,
    identity.extractorVersion
  ).all<{ id: number }>();
  await supersedeFeatureRows(db, 'pair_features', identity.investigationId, (rows.results ?? []).map(({ id }) => id));
}

export async function prepareEventFeatureWrite(
  db: FeatureWriter,
  identity: EventFeatureIdentity,
  options: FeatureWritePolicyOptions = {}
): Promise<void> {
  const rows = await db.prepare(
    `SELECT id FROM event_features
     WHERE investigation_id = ?
       AND superseded_at IS NULL
       AND platform = ?
       AND account_identifier = ?
       AND event_timestamp = ?
       AND event_type = ?
       AND extractor_name = ?
       AND (? OR extractor_version = ?)`
  ).bind(
    identity.investigationId,
    identity.platform,
    identity.accountIdentifier,
    identity.eventTimestamp,
    identity.eventType,
    identity.extractorName,
    options.replacePriorVersions === true,
    identity.extractorVersion
  ).all<{ id: number }>();
  await supersedeFeatureRows(db, 'event_features', identity.investigationId, (rows.results ?? []).map(({ id }) => id));
}

/**
 * Count prior-version rows that would be superseded by replacePriorVersions.
 * Used by tests and diagnostics; not required on the write path.
 */
export async function countPriorAccountFeatureVersions(
  db: DatabaseClient,
  identity: Omit<AccountFeatureIdentity, 'extractorVersion'> & {
    extractorVersion: string;
  }
): Promise<number> {
  const res = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM account_features
       WHERE investigation_id = ?
         AND superseded_at IS NULL
         AND platform = ?
         AND account_identifier = ?
         AND feature_category = ?
         AND feature_name = ?
         AND extractor_name = ?
         AND extractor_version != ?`
    )
    .bind(
      identity.investigationId,
      identity.platform,
      identity.accountIdentifier,
      identity.featureCategory,
      identity.featureName,
      identity.extractorName,
      identity.extractorVersion
    )
    .first<{ n: number }>();
  return Number(res?.n ?? 0);
}
