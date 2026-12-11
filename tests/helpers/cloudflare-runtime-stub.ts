/**
 * Node-project stand-in for the `cloudflare:workers` and `cloudflare:workflows`
 * modules. The node project cannot load them (they exist only in workerd), but
 * the Worker entrypoint re-exports AttributionWorkflow, which extends
 * WorkflowEntrypoint. The class is never run here: node tests call the step
 * module (workflow-steps.ts) directly with a fake step. Real Workflow runtime
 * behavior is covered in the workerd project (tests/workflows/attribution).
 */

export class WorkflowEntrypoint<Env = unknown, Params = unknown> {
  constructor(public ctx: unknown, public env: Env) {}
  run(_event: { payload: Params }, _step: unknown): Promise<unknown> {
    throw new Error('WorkflowEntrypoint.run is not available in the node test project.');
  }
}

export class NonRetryableError extends Error {
  constructor(message: string, name = 'NonRetryableError') {
    super(message);
    this.name = name;
  }
}
