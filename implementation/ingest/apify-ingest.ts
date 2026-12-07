// implementation/ingest/apify-ingest.ts

import { readCommittedRow, resolveDatabase, type DatabaseClient } from '../db';
import { errorCodes } from '../error-codes';
import { JOB_UTC_TIMESTAMP_SQL, withJobHeartbeat } from '../workers/job-recovery';
import { GENERIC_JOB_ERROR } from '../workers/job-error';
import type { IngestJobHandoff } from './handoff';
import { sealInvestigationKeyForVpcHandoff } from '../crypto/investigation-key';
import { dispatchIngestJob } from './dispatch';
import { ingestArchiveStoreFor } from './manifest-env';
import { lockActiveInvestigation } from '../investigations/write-guard';
import {
  parseApifyTwitterItems,
  extractAllHandlesFromApifyTwitter,
} from './apify-twitter-parser';
import { runTwitterIngestPipeline } from './pipeline';
import { completeIngestJob, failIngestJob } from './jobs';
import { platformBatches } from './platform-adapters';
import {
  dominantProvider as detectDominant,
  splitApifyPayload,
  type DetectedPlatform,
} from './platform-detect';
import type { Env } from '../workers/index';
export {
  TWITTER_ACCOUNT_EXTRACTORS,
  TWITTER_PAIR_EXTRACTORS,
  TWITTER_EVENT_EXTRACTORS,
  TWITTER_ENGAGEMENT_PAIR_EXTRACTORS,
} from './twitter-extractors';

import type { ApifyIngestResult } from './apify-ingest-types';

interface IngestOptions {
  encKey?: CryptoKey | null;
  /** Access token for sealing VPC handoff material (#246). */
  accessToken?: string;
  /** The capability accepted by the upload request. Keep it in request memory. */
  expectedAccessTokenHash?: string;
}

async function registerIngestJob(db: DatabaseClient, job: {
  investigationId: string;
  jobId: string;
  provider: DetectedPlatform | 'mixed';
  itemCount: number;
  rawHash: string;
  now: string;
  useVpc: boolean;
  expectedAccessTokenHash?: string;
}): Promise<void> {
  await db.withTransaction(async tx => {
    // Paper §3.1. Bind the upload to the original investigation before writing.
    await lockActiveInvestigation(tx, job.investigationId, job.expectedAccessTokenHash);
    await tx.prepare(
      `INSERT INTO ingest_jobs
       (job_id, investigation_id, provider, status, item_count, manifest_hashes, raw_file_hashes, created_at, started_at, heartbeat_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, IF(?, NULL, ${JOB_UTC_TIMESTAMP_SQL}))`
    ).bind(
      job.jobId, job.investigationId, job.provider, job.useVpc ? 'queued' : 'running',
      job.itemCount, JSON.stringify([]), JSON.stringify([job.rawHash]), job.now,
      job.useVpc ? null : job.now, job.useVpc,
    ).run();
  });
}

function vpcIngestEnabled(env: Env): boolean {
  return Boolean(env.VPC_INGEST && env.INGEST_WORKER_URL && env.INGEST_SECRET);
}

/**
 * Thrown when an encrypted investigation would have been ingested without a
 * request-scoped key (would write plaintext features / basis). Callers map
 * this to HTTP 400/503 as appropriate.
 */
export class EncryptedIngestKeyRequiredError extends Error {
  override name = 'EncryptedIngestKeyRequiredError';
  constructor(investigationId: string) {
    super(
      `Investigation ${investigationId} is encrypted at rest; ingest requires the request-scoped encryption key (key-on-dispatch or inline).`
    );
  }
}

async function prepareVpcKeyMaterial(
  env: Env,
  investigationId: string,
  isEncrypted: boolean,
  accessToken?: string
): Promise<string | undefined> {
  // Paper §3.5: encrypt the handoff before tracking the queued job.
  if (accessToken && env.INGEST_SECRET) {
    return sealInvestigationKeyForVpcHandoff(accessToken, investigationId, env.INGEST_SECRET);
  }
  if (isEncrypted) throw new EncryptedIngestKeyRequiredError(investigationId);
  return undefined;
}

