/**
 * Real operations behind the attribution Workflow steps (#379, PR B1).
 *
 * Every step that writes does it in a transaction that starts with the
 * investigation row lock (the seal check) and the running-job check, and that
 * holds the rows it writes (TM-CT1211-ERNST MUST 5). The key handoff is opened
 * in the same transaction, as the first plain read after the lock, so a seal
 * that committed before the lock is seen (REPEATABLE READ takes its snapshot at
 * the first plain read).
 */

import { resolveArchiveBucket } from '../archive/dual-write';
import {
  openWorkflowKeyHandoffInTransaction,
  WorkflowHandoffInactiveError,
} from '../crypto/workflow-handoff';
import type { DatabaseClient, TransactionHandle } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import { lockActiveInvestigation } from '../investigations/write-guard';
import {
  attributionPairKey,
  finalizeAttribution,
  planAttribution,
  runAttributionPairs,
  type AttributionJobBinding,
  type PlannedPair,
  type ReasonerRunnerEnv,
} from '../reasoner/runner';
import { parseAllowedGatewayHosts, resolveAttributionCredentials } from '../reasoner/credentials';
import { withJobHeartbeat, JOB_UTC_TIMESTAMP_SQL, RUNNING_CUTOFF_SQL } from '../workers/job-recovery';
import { completeAttributionJob, failAttributionJob } from './jobs';
import {
  AttributionRefusal,
  PAIRS_PER_STEP,
  type AttributionOps,
  type AttributionWorkflowParams,
  type BatchOutput,
  type FinishOutput,
  type PlanOutput,
} from './workflow-steps';

/** Same rule as the Worker's PUBLIC_BYOK_ONLY flag ("true" or "1"). */
function isTruthyFlag(value: string | undefined): boolean {
  const flag = (value ?? '').trim().toLowerCase();
  return flag === 'true' || flag === '1';
}

/** The container_name a Workflow job carries. The job is owned by the Workflow, not a container. */
export const WORKFLOW_EXECUTOR = 'workflow';

export interface AttributionOpsEnv {
  ARCHIVE: R2Bucket;
  ARCHIVE_REPLICA?: R2Bucket;
  ARCHIVE_DUAL_WRITE?: string;
  WORKFLOW_HANDOFF_SECRET?: string;
  AI_GATEWAY_URL?: string;
  ANTHROPIC_API_KEY?: string;
  CF_AIG_TOKEN?: string;
  AI_GATEWAY_ALLOWED_HOSTS?: string;
  PUBLIC_BYOK_ONLY?: string;
  TRIAGE_MODEL?: string;
  REASONING_MODEL?: string;
}

interface JobOptions {
  accountFilter?: string[];
  skipTriage?: boolean;
  maxRetries?: number;
  randomizationSeed?: string;
}

/** Turn the errors that mean "stop" into refusals. Anything else passes through. */
export function toRefusal(err: unknown): unknown {
  if (err instanceof AttributionRefusal) return err;
  if (err instanceof WorkflowHandoffInactiveError) return new AttributionRefusal('handoff_inactive');
  if (err instanceof InvestigationAccessError) {
    if (err.code === 'read_only' || err.code === 'not_found' || err.code === 'invalid_token') {
      return new AttributionRefusal(err.code);
    }
  }
  return err;
}

async function refusing<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    throw toRefusal(err);
  }
}

