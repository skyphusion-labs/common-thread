/**
 * Engagement pair extractor runner.
 *
 * Loads event_features rows written by engagement event extractors,
 * runs §4.4.3 / §4.4.4 pair extractors, and writes pair_features with
 * provenance traced through event_feature_provenance.
 */

import { beginRun, completeExtractorRun, extractorStepKey, recordExtractorRunFailure } from './run-record';
import { loadActiveSeedAccounts } from '../investigations/seeds';
import { isCleanRun, pairInputState, type PairInputState } from './run-state';
import { actorKey, withoutActorKeys } from './actor-key';
import type { FeatureValue } from '../schema/db-types';
import {
  canonicalPlatformedPair,
} from '../schema/db-types';
import { packFeatureCell, readTextCell } from '../crypto/feature-cells';
import { ManifestStore } from '../archive/manifest';
import type { DatabaseClient } from '../db';
import type {
  EngagementEventRecord,
  EngagementPairFeatureExtractor,
} from './event-types';
import type { ExtractedFeature } from './types';
import { parseEngagementEventData } from './network/engagement-parse';
import {
  collectPairProvenance,
  insertPairProvenance,
  loadFeatureProvenance,
  type ArtifactProvenance,
  type FeatureProvenanceIndex,
} from './pair-provenance';
import {
  preparePairFeatureWrite,
  withFeatureWriteTransaction,
  type FeatureWritePolicyOptions,
} from './feature-write-policy';

export interface EngagementPairRunnerEnv {
  DB: DatabaseClient;
  ARCHIVE: R2Bucket;
}

export interface RunEngagementPairExtractorsOptions {
  investigationId: string;
  ingestJobId?: string;

  /**
   * Names this call inside an ingest Workflow step (#379). With it, each extractor's run is
   * keyed (`<stepKey>:<extractor>`): a replayed step skips a completed run and starts a new
   * attempt for an unfinished one (#543). Omit it for the inline path.
   */
  stepKey?: string;
  accountFilter?: string[];
  extractors: EngagementPairFeatureExtractor[];
  /** §6.1.2 explicit cross-version replace. Default false. */
  replacePriorVersions?: boolean;
  /** Per-investigation encryption key (§3.5 / #228). */
  encKey?: CryptoKey | null;
}

export interface EngagementPairExtractorRunResult {
  extractorName: string;
  extractorVersion: string;
  extractorRunId: number;
  accountCount: number;
  pairCount: number;
  outputFeatureCount: number;
  durationMs: number;
}

interface EventFeatureRow {
  id: number;
  platform: string;
  account_identifier: string;
  event_timestamp: string;
  event_type: string;
  event_data_json: string | null;
  run_status: string | null;
  run_error_message: string | null;
}


