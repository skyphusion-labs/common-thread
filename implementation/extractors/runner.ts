/**
 * Extractor runner.
 *
 * Reads manifest entries for an investigation, runs one or more
 * extractors against each entry's archived artifact, and writes the
 * resulting features (with provenance) to MySQL.
 *
 * Also writes an extractor_runs row recording the manifest hash at
 * run time, supporting the methodology's reproducibility commitment
 * (§3.4): rerunning an extractor against the same manifest hash
 * should produce the same feature rows (modulo timestamps).
 */

import { beginRun, extractorStepKey } from './run-record';
import { openArchiveStore } from '../archive/store';
import { ManifestStore } from '../archive/manifest';
import { withDatabaseConnection, type DatabaseClient } from '../db';
import { packFeatureCell } from '../crypto/feature-cells';
import { inferPlatform } from './platform';
import type { AccountFeatureExtractor, ExtractedFeature } from './types';
import { storedConfidencesForAccountBatch } from './confidence';
import type { FeatureWritePolicyOptions } from './feature-write-policy';
import { writeAccountFeatureBatch, type FeatureBatchRow } from './feature-batch';
import { selectManifestEntriesForExtraction } from '../ingest/recollection';

export interface RunnerEnv {
  DB: DatabaseClient;
  ARCHIVE: R2Bucket;
}

export interface RunAccountExtractorsOptions {
  investigationId: string;
  ingestJobId?: string;

  /**
   * Names this call inside an ingest Workflow step (#379). With it, each extractor's run is
   * keyed (`<stepKey>:<extractor>`): a replayed step skips a completed run and redoes an
   * unfinished one without active duplicates. Omit it for the inline path.
   */
  stepKey?: string;

  /** Optional: only process artifacts for these accounts. */
  accountFilter?: string[];

  /** Extractors to run, in order. */
  extractors: AccountFeatureExtractor[];

  /** Optional collection diagnostics keyed by the extractor that records them. */
  configurationByExtractor?: ReadonlyMap<string, Record<string, unknown>>;

  /**
   * §6.1.2: when true, supersede prior-version rows for the same logical feature
   * before writing. Default false (prior versions remain).
   */
  replacePriorVersions?: boolean;

  /**
   * Per-investigation encryption key (§3.5 / #228). When set, feature values
   * are packed as encrypted cells. Null/omitted = legacy plaintext write.
   */
  encKey?: CryptoKey | null;
}

export interface ExtractorRunResult {
  extractorName: string;
  extractorVersion: string;
  extractorRunId: number;
  inputArtifactCount: number;
  outputFeatureCount: number;
  durationMs: number;
}

/**
 * Run a set of account-feature extractors over an investigation's manifest.
 *
 * For each extractor:
 *   1. Insert an extractor_runs row with status='running' and the current
 *      manifest hash.
 *   2. For each manifest entry that the extractor's filterEntry accepts:
 *      a. Read the artifact bytes from R2.
 *      b. Call extract() to produce feature rows.
 *      c. Write each feature row to account_features.
 *      d. Write provenance rows to account_feature_provenance.
 *   3. Update the extractor_runs row to status='completed' with counts.
 *
 * If any step fails, the extractor_runs row is marked status='failed'
 * with an error message. Partial work is preserved (rows already written
 * are not rolled back), consistent with the methodology's preference for
 * append-only behavior.
 */
export function runAccountExtractors(
  env: RunnerEnv,
  options: RunAccountExtractorsOptions
): Promise<ExtractorRunResult[]> {
  // One connection for the whole call (#378). Each batch still commits in its
  // own transaction, and no transaction stays open between batches.
  return withDatabaseConnection(env.DB, (db) => runAccountExtractorsOnConnection({ ...env, DB: db }, options));
}

