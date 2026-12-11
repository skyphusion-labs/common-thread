/**
 * Decision and handoff for server-key attribution on a Cloudflare Workflow
 * (#379, PR B1). Replaces the Workers VPC dispatch to the attribution container.
 */

import type { AttributionWorkflowParams } from './workflow-steps';

export interface AttributionDispatchEnv {
  /**
   * Workflow binding (`[[workflows]]` in wrangler.toml.example). Server-key
   * attribution runs as an instance of AttributionWorkflow. Absent in local dev
   * and in tests: attribution then stays inline.
   */
  ATTRIBUTION_WORKFLOW?: Workflow<AttributionWorkflowParams>;
}

/** True when the Workflow binding is present. */
export function attributionWorkflowEnabled(env: AttributionDispatchEnv): boolean {
  return Boolean(env.ATTRIBUTION_WORKFLOW);
}

/**
 * Decide whether POST /attribute runs as a Workflow. Only for server-side
 * credentials (source 'environment') with the binding present. BYOK requests
 * (source 'request') always stay on the synchronous inline path, so a
 * user-supplied key never reaches a Workflow instance, its params or its logs
 * (Conrad, 2026-07-11; TM-CT1211-ERNST #379 MUST 8). Without the binding
 * everything stays inline.
 */
export function shouldRunAttributionAsync(
  env: AttributionDispatchEnv,
  credentialSource: 'request' | 'environment'
): boolean {
  return credentialSource === 'environment' && attributionWorkflowEnabled(env);
}
