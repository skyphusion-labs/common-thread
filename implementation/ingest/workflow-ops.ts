import type { ApifyImportProvenance } from './apify-run-import';
/**
 * Real operations behind the ingest Workflow steps (#379, PR B2).
 *
 * Every step starts one transaction that takes the investigation row lock (the
 * seal check), updates the job row (running check and heartbeat, refusing a job
 * that stopped reporting) and, as the first plain read after those, opens the
 * key handoff. Writes then run through the same guarded paths as the inline
 * ingest: each archive put, manifest append, seed and feature batch takes the
 * investigation lock and checks the running job in its own transaction
 * (TM-CT1211-ERNST MUST 5).
 *
 * Idempotency in the three stores (MUST 7):
 *   - SQL: seeds are keyed by identity; the job and its hashes are overwritten;
 *     an extractor run is keyed by (job, step, extractor, attempt) (migrations 0024
 *     and 0027). A replay skips a completed run. For an unfinished one it starts a
 *     new attempt, and the completion of that attempt supersedes the rows of the
 *     earlier attempts in one transaction.
 *   - Manifest: each append carries the key `<job>:<step>:<hash of the entry
 *     identity>`; the coordinator applies a key once and keeps the artifact hash, so a
 *     replay reuses the first attempt's artifact (a position would drift when a
 *     best-effort image fetch answers differently). A line is never deduped by its bytes, because every
 *     encryption uses a fresh nonce.
 *   - R2: artifacts are content-addressed, so a replayed put writes the same key.
 *
 * The job's clock is fixed at claim and passed to every step, so a replayed
 * step stamps the same values as the first attempt.
 */

import { resolveArchiveBucket } from '../archive/dual-write';
import { ManifestClosedError } from '../archive/manifest-coordinator-client';
import { openArchiveStore } from '../archive/store';
import {
  openWorkflowKeyHandoffInTransaction,
  WorkflowHandoffInactiveError,
} from '../crypto/workflow-handoff';
import type { DatabaseClient, TransactionHandle } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import { lockActiveInvestigation } from '../investigations/write-guard';
import { JOB_UTC_TIMESTAMP_SQL, RUNNING_CUTOFF_SQL, withJobHeartbeat, type JobOwner } from '../workers/job-recovery';
import { WORKFLOW_EXECUTOR } from '../attribution/workflow-ops';
import { appendKeySource } from './manifest-env';
import { completeIngestJob, failIngestJob } from './jobs';
import { APIFY_PLATFORM_ADAPTERS, APIFY_PLATFORMS } from './platform-adapters';
import { splitApifyPayload, splitValidatedApifyRun, type DetectedPlatform } from './platform-detect';
import {
  IngestRefusal,
  type ArchiveOutput,
  type ExtractOutput,
  type FinishOutput,
  type IngestOps,
  type IngestWorkflowParams,
  type PlanOutput,
} from './workflow-steps';

export interface IngestOpsEnv {
  ARCHIVE: R2Bucket;
  ARCHIVE_REPLICA?: R2Bucket;
  ARCHIVE_DUAL_WRITE?: string;
  /** Required: a replayed append can only be deduped by the coordinator. */
  MANIFEST_COORDINATOR?: DurableObjectNamespace;
  WORKFLOW_HANDOFF_SECRET?: string;
}

/** Turn the errors that mean "stop" into refusals. Anything else passes through. */
export function toIngestRefusal(err: unknown): unknown {
  if (err instanceof IngestRefusal) return err;
  if (err instanceof WorkflowHandoffInactiveError) return new IngestRefusal('handoff_inactive');
  if (err instanceof ManifestClosedError) return new IngestRefusal('read_only');
  if (err instanceof InvestigationAccessError) {
    if (err.message === 'Running ingest job not found.') return new IngestRefusal('job_not_running');
    if (err.code === 'read_only' || err.code === 'not_found' || err.code === 'invalid_token') {
      return new IngestRefusal(err.code);
    }
  }
  if (err instanceof Error && err.message === 'Ingest job lost its running claim.') {
    return new IngestRefusal('job_not_running');
  }
  return err;
}

async function refusing<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    throw toIngestRefusal(err);
  }
}

function isPlatform(value: string): value is DetectedPlatform {
  return (APIFY_PLATFORMS as string[]).includes(value);
}