async function recordIngestFailure<T>(
  db: DatabaseClient,
  jobId: string,
  status: 'queued' | 'running',
  run: () => Promise<T>
): Promise<T> {
  try {
    return status === 'running' ? await withJobHeartbeat(db, 'ingest_jobs', jobId, run) : await run();
  } catch (error) {
    await failIngestJob(db, jobId, GENERIC_JOB_ERROR, status).catch((recordError) => {
      console.error('Could not record ingest failure:', JSON.stringify(errorCodes(recordError)));
    });
    throw error;
  }
}

async function dispatchQueuedIngest(env: Env, db: DatabaseClient, handoff: IngestJobHandoff): Promise<void> {
  await recordIngestFailure(db, handoff.jobId, 'queued', async () => {
    const response = await dispatchIngestJob(env, handoff);
    if (!response.ok) throw new Error(`Ingest worker dispatch failed: ${response.status}`);
  });
}

/**
 * Ingest an Apify Twitter export.
 *
 * Production (VPC_INGEST configured): archive raw JSON once, enqueue job,
 * dispatch to the self-hosted extraction container, return immediately.
 *
 * Encrypted investigations (#246 / §3.5): VPC dispatch is allowed when the
 * request-scoped key is present; raw key material is sent only in the VPC
 * handoff body (never written to ingest_jobs). Missing key on crypto_version
 * investigations fails closed.
 *
 * Local dev / no VPC: full pipeline inline.
 */
export async function ingestApifyTwitter(
  env: Env,
  investigationId: string,
  payload: unknown,
  options?: IngestOptions
): Promise<ApifyIngestResult> {
  const encKey = options?.encKey ?? null;
  const accessToken = options?.accessToken;
  const expectedAccessTokenHash = options?.expectedAccessTokenHash;
  const detected = detectDominant(splitApifyPayload(payload));
  if (detected && detected !== 'twitter') throw new ApifyPlatformMismatchError('twitter');
  const parsedTweets = parseApifyTwitterItems(payload);
  const handles = extractAllHandlesFromApifyTwitter(payload);
  const now = new Date().toISOString();
  const jobId = `job_${crypto.randomUUID()}`;

  // crypto_version is the durable encryption flag. Read COMMITTED (not the
  // Hyperdrive query cache): the container talks to MySQL primary and will
  // fail closed if we skip key material because a cached read said "plaintext"
  // while the row is already encrypted (#246 live miss 2026-08-04).
  const inv = await readCommittedRow<{ crypto_version: string | null }>(
    env.DB,
    'SELECT crypto_version FROM investigations WHERE id = ?',
    [investigationId]
  );
  // Also treat a present request-scoped key as encrypted (create always encrypts
  // now; belt against any remaining replica lag on crypto_version).
  const isEncrypted = Boolean(inv?.crypto_version) || Boolean(encKey);
  if (isEncrypted && !encKey) {
    throw new EncryptedIngestKeyRequiredError(investigationId);
  }

  const useVpc = vpcIngestEnabled(env);
  const encryptionKeyMaterial = useVpc
    ? await prepareVpcKeyMaterial(env, investigationId, isEncrypted, accessToken)
    : undefined;
  const db = resolveDatabase(env.DB);
  const archive = ingestArchiveStoreFor(env.ARCHIVE, investigationId, encKey, db, expectedAccessTokenHash);
  const rawBytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
  const { hash: rawHash } = await archive.put(rawBytes, {
    mimeType: 'application/json',
    extension: 'json',
  });

  await registerIngestJob(db, {
    jobId, investigationId, provider: 'twitter', itemCount: parsedTweets.length, rawHash, now, useVpc, expectedAccessTokenHash,
  });

  if (useVpc) {
    await dispatchQueuedIngest(env, db, {
      jobId,
      investigationId,
      provider: 'twitter',
      rawFileHash: rawHash,
      itemCount: parsedTweets.length,
      accounts: handles,
      manifestAppendBaseUrl: env.PUBLIC_API_BASE_URL
        ? `${env.PUBLIC_API_BASE_URL.replace(/\/$/, '')}/internal/manifest`
        : undefined,
      encryptionKeyMaterial,
    });

    return {
      investigationId,
      rawPayloadHash: rawHash,
      tweetsProcessed: parsedTweets.length,
      uniqueAccounts: handles.length,
      artifactsCreated: 0,
      seedsRegistered: 0,
      jobId,
      delegatedToContainer: true,
      extractorsRan: false,
    };
  }

  const result = await recordIngestFailure(db, jobId, 'running', () => runTwitterIngestPipeline(
    { db, archive: env.ARCHIVE, manifestCoordinator: env.MANIFEST_COORDINATOR },
    {
      investigationId,
      payload,
      rawHash,
      jobId,
      parsedTweets,
      requireRunningJob: true,
      expectedAccessTokenHash,
      handles,
      now,
      encKey,
    }
  ));

  return { ...result, delegatedToContainer: false };
}

