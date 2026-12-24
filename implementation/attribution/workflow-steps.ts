/**
 * Step logic for the attribution Workflow (#379, PR B1).
 *
 * A plain module: it imports nothing from the database layer and nothing from
 * `cloudflare:workers`, so the same code runs under three harnesses:
 *
 *   - the Workflow class (workflow.ts) in production,
 *   - a replaying fake step against real MySQL in the node project, which injects
 *     a failure after a partial write and re-runs (exit criterion 3), and
 *   - a real Workflow instance in the workerd pool with in-memory fake ops, which
 *     proves what the params, step outputs and step errors hold.
 *
 * What may cross a step boundary (TM-CT1211-ERNST MUST 1, 2, 11):
 *   - params: job id, investigation id and the sealed key blob. Nothing else.
 *     Run options (account filter, seed) are read from attribution_jobs.
 *   - step outputs: counts and the manifest hash. No account name, no feature
 *     value, no basis text, no model output, and no digest of the account set:
 *     the platform keeps step outputs after a purge. The plan value (plan-binding.ts)
 *     lives on the attribution_jobs row only.
 *   - step errors: one of the constant messages below, never an error from the
 *     database, a model or the crypto layer (those can carry SQL text, values
 *     or ids).
 *   - logs: error codes only. Never the event, the params or the blob.
 *
 * Refusals (seal, purge, ended job, dead handoff, missing blob) are not retried:
 * the step throws deps.nonRetryable(...), which the Workflow class maps to
 * NonRetryableError.
 */

/** Instance params. Ids and the sealed blob only. */
export interface AttributionWorkflowParams {
  jobId: string;
  investigationId: string;
  /** `wf-key-handoff:v1:...`. Absent for a plaintext investigation. */
  sealedKey?: string;
}

/** The exact field list a Workflow instance may hold. A test pins it. */
export const ATTRIBUTION_PARAM_FIELDS = ['investigationId', 'jobId', 'sealedKey'] as const;

export interface PlanOutput {
  manifestHash: string;
  pairCount: number;
}

export interface BatchOutput {
  written: number;
  skipped: number;
}

export interface FinishOutput {
  pairCount: number;
}

/** A refusal: do not retry, do not write. `code` picks a constant message. */
export type RefusalCode =
  | 'read_only'
  | 'not_found'
  | 'invalid_token'
  | 'handoff_inactive'
  | 'job_not_running'
  | 'no_key'
  | 'no_credentials'
  | 'plan_changed'
  | 'plan_unbound'
  | 'options_unreadable';

export class AttributionRefusal extends Error {
  constructor(public readonly code: RefusalCode) {
    super(REFUSAL_MESSAGES[code]);
    this.name = 'AttributionRefusal';
  }
}

const REFUSAL_MESSAGES: Record<RefusalCode, string> = {
  read_only: 'Investigation is read-only. Attribution stopped.',
  not_found: 'Investigation not found. Attribution stopped.',
  invalid_token: 'Investigation access was refused. Attribution stopped.',
  handoff_inactive: 'The key handoff is no longer active. Attribution stopped.',
  job_not_running: 'The job is not running. Attribution stopped.',
  no_key: 'An encrypted investigation needs a key handoff. Attribution refused.',
  no_credentials: 'Server AI credentials are not available. Attribution refused.',
  plan_changed: 'The account set or the manifest changed during the job. Attribution stopped.',
  plan_unbound: 'The job has no stored pair plan. Attribution stopped. Start attribution again.',
  options_unreadable: 'The job options are not readable. Attribution stopped.',
};

/** What a step failure that is not a refusal says. Constant on purpose. */
export const GENERIC_STEP_ERROR = 'Attribution step failed.';

/** Pairs per step. Bounds the work a retry repeats and the gap between heartbeats. */
export const PAIRS_PER_STEP = 4;

/** The operations a step performs. The real ones are in workflow-ops.ts. */
export interface AttributionOps {
  /** queued -> running under the investigation lock. Throws AttributionRefusal. */
  claim(params: AttributionWorkflowParams): Promise<void>;
  plan(params: AttributionWorkflowParams): Promise<PlanOutput>;
  runBatch(
    params: AttributionWorkflowParams,
    batchIndex: number,
    plan: PlanOutput
  ): Promise<BatchOutput>;
  finish(params: AttributionWorkflowParams, plan: PlanOutput): Promise<FinishOutput>;
  /** Fail the job and delete its salt. Writes nothing for an ended job. */
  fail(params: AttributionWorkflowParams, message: string): Promise<void>;
}

