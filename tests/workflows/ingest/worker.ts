/**
 * Test Worker for the ingest Workflow in the REAL workerd runtime (#379, B2).
 *
 * The class runs the production step module (ingest/workflow-steps.ts) with FAKE
 * ops: mysql2 does not load in the workers pool, so no database is reachable.
 * What this proves: what a real Workflow instance keeps as params, step output
 * and error text, and how a refusal and an ordinary error behave under the
 * platform's retry. The fake ops "see" a payload value and a key and must never
 * let either reach the instance state.
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import {
  IngestRefusal,
  runIngestWorkflow,
  type IngestOps,
  type IngestStepDeps,
} from '../../../implementation/ingest/workflow-steps';
import type { WorkflowStepLike } from '../../../implementation/attribution/workflow-steps';

export const PAYLOAD_VALUE = 'secret-payload-handle-0042';
export const KEY_MATERIAL = 'wf-key-handoff:v1:secret-key-material';

type Env = { ING: Workflow };

const calls: string[] = [];
const failMessages: string[] = [];
const logged: string[] = [];

function opsFor(jobId: string): IngestOps {
  return {
    async claim() { calls.push(`${jobId}:claim`); return { startedAt: '2026-01-01T00:00:00.000Z' }; },
    async plan() {
      calls.push(`${jobId}:plan`);
      void PAYLOAD_VALUE; void KEY_MATERIAL; // seen by the op, never returned
      return { platforms: ['twitter', 'bluesky'] };
    },
    async archive(_p, _c, b) {
      calls.push(`${jobId}:${b.stepName}`);
      if (jobId.startsWith('refuse') && b.index === 0) throw new IngestRefusal('read_only');
      if (jobId.startsWith('boom') && b.index === 0) {
        throw new Error(`ER_PARSE: INSERT INTO account_features VALUES ('${PAYLOAD_VALUE}') key=${KEY_MATERIAL}`);
      }
      return { tweetsProcessed: 3, uniqueAccounts: 2, artifactsCreated: 4, seedsRegistered: 2 };
    },
    async extract(_p, _c, b) { calls.push(`${jobId}:${b.stepName}`); return { extractorRuns: 5 }; },
    async finish(_p, batches) { calls.push(`${jobId}:finish`); return { batches }; },
    async fail(_p, message) { calls.push(`${jobId}:fail`); failMessages.push(message); },
  };
}

export class IngProof extends WorkflowEntrypoint<Env, Record<string, unknown>> {
  async run(event: WorkflowEvent<Record<string, unknown>>, step: WorkflowStep) {
    const jobId = String((event.payload as { jobId?: unknown }).jobId ?? 'unknown');
    const deps: IngestStepDeps = {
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
    return runIngestWorkflow(deps, event.payload, adapter);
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
    await env.ING.create({ id: String(params.jobId), params });
    return new Response(null, { status: 202 });
  },
};