export class EmptyApifyIngestError extends Error {
  override name = 'EmptyApifyIngestError';
  constructor() {
    super('No supported social items found in the upload');
  }
}

export class ApifyPlatformMismatchError extends Error {
  override name = 'ApifyPlatformMismatchError';
  constructor(platform: DetectedPlatform) {
    super(`This route accepts only ${platform} exports. Use /ingest/apify to auto-detect platforms.`);
  }
}

export async function ingestApify(
  env: Env,
  investigationId: string,
  payload: unknown,
  options?: IngestOptions
): Promise<ApifyIngestResult> {
  const split = splitApifyPayload(payload);
  const provider = detectDominant(split);
  if (!provider) throw new EmptyApifyIngestError();
  if (provider === 'twitter') {
    return ingestApifyTwitter(env, investigationId, split.twitter, options);
  }
  return ingestApifyExport(env, investigationId, payload, provider, options);
}

export async function ingestApifyPlatform(
  platform: DetectedPlatform,
  env: Env,
  investigationId: string,
  payload: unknown,
  options?: IngestOptions
): Promise<ApifyIngestResult> {
  if (platform === 'twitter') {
    return ingestApifyTwitter(env, investigationId, payload, options);
  }
  return ingestApifyExport(env, investigationId, payload, platform, options);
}

async function ingestApifyExport(
  env: Env,
  investigationId: string,
  payload: unknown,
  provider: Exclude<DetectedPlatform, 'twitter'> | 'mixed',
  options?: IngestOptions
): Promise<ApifyIngestResult> {
  const encKey = options?.encKey ?? null;
  const accessToken = options?.accessToken;
  const expectedAccessTokenHash = options?.expectedAccessTokenHash;
  const split = splitApifyPayload(payload);
  const detected = detectDominant(split);
  if (!detected) throw new EmptyApifyIngestError();
  // Paper §5.3 and §5.4.3: validate the platform before archiving or assigning
  // platform-specific collection metadata.
  if (provider !== 'mixed' && detected !== provider) {
    throw new ApifyPlatformMismatchError(provider);
  }
  const batches = platformBatches(split);
  const handles = batches.flatMap(({ adapter, payload }) => adapter.handles(payload));
  const itemCount = batches.reduce((count, { payload }) => count + payload.length, 0);
  const now = new Date().toISOString();
  const jobId = `job_${crypto.randomUUID()}`;

  const inv = await readCommittedRow<{ crypto_version: string | null }>(
    env.DB,
    'SELECT crypto_version FROM investigations WHERE id = ?',
    [investigationId]
  );
  const isEncrypted = Boolean(inv?.crypto_version) || Boolean(encKey);
  if (isEncrypted && !encKey) {
    throw new EncryptedIngestKeyRequiredError(investigationId);
  }

  const useVpc = vpcIngestEnabled(env);
  const encryptionKeyMaterial = useVpc
    ? await prepareVpcKeyMaterial(env, investigationId, isEncrypted, accessToken)
    : undefined;
  const db = resolveDatabase(env.DB);
  const archive = ingestArchiveStoreFor(env.ARCHIVE, investigationId, encKey, db, expectedAccessTokenHash);
  const rawBytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
  const { hash: rawHash } = await archive.put(rawBytes, {
    mimeType: 'application/json',
    extension: 'json',
  });

  await registerIngestJob(db, {
    jobId, investigationId, provider, itemCount, rawHash, now, useVpc, expectedAccessTokenHash,
  });

  if (useVpc) {
    await dispatchQueuedIngest(env, db, {
      jobId,
      investigationId,
      provider,
      rawFileHash: rawHash,
      itemCount,
      accounts: handles,
      manifestAppendBaseUrl: env.PUBLIC_API_BASE_URL
        ? `${env.PUBLIC_API_BASE_URL.replace(/\/$/, '')}/internal/manifest`
        : undefined,
      encryptionKeyMaterial,
    });

    return {
      investigationId,
      rawPayloadHash: rawHash,
      tweetsProcessed: itemCount,
      uniqueAccounts: handles.length,
      artifactsCreated: 0,
      seedsRegistered: 0,
      jobId,
      delegatedToContainer: true,
      extractorsRan: false,
    };
  }

  return recordIngestFailure(db, jobId, 'running', () => runInlineApifyExport({
    env, db, investigationId, batches, rawHash, jobId, now, encKey, expectedAccessTokenHash,
  }));
}