export async function runEngagementPairExtractors(
  env: EngagementPairRunnerEnv,
  options: RunEngagementPairExtractorsOptions
): Promise<EngagementPairExtractorRunResult[]> {
  const manifest = new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId: options.investigationId,
    encKey: options.encKey ?? null,
  });
  const manifestHash = await manifest.manifestHash();
  if (!manifestHash) {
    throw new Error(
      'Cannot run engagement pair extractors against empty manifest. Collect artifacts first.'
    );
  }

  const candidatesWithPlatforms =
    options.accountFilter && options.accountFilter.length > 0
      ? await resolveAccountPlatforms(
          env.DB,
          options.investigationId,
          [...new Set(options.accountFilter)].sort()
        )
      : await loadActiveSeedAccounts(env.DB, options.investigationId);

  if (candidatesWithPlatforms.length < 2) {
    throw new Error(
      `Engagement pair extractors require at least 2 accounts; got ${candidatesWithPlatforms.length}`
    );
  }

  const accountsByKey = new Map(
    candidatesWithPlatforms.map(cp => [actorKey(cp.platform, cp.account), cp])
  );
  const candidates = [...accountsByKey.keys()];
  const platforms = new Set(candidatesWithPlatforms.map(cp => cp.platform));
  const results: EngagementPairExtractorRunResult[] = [];

  for (const extractor of options.extractors) {
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    const begun = await beginRun(env.DB, {
      investigationId: options.investigationId,
      ingestJobId: options.ingestJobId,
      extractorName: extractor.name,
      extractorVersion: extractor.version,
      manifestHash,
      startedAt,
    }, extractorStepKey(options.stepKey, extractor.name));

    if (begun.state === 'done') {
        results.push({ extractorName: extractor.name, extractorVersion: extractor.version, extractorRunId: begun.id, accountCount: 0, pairCount: 0, outputFeatureCount: begun.outputFeatureCount, durationMs: 0 });

      continue;

    }

    const extractorRunId = begun.id;

    let pairCount = 0;
    let outputCount = 0;

    try {
      const eventRows = await loadEngagementEvents(
        env.DB,
        options.investigationId,
        candidatesWithPlatforms,
        extractor.requiredEventTypes
      );

      const eventsByAccount = new Map<string, EngagementEventRecord[]>();
      const eventIdsByAccount = new Map<string, number[]>();
      // Accounts with an event row from a run that is not clean (#546).
      const notClean = new Set<string>();

      const eventCellCtx = {
        key: options.encKey ?? null,
        investigationId: options.investigationId,
        column: 'event_features.event_data_json',
      };

      for (const row of eventRows) {
        const eventData = await readTextCell(row.event_data_json, eventCellCtx);
        const parsed = parseEngagementEventData(row.event_type, eventData);
        if (!parsed) continue;

        const tsMs = Date.parse(row.event_timestamp);
        if (!Number.isFinite(tsMs)) continue;

        const key = actorKey(row.platform, row.account_identifier);
        if (!isCleanRun(row.run_status, row.run_error_message)) notClean.add(key);

        const record: EngagementEventRecord = {
          account: key,
          platform: row.platform,
          eventFeatureId: row.id,
          timestampMs: tsMs,
          eventTimestamp: row.event_timestamp,
          eventType: parsed.engagement_kind,
          targetPostId: parsed.target_post_id,
          // An engagement and its target are on the same platform.
          targetAuthor: actorKey(row.platform, parsed.target_author),
          engagementTargetKey: actorKey(row.platform, parsed.engagement_target_key),
          sourcePostId: parsed.source_post_id,
          conversationId: parsed.conversation_id ?? null,
        };

        let list = eventsByAccount.get(key);
        if (!list) {
          list = [];
          eventsByAccount.set(key, list);
        }
        list.push(record);

        let ids = eventIdsByAccount.get(key);
        if (!ids) {
          ids = [];
          eventIdsByAccount.set(key, ids);
        }
        ids.push(row.id);
      }

      const ready = candidates.filter(acct => {
        const evs = eventsByAccount.get(acct);
        return evs && evs.length > 0;
      });

      if (ready.length < 2) {
        await completeExtractorRun(env.DB, {
          id: extractorRunId,
          investigationId: options.investigationId,
          ingestJobId: options.ingestJobId,
          inputCount: 0,
          outputCount: 0,
        });
        results.push({
          extractorName: extractor.name,
          extractorVersion: extractor.version,
          extractorRunId,
          accountCount: ready.length,
          pairCount: 0,
          outputFeatureCount: 0,
          durationMs: Date.now() - startMs,
        });
        continue;
      }

      const controlFlags = await loadSeedControlFlags(
        env.DB,
        options.investigationId,
        ready.map(key => accountsByKey.get(key)!)
      );
      const seedInputs = ready.map(acct => ({
        account: acct,
        events: eventsByAccount.get(acct)!,
        isControl: controlFlags.get(acct) ?? false,
      }));
      const context = extractor.buildContext ? extractor.buildContext(seedInputs) : undefined;
      // The context is built from the events of every ready account.
      const sharedContextClean =
        context === undefined || ready.every(key => !notClean.has(key));
      let provenance: FeatureProvenanceIndex | undefined;

      for (let i = 0; i < ready.length - 1; i++) {
        for (let j = i + 1; j < ready.length; j++) {
          const [canonLeft, canonRight] = canonicalPlatformedPair(
            accountsByKey.get(ready[i])!,
            accountsByKey.get(ready[j])!
          );
          const a = actorKey(canonLeft.platform, canonLeft.account);
          const b = actorKey(canonRight.platform, canonRight.account);

          const pairFeatures = extractor.extract(
            a,
            b,
            eventsByAccount.get(a)!,
            eventsByAccount.get(b)!,
            context
          );

          pairCount++;

          if (pairFeatures.length === 0) continue;

          provenance ??= await loadFeatureProvenance(
            env.DB,
            'event',
            ready.flatMap(account => eventIdsByAccount.get(account) ?? [])
          );
          const artifactHashes = collectPairProvenance(provenance, [
            ...(eventIdsByAccount.get(a) ?? []),
            ...(eventIdsByAccount.get(b) ?? []),
          ]);

          const inputState = pairInputState(
            !notClean.has(a) && !notClean.has(b),
            sharedContextClean
          );

          for (const feature of pairFeatures) {
            await writePairFeature(env.DB, {
              investigationId: options.investigationId,
              ingestJobId: options.ingestJobId,
              platformA: canonLeft.platform,
              platformB: canonRight.platform,
              accountA: canonLeft.account,
              accountB: canonRight.account,
              feature: {
                ...feature,
                value: withoutActorKeys(feature.value, platforms) as FeatureValue,
              },
              inputState,
              extractorName: extractor.name,
              extractorVersion: extractor.version,
              extractorRunId,
              artifactHashes,
              replacePriorVersions: options.replacePriorVersions,
              encKey: options.encKey ?? null,
            });
            outputCount++;
          }
        }
      }

      await completeExtractorRun(env.DB, {
        id: extractorRunId,
        investigationId: options.investigationId,
        ingestJobId: options.ingestJobId,
        inputCount: pairCount,
        outputCount,
      });

      results.push({
        extractorName: extractor.name,
        extractorVersion: extractor.version,
        extractorRunId,
        accountCount: ready.length,
        pairCount,
        outputFeatureCount: outputCount,
        durationMs: Date.now() - startMs,
      });
    } catch (err) {
      await recordExtractorRunFailure(env.DB, {
        id: extractorRunId,
        investigationId: options.investigationId,
        inputCount: pairCount,
        outputCount,
      }, err);
      throw err;
    }
  }

  return results;
}

