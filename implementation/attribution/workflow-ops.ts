/**
 * Real operations behind the attribution Workflow steps (#379, PR B1).
 *
 * Every step that writes does it in a transaction that starts with the
 * investigation row lock (the seal check) and the running-job check, and that
 * holds the rows it writes (TM-CT1211-ERNST MUST 5). The key handoff is opened
 * in the same transaction, as the first plain read after the lock, so a seal
 * that committed before the lock is seen (REPEATABLE READ takes its snapshot at
 * the first plain read).
 *
 * The job is bound to its plan (#528). `plan` stores a digest of the ordered
 * pairs and the manifest hash on the job row. Each batch and `finish` compute it
 * again and refuse on a difference. Those reads run inside a transaction, so
 * they never come from the Hyperdrive cache.
 *
 * Lock order in every transaction here: investigation row, job row, salt row,
 * evidence rows. A deadlock or lock timeout (errno 1213, 1205) is an ordinary
 * error: the step is retried.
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
  EMPTY_MANIFEST_ERROR,
  finalizeAttribution,
  loadPlannedPairs,
  PairListError,
  readAttributionManifestHash,
  runAttributionPairs,
  type AttributionJobBinding,
  type PlannedPair,
  type ReasonerRunnerEnv,
} from '../reasoner/runner';
import { parseAllowedGatewayHosts, resolveAttributionCredentials } from '../reasoner/credentials';
import { withJobHeartbeat, JOB_UTC_TIMESTAMP_SQL, RUNNING_CUTOFF_SQL } from '../workers/job-recovery';
import { completeAttributionJob, failAttributionJob } from './jobs';
import { attributionPlanValue } from './plan-binding';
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

/**
 * Parse options_json. A value that cannot be read is refused: without its
 * account filter the job would run on every seed.
 */
