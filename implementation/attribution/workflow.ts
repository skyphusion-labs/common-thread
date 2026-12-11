/**
 * Attribution Workflow (#379, PR B1): server-key attribution runs as a
 * Cloudflare Workflow instead of the attribution container.
 *
 * The step logic is in workflow-steps.ts, the operations in workflow-ops.ts.
 * This class only wires the Workflow runtime to them. Export it from the Worker
 * entrypoint and bind it (`[[workflows]]` in wrangler.toml.example).
 *
 * Instance state: params hold ids and the sealed key blob; step outputs hold
 * counts and the manifest hash; step errors are constant strings. Retention and
 * visibility are described in docs/ENCRYPTION-AT-REST.md section "Workflow
 * instance state".
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { resolveDatabase } from '../db';
import { errorCodes } from '../error-codes';
import { createAttributionOps, type AttributionOpsEnv } from './workflow-ops';
import {
  runAttributionWorkflow,
  type AttributionWorkflowParams,
  type AttributionWorkflowResult,
  type StepDeps,
  type WorkflowStepLike,
} from './workflow-steps';

export interface AttributionWorkflowEnv extends AttributionOpsEnv {
  DB: Hyperdrive;
}

export class AttributionWorkflow extends WorkflowEntrypoint<AttributionWorkflowEnv, AttributionWorkflowParams> {
  async run(event: WorkflowEvent<AttributionWorkflowParams>, step: WorkflowStep): Promise<AttributionWorkflowResult> {
    const deps: StepDeps = {
      ops: createAttributionOps(resolveDatabase(this.env.DB), this.env),
      nonRetryable: (message) => new NonRetryableError(message),
      codesOf: (err) => errorCodes(err) as Record<string, unknown>,
      logError: (codes) => console.error('Attribution workflow step failed:', JSON.stringify(codes)),
    };
    const adapter: WorkflowStepLike = {
      do: (name, config, callback) =>
        step.do(name, config as never, callback as never) as Promise<never>,
    };
    return runAttributionWorkflow(deps, event.payload, adapter);
  }
}
