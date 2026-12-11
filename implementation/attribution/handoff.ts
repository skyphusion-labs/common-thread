/**
 * Run parameters of an async attribution job.
 *
 * AI credentials are NEVER part of a job: the Workflow runs with the Worker's
 * own server-side AI_GATEWAY_URL / ANTHROPIC_API_KEY / CF_AIG_TOKEN, so no
 * user-supplied (BYOK) AI key reaches a job row or a Workflow instance
 * (Conrad, 2026-07-11). These options are stored in attribution_jobs.options_json
 * and read by the Workflow steps; the Workflow params hold only ids and the
 * sealed key blob (see workflow-steps.ts).
 */

/** Non-secret run parameters, a subset of reasoner RunAttributionOptions. */
export interface AttributionJobOptions {
  /** Restrict to this subset of seed accounts. */
  accountFilter?: string[];
  /** Bypass triage and reason on every pair. */
  skipTriage?: boolean;
  /** Maximum reasoning retry attempts per section 7.2.3. */
  maxRetries?: number;
  /** Fixed signal-order randomization seed for deterministic replays. */
  randomizationSeed?: string;
}
