/**
 * MySQL seeding helpers for tests.
 */
import type { ConfidenceBand, FeatureValue } from '../../implementation/schema/db-types';
import {
  isCanonicalPlatformedPairOrder,
  packFeatureValue,
} from '../../implementation/schema/db-types';
import type { DatabaseClient } from '../../implementation/db';
import {
  generateAccessToken,
  hashAccessToken,
} from '../../implementation/investigations/access';
import {
  CRYPTO_VERSION,
  computeKeyCheck,
  deriveInvestigationKey,
} from '../../implementation/crypto/investigation-key';

// ---------------------------------------------------------------------------
// Investigation
// ---------------------------------------------------------------------------

export interface CreateInvestigationOpts {
  id: string;
  name?: string;
  description?: string;
  status?: 'active' | 'archived' | 'sealed' | 'purging';
  metadata?: Record<string, unknown>;
  /** Plaintext capability token; generated when omitted. */
  accessToken?: string;
  /**
   * When true, create an encrypted investigation (§3.5): stamp crypto_version
   * + key_check exactly as the production create path does, and return the
   * derived key. Default false = legacy plaintext investigation.
   */
  encrypted?: boolean;
  /** Archive generation (migration 0019); a random one is stamped when omitted. */
  archiveGeneration?: string;
}

export interface CreateInvestigationResult {
  id: string;
  accessToken: string;
  /** Derived encryption key when `encrypted` was set; otherwise null. */
  encKey: CryptoKey | null;
}

