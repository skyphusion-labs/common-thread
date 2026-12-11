/**
 * Step logic for the ingest Workflow (#379, PR B2).
 *
 * Same shape as attribution/workflow-steps.ts (B1): a plain module with no
 * database import and no `cloudflare:workers` import, so one body of code runs
 * under the Workflow class, under a replaying fake step against real MySQL, and
 * under a real Workflow instance with fake ops.
 *
 * Steps, in order:
 *
 *   claim           queued -> running under the investigation lock; fixes the job's clock
 *   plan            opens the key, reads the archived export, lists the platforms in it
 *   archive <n>:<p> manifest entries, artifacts, seeds for platform p (one per platform batch)
 *   extract <n>:<p> the extractor runs for platform p
 *   finish          completes the job and deletes the key salt
 *
 * What may cross a step boundary (TM-CT1211-ERNST MUST 1, 2, 11):
 *   - params: job id, investigation id and the sealed key blob. Nothing else.
 *     The provider, the raw export hash and the item count are read from
 *     ingest_jobs.
 *   - step outputs: platform names, counts and image-decode counters. No account
 *     name, no feature value, no payload.
 *   - step errors: one of the constant messages below, never an error from the
 *     database, the archive or the crypto layer.
 *   - logs: error codes only.
 *
 * A refusal (seal, purge, ended job, dead handoff, missing blob, missing
 * coordinator) is not retried: the step throws deps.nonRetryable(...).
 */

import type { StepConfigLike, WorkflowStepLike } from '../attribution/workflow-steps';

/** Instance params. Ids and the sealed blob only. */
export interface IngestWorkflowParams {
  jobId: string;
  investigationId: string;
  /** `wf-key-handoff:v1:...`. Absent for a plaintext investigation. */
  sealedKey?: string;
}

/** The exact field list a Workflow instance may hold. A test pins it. */
export const INGEST_PARAM_FIELDS = ['investigationId', 'jobId', 'sealedKey'] as const;

export type IngestRefusalCode =
  | 'read_only'
  | 'not_found'
  | 'invalid_token'
  | 'handoff_inactive'
  | 'job_not_running'
  | 'no_key'
  | 'no_coordinator'
  | 'no_export';

export class IngestRefusal extends Error {
  constructor(public readonly code: IngestRefusalCode) {
    super(INGEST_REFUSAL_MESSAGES[code]);
    this.name = 'IngestRefusal';
  }
}

const INGEST_REFUSAL_MESSAGES: Record<IngestRefusalCode, string> = {
  read_only: 'Investigation is read-only. Ingest stopped.',
  not_found: 'Investigation not found. Ingest stopped.',
  invalid_token: 'Investigation access was refused. Ingest stopped.',
  handoff_inactive: 'The key handoff is no longer active. Ingest stopped.',
  job_not_running: 'The job is not running. Ingest stopped.',
  no_key: 'An encrypted investigation needs a key handoff. Ingest refused.',
  no_coordinator: 'The manifest coordinator is not available. Ingest refused.',
  no_export: 'The archived export is not available. Ingest stopped.',
};

/** What a step failure that is not a refusal says. Constant on purpose. */
export const GENERIC_INGEST_STEP_ERROR = 'Ingest step failed.';

export interface ClaimOutput {
  /** The job's clock (ISO). Every later step stamps its entries and seeds with it, so a replay writes the same values. */
  startedAt: string;
}

export interface PlanOutput {
  /** Platform batches of the export, in pipeline order. */
  platforms: string[];
}

export interface ArchiveOutput {
  tweetsProcessed: number;
  uniqueAccounts: number;
  artifactsCreated: number;
  seedsRegistered: number;
  /** Image-decode counters for the extract step. Numbers only. */
  configurationByExtractor?: Record<string, Record<string, unknown>>;
}

export interface ExtractOutput {
  extractorRuns: number;
}

export interface FinishOutput {
  batches: number;
}

/** The operations a step performs. The real ones are in workflow-ops.ts. */
export interface IngestOps {
  claim(params: IngestWorkflowParams): Promise<ClaimOutput>;
  plan(params: IngestWorkflowParams): Promise<PlanOutput>;
  archive(
    params: IngestWorkflowParams,
    clock: ClaimOutput,
    batch: { index: number; platform: string; stepName: string }
  ): Promise<ArchiveOutput>;
  extract(
    params: IngestWorkflowParams,
    clock: ClaimOutput,
    batch: { index: number; platform: string; stepName: string },
    archived: ArchiveOutput
  ): Promise<ExtractOutput>;
  finish(params: IngestWorkflowParams, batches: number): Promise<FinishOutput>;
  /** Fail the job and delete its salt. Writes nothing for an ended job. */
  fail(params: IngestWorkflowParams, message: string): Promise<void>;
}

