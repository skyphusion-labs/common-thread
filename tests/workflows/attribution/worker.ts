/**
 * Test Worker for the attribution Workflow in the REAL workerd runtime (#379).
 *
 * The class runs the production step module (workflow-steps.ts) with FAKE ops:
 * mysql2 does not load in the workers pool, so no database is reachable here.
 * What this proves: what a real Workflow instance keeps as params, step output
 * and error text, and how a refusal and an ordinary error behave under the
 * platform's retry. The fake ops "see" a feature value and a key and must never
 * let either reach the instance state.
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import {
  AttributionRefusal,
  runAttributionWorkflow,
  type AttributionOps,
  type StepDeps,
  type WorkflowStepLike,
} from '../../../implementation/attribution/workflow-steps';

export const FEATURE_VALUE = 'secret-feature-value-0042';
export const KEY_MATERIAL = 'wf-key-handoff:v1:secret-key-material';

type Env = { ATTR: Workflow };

const calls: string[] = [];
const failMessages: string[] = [];
const logged: string[] = [];

function opsFor(jobId: string): AttributionOps {
  return {
    async claim() { calls.push(`${jobId}:claim`); },
    async plan() {
      calls.push(`${jobId}:plan`);
      void FEATURE_VALUE; void KEY_MATERIAL; // seen by the op, never returned
      return { manifestHash: 'h'.repeat(64), pairCount: 5 };
    },
    async runBatch(_p, b) {
      calls.push(`${jobId}:batch${b}`);
      if (jobId.startsWith('refuse') && b === 0) throw new AttributionRefusal('read_only');
      if (jobId.startsWith('boom') && b === 0) {
        throw new Error(`ER_PARSE: INSERT INTO account_features VALUES ('${FEATURE_VALUE}') key=${KEY_MATERIAL}`);
      }
      return { written: b === 1 ? 1 : 4, skipped: 0 };
    },
    async finish() { calls.push(`${jobId}:finish`); return { pairCount: 5 }; },
    async fail(_p, message) { calls.push(`${jobId}:fail`); failMessages.push(message); },
  };
}

export class AttrProof extends WorkflowEntrypoint<Env, Record<string, unknown>> {
  async run(event: WorkflowEvent<Record<string, unknown>>, step: WorkflowStep) {
    const jobId = String((event.payload as { jobId?: unknown }).jobId ?? 'unknown');
    const deps: StepDeps = {
      ops: opsFor(jobId),
      nonRetryable: (m) => new NonRetryableError(m),
      codesOf: () => ({ code: 'test' }),
      logError: (c) => { logged.push(JSON.stringify(c)); },
      retryDelay: '1 second',
      // Jobs named open-* leave outputs readable so a test can inspect them.
      sensitiveOutput: !jobId.startsWith('open'),
    };
    const adapter: WorkflowStepLike = {
      do: (name, config, cb) => step.do(name, config as never, cb as never) as Promise<never>,
    };
    return runAttributionWorkflow(deps, event.payload, adapter);
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === '/state') {
      return Response.json({ calls, failMessages, logged });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const params = await request.json<Record<string, unknown>>();
    await env.ATTR.create({ id: String(params.jobId), params });
    return new Response(null, { status: 202 });
  },
};