async function runAccountExtractorsOnConnection(
  env: RunnerEnv,
  options: RunAccountExtractorsOptions
): Promise<ExtractorRunResult[]> {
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
      'Cannot run extractors against empty manifest. Collect artifacts first.'
    );
  }
  const manifestHash = snapshot.sha256;

  const entries = selectManifestEntriesForExtraction(snapshot.entries);

  const results: ExtractorRunResult[] = [];

  for (const extractor of options.extractors) {
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    const runConfiguration = options.configurationByExtractor?.get(extractor.name);
    const begun = await beginRun(env.DB, {
      investigationId: options.investigationId,
      ingestJobId: options.ingestJobId,
      extractorName: extractor.name,
      extractorVersion: extractor.version,
      manifestHash,
      startedAt,
      configuration: runConfiguration,
    }, extractorStepKey(options.stepKey, extractor.name));
    if (begun.state === 'done') {
        results.push({ extractorName: extractor.name, extractorVersion: extractor.version, extractorRunId: begun.id, inputArtifactCount: begun.inputArtifactCount, outputFeatureCount: begun.outputFeatureCount, durationMs: 0 });
      continue;
    }
    const extractorRunId = begun.id;

    let inputCount = 0;
    let outputCount = 0;
    let unknownPlatformCount = 0;
    let missingArtifactCount = 0;

    try {
      for (const entry of entries) {
        if (!entry.account) continue;
        if (
          options.accountFilter &&
          !options.accountFilter.includes(entry.account)
        ) {
          continue;
        }

        // Pre-filter on manifest entry metadata
        if (extractor.filterEntry && !extractor.filterEntry(entry)) continue;

        // Read artifact bytes from R2 (with integrity verification).
        // getForEntry resolves the storage-path extension from the entry's
        // mimeType so writer '.json' objects are found (#108).
        const artifact = await archive.getForEntry(entry);
        if (!artifact) {
          // Entry passed the extractor filter but its artifact is absent
          // from the archive: a real archive/key error, not a silent skip.
          missingArtifactCount++;
          continue;
        }

        inputCount++;

        // Extract features
        const features = extractor.extract({
          bytes: artifact.bytes,
          entry,
          mimeType: entry.mimeType,
        });

        // Write features + provenance
        const platform = inferPlatform(entry);
        if (platform === 'unknown') unknownPlatformCount++;

        // One batch per artifact: its features share an account, a platform and
        // a provenance row. The batch takes the seal check once (§3.1; #378).
        outputCount += await writeAccountFeatures(env.DB, {
          investigationId: options.investigationId,
          ingestJobId: options.ingestJobId,
          account: entry.account,
          platform,
          features,
          extractorName: extractor.name,
          extractorVersion: extractor.version,
          extractorRunId,
          artifactHash: entry.hash,
          manifestEntryHash: entry.hash,
          replacePriorVersions: options.replacePriorVersions,
          encKey: options.encKey ?? null,
        });
      }

      const completedAt = new Date().toISOString();
      const configurationJson =
        unknownPlatformCount > 0
          ? JSON.stringify({ ...runConfiguration, unknown_platform_artifact_count: unknownPlatformCount })
          : null;
      // A miss on a filter-passing entry means an artifact the manifest
      // lists as present is not in the archive (#108). Surface it loudly:
      // mark the run 'partial' and record the count, instead of completing
      // silently with fewer inputs, so a 100% silent feature loss cannot
      // recur unnoticed.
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
        outputFeatureCount: outputCount,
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

async function writeAccountFeatures(
  db: DatabaseClient,
  params: {
    investigationId: string;
    ingestJobId?: string;
    account: string;
    platform: string;
    features: ExtractedFeature[];
    extractorName: string;
    extractorVersion: string;
    extractorRunId: number;
    artifactHash: string;
    manifestEntryHash?: string;
    encKey?: CryptoKey | null;
  } & FeatureWritePolicyOptions
): Promise<number> {
  const rows: FeatureBatchRow[] = [];
  // Sample size caps every stylometric and temporal flag (section 6.4.1; #510).
  const flags = storedConfidencesForAccountBatch(params.features);
  for (const [i, feature] of params.features.entries()) {
    rows.push({
      identity: [params.platform, params.account, feature.category, feature.name],
      packed: await packFeatureCell(feature.value, {
        key: params.encKey ?? null,
        investigationId: params.investigationId,
        column: 'account_features.value',
      }),
      confidenceFlag: flags[i],
      provenance: [{
        artifact_hash: params.artifactHash,
        manifest_entry_hash: params.manifestEntryHash ?? null,
      }],
    });
  }
  return writeAccountFeatureBatch(db, params, rows);
}
