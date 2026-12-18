/**
 * Event extractor runner.
 *
 * Reads manifest entries, runs event extractors, and writes
 * event_features rows with provenance. Mirrors the account runner
 * (§3.4 reproducibility: manifest hash recorded per extractor run).
 */

import { beginRun, extractorStepKey } from './run-record';
import { openArchiveStore } from '../archive/store';
import { ManifestStore } from '../archive/manifest';
import type { DatabaseClient } from '../db';
import { packTextCell } from '../crypto/feature-cells';
import { inferPlatform } from './platform';
import type { EventFeatureExtractor, ExtractedEvent } from './event-types';
import {
  prepareEventFeatureWrite,
  withFeatureWriteTransaction,
} from './feature-write-policy';
import { selectManifestEntriesForExtraction } from '../ingest/recollection';

export interface EventRunnerEnv {
  DB: DatabaseClient;
  ARCHIVE: R2Bucket;
}

export interface RunEventExtractorsOptions {
  investigationId: string;
  ingestJobId?: string;

  /**
   * Names this call inside an ingest Workflow step (#379). With it, each extractor's run is
   * keyed (`<stepKey>:<extractor>`): a replayed step skips a completed run and redoes an
   * unfinished one without active duplicates. Omit it for the inline path.
   */
  stepKey?: string;
  accountFilter?: string[];
  extractors: EventFeatureExtractor[];
  /** §6.1.2 explicit cross-version replace. Default false. */
  replacePriorVersions?: boolean;
  /** Per-investigation encryption key (§3.5 / #228). */
  encKey?: CryptoKey | null;
}

export interface EventExtractorRunResult {
  extractorName: string;
  extractorVersion: string;
  extractorRunId: number;
  inputArtifactCount: number;
  outputEventCount: number;
  durationMs: number;
}

interface PendingEvent {
  account: string;
  platform: string;
  event: ExtractedEvent;
  artifactHash: string;
}