async function runInlineApifyExport(options: {
  env: Env;
  db: DatabaseClient;
  investigationId: string;
  batches: ReturnType<typeof platformBatches>;
  rawHash: string;
  jobId: string;
  now: string;
  encKey: CryptoKey | null;
  expectedAccessTokenHash?: string;
}): Promise<ApifyIngestResult> {
  const { env, db, investigationId, batches, rawHash, jobId, now, encKey, expectedAccessTokenHash } = options;
  const pipelineEnv = {
    db,
    archive: env.ARCHIVE,
    manifestCoordinator: env.MANIFEST_COORDINATOR,
  };
  const skipComplete = batches.length > 1;
  const results: ApifyIngestResult[] = [];
  for (const { adapter, payload } of batches) {
    results.push(await adapter.run(pipelineEnv, {
      investigationId, payload, rawHash, jobId, now, encKey, expectedAccessTokenHash,
      skipComplete, requireRunningJob: true,
    }));
  }

  if (skipComplete) {
    await completeIngestJob(db, jobId, []);
  }

  return mergeIngestResults(investigationId, rawHash, jobId, results);
}

function mergeIngestResults(
  investigationId: string,
  rawHash: string,
  jobId: string,
  results: ApifyIngestResult[]
): ApifyIngestResult {
  const merged: ApifyIngestResult = {
    investigationId,
    rawPayloadHash: rawHash,
    tweetsProcessed: 0,
    uniqueAccounts: 0,
    artifactsCreated: 0,
    seedsRegistered: 0,
    jobId,
    delegatedToContainer: false,
    extractorsRan: results.some((r) => r.extractorsRan),
    accountExtractorRuns: [],
    pairExtractorRuns: [],
  };
  const accounts = new Set<string>();
  for (const r of results) {
    merged.tweetsProcessed += r.tweetsProcessed;
    merged.artifactsCreated += r.artifactsCreated;
    merged.seedsRegistered += r.seedsRegistered;
    if (Array.isArray(r.accountExtractorRuns)) {
      merged.accountExtractorRuns = [
        ...(merged.accountExtractorRuns as unknown[]),
        ...r.accountExtractorRuns,
      ];
    }
    if (Array.isArray(r.pairExtractorRuns)) {
      merged.pairExtractorRuns = [
        ...(merged.pairExtractorRuns as unknown[]),
        ...r.pairExtractorRuns,
      ];
    }
  }
  merged.uniqueAccounts = results.reduce((n, r) => n + r.uniqueAccounts, 0);
  void accounts;
  return merged;
}