export async function createInvestigation(
  db: DatabaseClient,
  opts: CreateInvestigationOpts
): Promise<CreateInvestigationResult> {
  const now = new Date().toISOString();
  const accessToken = opts.accessToken ?? generateAccessToken();
  const accessTokenHash = await hashAccessToken(accessToken);

  let encKey: CryptoKey | null = null;
  let cryptoVersion: string | null = null;
  let keyCheck: string | null = null;
  if (opts.encrypted) {
    encKey = await deriveInvestigationKey(accessToken, opts.id);
    cryptoVersion = CRYPTO_VERSION;
    keyCheck = await computeKeyCheck(encKey);
  }

  await db
    .prepare(
      `INSERT INTO investigations (
         id, name, description, status, created_at, updated_at, metadata_json,
         access_token_hash, crypto_version, key_check, archive_generation
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.id,
      opts.name ?? `Test investigation ${opts.id}`,
      opts.description ?? null,
      opts.status ?? 'active',
      now,
      now,
      opts.metadata ? JSON.stringify(opts.metadata) : null,
      accessTokenHash,
      cryptoVersion,
      keyCheck,
      opts.archiveGeneration ?? crypto.randomUUID()
    )
    .run();
  return { id: opts.id, accessToken, encKey };
}

// ---------------------------------------------------------------------------
// Seed accounts
// ---------------------------------------------------------------------------

export interface AddSeedAccountOpts {
  investigationId: string;
  platform: string;
  account: string;
  basisStatement?: string;
  addedBy?: string;
}

export async function addSeedAccount(
  db: DatabaseClient,
  opts: AddSeedAccountOpts
): Promise<number> {
  const res = await db
    .prepare(
      `INSERT INTO seed_accounts (
         investigation_id, platform, account_identifier, basis_statement,
         added_at, added_by
       ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.investigationId,
      opts.platform,
      opts.account,
      opts.basisStatement ?? `seeded for test (${opts.account})`,
      new Date().toISOString(),
      opts.addedBy ?? 'test'
    )
    .run();
  return res.meta.last_row_id as number;
}

// ---------------------------------------------------------------------------
// Extractor runs
// ---------------------------------------------------------------------------

export interface StartExtractorRunOpts {
  investigationId: string;
  extractorName: string;
  extractorVersion?: string;
  manifestHash?: string;
  status?: 'running' | 'completed' | 'failed' | 'partial';
  errorMessage?: string | null;
}

export async function startExtractorRun(
  db: DatabaseClient,
  opts: StartExtractorRunOpts
): Promise<number> {
  const now = new Date().toISOString();
  const status = opts.status ?? 'completed';
  const completedAt = status === 'running' ? null : now;
  const res = await db
    .prepare(
      `INSERT INTO extractor_runs (
         investigation_id, extractor_name, extractor_version,
         manifest_hash_at_run, started_at, completed_at, status,
         error_message
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.investigationId,
      opts.extractorName,
      opts.extractorVersion ?? '1.0.0',
      opts.manifestHash ?? TEST_MANIFEST_HASH,
      now,
      completedAt,
      status,
      opts.errorMessage ?? null
    )
    .run();
  return res.meta.last_row_id as number;
}

// ---------------------------------------------------------------------------
// Features
// ---------------------------------------------------------------------------

export interface InsertAccountFeatureOpts {
  investigationId: string;
  platform: string;
  account: string;
  category: string;
  name: string;
  value: FeatureValue;
  extractorName?: string;
  extractorVersion?: string;
  extractorRunId?: number;
  /** Stored section 6.4.1 flag; null when omitted. */
  confidenceFlag?: 'sufficient' | 'marginal' | 'insufficient';
  /** If provided, insert a provenance row pointing at this artifact hash. */
  artifactHashes?: string[];
}

export async function insertAccountFeature(
  db: DatabaseClient,
  opts: InsertAccountFeatureOpts
): Promise<number> {
  const packed = packFeatureValue(opts.value);
  const res = await db
    .prepare(
      `INSERT INTO account_features (
         investigation_id, platform, account_identifier,
         feature_category, feature_name,
         feature_value_text, feature_value_numeric, feature_value_json,
         extracted_at, extractor_name, extractor_version, extractor_run_id,
         confidence_flag
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.investigationId,
      opts.platform,
      opts.account,
      opts.category,
      opts.name,
      packed.feature_value_text,
      packed.feature_value_numeric,
      packed.feature_value_json,
      new Date().toISOString(),
      opts.extractorName ?? 'test_extractor',
      opts.extractorVersion ?? '1.0.0',
      opts.extractorRunId ?? null,
      opts.confidenceFlag ?? null
    )
    .run();
  const id = res.meta.last_row_id as number;
  for (const hash of opts.artifactHashes ?? []) {
    await db
      .prepare(
        `INSERT INTO account_feature_provenance (account_feature_id, artifact_hash)
         VALUES (?, ?)`
      )
      .bind(id, hash)
      .run();
  }
  return id;
}

export interface InsertPairFeatureOpts {
  investigationId: string;
  platformA: string;
  platformB: string;
  accountA: string;
  accountB: string;
  category: string;
  name: string;
  value: FeatureValue;
  extractorName?: string;
  extractorVersion?: string;
  extractorRunId?: number;
  artifactHashes?: string[];
}

export async function insertPairFeature(
  db: DatabaseClient,
  opts: InsertPairFeatureOpts
): Promise<number> {
  // Schema CHECK (migration 0011): (account_a, platform_a) < (account_b, platform_b).
  if (
    !isCanonicalPlatformedPairOrder(
      opts.accountA,
      opts.platformA,
      opts.accountB,
      opts.platformB
    )
  ) {
    throw new Error(
      `insertPairFeature requires canonical (account, platform) order; got ` +
        `${opts.platformA}:${opts.accountA} vs ${opts.platformB}:${opts.accountB}.`
    );
  }
  const packed = packFeatureValue(opts.value);
  const res = await db
    .prepare(
      `INSERT INTO pair_features (
         investigation_id, platform_a, platform_b, account_a, account_b,
         feature_category, feature_name,
         feature_value_text, feature_value_numeric, feature_value_json,
         extracted_at, extractor_name, extractor_version, extractor_run_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.investigationId,
      opts.platformA,
      opts.platformB,
      opts.accountA,
      opts.accountB,
      opts.category,
      opts.name,
      packed.feature_value_text,
      packed.feature_value_numeric,
      packed.feature_value_json,
      new Date().toISOString(),
      opts.extractorName ?? 'test_extractor',
      opts.extractorVersion ?? '1.0.0',
      opts.extractorRunId ?? null
    )
    .run();
  const id = res.meta.last_row_id as number;
  for (const hash of opts.artifactHashes ?? []) {
    await db
      .prepare(
        `INSERT INTO pair_feature_provenance (pair_feature_id, artifact_hash)
         VALUES (?, ?)`
      )
      .bind(id, hash)
      .run();
  }
  return id;
}

// ---------------------------------------------------------------------------
// Attribution runs (read helper for assertions)
// ---------------------------------------------------------------------------

export interface AttributionRunSnapshot {
  id: number;
  investigation_id: string;
  account_a: string;
  account_b: string;
  platform_a: string;
  platform_b: string;
  model_name: string;
  model_version: string;
  reasoning_prompt_version: string;
  input_feature_count: number;
  confidence_band: ConfidenceBand;
  output_summary: string;
  output_json: string;
  started_at: string;
  completed_at: string;
  manifest_hash_at_run: string;
}

export async function readAttributionRuns(
  db: DatabaseClient,
  investigationId: string
): Promise<AttributionRunSnapshot[]> {
  const res = await db
    .prepare(
      `SELECT * FROM attribution_runs WHERE investigation_id = ? ORDER BY id ASC`
    )
    .bind(investigationId)
    .all<AttributionRunSnapshot>();
  return res.results ?? [];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Deterministic 64-hex-char manifest hash for use across tests. */
export const TEST_MANIFEST_HASH =
  'a'.repeat(64);

/**
 * A client that forwards to `db` but is not a MysqlDatabase, so
 * withDatabaseConnection leaves it alone. Tests that spy on `prepare` or
 * `withTransaction` of the client they pass in use it, because a scoped
 * connection is a different object (#378).
 */
export function unscoped(db: DatabaseClient): DatabaseClient {
  return {
    prepare: (sql) => db.prepare(sql),
    withTransaction: (run) => db.withTransaction(run),
  };
}
