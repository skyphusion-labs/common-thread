// implementation/ingest/apify-ingest.ts

import { readCommittedRow, resolveDatabase, type DatabaseClient, type TransactionHandle } from '../db';
import { errorCodes } from '../error-codes';
import { JOB_UTC_TIMESTAMP_SQL, withJobHeartbeat } from '../workers/job-recovery';
import { GENERIC_JOB_ERROR } from '../workers/job-error';
import { ingestWorkflowEnabled, startIngestWorkflow } from './enqueue';
import { guardInvestigationWrite, ingestArchiveStoreFor } from './manifest-env';
import { lockActiveInvestigation } from '../investigations/write-guard';
import { parseApifyTwitterItems } from './apify-twitter-parser';
import { runTwitterIngestPipeline } from './pipeline';
import { completeIngestJob, failIngestJob } from './jobs';
import { APIFY_PLATFORM_ADAPTERS, platformBatches } from './platform-adapters';
import {
  dominantProvider as detectDominant,
  splitApifyPayload,
  splitValidatedApifyRun,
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
import { sha256 } from '../archive/hash';
import { ApifyRunImportError, loadApifyImportScope, type ApifyImportProvenance, type ApifyRunSelection } from './apify-run-import';

interface CompletedApifyRun {
  provenance: ApifyImportProvenance;
  scope: string;
  selection: ApifyRunSelection;
}

interface IngestOptions {
  encKey?: CryptoKey | null;
  /** Access token for the Workflow key handoff (#379). Never stored. */
  accessToken?: string;
  /** The capability accepted by the upload request. Keep it in request memory. */
  expectedAccessTokenHash?: string;
  completedApifyRun?: CompletedApifyRun;
}

interface IngestJobRegistration {
  investigationId: string;
  jobId: string;
  provider: DetectedPlatform | 'mixed';
  itemCount: number;
  rawHash: string;
  now: string;
  /** True when a Workflow instance runs the job: the row starts queued. */
  queued: boolean;
  expectedAccessTokenHash?: string;
}

async function insertIngestJob(tx: TransactionHandle, job: IngestJobRegistration): Promise<void> {
  await tx.prepare(
    `INSERT INTO ingest_jobs
     (job_id, investigation_id, provider, status, item_count, manifest_hashes, raw_file_hashes, created_at, started_at, heartbeat_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, IF(?, NULL, ${JOB_UTC_TIMESTAMP_SQL}))`
  ).bind(
    job.jobId, job.investigationId, job.provider, job.queued ? 'queued' : 'running',
    job.itemCount, JSON.stringify([]), JSON.stringify([job.rawHash]), job.now,
    job.queued ? null : job.now, job.queued,
  ).run();
}

async function registerIngestJob(db: DatabaseClient, job: IngestJobRegistration): Promise<void> {
  await db.withTransaction(async tx => {
    // Paper §3.1. Bind the upload to the original investigation before writing.
    await lockActiveInvestigation(tx, job.investigationId, job.expectedAccessTokenHash);
    await insertIngestJob(tx, job);
  });
}

export async function completedApifyJobId(investigationId: string, generation: string, runId: string) {
  return 'apify_run_' + await sha256(new TextEncoder().encode(JSON.stringify([investigationId, generation, runId])));
}

const MAX_COMPLETED_APIFY_ATTEMPTS = 10;

/**
 * Find the job that owns a completed-run import. A failed job never blocks a
 * retry: the next attempt gets a fresh, deterministic job ID (so a Workflow
 * instance ID is never reused) and the failed row stays as the audit record.
 * Queued, running and completed jobs still dedupe.
 */
export async function resolveCompletedApifyJob(
  tx: TransactionHandle, investigationId: string, generation: string, runId: string,
) {
  const base = await completedApifyJobId(investigationId, generation, runId);
  for (let attempt = 0; attempt < MAX_COMPLETED_APIFY_ATTEMPTS; attempt++) {
    const jobId = attempt === 0
      ? base
      : 'apify_run_' + await sha256(new TextEncoder().encode(JSON.stringify([base, 'retry', attempt])));
    const existing = await readCompletedApifyJob(tx, investigationId, jobId);
    if (!existing || existing.status !== 'failed') return { jobId, existing };
  }
  throw new ApifyRunImportError('apify_retry_limit', 409, 'This run failed to import too many times. Use a new run.');
}

export async function readCompletedApifyJob(tx: TransactionHandle, investigationId: string, jobId: string) {
  return tx.prepare('SELECT raw_file_hashes, status FROM ingest_jobs WHERE investigation_id = ? AND job_id = ?')
    .bind(investigationId, jobId).first<{ raw_file_hashes: string; status: string }>();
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
      `Investigation ${investigationId} is encrypted at rest; ingest requires the request-scoped encryption key and, for a Workflow, WORKFLOW_HANDOFF_SECRET.`
    );
  }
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