async function resolveAccountPlatforms(
  db: DatabaseClient,
  investigationId: string,
  accounts: string[]
): Promise<Array<{ account: string; platform: string }>> {
  if (accounts.length === 0) return [];

  const placeholders = accounts.map(() => '?').join(', ');
  const seedRes = await db
    .prepare(
      `SELECT DISTINCT account_identifier, platform
       FROM seed_accounts
       WHERE investigation_id = ?
         AND account_identifier IN (${placeholders})
       ORDER BY account_identifier ASC, platform ASC`
    )
    .bind(investigationId, ...accounts)
    .all<{ account_identifier: string; platform: string }>();

  const out: Array<{ account: string; platform: string }> = [];
  const seen = new Set<string>();
  const resolvedIds = new Set<string>();
  for (const row of seedRes.results ?? []) {
    const key = `${row.platform}\0${row.account_identifier}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolvedIds.add(row.account_identifier);
    out.push({ account: row.account_identifier, platform: row.platform });
  }

  const unresolved = accounts.filter(a => !resolvedIds.has(a));
  if (unresolved.length > 0) {
    const fbPlaceholders = unresolved.map(() => '?').join(', ');
    const fbRes = await db
      .prepare(
        `SELECT DISTINCT account_identifier, platform
         FROM event_features
         WHERE investigation_id = ?
           AND superseded_at IS NULL
           AND account_identifier IN (${fbPlaceholders})
         ORDER BY account_identifier ASC, platform ASC`
      )
      .bind(investigationId, ...unresolved)
      .all<{ account_identifier: string; platform: string }>();

    for (const row of fbRes.results ?? []) {
      const key = `${row.platform}\0${row.account_identifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      resolvedIds.add(row.account_identifier);
      out.push({ account: row.account_identifier, platform: row.platform });
    }
  }

  const stillUnresolved = accounts.filter(a => !resolvedIds.has(a));
  if (stillUnresolved.length > 0) {
    throw new Error(
      `Cannot resolve platform for accounts in investigation '${investigationId}': ` +
        `[${stillUnresolved.join(', ')}].`
    );
  }

  return out;
}