export async function runEventExtractors(
  env: EventRunnerEnv,
  options: RunEventExtractorsOptions
): Promise<EventExtractorRunResult[]> {
  const archive = openArchiveStore(env.ARCHIVE, options.investigationId, options.encKey);
  const manifest = new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId: options.investigationId,
    encKey: options.encKey ?? null,
  });

  // One read: the stored hash is of the bytes whose entries the run extracts.
  const snapshot = await manifest.snapshot({
      investigationId: options.investigationId,
      status: 'present',
    });
  if (!snapshot.present) {
    throw new Error(
      'Cannot run event extractors against empty manifest. Collect artifacts first.'
    );
  }
  const manifestHash = snapshot.sha256;

  const entries = selectManifestEntriesForExtraction(snapshot.entries);

  const results: EventExtractorRunResult[] = [];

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
        results.push({ extractorName: extractor.name, extractorVersion: extractor.version, extractorRunId: begun.id, inputArtifactCount: begun.inputArtifactCount, outputEventCount: begun.outputFeatureCount, durationMs: 0 });

      continue;

    }

    const extractorRunId = begun.id;
    let inputCount = 0;
    let outputCount = 0;
    let unknownPlatformCount = 0;
    let missingArtifactCount = 0;

    try {
      const pendingEvents: PendingEvent[] = [];
      const engagementPositions = new Map<string, number>();
      for (const entry of entries) {
        if (!entry.account) continue;
        if (
          options.accountFilter &&
          !options.accountFilter.includes(entry.account)
        ) {
          continue;
        }
        if (extractor.filterEntry && !extractor.filterEntry(entry)) continue;

        // getForEntry resolves the storage extension from the entry's
        // mimeType so writer '.json' objects are found (#108).
        const artifact = await archive.getForEntry(entry);
        if (!artifact) {
          missingArtifactCount++;
          continue;
        }

        inputCount++;
        const events = extractor.extract({
          bytes: artifact.bytes,
          entry,
          mimeType: entry.mimeType,
        });

        const platform = inferPlatform(entry);
        if (platform === 'unknown') unknownPlatformCount++;

        for (const event of events) {
          const pending = { account: entry.account, platform, event, artifactHash: entry.hash };
          const { source_post_id: sourcePostId, engagement_target_key: target } = event.eventData;
          if (typeof sourcePostId === 'string' && sourcePostId && typeof target === 'string') {
            const key = JSON.stringify([platform, entry.account, event.eventType, sourcePostId, target]);
            const previous = engagementPositions.get(key);
            if (previous !== undefined) {
              pendingEvents[previous] = pending;
              continue;
            }
            engagementPositions.set(key, pendingEvents.length);
          }
          pendingEvents.push(pending);
        }
      }

      if (pendingEvents.length > 0) {
        await withFeatureWriteTransaction(env.DB, options.investigationId, options.ingestJobId, async (db) => {
          const prepared = new Set<string>();
          for (const item of pendingEvents) {
            const { account, platform, event } = item;
            const key = JSON.stringify([platform, account, event.eventTimestamp, event.eventType]);
            if (!prepared.has(key)) {
              // §4.4.3 and §4.4.4: distinct engagements can share a timestamp.
              // Apply the §6.1.2 version policy once for each group of writes.
              await prepareEventFeatureWrite(db, {
                investigationId: options.investigationId,
                platform,
                accountIdentifier: account,
                eventTimestamp: event.eventTimestamp,
                eventType: event.eventType,
                extractorName: extractor.name,
                extractorVersion: extractor.version,
              }, { replacePriorVersions: options.replacePriorVersions });
              prepared.add(key);
            }
            await writeEventFeature(db, {
              ...item,
              investigationId: options.investigationId,
              extractorName: extractor.name,
              extractorVersion: extractor.version,
              extractorRunId,
              encKey: options.encKey ?? null,
            });
          }
        });
        outputCount = pendingEvents.length;
      }

      const completedAt = new Date().toISOString();
      const configurationJson =
        unknownPlatformCount > 0
          ? JSON.stringify({ unknown_platform_artifact_count: unknownPlatformCount })
          : null;
      // A miss on a filter-passing entry means a manifest-present artifact
      // is absent from the archive (#108): mark the run 'partial' + record
      // the count rather than completing silently with fewer inputs.
      const runStatus = missingArtifactCount > 0 ? 'partial' : 'completed';
      const missingNote =
        missingArtifactCount > 0
          ? `${missingArtifactCount} artifact(s) referenced by the manifest were not found in the archive (possible archive key mismatch)`
          : null;
      await env.DB.prepare(
        `UPDATE extractor_runs SET
           completed_at = ?, status = ?,
           input_artifact_count = ?, output_feature_count = ?,
           configuration_json = COALESCE(?, configuration_json),
           error_message = ?
         WHERE id = ? AND status = 'running'`
      )
        .bind(completedAt, runStatus, inputCount, outputCount, configurationJson, missingNote, extractorRunId)
        .run();

      results.push({
        extractorName: extractor.name,
        extractorVersion: extractor.version,
        extractorRunId,
        inputArtifactCount: inputCount,
        outputEventCount: outputCount,
        durationMs: Date.now() - startMs,
      });
    } catch (err) {
      const completedAt = new Date().toISOString();
      const message = err instanceof Error ? err.message : String(err);
      await env.DB.prepare(
        `UPDATE extractor_runs SET
           completed_at = ?, status = 'failed',
           input_artifact_count = ?, output_feature_count = ?,
           error_message = ?
         WHERE id = ? AND status = 'running'`
      )
        .bind(completedAt, inputCount, outputCount, message, extractorRunId)
        .run();
      throw err;
    }
  }

  return results;
}

async function writeEventFeature(
  db: Pick<DatabaseClient, 'prepare'>,
  params: PendingEvent & {
    investigationId: string;
    extractorName: string;
    extractorVersion: string;
    extractorRunId: number;
    encKey?: CryptoKey | null;
  }
): Promise<void> {
  const extractedAt = new Date().toISOString();
  const eventDataJson = await packTextCell(JSON.stringify(params.event.eventData), {
    key: params.encKey ?? null,
    investigationId: params.investigationId,
    column: 'event_features.event_data_json',
  });

  const result = await db
    .prepare(
      `INSERT INTO event_features (
         investigation_id, platform, account_identifier,
         event_timestamp, event_type, event_data_json,
         extracted_at, extractor_name, extractor_version, extractor_run_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      params.investigationId,
      params.platform,
      params.account,
      params.event.eventTimestamp,
      params.event.eventType,
      eventDataJson,
      extractedAt,
      params.extractorName,
      params.extractorVersion,
      params.extractorRunId
    )
    .run();

  const eventFeatureId = result.meta.last_row_id as number;

  await db
    .prepare(
      `INSERT INTO event_feature_provenance (
         event_feature_id, artifact_hash, manifest_entry_hash
       ) VALUES (?, ?, ?)`
    )
    .bind(eventFeatureId, params.artifactHash, params.artifactHash)
    .run();
}