export interface StepConfigLike {
  retries?: { limit: number; delay: string | number; backoff?: 'constant' | 'linear' | 'exponential' };
  timeout?: string | number;
  sensitive?: 'output';
}

/** The slice of WorkflowStep the steps use. */
export interface WorkflowStepLike {
  do<T>(name: string, config: StepConfigLike, callback: () => Promise<T>): Promise<T>;
}

export interface StepDeps {
  ops: AttributionOps;
  /** Builds the error that stops retries (NonRetryableError in production). */
  nonRetryable(message: string): Error;
  /** Error codes only. Never an object, a message or the params. */
  logError(codes: Record<string, unknown>): void;
  /** Maps any error to loggable codes (errorCodes in production). */
  codesOf(err: unknown): Record<string, unknown>;
  /** Retry delay for steps. Default '30 seconds'; tests shorten it. */
  retryDelay?: string;
  /**
   * Ask the platform to redact step outputs in the dashboard and API
   * (`sensitive: "output"`). Default true. Only a test turns it off, to read
   * the real output.
   */
  sensitiveOutput?: boolean;
}

function stepConfig(deps: StepDeps): StepConfigLike {
  return {
    retries: { limit: 2, delay: deps.retryDelay ?? '30 seconds', backoff: 'exponential' },
    timeout: '20 minutes',
    ...(deps.sensitiveOutput === false ? {} : { sensitive: 'output' as const }),
  };
}

/** Run one step body. Refusals stop retries; every other error becomes the constant message. */
async function guarded<T>(deps: StepDeps, state: { refusal?: string }, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof AttributionRefusal) {
      // The platform words the error it hands back itself (measured in the workerd test), so keep ours here.
      state.refusal = err.message;
      throw deps.nonRetryable(err.message);
    }
    deps.logError(deps.codesOf(err));
    throw new Error(GENERIC_STEP_ERROR);
  }
}

export function assertParams(value: unknown): AttributionWorkflowParams {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid attribution workflow params.');
  }
  const keys = Object.keys(value);
  const v = value as Record<string, unknown>;
  const allowed = new Set<string>(ATTRIBUTION_PARAM_FIELDS);
  if (
    keys.some((k) => !allowed.has(k)) ||
    typeof v.jobId !== 'string' || v.jobId === '' ||
    typeof v.investigationId !== 'string' || v.investigationId === '' ||
    (v.sealedKey !== undefined && typeof v.sealedKey !== 'string')
  ) {
    throw new Error('Invalid attribution workflow params.');
  }
  return { jobId: v.jobId, investigationId: v.investigationId, sealedKey: v.sealedKey as string | undefined };
}

export interface AttributionWorkflowResult {
  pairCount: number;
}

/**
 * The whole job: claim, plan, one step per batch of pairs, finish. A step that
 * fails for good records the failure (when the platform lets the instance run
 * one more step); a terminated instance runs nothing, and the recovery cron
 * fails the job and deletes the salt (wrangler.toml.example, docs/DEPLOYMENT.md).
 */
export async function runAttributionWorkflow(
  deps: StepDeps,
  rawParams: unknown,
  step: WorkflowStepLike
): Promise<AttributionWorkflowResult> {
  const params = assertParams(rawParams);
  const { ops } = deps;
  const STEP_CONFIG = stepConfig(deps);
  const state: { refusal?: string } = {};
  try {
    await step.do('claim', STEP_CONFIG, () => guarded(deps, state, () => ops.claim(params)));
    const plan = await step.do('plan', STEP_CONFIG, () => guarded(deps, state, () => ops.plan(params)));
    const batches = Math.ceil(plan.pairCount / PAIRS_PER_STEP);
    for (let b = 0; b < batches; b++) {
      await step.do(`pairs ${b}`, STEP_CONFIG, () => guarded(deps, state, () => ops.runBatch(params, b, plan)));
    }
    return await step.do('finish', STEP_CONFIG, () => guarded(deps, state, () => ops.finish(params, plan)));
  } catch (err) {
    const message = state.refusal ?? GENERIC_STEP_ERROR;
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