export interface IngestStepDeps {
  ops: IngestOps;
  /** Builds the error that stops retries (NonRetryableError in production). */
  nonRetryable(message: string): Error;
  /** Error codes only. Never an object, a message or the params. */
  logError(codes: Record<string, unknown>): void;
  /** Maps any error to loggable codes (errorCodes in production). */
  codesOf(err: unknown): Record<string, unknown>;
  /** Retry delay for steps. Default '30 seconds'; tests shorten it. */
  retryDelay?: string;
  /** Redact step outputs in the dashboard and API. Default true. Only a test turns it off. */
  sensitiveOutput?: boolean;
}

function stepConfig(deps: IngestStepDeps): StepConfigLike {
  return {
    retries: { limit: 2, delay: deps.retryDelay ?? '30 seconds', backoff: 'exponential' },
    timeout: '20 minutes',
    ...(deps.sensitiveOutput === false ? {} : { sensitive: 'output' as const }),
  };
}

async function guarded<T>(deps: IngestStepDeps, state: { refusal?: string }, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof IngestRefusal) {
      state.refusal = err.message;
      throw deps.nonRetryable(err.message);
    }
    deps.logError(deps.codesOf(err));
    throw new Error(GENERIC_INGEST_STEP_ERROR);
  }
}

export function assertIngestParams(value: unknown): IngestWorkflowParams {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid ingest workflow params.');
  }
  const keys = Object.keys(value);
  const v = value as Record<string, unknown>;
  const allowed = new Set<string>(INGEST_PARAM_FIELDS);
  if (
    keys.some((k) => !allowed.has(k)) ||
    typeof v.jobId !== 'string' || v.jobId === '' ||
    typeof v.investigationId !== 'string' || v.investigationId === '' ||
    (v.sealedKey !== undefined && typeof v.sealedKey !== 'string')
  ) {
    throw new Error('Invalid ingest workflow params.');
  }
  return { jobId: v.jobId, investigationId: v.investigationId, sealedKey: v.sealedKey as string | undefined };
}

export interface IngestWorkflowResult {
  batches: number;
}

/**
 * The whole job. A step that fails for good records the failure (when the
 * platform lets the instance run one more step); a terminated instance runs
 * nothing, and the recovery cron fails the job and deletes the salt.
 */
export async function runIngestWorkflow(
  deps: IngestStepDeps,
  rawParams: unknown,
  step: WorkflowStepLike
): Promise<IngestWorkflowResult> {
  const params = assertIngestParams(rawParams);
  const { ops } = deps;
  const STEP_CONFIG = stepConfig(deps);
  const state: { refusal?: string } = {};
  try {
    const clock = await step.do('claim', STEP_CONFIG, () => guarded(deps, state, () => ops.claim(params)));
    const plan = await step.do('plan', STEP_CONFIG, () => guarded(deps, state, () => ops.plan(params)));
    for (let index = 0; index < plan.platforms.length; index++) {
      const platform = plan.platforms[index];
      const archiveName = `archive ${index}:${platform}`;
      const extractName = `extract ${index}:${platform}`;
      const archived = await step.do(archiveName, STEP_CONFIG, () =>
        guarded(deps, state, () => ops.archive(params, clock, { index, platform, stepName: archiveName }))
      );
      await step.do(extractName, STEP_CONFIG, () =>
        guarded(deps, state, () => ops.extract(params, clock, { index, platform, stepName: extractName }, archived))
      );
    }
    return await step.do('finish', STEP_CONFIG, () =>
      guarded(deps, state, () => ops.finish(params, plan.platforms.length))
    );
  } catch (err) {
    const message = state.refusal ?? GENERIC_INGEST_STEP_ERROR;
    try {
      await step.do('record failure', { ...STEP_CONFIG, retries: { limit: 1, delay: '5 seconds' } }, () =>
        guarded(deps, state, () => ops.fail(params, message))
      );
    } catch (recordErr) {
      deps.logError(deps.codesOf(recordErr));
    }
    throw err;
  }
}