function parseOptions(json: string | null | undefined): JobOptions {
  let value: unknown;
  try {
    value = JSON.parse(json ?? '{}');
  } catch {
    throw new AttributionRefusal('options_unreadable');
  }
  const filter = (value as JobOptions | null)?.accountFilter;
  if (
    value === null || typeof value !== 'object' || Array.isArray(value) ||
    (filter !== undefined && !(Array.isArray(filter) && filter.every((a) => typeof a === 'string')))
  ) {
    throw new AttributionRefusal('options_unreadable');
  }
  return value as JobOptions;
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
   * Lock, check the job, open the key, read the run options. The key is null for
   * a plaintext investigation.
   * An encrypted investigation with no usable blob is refused: never a plaintext write (MUST 10).
   */
  async function openStep(
    params: AttributionWorkflowParams
  ): Promise<{ encKey: CryptoKey | null; options: JobOptions }> {
    return refusing(() => db.withTransaction(async (tx) => {
      await lockActiveInvestigation(tx, params.investigationId);
      await touchRunningJob(tx, params);
      const encKey = await openKey(tx, params);
      const row = await tx.prepare(
        'SELECT options_json FROM attribution_jobs WHERE job_id = ? AND investigation_id = ?'
      ).bind(params.jobId, params.investigationId).first<{ options_json: string | null }>();
      return { encKey, options: parseOptions(row?.options_json) };
    }));
  }

  async function openKey(tx: TransactionHandle, params: AttributionWorkflowParams): Promise<CryptoKey | null> {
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
      guard: (tx) => touchRunningJob(tx, params),
      isDone: async (left, right, manifestHash) => {
        const key = await attributionPairKey(left, right);
        // In a transaction: a cached miss would pay for the model calls again.
        const row = await db.withTransaction((tx) => tx.prepare(
          'SELECT id FROM attribution_runs WHERE job_id = ? AND pair_key = ? AND manifest_hash_at_run = ?'
        ).bind(params.jobId, key, manifestHash).first());
        return row !== null;
      },
    };
  }

  async function storedPlanValue(tx: TransactionHandle, params: AttributionWorkflowParams): Promise<string | null> {
    const row = await tx.prepare(
      'SELECT plan_sha256 FROM attribution_jobs WHERE job_id = ? AND investigation_id = ?'
    ).bind(params.jobId, params.investigationId).first<{ plan_sha256: string | null }>();
    return row?.plan_sha256 ?? null;
  }

  /** The pairs as they are now. An account set that makes no pair list any more has changed. */
  async function currentPairs(
    tx: TransactionHandle,
    params: AttributionWorkflowParams,
    options: JobOptions
  ): Promise<PlannedPair[]> {
    try {
      return await loadPlannedPairs(tx, params.investigationId, options.accountFilter);
    } catch (err) {
      if (err instanceof PairListError) throw new AttributionRefusal('plan_changed');
      throw err;
    }
  }

  /**
   * Refuse unless the pairs and the manifest are still the ones the job was
   * planned on. Call it after the investigation lock and the job check. A job
   * with no stored value (planned by an older version) is refused, never bound late.
   */
  async function requirePlan(
    tx: TransactionHandle,
    params: AttributionWorkflowParams,
    options: JobOptions,
    manifestHash: string | null,
    plan: PlanOutput
  ): Promise<PlannedPair[]> {
    const stored = await storedPlanValue(tx, params);
    if (stored === null) throw new AttributionRefusal('plan_unbound');
    if (manifestHash === null || manifestHash !== plan.manifestHash) throw new AttributionRefusal('plan_changed');
    const pairs = await currentPairs(tx, params, options);
    if (pairs.length !== plan.pairCount || await attributionPlanValue(params, manifestHash, pairs) !== stored) {
      throw new AttributionRefusal('plan_changed');
    }
    return pairs;
  }

  return {
    async claim(params) {
      await refusing(() => db.withTransaction(async (tx) => {
        await lockActiveInvestigation(tx, params.investigationId);
        const claimed = await tx.prepare(
          `UPDATE attribution_jobs
              SET status = 'running', started_at = ${JOB_UTC_TIMESTAMP_SQL},
                  heartbeat_at = ${JOB_UTC_TIMESTAMP_SQL}, container_name = ?
            WHERE job_id = ? AND investigation_id = ? AND status = 'queued' AND container_name IS NULL`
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
      const { encKey, options } = await openStep(params);
      const { investigationId } = params;
      return refusing(async () => {
        runnerEnv(); // no server credentials: refuse before the job is planned
        const manifestHash = await readAttributionManifestHash(env, { investigationId, encKey });
        if (!manifestHash) throw new Error(EMPTY_MANIFEST_ERROR);
        return db.withTransaction(async (tx) => {
          await lockActiveInvestigation(tx, investigationId);
          await touchRunningJob(tx, params);
          const stored = await storedPlanValue(tx, params);
          if (stored !== null) {
            // A replay of this step. Compare, never overwrite.
            const pairs = await currentPairs(tx, params, options);
            if (await attributionPlanValue(params, manifestHash, pairs) !== stored) {
              throw new AttributionRefusal('plan_changed');
            }
            return { manifestHash, pairCount: pairs.length };
          }
          const pairs = await loadPlannedPairs(tx, investigationId, options.accountFilter);
          const written = await tx.prepare(
            `UPDATE attribution_jobs SET plan_sha256 = ?
              WHERE job_id = ? AND investigation_id = ? AND status = 'running' AND container_name = ?
                AND plan_sha256 IS NULL`
          ).bind(
            await attributionPlanValue(params, manifestHash, pairs),
            params.jobId, investigationId, WORKFLOW_EXECUTOR
          ).run();
          if (written.meta.changes !== 1) throw new AttributionRefusal('job_not_running');
          return { manifestHash, pairCount: pairs.length };
        });
      });
    },

    async runBatch(params, batchIndex, plan): Promise<BatchOutput> {
      const { encKey, options } = await openStep(params);
      const { investigationId } = params;
      return refusing(() => withJobHeartbeat(db, 'attribution_jobs', params.jobId, async () => {
        const manifestHash = await readAttributionManifestHash(env, { investigationId, encKey });
        const pairs = await db.withTransaction(async (tx) => {
          await lockActiveInvestigation(tx, investigationId);
          await touchRunningJob(tx, params);
          return requirePlan(tx, params, options, manifestHash, plan);
        });
        const slice = pairs.slice(batchIndex * PAIRS_PER_STEP, (batchIndex + 1) * PAIRS_PER_STEP);
        const summaries = await runAttributionPairs(
          runnerEnv(),
          {
            investigationId,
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
      }, { investigationId, containerName: WORKFLOW_EXECUTOR }));
    },

    async finish(params, plan): Promise<FinishOutput> {
      const { encKey, options } = await openStep(params);
      const { investigationId } = params;
      return refusing(async () => {
        const manifestHash = await readAttributionManifestHash(env, { investigationId, encKey });
        /** The running job and its plan, in the transaction that writes. */
        const guard = async (tx: TransactionHandle) => {
          await touchRunningJob(tx, params);
          await requirePlan(tx, params, options, manifestHash, plan);
        };
        await finalizeAttribution(runnerEnv(), {
          investigationId,
          accountFilter: options.accountFilter,
          encKey,
          job: { ...binding(params), guard },
        });
        // One transaction: a throw in any statement leaves the job running with its salt.
        return db.withTransaction(async (tx) => {
          await lockActiveInvestigation(tx, investigationId);
          await guard(tx);
          const counted = await tx.prepare(
            'SELECT COUNT(*) AS n FROM attribution_runs WHERE job_id = ? AND manifest_hash_at_run = ?'
          ).bind(params.jobId, plan.manifestHash).first<{ n: number }>();
          const pairCount = Number(counted?.n ?? 0);
          // Deletes the salt row with the status change.
          if (!(await completeAttributionJob(tx, params.jobId, pairCount, WORKFLOW_EXECUTOR, investigationId))) {
            throw new AttributionRefusal('job_not_running');
          }
          return { pairCount };
        });
      });
    },

    async fail(params, message) {
      // Owned running job first; a job that never started is still queued. No investigation
      // lock: a job of a sealed or purging investigation must still end.
      if (!(await failAttributionJob(db, params.jobId, message, WORKFLOW_EXECUTOR, params.investigationId))) {
        await failAttributionJob(db, params.jobId, message, null, params.investigationId);
      }
    },
  };
}
