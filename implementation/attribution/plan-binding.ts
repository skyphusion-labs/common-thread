/**
 * The plan value of a Workflow job (#528): one digest over what the job may
 * work on. The `plan` step stores it on the attribution_jobs row; every later
 * step computes it again from fresh reads and stops on a difference.
 *
 * Never put it in params, a step output or a log. The platform keeps those
 * after a purge, and a digest of the account set there would let a reader
 * confirm a guessed set. Purge deletes the job row.
 */

import { sha256 } from '../archive/hash';
import { attributionPairKey, type PlannedPair } from '../reasoner/runner';

const PLAN_LABEL = 'common-thread:attribution-plan:v1';

export async function attributionPlanValue(
  scope: { jobId: string; investigationId: string },
  manifestHash: string,
  pairs: readonly PlannedPair[]
): Promise<string> {
  const keys: string[] = [];
  for (const pair of pairs) {
    keys.push(await attributionPairKey(
      { account: pair.account_a, platform: pair.platform_a },
      { account: pair.account_b, platform: pair.platform_b }
    ));
  }
  return sha256(new TextEncoder().encode(
    JSON.stringify([PLAN_LABEL, scope.jobId, scope.investigationId, manifestHash, pairs.length, ...keys])
  ));
}