/**
 * Ingest an Apify Twitter export.
 *
 * Production (INGEST_WORKFLOW bound, #379): archive the raw JSON once, queue the
 * job, start an IngestWorkflow instance, return immediately.
 *
 * Encrypted investigations (§3.5): the instance gets the key as a sealed blob in
 * its params (docs/ENCRYPTION-AT-REST.md, "Workflow instance state"); the blob is
 * dead when the job ends. A missing key, or a missing WORKFLOW_HANDOFF_SECRET,
 * on an encrypted investigation fails closed before anything is stored.
 *
 * Local dev, no binding: full pipeline inline.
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
  const detected = options?.completedApifyRun?.provenance.platform ?? detectDominant(splitApifyPayload(payload));
  if (detected && detected !== 'twitter') throw new ApifyPlatformMismatchError('twitter');
  const parsedTweets = parseApifyTwitterItems(payload);
  const handles = APIFY_PLATFORM_ADAPTERS.twitter.handles(payload, options?.completedApifyRun?.provenance);
  const now = new Date().toISOString();
  const completedRun = options?.completedApifyRun;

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

  const useWorkflow = ingestWorkflowEnabled(env);
  // Paper §3.5: refuse before the export is stored or the job tracked.
  if (useWorkflow && isEncrypted && (!accessToken || !env.WORKFLOW_HANDOFF_SECRET)) {
    throw new EncryptedIngestKeyRequiredError(investigationId);
  }
  const db = resolveDatabase(env.DB);
  const { jobId, rawHash, replayed } = await archiveAndRegister(env, db, encKey, payload, {
    investigationId, provider: 'twitter', itemCount: completedRun && Array.isArray(payload) ? payload.length : parsedTweets.length,
    now, queued: useWorkflow, expectedAccessTokenHash,
  }, completedRun);
  if (replayed) return replayedResult(investigationId, jobId, rawHash);

  if (useWorkflow) {
    await startIngestWorkflow(env, db, {
      jobId, investigationId, encryptedWith: isEncrypted ? { accessToken: accessToken! } : undefined,
    });
    return {
      investigationId,
      rawPayloadHash: rawHash,
      tweetsProcessed: parsedTweets.length,
      uniqueAccounts: handles.length,
      artifactsCreated: 0,
      seedsRegistered: 0,
      jobId,
      delegatedToWorkflow: true,
      extractorsRan: false,
    };
  }

  const result = await recordIngestFailure(db, jobId, 'running', () => runTwitterIngestPipeline(
    { db, archive: env.ARCHIVE, manifestCoordinator: env.MANIFEST_COORDINATOR },
    {
      investigationId,
      payload,
      rawHash,
      apifyRun: completedRun?.provenance,
      jobId,
      parsedTweets,
      requireRunningJob: true,
      expectedAccessTokenHash,
      handles,
      now,
      encKey,
    }
  ));

  return { ...result, delegatedToWorkflow: false };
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

async function archiveAndRegister(
  env: Env, db: DatabaseClient, encKey: CryptoKey | null, payload: unknown,
  job: Omit<IngestJobRegistration, 'jobId' | 'rawHash'>, completedRun?: CompletedApifyRun,
) {
  const storedPayload = completedRun ? { items: payload, apify_run: completedRun.provenance } : payload;
  const rawBytes = new TextEncoder().encode(JSON.stringify(storedPayload, null, 2));
  if (!completedRun) {
    const jobId = `job_${crypto.randomUUID()}`;
    const archive = ingestArchiveStoreFor(env.ARCHIVE, job.investigationId, encKey, db, job.expectedAccessTokenHash);
    const { hash: rawHash } = await archive.put(rawBytes, { mimeType: 'application/json', extension: 'json' });
    await registerIngestJob(db, { ...job, jobId, rawHash });
    return { jobId, rawHash, replayed: false };
  }
  return guardInvestigationWrite(db, job.investigationId, job.expectedAccessTokenHash)(async (generation, tx) => {
    const { jobId, existing } = await resolveCompletedApifyJob(tx, job.investigationId, generation, completedRun.provenance.run_id);
    if (existing) {
      const [rawHash] = JSON.parse(existing.raw_file_hashes) as string[];
      return { jobId, rawHash, replayed: true };
    }
    const scope = await loadApifyImportScope(tx, job.investigationId, encKey, completedRun.selection);
    if (scope.identity !== completedRun.scope) {
      throw new ApifyRunImportError('stale_apify_preview', 409, 'The investigation scope changed. Review the import again.');
    }
    // Use the lock already held here to serialize archive registration with
    // duplicate imports and the seal (§3.1). A second archive guard would
    // try to take the same lock on another connection.
    const archive = ingestArchiveStoreFor(env.ARCHIVE, job.investigationId, encKey, undefined);
    const { hash: rawHash } = await archive.put(rawBytes, { mimeType: 'application/json', extension: 'json' });
    await insertIngestJob(tx, { ...job, jobId, rawHash });
    return { jobId, rawHash, replayed: false };
  });
}

function replayedResult(investigationId: string, jobId: string, rawHash: string): ApifyIngestResult {
  return {
    investigationId, jobId, rawPayloadHash: rawHash, replayed: true,
    tweetsProcessed: 0, uniqueAccounts: 0, artifactsCreated: 0, seedsRegistered: 0, extractorsRan: false,
  };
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
  const completedRun = options?.completedApifyRun;
  const split = completedRun ? splitValidatedApifyRun(payload, completedRun.provenance.platform) : splitApifyPayload(payload);
  const detected = detectDominant(split);
  if (!detected) throw new EmptyApifyIngestError();
  // Paper §5.3 and §5.4.3: validate the platform before archiving or assigning
  // platform-specific collection metadata.
  if (provider !== 'mixed' && detected !== provider) {
    throw new ApifyPlatformMismatchError(provider);
  }
  const batches = platformBatches(split);
  const handles = batches.flatMap(({ adapter, payload }) => adapter.handles(payload, completedRun?.provenance));
  const itemCount = batches.reduce((count, { payload }) => count + payload.length, 0);
  const now = new Date().toISOString();

  const inv = await readCommittedRow<{ crypto_version: string | null }>(
    env.DB,
    'SELECT crypto_version FROM investigations WHERE id = ?',
    [investigationId]
  );
  const isEncrypted = Boolean(inv?.crypto_version) || Boolean(encKey);
  if (isEncrypted && !encKey) {
    throw new EncryptedIngestKeyRequiredError(investigationId);
  }

  const useWorkflow = ingestWorkflowEnabled(env);
  // Paper §3.5: refuse before the export is stored or the job tracked.
  if (useWorkflow && isEncrypted && (!accessToken || !env.WORKFLOW_HANDOFF_SECRET)) {
    throw new EncryptedIngestKeyRequiredError(investigationId);
  }
  const db = resolveDatabase(env.DB);
  const { jobId, rawHash, replayed } = await archiveAndRegister(env, db, encKey, payload, {
    investigationId, provider, itemCount, now, queued: useWorkflow, expectedAccessTokenHash,
  }, completedRun);
  if (replayed) return replayedResult(investigationId, jobId, rawHash);

  if (useWorkflow) {
    await startIngestWorkflow(env, db, {
      jobId, investigationId, encryptedWith: isEncrypted ? { accessToken: accessToken! } : undefined,
    });
    return {
      investigationId,
      rawPayloadHash: rawHash,
      tweetsProcessed: itemCount,
      uniqueAccounts: handles.length,
      artifactsCreated: 0,
      seedsRegistered: 0,
      jobId,
      delegatedToWorkflow: true,
      extractorsRan: false,
    };
  }

  return recordIngestFailure(db, jobId, 'running', () => runInlineApifyExport({
    env, db, investigationId, batches, rawHash, jobId, now, encKey, expectedAccessTokenHash,
    apifyRun: completedRun?.provenance,
  }));
}

async function runInlineApifyExport(options: {
  env: Env;
  db: DatabaseClient;
  investigationId: string;
  batches: ReturnType<typeof platformBatches>;
  apifyRun?: ApifyImportProvenance;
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
      skipComplete, requireRunningJob: true, apifyRun: options.apifyRun,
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
    delegatedToWorkflow: false,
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
