/**
 * Pair extractor runner.
 *
 * Iterates ordered pairs of accounts in an investigation, loads each
 * account's required features from MySQL, calls each pair extractor's
 * extract() method, and writes the resulting features to pair_features
 * with provenance traced from the contributing account features.
 *
 * Structurally different from the account runner:
 *   - Iterates N*(N-1)/2 pairs (N = seed account count), not manifest entries
 *   - Reads from MySQL (account_features), not R2 (artifacts)
 *   - Provenance traced transitively through account_feature_provenance,
 *     since pair features derive from already-extracted account features
 *     which themselves derive from artifacts
 *
 * Reproducibility: each pair extractor run records the manifest hash at
 * run time (the same hash the account extractors saw). Rerunning with
 * the same manifest hash and the same input account features produces
 * the same pair feature rows.
 *
 * Platform handling (migration 0002): pair_features stores platform_a
 * and platform_b paired by index with account_a and account_b. The
 * runner resolves each candidate account's platform from seed_accounts
 * (or account_features as fallback) and threads platform_a / platform_b
 * through to writePairFeature.
 */

import { beginRun, completeExtractorRun, extractorStepKey, recordExtractorRunFailure } from './run-record';
import { loadActiveSeedAccounts } from '../investigations/seeds';
import { isCleanRun, pairInputState } from './run-state';
import {
  canonicalPlatformedPair,
} from '../schema/db-types';
import { packFeatureCell, readFeatureCell } from '../crypto/feature-cells';
import { ManifestStore } from '../archive/manifest';
import { withDatabaseConnection, type DatabaseClient } from '../db';
import type { PairFeatureExtractor, AccountFeatureMap } from './pair-types';
import type { ExtractedFeature } from './types';
import type { FeatureValue } from '../schema/db-types';
import { deriveStoredConfidence, worseConfidence, type StoredFeatureConfidence } from './confidence';
import {
  collectPairProvenance,
  loadFeatureProvenance,
  type FeatureProvenanceIndex,
} from './pair-provenance';
import {
  FEATURE_BATCH_ROWS,
  writePairFeatureBatch,
  type FeatureBatchRow,
} from './feature-batch';

export interface PairRunnerEnv {
  DB: DatabaseClient;
  ARCHIVE: R2Bucket;
}

export interface RunPairExtractorsOptions {
  investigationId: string;
  ingestJobId?: string;

  /**
   * Names this call inside an ingest Workflow step (#379). With it, each extractor's run is
   * keyed (`<stepKey>:<extractor>`): a replayed step skips a completed run and starts a new
   * attempt for an unfinished one (#543). Omit it for the inline path.
   */
  stepKey?: string;

  /** Optional: restrict to this subset of seed accounts. */
  accountFilter?: string[];

  /** Pair extractors to run, in order. */
  extractors: PairFeatureExtractor[];

  /** §6.1.2 explicit cross-version replace. Default false. */
  replacePriorVersions?: boolean;

  /** Per-investigation encryption key (§3.5 / #228). */
  encKey?: CryptoKey | null;
}

export interface PairExtractorRunResult {
  extractorName: string;
  extractorVersion: string;
  extractorRunId: number;
  accountCount: number;
  pairCount: number;
  outputFeatureCount: number;
  durationMs: number;
}

interface AccountFeatureRow {
  platform: string;
  account_identifier: string;
  feature_name: string;
  feature_value_text: string | null;
  feature_value_numeric: number | null;
  feature_value_json: string | null;
  account_feature_id: number;
  confidence_flag: string | null;
  run_status: string | null;
  run_error_message: string | null;
}

interface PlatformedAccount {
  account: string;
  platform: string;
}

function candidateKey(candidate: PlatformedAccount): string {
  return `${candidate.platform}\0${candidate.account}`;
}

function uniqueFeatureNames(names: ReadonlyArray<string>): string[] {
  return [...new Set(names)];
}

export function runPairExtractors(
  env: PairRunnerEnv,
  options: RunPairExtractorsOptions
): Promise<PairExtractorRunResult[]> {
  // One connection for the whole call (#378). Each batch still commits in its
  // own transaction, and no transaction stays open between batches.
  return withDatabaseConnection(env.DB, (db) => runPairExtractorsOnConnection({ ...env, DB: db }, options, env.DB));
}