async function loadEngagementEvents(
  db: DatabaseClient,
  investigationId: string,
  accounts: ReadonlyArray<{ platform: string; account: string }>,
  eventTypes: ReadonlyArray<string>
): Promise<EventFeatureRow[]> {
  if (accounts.length === 0 || eventTypes.length === 0) return [];

  const acctPh = accounts.map(() => '(?, ?)').join(', ');
  const typePh = eventTypes.map(() => '?').join(', ');

  // One statement, so each event and the state of its run are one snapshot (#546).
  const res = await db
    .prepare(
      `SELECT ef.id, ef.platform, ef.account_identifier, ef.event_timestamp, ef.event_type,
              ef.event_data_json, er.status AS run_status, er.error_message AS run_error_message
       FROM event_features ef
       LEFT JOIN extractor_runs er
         ON er.id = ef.extractor_run_id AND er.investigation_id = ef.investigation_id
       WHERE ef.investigation_id = ?
         AND ef.superseded_at IS NULL
         AND (ef.platform, ef.account_identifier) IN (${acctPh})
         AND ef.event_type IN (${typePh})
       ORDER BY ef.event_timestamp ASC`
    )
    .bind(investigationId, ...accounts.flatMap(a => [a.platform, a.account]), ...eventTypes)
    .all<EventFeatureRow>();

  return res.results ?? [];
}

async function writePairFeature(
  db: DatabaseClient,
  params: {
    investigationId: string;
    ingestJobId?: string;
    platformA: string;
    platformB: string;
    accountA: string;
    accountB: string;
    feature: ExtractedFeature;
    extractorName: string;
    extractorVersion: string;
    extractorRunId: number;
    artifactHashes: ArtifactProvenance[];
    encKey?: CryptoKey | null;
    inputState: PairInputState;
  } & FeatureWritePolicyOptions
): Promise<void> {
  const packed = await packFeatureCell(params.feature.value, {
    key: params.encKey ?? null,
    investigationId: params.investigationId,
    column: 'pair_features.value',
  });
  const extractedAt = new Date().toISOString();

  await withFeatureWriteTransaction(db, params.investigationId, params.ingestJobId, params.extractorRunId, async (transaction) => {
    await preparePairFeatureWrite(
      transaction,
      {
        investigationId: params.investigationId,
        platformA: params.platformA,
        platformB: params.platformB,
        accountA: params.accountA,
        accountB: params.accountB,
        featureCategory: params.feature.category,
        featureName: params.feature.name,
        extractorName: params.extractorName,
        extractorVersion: params.extractorVersion,
      },
      { replacePriorVersions: params.replacePriorVersions }
    );

    const result = await transaction
      .prepare(
        `INSERT INTO pair_features (
           investigation_id, platform_a, platform_b, account_a, account_b,
           feature_category, feature_name,
           feature_value_text, feature_value_numeric, feature_value_json,
           extracted_at, extractor_name, extractor_version, extractor_run_id, input_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        params.investigationId,
        params.platformA,
        params.platformB,
        params.accountA,
        params.accountB,
        params.feature.category,
        params.feature.name,
        packed.feature_value_text,
        packed.feature_value_numeric,
        packed.feature_value_json,
        extractedAt,
        params.extractorName,
        params.extractorVersion,
        params.extractorRunId,
        params.inputState
      )
      .run();

    const pairFeatureId = result.meta.last_row_id as number;

    await insertPairProvenance(transaction, pairFeatureId, params.artifactHashes);
  });
}

async function loadSeedControlFlags(
  db: DatabaseClient,
  investigationId: string,
  accounts: ReadonlyArray<{ platform: string; account: string }>
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (accounts.length === 0) return out;

  const placeholders = accounts.map(() => '(?, ?)').join(', ');
  const res = await db
    .prepare(
      `SELECT platform, account_identifier, MAX(is_control) AS is_control
       FROM seed_accounts
       WHERE investigation_id = ?
         AND removed_at IS NULL
         AND (platform, account_identifier) IN (${placeholders})
       GROUP BY platform, account_identifier`
    )
    .bind(investigationId, ...accounts.flatMap(a => [a.platform, a.account]))
    .all<{ platform: string; account_identifier: string; is_control: number }>();

  for (const row of res.results ?? []) {
    out.set(actorKey(row.platform, row.account_identifier), row.is_control === 1);
  }
  return out;
}