export function createAttributionOps(db: DatabaseClient, rawEnv: AttributionOpsEnv): AttributionOps {
  const env = { ...rawEnv, ARCHIVE: resolveArchiveBucket(rawEnv as never) as R2Bucket };

  /**
   * Running check and heartbeat in one statement. Takes the job row lock. The
   * statement refuses a job whose heartbeat is NULL or older than the stale
   * limit (the same cutoff the recovery sweep uses), so a job that stopped
   * reporting is never brought back by a retry or a restart. The check reads
   * the heartbeat before this statement writes it.
   */
  async function touchRunningJob(tx: TransactionHandle, params: AttributionWorkflowParams): Promise<void> {
    const result = await tx.prepare(
      `UPDATE attribution_jobs SET heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}
        WHERE job_id = ? AND investigation_id = ? AND status = 'running' AND container_name = ?
          AND heartbeat_at IS NOT NULL AND heartbeat_at >= ${RUNNING_CUTOFF_SQL}`
    ).bind(params.jobId, params.investigationId, WORKFLOW_EXECUTOR).run();
    if (result.meta.changes !== 1) throw new AttributionRefusal('job_not_running');
  }

  async function isEncrypted(tx: TransactionHandle, investigationId: string): Promise<boolean> {
    const row = await tx.prepare('SELECT crypto_version FROM investigations WHERE id = ?')
      .bind(investigationId).first<{ crypto_version: string | null }>();
    return Boolean(row?.crypto_version);
  }

  /**
   * Lock, check the job, open the key. Returns null for a plaintext investigation.
   * An encrypted investigation with no usable blob is refused: never a plaintext write (MUST 10).
   */
  async function lockAndOpenKey(params: AttributionWorkflowParams): Promise<CryptoKey | null> {
    return refusing(() => db.withTransaction(async (tx) => {
      await lockActiveInvestigation(tx, params.investigationId);
      await touchRunningJob(tx, params);
      if (params.sealedKey) {
        if (!env.WORKFLOW_HANDOFF_SECRET) throw new AttributionRefusal('no_key');
        return openWorkflowKeyHandoffInTransaction(tx, env.WORKFLOW_HANDOFF_SECRET, params.sealedKey, {
          investigationId: params.investigationId,
          jobId: params.jobId,
          kind: 'attribution',
        });
      }
      if (await isEncrypted(tx, params.investigationId)) throw new AttributionRefusal('no_key');
      return null;
    }));
  }

  async function loadOptions(params: AttributionWorkflowParams): Promise<JobOptions> {
    const row = await db.prepare(
      'SELECT options_json FROM attribution_jobs WHERE job_id = ? AND investigation_id = ?'
    ).bind(params.jobId, params.investigationId).first<{ options_json: string | null }>();
    try {
      return row?.options_json ? (JSON.parse(row.options_json) as JobOptions) : {};
    } catch {
      return {};
    }
  }

  function runnerEnv(): ReasonerRunnerEnv {
    const credentials = resolveAttributionCredentials({
      envAiGatewayUrl: env.AI_GATEWAY_URL,
      envAnthropicApiKey: env.ANTHROPIC_API_KEY,
      envCfAigToken: env.CF_AIG_TOKEN,
      requestHeaders: new Headers(),
      body: {},
      allowedGatewayHosts: parseAllowedGatewayHosts(env.AI_GATEWAY_ALLOWED_HOSTS),
      publicByokOnly: isTruthyFlag(env.PUBLIC_BYOK_ONLY),
    });
    // A Workflow only ever runs on server credentials (BYOK stays inline).
    if ('error' in credentials || credentials.source !== 'environment') {
      throw new AttributionRefusal('no_credentials');
    }
    return {
      DB: db,
      ARCHIVE: env.ARCHIVE,
      AI_GATEWAY_URL: credentials.aiGatewayUrl,
      ANTHROPIC_API_KEY: credentials.anthropicApiKey,
      CF_AIG_TOKEN: credentials.cfAigToken,
      TRIAGE_MODEL: env.TRIAGE_MODEL ?? 'claude-haiku-4-5',
      REASONING_MODEL: env.REASONING_MODEL ?? 'claude-opus-4-8',
    };
  }

  function binding(params: AttributionWorkflowParams): AttributionJobBinding {
    return {
      jobId: params.jobId,
      guard: (tx) => touchRunningJob(tx as TransactionHandle, params),
      isDone: async (left, right, manifestHash) => {
        const key = await attributionPairKey(left, right);
        const row = await db.prepare(
          'SELECT id FROM attribution_runs WHERE job_id = ? AND pair_key = ? AND manifest_hash_at_run = ?'
        ).bind(params.jobId, key, manifestHash).first();
        return row !== null;
      },
    };
  }

  async function plannedPairs(
    params: AttributionWorkflowParams,
    encKey: CryptoKey | null,
    options: JobOptions
  ): Promise<{ manifestHash: string; pairs: PlannedPair[] }> {
    return planAttribution(runnerEnv(), {
      investigationId: params.investigationId,
      accountFilter: options.accountFilter,
      encKey,
    });
  }

  return {
    async claim(params) {
      await refusing(() => db.withTransaction(async (tx) => {
        await lockActiveInvestigation(tx, params.investigationId);
        const claimed = await tx.prepare(
          `UPDATE attribution_jobs
              SET status = 'running', started_at = ${JOB_UTC_TIMESTAMP_SQL},
                  heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}, container_name = ?
            WHERE job_id = ? AND investigation_id = ? AND status = 'queued'`
        ).bind(WORKFLOW_EXECUTOR, params.jobId, params.investigationId).run();
        if (claimed.meta.changes !== 1) {
          // A retry of this step, or a restart of a running job, finds it already ours.
          await touchRunningJob(tx, params);
        }
        if (!params.sealedKey && await isEncrypted(tx, params.investigationId)) {
          throw new AttributionRefusal('no_key');
        }
      }));
    },

    async plan(params): Promise<PlanOutput> {
      const encKey = await lockAndOpenKey(params);
      const options = await loadOptions(params);
      const plan = await refusing(() => plannedPairs(params, encKey, options));
      return { manifestHash: plan.manifestHash, pairCount: plan.pairs.length };
    },

    async runBatch(params, batchIndex, plan): Promise<BatchOutput> {
      const encKey = await lockAndOpenKey(params);
      const options = await loadOptions(params);
      return refusing(() => withJobHeartbeat(db, 'attribution_jobs', params.jobId, async () => {
        const current = await plannedPairs(params, encKey, options);
        // The same pairs and the same manifest as the plan, or the job stops.
        if (current.pairs.length !== plan.pairCount || current.manifestHash !== plan.manifestHash) {
          throw new AttributionRefusal('plan_changed');
        }
        const slice = current.pairs.slice(batchIndex * PAIRS_PER_STEP, (batchIndex + 1) * PAIRS_PER_STEP);
        const summaries = await runAttributionPairs(
          runnerEnv(),
          {
            investigationId: params.investigationId,
            accountFilter: options.accountFilter,
            skipTriage: options.skipTriage,
            maxRetries: options.maxRetries,
            randomizationSeed: options.randomizationSeed,
            encKey,
            job: binding(params),
          },
          plan.manifestHash,
          slice
        );
        return { written: summaries.length, skipped: slice.length - summaries.length };
      }));
    },

    async finish(params, plan): Promise<FinishOutput> {
      const encKey = await lockAndOpenKey(params);
      const options = await loadOptions(params);
      await refusing(() => finalizeAttribution(runnerEnv(), {
        investigationId: params.investigationId,
        accountFilter: options.accountFilter,
        encKey,
      }));
      const counted = await db.prepare(
        'SELECT COUNT(*) AS n FROM attribution_runs WHERE job_id = ? AND manifest_hash_at_run = ?'
      ).bind(params.jobId, plan.manifestHash).first<{ n: number }>();
      const pairCount = Number(counted?.n ?? 0);
      // completeAttributionJob deletes the salt row with the status change.
      const completed = await completeAttributionJob(db, params.jobId, pairCount, WORKFLOW_EXECUTOR);
      if (!completed) throw new AttributionRefusal('job_not_running');
      return { pairCount };
    },

    async fail(params, message) {
      // Owned running job first; a job that never started is still queued.
      if (!(await failAttributionJob(db, params.jobId, message, WORKFLOW_EXECUTOR))) {
        await failAttributionJob(db, params.jobId, message, null);
      }
    },
  };
}