async function runPairExtractorsOnConnection(
  env: PairRunnerEnv,
  options: RunPairExtractorsOptions,
  /** The unscoped client, for the failure record (see recordExtractorRunFailure). */
  enteringDb: DatabaseClient
): Promise<PairExtractorRunResult[]> {
  const manifest = new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId: options.investigationId,
    encKey: options.encKey ?? null,
  });
  const manifestHash = await manifest.manifestHash();
  if (!manifestHash) {
    throw new Error(
      'Cannot run pair extractors against empty manifest. Collect artifacts first.'
    );
  }

  // Determine the candidate account set, resolving platforms for each.
  // accountFilter takes the filter path (resolveAccountPlatforms); seed
  // path loads from seed_accounts directly.
  const candidatesWithPlatforms: PlatformedAccount[] =
    options.accountFilter && options.accountFilter.length > 0
      ? await resolveAccountPlatforms(
          env.DB,
          options.investigationId,
          [...new Set(options.accountFilter)].sort()
        )
      : await loadActiveSeedAccounts(env.DB, options.investigationId);

  if (candidatesWithPlatforms.length < 2) {
    throw new Error(
      `Pair extractors require at least 2 accounts; got ${candidatesWithPlatforms.length}`
    );
  }

  const results: PairExtractorRunResult[] = [];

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
      // Load required (+ optional context) features for all candidate
      // accounts, plus the account_feature row IDs for provenance tracing.
      const loadFeatureNames = uniqueFeatureNames([
        ...extractor.requiredAccountFeatures,
        ...(extractor.contextAccountFeatures ?? []),
      ]);
      const featureRows = await loadAccountFeatures(
        env.DB,
        options.investigationId,
        candidatesWithPlatforms,
        loadFeatureNames
      );

      // Group by platform+account: key → Map<feature_name, FeatureValue>
      const accountFeatures = new Map<string, AccountFeatureMap>();
      const accountFeatureIds = new Map<string, Map<string, number>>();
      // Stored flag of each account feature, so a pair feature built from a
      // thin sample is not stored sufficient (section 6.4.1; #510).
      const accountFlags = new Map<string, Map<string, StoredFeatureConfidence>>();
      // Features of each account whose row came from a run that is not clean (#546).
      const notClean = new Map<string, Set<string>>();
      const cellCtx = {
        key: options.encKey ?? null,
        investigationId: options.investigationId,
        column: 'account_features.value',
      };

      for (const row of featureRows) {
        const key = candidateKey({
          platform: row.platform,
          account: row.account_identifier,
        });
        const fv = await readFeatureCell(
          {
            feature_value_text: row.feature_value_text,
            feature_value_numeric: row.feature_value_numeric,
            feature_value_json: row.feature_value_json,
          },
          cellCtx
        );

        let acctMap = accountFeatures.get(key);
        if (!acctMap) {
          acctMap = new Map();
          accountFeatures.set(key, acctMap);
        }
        acctMap.set(row.feature_name, fv);

        let idMap = accountFeatureIds.get(key);
        if (!idMap) {
          idMap = new Map();
          accountFeatureIds.set(key, idMap);
        }
        idMap.set(row.feature_name, row.account_feature_id);

        if (!isCleanRun(row.run_status, row.run_error_message)) {
          let names = notClean.get(key);
          if (!names) {
            names = new Set();
            notClean.set(key, names);
          }
          names.add(row.feature_name);
        }

        if (
          row.confidence_flag === 'sufficient' ||
          row.confidence_flag === 'marginal' ||
          row.confidence_flag === 'insufficient'
        ) {
          let flagMap = accountFlags.get(key);
          if (!flagMap) {
            flagMap = new Map();
            accountFlags.set(key, flagMap);
          }
          flagMap.set(row.feature_name, row.confidence_flag);
        }
      }

      const ready = candidatesWithPlatforms.filter(candidate => {
        const key = candidateKey(candidate);
        const features = accountFeatures.get(key);
        if (!features) return false;
        return extractor.requiredAccountFeatures.every(name => features.has(name));
      });

      if (ready.length < 2) {
        // Not enough accounts have the needed features; finish empty.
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

      // buildContext may also need accounts that only contribute
      // contextAccountFeatures (e.g. control background corpus).
      const contextCandidates = candidatesWithPlatforms.filter(candidate => {
        const key = candidateKey(candidate);
        const features = accountFeatures.get(key);
        if (!features || features.size === 0) return false;
        if (extractor.requiredAccountFeatures.every(name => features.has(name))) {
          return true;
        }
        const ctxNames = extractor.contextAccountFeatures ?? [];
        return ctxNames.some(name => features.has(name));
      });

      // Build context once, if the extractor wants it.
      const controlFlags = await loadSeedControlFlags(
        env.DB,
        options.investigationId,
        contextCandidates
      );
      const seedAccountInputs = contextCandidates.map(candidate => ({
        account: candidate.account,
        features: accountFeatures.get(candidateKey(candidate))!,
        isControl: controlFlags.get(candidateKey(candidate)) ?? false,
      }));
      const context = extractor.buildContext
        ? extractor.buildContext(seedAccountInputs)
        : undefined;

      // The context is built from every row of every context candidate, so one
      // run that is not clean reaches the value of every pair (section 3.4).
      const sharedContextClean =
        context === undefined || contextCandidates.every(c => !notClean.has(candidateKey(c)));

      const contributingIds = new Map(ready.map((candidate) => {
        const key = candidateKey(candidate);
        const idMap = accountFeatureIds.get(key)!;
        const ids = extractor.requiredAccountFeatures.map(name => idMap.get(name)!);
        return [key, ids] as const;
      }));
      let provenance: FeatureProvenanceIndex | undefined;

      // Buffer rows and write them in bounded batches (#378). Each batch takes
      // the seal check once, in its own transaction (§3.1).
      const pending: FeatureBatchRow[] = [];
      const flushPending = async (): Promise<number> => {
        if (pending.length === 0) return 0;
        const rows = pending.splice(0, pending.length);
        return writePairFeatureBatch(env.DB, {
          investigationId: options.investigationId,
          ingestJobId: options.ingestJobId,
          extractorName: extractor.name,
          extractorVersion: extractor.version,
          extractorRunId,
          replacePriorVersions: options.replacePriorVersions,
        }, rows);
      };

      // Iterate canonical pairs (account + platform travel together).
      for (let i = 0; i < ready.length - 1; i++) {
        for (let j = i + 1; j < ready.length; j++) {
          const left = ready[i];
          const right = ready[j];
          const [canonLeft, canonRight] = canonicalPlatformedPair(left, right);
          const a = canonLeft.account;
          const b = canonRight.account;
          const platformA = canonLeft.platform;
          const platformB = canonRight.platform;
          const featuresA = accountFeatures.get(candidateKey(canonLeft))!;
          const featuresB = accountFeatures.get(candidateKey(canonRight))!;

          const pairFeatures = extractor.extract(a, b, featuresA, featuresB, context);
          if (pairFeatures.length === 0) {
            pairCount++;
            continue;
          }

          provenance ??= await loadFeatureProvenance(
            env.DB,
            'account',
            [...contributingIds.values()].flat()
          );
          const artifactHashes = collectPairProvenance(provenance, [
            ...contributingIds.get(candidateKey(canonLeft))!,
            ...contributingIds.get(candidateKey(canonRight))!,
          ]);

          // Worst stored flag among the required account features of both
          // accounts. It caps stylometric and temporal pair features only.
          let sampleFlag: StoredFeatureConfidence = 'sufficient';
          for (const side of [canonLeft, canonRight]) {
            const flagMap = accountFlags.get(candidateKey(side));
            for (const name of extractor.requiredAccountFeatures) {
              const f = flagMap?.get(name);
              if (f) sampleFlag = worseConfidence(sampleFlag, f);
            }
          }

          // Required rows of the two accounts are inputs. Their optional context
          // rows also reach extract(), and count as context.
          let inputsClean = true;
          let contextClean = sharedContextClean;
          for (const side of [canonLeft, canonRight]) {
            for (const name of notClean.get(candidateKey(side)) ?? []) {
              if (extractor.requiredAccountFeatures.includes(name)) inputsClean = false;
              else contextClean = false;
            }
          }
          const inputState = pairInputState(inputsClean, contextClean);

          for (const feature of pairFeatures) {
            const derived =
              feature.confidence ??
              deriveStoredConfidence(feature.category, feature.name, feature.value);
            pending.push({
              identity: [platformA, platformB, a, b, feature.category, feature.name],
              packed: await packFeatureCell(feature.value, {
                key: options.encKey ?? null,
                investigationId: options.investigationId,
                column: 'pair_features.value',
              }),
              confidenceFlag:
                feature.category === 'stylometric' || feature.category === 'temporal'
                  ? worseConfidence(derived, sampleFlag)
                  : derived,
              inputState,
              provenance: artifactHashes,
            });
          }
          if (pending.length >= FEATURE_BATCH_ROWS) {
            outputCount += await flushPending();
          }
          pairCount++;
        }
      }

      outputCount += await flushPending();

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
      await recordExtractorRunFailure(enteringDb, {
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

// ---------------------------------------------------------------------------
// MySQL helpers
// ---------------------------------------------------------------------------

/**
 * Resolve platforms for a caller-supplied list of account identifiers
 * (the accountFilter path). Two-pass resolution:
 *
 *   Pass 1: seed_accounts for the investigation (ignores removed_at,
 *           so historical seeds still resolve).
 *   Pass 2: account_features fallback for identifiers not in
 *           seed_accounts (e.g., accounts that were never seeded but
 *           have features extracted via another path).
 *
 * Throws if any identifier cannot be resolved in either pass; this is
 * a hard error rather than a silent drop because pair_features cannot
 * be written without a platform.
 */
async function resolveAccountPlatforms(
  db: DatabaseClient,
  investigationId: string,
  accounts: string[]
): Promise<PlatformedAccount[]> {
  if (accounts.length === 0) return [];

  const placeholders = accounts.map(() => '?').join(', ');

  // Pass 1: seed_accounts (any removed_at). Keep every (platform, account)
  // row so same-identifier cross-platform seeds are not collapsed.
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

  const out: PlatformedAccount[] = [];
  const seen = new Set<string>();
  const resolvedIds = new Set<string>();
  for (const row of seedRes.results ?? []) {
    const key = `${row.platform}\0${row.account_identifier}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolvedIds.add(row.account_identifier);
    out.push({ account: row.account_identifier, platform: row.platform });
  }

  // Pass 2: account_features fallback for any identifiers not yet resolved.
  const unresolved = accounts.filter(a => !resolvedIds.has(a));
  if (unresolved.length > 0) {
    const fbPlaceholders = unresolved.map(() => '?').join(', ');
    const fbRes = await db
      .prepare(
        `SELECT DISTINCT account_identifier, platform
         FROM account_features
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

  // Hard error on still-unresolved identifiers.
  const stillUnresolved = accounts.filter(a => !resolvedIds.has(a));
  if (stillUnresolved.length > 0) {
    throw new Error(
      `Cannot resolve platform for accounts in investigation '${investigationId}': ` +
        `[${stillUnresolved.join(', ')}]. ` +
        `Account must exist in seed_accounts (current or historical) or in ` +
        `account_features for the investigation.`
    );
  }

  return out;
}

async function loadAccountFeatures(
  db: DatabaseClient,
  investigationId: string,
  candidates: PlatformedAccount[],
  featureNames: ReadonlyArray<string>
): Promise<AccountFeatureRow[]> {
  if (candidates.length === 0 || featureNames.length === 0) return [];

  const tuplePh = candidates.map(() => '(?, ?)').join(', ');
  const namePh = featureNames.map(() => '?').join(', ');

  // One statement, so each row and the state of its run are one snapshot (#546).
  const sql = `
    SELECT
      af.platform,
      af.account_identifier,
      af.feature_name,
      af.feature_value_text,
      af.feature_value_numeric,
      af.feature_value_json,
      af.id AS account_feature_id,
      af.confidence_flag,
      er.status AS run_status,
      er.error_message AS run_error_message
    FROM account_features af
    LEFT JOIN extractor_runs er
      ON er.id = af.extractor_run_id AND er.investigation_id = af.investigation_id
    WHERE af.investigation_id = ?
      AND af.superseded_at IS NULL
      AND (af.platform, af.account_identifier) IN (${tuplePh})
      AND af.feature_name IN (${namePh})
    ORDER BY af.platform, af.account_identifier, af.feature_name, af.extracted_at DESC
  `;

  const bindings: unknown[] = [
    investigationId,
    ...candidates.flatMap(c => [c.platform, c.account]),
    ...featureNames,
  ];
  const res = await db.prepare(sql).bind(...bindings).all<AccountFeatureRow>();

  const seen = new Set<string>();
  const deduped: AccountFeatureRow[] = [];
  for (const row of res.results ?? []) {
    const key = `${row.platform}|${row.account_identifier}|${row.feature_name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(row);
  }
  return deduped;
}

/** Control flags by account, where the account is platform and identifier (#561). */
async function loadSeedControlFlags(
  db: DatabaseClient,
  investigationId: string,
  accounts: ReadonlyArray<PlatformedAccount>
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
    out.set(
      candidateKey({ platform: row.platform, account: row.account_identifier }),
      row.is_control === 1
    );
  }
  return out;
}
