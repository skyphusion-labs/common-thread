/**
 * Ingest Workflow (#379, PR B2): ingest runs as a Cloudflare Workflow instead of
 * the ingest container.
 *
 * The step logic is in workflow-steps.ts, the operations in workflow-ops.ts.
 * This class only wires the Workflow runtime to them. Export it from the Worker
 * entrypoint and bind it (`[[workflows]]` in wrangler.toml.example).
 *
 * Instance state: params hold ids and the sealed key blob; step outputs hold
 * platform names and counts; step errors are constant strings. Retention and
 * visibility are described in docs/ENCRYPTION-AT-REST.md section "Workflow
 * instance state".
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { resolveDatabase } from '../db';
import { errorCodes } from '../error-codes';
import { createIngestOps, type IngestOpsEnv } from './workflow-ops';
import {
  runIngestWorkflow,
  type IngestStepDeps,
  type IngestWorkflowParams,
  type IngestWorkflowResult,
} from './workflow-steps';

export interface IngestWorkflowEnv extends IngestOpsEnv {
  DB: Hyperdrive;
}

export class IngestWorkflow extends WorkflowEntrypoint<IngestWorkflowEnv, IngestWorkflowParams> {
  async run(event: WorkflowEvent<IngestWorkflowParams>, step: WorkflowStep): Promise<IngestWorkflowResult> {
    const deps: IngestStepDeps = {
      ops: createIngestOps(resolveDatabase(this.env.DB), this.env),
      nonRetryable: (message) => new NonRetryableError(message),
      codesOf: (err) => errorCodes(err) as Record<string, unknown>,
      logError: (codes) => console.error('Ingest workflow step failed:', JSON.stringify(codes)),
    };
    return runIngestWorkflow(deps, event.payload, {
      do: (name, config, callback) =>
        step.do(name, config as never, callback as never) as Promise<never>,
    });
  }
}