export function createIngestOps(db: DatabaseClient, rawEnv: IngestOpsEnv): IngestOps {
  const archive = resolveArchiveBucket(rawEnv as never) as R2Bucket;

  /**
   * Running check and heartbeat in one statement. Takes the job row lock. It
   * refuses a job whose heartbeat is NULL or older than the stale limit (the
   * recovery cutoff), so a job that stopped reporting is not brought back by a
   * retry or a restart.
   */
  async function touchRunningJob(tx: TransactionHandle, params: IngestWorkflowParams): Promise<void> {
    const result = await tx.prepare(
      `UPDATE ingest_jobs SET heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}
        WHERE job_id = ? AND investigation_id = ? AND status = 'running' AND container_name = ?
          AND heartbeat_at IS NOT NULL AND heartbeat_at >= ${RUNNING_CUTOFF_SQL}`
    ).bind(params.jobId, params.investigationId, WORKFLOW_EXECUTOR).run();
    if (result.meta.changes !== 1) throw new IngestRefusal('job_not_running');
  }

  /** What each job-row write of this instance names, next to the job id and the status. */
  function owner(params: IngestWorkflowParams): JobOwner {
    return { investigationId: params.investigationId, containerName: WORKFLOW_EXECUTOR };
  }

  async function isEncrypted(tx: TransactionHandle, investigationId: string): Promise<boolean> {
    const row = await tx.prepare('SELECT crypto_version FROM investigations WHERE id = ?')
      .bind(investigationId).first<{ crypto_version: string | null }>();
    return Boolean(row?.crypto_version);
  }

  function requireCoordinator(): void {
    if (!rawEnv.MANIFEST_COORDINATOR) throw new IngestRefusal('no_coordinator');
  }

  /**
   * Lock, check the job, open the key. Returns null for a plaintext investigation.
   * An encrypted investigation with no usable blob is refused: never a plaintext write (MUST 10).
   */
  async function lockAndOpenKey(params: IngestWorkflowParams): Promise<CryptoKey | null> {
    return refusing(() => db.withTransaction(async (tx) => {
      await lockActiveInvestigation(tx, params.investigationId);
      await touchRunningJob(tx, params);
      if (params.sealedKey) {
        if (!rawEnv.WORKFLOW_HANDOFF_SECRET) throw new IngestRefusal('no_key');
        return openWorkflowKeyHandoffInTransaction(tx, rawEnv.WORKFLOW_HANDOFF_SECRET, params.sealedKey, {
          investigationId: params.investigationId,
          jobId: params.jobId,
          kind: 'ingest',
        });
      }
      if (await isEncrypted(tx, params.investigationId)) throw new IngestRefusal('no_key');
      return null;
    }));
  }

  /** The archived export of the job. Its hash comes from the job row, never from the params. */
  async function loadExport(params: IngestWorkflowParams, encKey: CryptoKey | null) {
    const row = await db.prepare(
      'SELECT raw_file_hashes FROM ingest_jobs WHERE job_id = ? AND investigation_id = ?'
    ).bind(params.jobId, params.investigationId).first<{ raw_file_hashes: string | null }>();
    let rawHash: unknown;
    try {
      rawHash = row?.raw_file_hashes ? (JSON.parse(row.raw_file_hashes) as unknown[])[0] : undefined;
    } catch {
      rawHash = undefined;
    }
    if (typeof rawHash !== 'string') throw new IngestRefusal('no_export');
    const stored = await openArchiveStore(archive, params.investigationId, encKey).get(rawHash, 'json');
    if (!stored) throw new IngestRefusal('no_export');
    const payload = JSON.parse(new TextDecoder().decode(stored.bytes)) as unknown;
    // Only the completed-run route creates these job IDs and archive envelopes.
    const apifyRun = params.jobId.startsWith('apify_run_')
      ? (payload as { apify_run: ApifyImportProvenance }).apify_run
      : undefined;
    return {
      rawHash, apifyRun,
      split: apifyRun?.platform ? splitValidatedApifyRun(payload, apifyRun.platform) : splitApifyPayload(payload),
    };
  }

  function pipelineEnv() {
    return { db, archive, manifestCoordinator: rawEnv.MANIFEST_COORDINATOR };
  }

  return {
    async claim(params) {
      requireCoordinator();
      return refusing(() => db.withTransaction(async (tx) => {
        await lockActiveInvestigation(tx, params.investigationId);
        const claimed = await tx.prepare(
          `UPDATE ingest_jobs
              SET status = 'running', started_at = ${JOB_UTC_TIMESTAMP_SQL},
                  heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}, container_name = ?
            WHERE job_id = ? AND investigation_id = ? AND status = 'queued' AND container_name IS NULL`
        ).bind(WORKFLOW_EXECUTOR, params.jobId, params.investigationId).run();
        if (claimed.meta.changes !== 1) {
          // A retry of this step, or a restart of a running job, finds it already ours.
          await touchRunningJob(tx, params);
        }
        if (!params.sealedKey && await isEncrypted(tx, params.investigationId)) {
          throw new IngestRefusal('no_key');
        }
        const row = await tx.prepare('SELECT created_at FROM ingest_jobs WHERE job_id = ? AND investigation_id = ?')
          .bind(params.jobId, params.investigationId).first<{ created_at: string }>();
        // The job's clock is its creation time: fixed, so every replay stamps the same values.
        return { startedAt: row?.created_at ?? new Date().toISOString() };
      }));
    },

    async plan(params): Promise<PlanOutput> {
      requireCoordinator();
      const encKey = await lockAndOpenKey(params);
      const { split } = await refusing(() => loadExport(params, encKey));
      return { platforms: APIFY_PLATFORMS.filter((platform) => split[platform].length > 0) };
    },

    async archive(params, clock, batch): Promise<ArchiveOutput> {
      requireCoordinator();
      const encKey = await lockAndOpenKey(params);
      if (!isPlatform(batch.platform)) throw new IngestRefusal('no_export');
      return refusing(() => withJobHeartbeat(db, 'ingest_jobs', params.jobId, async () => {
        const { rawHash, split, apifyRun } = await loadExport(params, encKey);
        const phase = await APIFY_PLATFORM_ADAPTERS[batch.platform as DetectedPlatform].archive(pipelineEnv(), {
          investigationId: params.investigationId,
          payload: split[batch.platform as DetectedPlatform],
          rawHash,
          apifyRun,
          jobId: params.jobId,
          now: clock.startedAt,
          encKey,
          skipComplete: true,
          requireRunningJob: true,
          jobExecutor: WORKFLOW_EXECUTOR,
          appendKeys: appendKeySource(params.jobId, batch.stepName),
        });
        return {
          tweetsProcessed: phase.tweetsProcessed,
          uniqueAccounts: phase.uniqueAccounts,
          artifactsCreated: phase.artifactsCreated,
          seedsRegistered: phase.seedsRegistered,
          configurationByExtractor: phase.configurationByExtractor,
        };
      }, owner(params)));
    },

    async extract(params, clock, batch, archived): Promise<ExtractOutput> {
      requireCoordinator();
      const encKey = await lockAndOpenKey(params);
      if (!isPlatform(batch.platform)) throw new IngestRefusal('no_export');
      return refusing(() => withJobHeartbeat(db, 'ingest_jobs', params.jobId, async () => {
        const { rawHash, split, apifyRun } = await loadExport(params, encKey);
        const phase = await APIFY_PLATFORM_ADAPTERS[batch.platform as DetectedPlatform].extract(pipelineEnv(), {
          investigationId: params.investigationId,
          payload: split[batch.platform as DetectedPlatform],
          rawHash,
          jobId: params.jobId,
          now: clock.startedAt,
          encKey,
          skipComplete: true,
          requireRunningJob: true,
          jobExecutor: WORKFLOW_EXECUTOR,
          stepKey: batch.stepName,
          apifyRun,
        }, archived);
        return {
          extractorRuns:
            (phase.accountExtractorRuns?.length ?? 0) + (phase.eventExtractorRuns?.length ?? 0) +
            (phase.pairExtractorRuns?.length ?? 0) + (phase.engagementPairExtractorRuns?.length ?? 0),
        };
      }, owner(params)));
    },

    async finish(params, batches): Promise<FinishOutput> {
      // One transaction: the seal check, the running job, the status change and
      // the salt delete. A throw in any of them leaves the job running.
      await refusing(() => db.withTransaction(async (tx) => {
        await lockActiveInvestigation(tx, params.investigationId);
        await touchRunningJob(tx, params);
        await completeIngestJob(tx, params.jobId, [], true, owner(params));
      }));
      return { batches };
    },

    async fail(params, message) {
      // Our own running job first; a job that never started is still queued and has no
      // executor. No investigation lock: a job of a sealed investigation must still end.
      if (!(await failIngestJob(db, params.jobId, message, 'running', params.investigationId, WORKFLOW_EXECUTOR))) {
        await failIngestJob(db, params.jobId, message, 'queued', params.investigationId, null);
      }
    },
  };
}
