/**
 * Attribution Workflow steps against real MySQL (#379, PR B1, exit criterion 3).
 *
 * The step module (workflow-steps.ts) and the real operations (workflow-ops.ts)
 * run here with a REPLAYING FAKE of WorkflowStep: it caches each step result,
 * retries a failing step the way the platform does, and can be restarted with
 * an empty cache. A fault injected after a partial write proves the replay
 * writes nothing twice.
 *
 * LIMIT, stated in the PR body: no test runs the real Workflow runtime and real
 * MySQL together (mysql2 does not load in the workers pool, see vitest.config.mts).
 * The workerd project (tests/workflows/attribution) proves the runtime side with
 * fake stores.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchMock } from '../helpers/undici-mock';

/** The manifest hash the step code reads. A test changes it to stand for new evidence. */
const manifest = vi.hoisted(() => ({ hash: 'a'.repeat(64) as string | null }));

vi.mock('../../implementation/archive/manifest', () => ({
  ManifestStore: class {
    constructor(_opts: unknown) {}
    async manifestHash(): Promise<string | null> {
      return manifest.hash;
    }
  },
}));

import type { DatabaseClient } from '../../implementation/db';
import { errorCodes } from '../../implementation/error-codes';
import { createWorkflowKeyHandoff, deleteEndedWorkflowKeyHandoffs, openWorkflowKeyHandoff, WorkflowHandoffInactiveError } from '../../implementation/crypto/workflow-handoff';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { claimAttributionJob, completeAttributionJob, failAttributionJob } from '../../implementation/attribution/jobs';
import { attributionPlanValue } from '../../implementation/attribution/plan-binding';
import { createAttributionOps, type AttributionOpsEnv } from '../../implementation/attribution/workflow-ops';
import {
  ATTRIBUTION_PARAM_FIELDS,
  GENERIC_STEP_ERROR,
  PAIRS_PER_STEP,
  runAttributionWorkflow,
  type AttributionOps,
  type AttributionWorkflowParams,
  type StepConfigLike,
  type StepDeps,
  type WorkflowStepLike,
} from '../../implementation/attribution/workflow-steps';
import { planAttribution, runAttributionPairs } from '../../implementation/reasoner/runner';
import { recoverStalledJobs } from '../../implementation/workers/job-recovery';
import { addSeedAccount, createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

const SECRET = 'workflow-handoff-secret-for-tests-0001';

class NonRetryableLike extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableError';
  }
}

/** Replays cached steps, retries a failing step like the platform, can restart from empty. */
class ReplayStep implements WorkflowStepLike {
  cache = new Map<string, unknown>();
  attempts = new Map<string, number>();
  constructor(public afterStep?: (name: string) => Promise<void>) {}
  restart(): void {
    this.cache.clear();
    this.attempts.clear();
  }
  async do<T>(name: string, config: StepConfigLike, callback: () => Promise<T>): Promise<T> {
    if (this.cache.has(name)) return this.cache.get(name) as T;
    const limit = config.retries?.limit ?? 0;
    for (let attempt = 0; ; attempt++) {
      this.attempts.set(name, attempt + 1);
      try {
        const value = await callback();
        this.cache.set(name, structuredClone(value));
        await this.afterStep?.(name);
        return value;
      } catch (err) {
        if (err instanceof NonRetryableLike || attempt >= limit) throw err;
      }
    }
  }
}

function deps(ops: AttributionOps): StepDeps {
  return {
    ops,
    nonRetryable: (m) => new NonRetryableLike(m),
    logError: () => {},
    codesOf: (e) => errorCodes(e) as Record<string, unknown>,
  };
}

const opsEnv: AttributionOpsEnv = {
  ARCHIVE: env.ARCHIVE,
  WORKFLOW_HANDOFF_SECRET: SECRET,
  AI_GATEWAY_URL: 'https://gateway.test/anthropic',
  ANTHROPIC_API_KEY: 'sk-test-key',
  AI_GATEWAY_ALLOWED_HOSTS: 'gateway.test',
};

/** Fails the INSERT after N have run (once) into attribution_runs, before it runs, inside the write transaction. */
function crashingDb(real: DatabaseClient, state: { allowInserts: number }): DatabaseClient {
  return {
    prepare: (sql) => real.prepare(sql),
    withTransaction: (run) =>
      real.withTransaction((tx) =>
        run({
          ...tx,
          prepare: (sql: string) => {
            if (sql.includes('INSERT INTO attribution_runs') && state.allowInserts-- === 0) {
              throw new Error('injected crash after a partial write: SELECT secret-feature-value');
            }
            return tx.prepare(sql);
          },
        })
      ),
  };
}

interface Scenario {
  investigationId: string;
  jobId: string;
  accessToken: string;
  params: AttributionWorkflowParams;
  accounts: string[];
  pairs: number;
}

async function scenario(opts: { accounts?: number; encrypted?: boolean; sealedKey?: boolean } = {}): Promise<Scenario> {
  const n = opts.accounts ?? 4;
  const investigationId = `wfa-${crypto.randomUUID()}`;
  const inv = await createInvestigation(testDb(), { id: investigationId, encrypted: opts.encrypted });
  const accounts = Array.from({ length: n }, (_, i) => `acct${i}-${investigationId.slice(-6)}`);
  for (const account of accounts) {
    await addSeedAccount(testDb(), { investigationId, platform: 'twitter', account });
  }
  const jobId = `attrjob_${crypto.randomUUID()}`;
  await testDb().prepare(
    `INSERT INTO attribution_jobs (job_id, investigation_id, status, options_json, created_at)
     VALUES (?, ?, 'queued', '{}', ?)`
  ).bind(jobId, investigationId, new Date().toISOString()).run();
  const params: AttributionWorkflowParams = { jobId, investigationId };
  if (opts.encrypted && opts.sealedKey !== false) {
    params.sealedKey = await createWorkflowKeyHandoff(testDb(), SECRET, inv.accessToken, {
      investigationId, jobId, kind: 'attribution',
    });
  }
  return { investigationId, jobId, accessToken: inv.accessToken, params, accounts, pairs: (n * (n - 1)) / 2 };
}

async function runRows(s: Scenario) {
  return (await testDb().prepare(
    'SELECT account_a, account_b, job_id, pair_key, output_json FROM attribution_runs WHERE investigation_id = ? ORDER BY id'
  ).bind(s.investigationId).all<{ account_a: string; account_b: string; job_id: string; pair_key: string; output_json: string }>()).results ?? [];
}

async function job(s: Scenario) {
  return testDb().prepare('SELECT status, container_name, heartbeat_at, error_message, pair_count FROM attribution_jobs WHERE job_id = ?')
    .bind(s.jobId).first<{ status: string; container_name: string | null; heartbeat_at: string | null; error_message: string | null; pair_count: number | null }>();
}

async function saltRows(s: Scenario): Promise<number> {
  const r = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE job_id = ?').bind(s.jobId).first<{ c: number }>();
  return Number(r?.c ?? 0);
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let originalFetch: typeof fetch;

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get('https://gateway.test')
    .intercept({ path: '/anthropic/v1/messages', method: 'POST' })
    .reply(200, {
      id: 'msg_test', type: 'message', role: 'assistant',
      content: [{ type: 'text', text: JSON.stringify({ verdict: 'obviously_not_coordinated', reason: 'none' }) }],
      model: 'claude-haiku-4-5-20260101', stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }, { headers: { 'content-type': 'application/json' } })
    .persist();
});

beforeEach(() => {
  manifest.hash = 'a'.repeat(64);
  originalFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, 'fetch');
});
afterEach(() => {
  fetchSpy.mockRestore();
});

describe('clean run', () => {
  it('claims, plans, writes one row per pair in batches, completes, and kills the salt', async () => {
    const s = await scenario({ accounts: 4 });
    expect(s.pairs).toBe(6);
    expect(Math.ceil(s.pairs / PAIRS_PER_STEP)).toBe(2);
    const step = new ReplayStep();
    const result = await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step);
    expect(result).toEqual({ pairCount: 6 });
    const rows = await runRows(s);
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => r.pair_key)).size).toBe(6);
    expect(rows.every((r) => r.job_id === s.jobId)).toBe(true);
    expect(await job(s)).toMatchObject({ status: 'completed', container_name: 'workflow', pair_count: 6 });
    expect([...step.cache.keys()]).toEqual(['claim', 'plan', 'pairs 0', 'pairs 1', 'finish']);
  });
});

describe('MUST 6 / exit criterion 3: a replayed pair writes nothing', () => {
  it('a crash after a partial write, then the retry: no duplicate rows, same pairs as a clean run', async () => {
    const clean = await scenario({ accounts: 4 });
    await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), clean.params, new ReplayStep());
    const cleanPairs = (await runRows(clean)).map((r) => r.account_a.slice(0, 5) + r.account_b.slice(0, 5)).sort();

    const s = await scenario({ accounts: 4 });
    // Two rows of batch 0 are written, then the third INSERT crashes before it runs.
    const state = { allowInserts: 2 };
    const step = new ReplayStep();
    await runAttributionWorkflow(deps(createAttributionOps(crashingDb(testDb(), state), opsEnv)), s.params, step);
    expect(step.attempts.get('pairs 0')).toBe(2); // failed once, retried
    const rows = await runRows(s);
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => r.pair_key)).size).toBe(6);
    expect(rows.map((r) => r.account_a.slice(0, 5) + r.account_b.slice(0, 5)).sort()).toEqual(cleanPairs);
    expect(await job(s)).toMatchObject({ status: 'completed', pair_count: 6 });
  });

  it('the retry does not call the model again for pairs already written', async () => {
    const s = await scenario({ accounts: 4 });
    const state = { allowInserts: 2 };
    await runAttributionWorkflow(deps(createAttributionOps(crashingDb(testDb(), state), opsEnv)), s.params, new ReplayStep());
    const modelCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('gateway.test')).length;
    // 6 pairs + 1 repeated for the pair whose INSERT crashed. Not 6 + 3.
    expect(modelCalls).toBe(7);
  });

  it('a step whose result was lost after the batch committed replays with zero new rows and zero model calls', async () => {
    const s = await scenario({ accounts: 4 });
    const real = createAttributionOps(testDb(), opsEnv);
    let lost = false;
    const ops: AttributionOps = {
      ...real,
      runBatch: async (p, b, plan) => {
        const out = await real.runBatch(p, b, plan);
        if (b === 0 && !lost) {
          lost = true;
          throw new Error('step result lost after commit');
        }
        return out;
      },
    };
    await runAttributionWorkflow(deps(ops), s.params, new ReplayStep());
    expect(await runRows(s)).toHaveLength(6);
    const modelCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('gateway.test')).length;
    expect(modelCalls).toBe(6);
  });

  it('a pair that races past the done check still writes nothing twice (row check and unique key)', async () => {
    const s = await scenario({ accounts: 2 });
    const ops = createAttributionOps(testDb(), opsEnv);
    await ops.claim(s.params);
    const plan = await planAttribution(
      { DB: testDb(), ARCHIVE: env.ARCHIVE } as never,
      { investigationId: s.investigationId }
    );
    const binding = {
      jobId: s.jobId,
      guard: async () => {},
      isDone: async () => false, // two writers both believe the pair is not done
    };
    const run = () => runAttributionPairs(
      { DB: testDb(), ARCHIVE: env.ARCHIVE, AI_GATEWAY_URL: opsEnv.AI_GATEWAY_URL!, ANTHROPIC_API_KEY: 'k', TRIAGE_MODEL: 't', REASONING_MODEL: 'r' },
      { investigationId: s.investigationId, job: binding },
      plan.manifestHash,
      plan.pairs
    );
    const first = await run();
    const second = await run();
    expect(second[0].attributionRunId).toBe(first[0].attributionRunId);
    expect(await runRows(s)).toHaveLength(1);
  });

  it('restarting a finished instance (empty cache) writes nothing and calls no model', async () => {
    const s = await scenario({ accounts: 3 });
    const step = new ReplayStep();
    await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step);
    const before = await runRows(s);
    const callsBefore = fetchSpy.mock.calls.length;
    step.restart();
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step))
      .rejects.toThrow('The job is not running. Attribution stopped.');
    expect(await runRows(s)).toEqual(before);
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
    expect(await job(s)).toMatchObject({ status: 'completed' });
    expect(step.attempts.get('claim')).toBe(1); // refusal is not retried
  });

  it('the unique key refuses a second row for the same (job, pair, manifest hash) and ignores inline rows', async () => {
    const s = await scenario({ accounts: 2 });
    await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, new ReplayStep());
    const [row] = await runRows(s);
    const dup = testDb().prepare(
      `INSERT INTO attribution_runs (investigation_id, account_a, account_b, platform_a, platform_b, model_name, model_version,
         reasoning_prompt_version, input_feature_count, confidence_band, output_summary, output_json, started_at, completed_at,
         manifest_hash_at_run, job_id, pair_key)
       SELECT investigation_id, account_a, account_b, platform_a, platform_b, model_name, model_version, reasoning_prompt_version,
         input_feature_count, confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run, job_id, pair_key
       FROM attribution_runs WHERE job_id = ? AND pair_key = ?`
    ).bind(row.job_id, row.pair_key).run();
    await expect(dup).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    // Inline rows (job_id NULL) can repeat: the key does not apply to them.
    const inline = () => testDb().prepare(
      `INSERT INTO attribution_runs (investigation_id, account_a, account_b, platform_a, platform_b, model_name, model_version,
         reasoning_prompt_version, input_feature_count, confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run)
       SELECT investigation_id, account_a, account_b, platform_a, platform_b, model_name, model_version, reasoning_prompt_version,
         input_feature_count, confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
       FROM attribution_runs WHERE job_id = ? AND pair_key = ?`
    ).bind(row.job_id, row.pair_key).run();
    await inline();
    await inline();
    expect(await runRows(s)).toHaveLength(3);
  });
});

describe('MUST 5: the seal and the running job are checked under the lock in each step', () => {
  it('a seal during the workflow: later steps write zero rows, the instance errors, no retry loop', async () => {
    const s = await scenario({ accounts: 4 });
    const step = new ReplayStep(async (name) => {
      if (name === 'pairs 0') {
        const out = await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.accessToken), new Date().toISOString());
        expect(out.sealed).toBe(true);
      }
    });
    const callsAtSeal = { n: -1 };
    const sealingAfter = step.afterStep!;
    step.afterStep = async (name) => {
      await sealingAfter(name);
      if (name === 'pairs 0') callsAtSeal.n = fetchSpy.mock.calls.length;
    };
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step))
      .rejects.toThrow('Investigation is read-only. Attribution stopped.');
    expect(fetchSpy.mock.calls.length).toBe(callsAtSeal.n); // no model spend after the seal
    expect((await runRows(s)).length).toBe(PAIRS_PER_STEP); // batch 0 only
    expect(step.attempts.get('pairs 1')).toBe(1);
    expect(await job(s)).toMatchObject({ status: 'failed', error_message: 'Investigation is read-only. Attribution stopped.' });
    expect(await saltRows(s)).toBe(0);
  });

  it('a seal that commits while a pair is with the model: that pair is not written, earlier pairs stay', async () => {
    const s = await scenario({ accounts: 3 });
    const orig = originalFetch;
    let calls = 0;
    fetchSpy.mockImplementation(async (...args: Parameters<typeof fetch>) => {
      calls++;
      if (calls === 2) {
        await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.accessToken), new Date().toISOString());
      }
      return orig(...args);
    });
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, new ReplayStep()))
      .rejects.toThrow('Investigation is read-only. Attribution stopped.');
    expect((await runRows(s)).length).toBe(1);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });

  it('a job that is no longer running refuses the write', async () => {
    const s = await scenario({ accounts: 3 });
    const ops = createAttributionOps(testDb(), opsEnv);
    await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    await testDb().prepare("UPDATE attribution_jobs SET status = 'failed' WHERE job_id = ?").bind(s.jobId).run();
    await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await runRows(s)).toHaveLength(0);
  });

  it('the account set changing during the job stops it', async () => {
    const s = await scenario({ accounts: 3 });
    const ops = createAttributionOps(testDb(), opsEnv);
    await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    await addSeedAccount(testDb(), { investigationId: s.investigationId, platform: 'twitter', account: 'late-account' });
    await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'plan_changed' });
    expect(await runRows(s)).toHaveLength(0);
  });
});

describe('MUST 10: an encrypted investigation with no usable blob refuses', () => {
  it('no blob in the params: refused at claim, nothing written, job failed', async () => {
    const s = await scenario({ accounts: 2, encrypted: true, sealedKey: false });
    const step = new ReplayStep();
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step))
      .rejects.toThrow('An encrypted investigation needs a key handoff. Attribution refused.');
    expect(await runRows(s)).toHaveLength(0);
    expect(await job(s)).toMatchObject({ status: 'failed' });
    expect(fetchSpy.mock.calls.filter((c) => String(c[0]).includes('gateway.test'))).toHaveLength(0);
  });

  it('a blob but no wrapping secret: refused, never plaintext', async () => {
    const s = await scenario({ accounts: 2, encrypted: true });
    const ops = createAttributionOps(testDb(), { ...opsEnv, WORKFLOW_HANDOFF_SECRET: undefined });
    await expect(runAttributionWorkflow(deps(ops), s.params, new ReplayStep())).rejects.toThrow('needs a key handoff');
    expect(await runRows(s)).toHaveLength(0);
  });

  it('a blob from another job is refused', async () => {
    const a = await scenario({ accounts: 2, encrypted: true });
    const b = await scenario({ accounts: 2, encrypted: true });
    const mixed = { ...b.params, sealedKey: a.params.sealedKey };
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), mixed, new ReplayStep())).rejects.toThrow();
    expect(await runRows(b)).toHaveLength(0);
  });

  it('with a good blob the run completes, conclusions are ciphertext, and the salt is gone', async () => {
    const s = await scenario({ accounts: 3, encrypted: true });
    await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, new ReplayStep());
    const rows = await runRows(s);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.output_json.startsWith('enc:'))).toBe(true);
    expect(await saltRows(s)).toBe(0);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.params.sealedKey!, {
      investigationId: s.investigationId, jobId: s.jobId, kind: 'attribution',
    })).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
  });
});

describe('MUST 1, 2, 11: params, step output, errors and logs hold no feature value and no key', () => {
  it('params carry exactly the allowed fields; extra fields are refused before any work', async () => {
    expect([...ATTRIBUTION_PARAM_FIELDS].sort()).toEqual(['investigationId', 'jobId', 'sealedKey']);
    const s = await scenario({ accounts: 2 });
    const bad = { ...s.params, accessToken: 'tok' };
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), bad, new ReplayStep()))
      .rejects.toThrow('Invalid attribution workflow params.');
    expect(await job(s)).toMatchObject({ status: 'queued' });
  });

  it('step outputs hold counts and the manifest hash only; errors are constant strings; logs are clean', async () => {
    const s = await scenario({ accounts: 3, encrypted: true });
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    try {
      const state = { allowInserts: 1 };
      const step = new ReplayStep();
      await runAttributionWorkflow(deps(createAttributionOps(crashingDb(testDb(), state), opsEnv)), s.params, step);
      const outputs = JSON.stringify([...step.cache.entries()]);
      for (const secret of [s.accessToken, 'wf-key-handoff', ...s.accounts, 'secret-feature-value', 'enc:']) {
        expect(outputs).not.toContain(secret);
      }
      expect(step.cache.get('plan')).toEqual({ manifestHash: 'a'.repeat(64), pairCount: 3 });
      expect(step.cache.get('pairs 0')).toEqual({ written: 2, skipped: 1 }) // the retry skips the pair written before the crash;
      const logged = spies.flatMap((sp) => sp.mock.calls).map((c) => c.map(String).join(' ')).join('\n');
      expect(logged).not.toContain('wf-key-handoff');
      expect(logged).not.toContain(s.accessToken);
    } finally {
      spies.forEach((sp) => sp.mockRestore());
    }
  });

  it('an error that carries SQL and a value surfaces as the constant message', async () => {
    const s = await scenario({ accounts: 2 });
    const real = createAttributionOps(testDb(), opsEnv);
    const ops: AttributionOps = {
      ...real,
      runBatch: async () => { throw new Error('ER_X: INSERT ... VALUES (secret-feature-value)'); },
    };
    const step = new ReplayStep();
    await expect(runAttributionWorkflow(deps(ops), s.params, step)).rejects.toThrow(GENERIC_STEP_ERROR);
    const job1 = await job(s);
    expect(job1?.error_message ?? '').not.toContain('secret-feature-value');
    expect(job1).toMatchObject({ status: 'failed' });
  });
});

describe('(b) a terminated instance and (c) a null heartbeat: the salt dies through the sweep', () => {
  async function runningWithSalt() {
    const s = await scenario({ accounts: 3, encrypted: true });
    const ops = createAttributionOps(testDb(), opsEnv);
    // The platform terminated the instance after step "pairs 0": nothing else runs, no hook fires.
    await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    await ops.runBatch(s.params, 0, plan);
    const scope = { investigationId: s.investigationId, jobId: s.jobId, kind: 'attribution' as const };
    return { s, scope };
  }

  it('a terminated instance leaves the job running, and each step beat the heartbeat', async () => {
    const { s, scope } = await runningWithSalt();
    const j = await job(s);
    expect(j?.status).toBe('running');
    expect(j?.heartbeat_at).not.toBeNull();
    expect(await saltRows(s)).toBe(1);
    await openWorkflowKeyHandoff(testDb(), SECRET, s.params.sealedKey!, scope); // still opens while fresh
    await recoverStalledJobs(testDb());
    expect(await saltRows(s)).toBe(1); // a live job keeps its salt
  });

  it('a stale heartbeat: refused at once, then the sweep fails the job and deletes the salt', async () => {
    const { s, scope } = await runningWithSalt();
    await testDb().prepare("UPDATE attribution_jobs SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(s.jobId).run();
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.params.sealedKey!, scope)).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
    expect(await saltRows(s)).toBe(1);
    await recoverStalledJobs(testDb());
    expect(await saltRows(s)).toBe(0);
    expect((await job(s))?.status).toBe('failed');
  });

  it('a running job with a NULL heartbeat does not keep its salt', async () => {
    const { s, scope } = await runningWithSalt();
    await testDb().prepare("UPDATE attribution_jobs SET heartbeat_at = NULL, created_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(s.jobId).run();
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.params.sealedKey!, scope)).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
    await recoverStalledJobs(testDb());
    expect(await saltRows(s)).toBe(0);
  });

  it('a salt older than the age bound is deleted even for a job with a fresh heartbeat', async () => {
    const { s } = await runningWithSalt();
    await testDb().prepare("UPDATE workflow_key_handoffs SET created_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(s.jobId).run();
    await recoverStalledJobs(testDb());
    expect(await saltRows(s)).toBe(0);
  });
});

describe('F1: the production path refuses a job that stopped reporting (through createAttributionOps)', () => {
  const gatewayCalls = () => fetchSpy.mock.calls.filter((c) => String(c[0]).includes('gateway.test')).length;

  async function afterBatchZero() {
    const s = await scenario({ accounts: 4, encrypted: true });
    const ops = createAttributionOps(testDb(), opsEnv);
    await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    await ops.runBatch(s.params, 0, plan);
    return { s, ops, plan };
  }

  it('a stale heartbeat, then runBatch: job_not_running, zero new rows, zero model calls', async () => {
    const { s, ops, plan } = await afterBatchZero();
    const rowsBefore = await runRows(s);
    const callsBefore = gatewayCalls();
    await testDb().prepare("UPDATE attribution_jobs SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(s.jobId).run();
    await expect(ops.runBatch(s.params, 1, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await runRows(s)).toEqual(rowsBefore);
    expect(gatewayCalls()).toBe(callsBefore);
    expect((await job(s))?.heartbeat_at).toBe('2000-01-01T00:00:00.000Z'); // the refusal did not revive it
  });

  it('a NULL heartbeat, then runBatch: job_not_running, zero new rows, zero model calls', async () => {
    const { s, ops, plan } = await afterBatchZero();
    const rowsBefore = await runRows(s);
    const callsBefore = gatewayCalls();
    await testDb().prepare('UPDATE attribution_jobs SET heartbeat_at = NULL WHERE job_id = ?').bind(s.jobId).run();
    await expect(ops.runBatch(s.params, 1, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await runRows(s)).toEqual(rowsBefore);
    expect(gatewayCalls()).toBe(callsBefore);
    expect((await job(s))?.heartbeat_at).toBeNull();
  });

  it('a stale heartbeat, then a full restart of the instance: refused at claim, nothing written', async () => {
    const { s } = await afterBatchZero();
    const rowsBefore = await runRows(s);
    const callsBefore = gatewayCalls();
    await testDb().prepare("UPDATE attribution_jobs SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(s.jobId).run();
    const restarted = new ReplayStep();
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, restarted))
      .rejects.toThrow('The job is not running. Attribution stopped.');
    expect(restarted.attempts.get('claim')).toBe(1); // a refusal is not retried
    expect(await runRows(s)).toEqual(rowsBefore);
    expect(gatewayCalls()).toBe(callsBefore);
  });

  it('a salt older than 72 hours is refused at open, with a fresh heartbeat', async () => {
    const { s, ops, plan } = await afterBatchZero();
    const rowsBefore = await runRows(s);
    const callsBefore = gatewayCalls();
    await testDb().prepare("UPDATE workflow_key_handoffs SET created_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(s.jobId).run();
    await expect(ops.runBatch(s.params, 1, plan)).rejects.toMatchObject({ code: 'handoff_inactive' });
    expect(await runRows(s)).toEqual(rowsBefore);
    expect(gatewayCalls()).toBe(callsBefore);
  });
});

describe('F2: the running-job check sits in the write transaction (MUST 5)', () => {
  it('a job that ends while a pair is with the model: that pair is not written, earlier pairs stay, the step ends job_not_running', async () => {
    const s = await scenario({ accounts: 3 });
    const ops = createAttributionOps(testDb(), opsEnv);
    await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    const orig = originalFetch;
    let calls = 0;
    fetchSpy.mockImplementation(async (...args: Parameters<typeof fetch>) => {
      calls++;
      if (calls === 2) {
        // The second pair is with the model now. The job ends (a failed job, as the sweep would leave it).
        await testDb().prepare("UPDATE attribution_jobs SET status = 'failed' WHERE job_id = ?").bind(s.jobId).run();
      }
      return orig(...args);
    });
    await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(calls).toBe(2); // no model call after the job ended
    expect(await runRows(s)).toHaveLength(1);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });
});

// ---------------------------------------------------------------------------
// #528: the steps are bound to their plan, job and investigation.
// ---------------------------------------------------------------------------

/** Calls `onSql` for each statement; what it returns, if anything, is prepared instead. */
function watchedDb(onSql: (sql: string, inTx: boolean) => D1PreparedLike | void): DatabaseClient {
  const real = testDb();
  return {
    prepare: (sql) => (onSql(sql, false) as never) ?? real.prepare(sql),
    withTransaction: (run) => real.withTransaction((tx) => run({
      ...tx,
      prepare: (sql: string) => (onSql(sql, true) as never) ?? tx.prepare(sql),
    })),
  };
}
type D1PreparedLike = { bind: (...args: unknown[]) => { run: () => Promise<{ meta: { changes: number } }> } };

/** Same number of accounts, another account. */
async function renameSeed(s: Scenario, index = 0): Promise<void> {
  const out = await testDb().prepare(
    'UPDATE seed_accounts SET account_identifier = ? WHERE investigation_id = ? AND account_identifier = ?'
  ).bind(`renamed-${s.investigationId.slice(-6)}`, s.investigationId, s.accounts[index]).run();
  expect(out.meta.changes).toBe(1);
}

async function planValue(s: Scenario): Promise<string | null> {
  const r = await testDb().prepare('SELECT plan_sha256 FROM attribution_jobs WHERE job_id = ?')
    .bind(s.jobId).first<{ plan_sha256: string | null }>();
  return r?.plan_sha256 ?? null;
}

async function setPlanValue(s: Scenario, value: string | null): Promise<void> {
  await testDb().prepare('UPDATE attribution_jobs SET plan_sha256 = ? WHERE job_id = ?').bind(value, s.jobId).run();
}

async function metadata(s: Scenario): Promise<string | null> {
  const r = await testDb().prepare('SELECT metadata_json FROM investigations WHERE id = ?')
    .bind(s.investigationId).first<{ metadata_json: string | null }>();
  return r?.metadata_json ?? null;
}

async function planned(opts: { accounts?: number; encrypted?: boolean } = {}, db: DatabaseClient = testDb()) {
  const s = await scenario(opts);
  const ops = createAttributionOps(db, opsEnv);
  await ops.claim(s.params);
  const plan = await ops.plan(s.params);
  return { s, ops, plan };
}

const PAIR_LIST_SQL = /SELECT DISTINCT account_identifier, platform\s+FROM seed_accounts/;

describe('#528 N1: a batch and finish refuse when the plan changed', () => {
  it('a seed renamed after plan, same count: the first batch refuses and writes nothing', async () => {
    const { s, ops, plan } = await planned();
    await renameSeed(s);
    await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'plan_changed' });
    expect(await runRows(s)).toHaveLength(0);
  });

  it('a seed swapped between two batches: the second batch refuses, the job fails, earlier rows stay', async () => {
    const s = await scenario({ accounts: 4 });
    const step = new ReplayStep(async (name) => { if (name === 'pairs 0') await renameSeed(s, 3); });
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step))
      .rejects.toThrow('The account set or the manifest changed during the job. Attribution stopped.');
    expect(step.attempts.get('pairs 1')).toBe(1); // a refusal is not retried
    expect(await runRows(s)).toHaveLength(PAIRS_PER_STEP);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });

  it('a seed swapped after the last batch: finish refuses and writes no metadata', async () => {
    const { s, ops, plan } = await planned({ accounts: 3 });
    await ops.runBatch(s.params, 0, plan);
    const before = await metadata(s);
    await renameSeed(s);
    await expect(ops.finish(s.params, plan)).rejects.toMatchObject({ code: 'plan_changed' });
    expect(await runRows(s)).toHaveLength(3);
    expect(await metadata(s)).toBe(before);
    expect(await job(s)).toMatchObject({ status: 'running' });
  });

  it('a seed swapped after the metadata was written: the completion refuses', async () => {
    let swap: (() => Promise<void>) | undefined;
    const real = testDb();
    let wroteMetadata = false;
    const db: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: async (run) => {
        const out = await real.withTransaction((tx) => run({
          ...tx,
          prepare: (sql: string) => {
            if (/UPDATE investigations\s+SET metadata_json/.test(sql)) wroteMetadata = true;
            return tx.prepare(sql);
          },
        }));
        if (wroteMetadata && swap) { const go = swap; swap = undefined; await go(); }
        return out;
      },
    };
    const { s, ops, plan } = await planned({ accounts: 3 }, db);
    await ops.runBatch(s.params, 0, plan);
    swap = () => renameSeed(s);
    await expect(ops.finish(s.params, plan)).rejects.toMatchObject({ code: 'plan_changed' });
    expect(wroteMetadata).toBe(true);
    expect(await job(s)).toMatchObject({ status: 'running', pair_count: null });
  });

  it('too few seeds left is a changed plan, not a retried error', async () => {
    const { s, ops, plan } = await planned({ accounts: 2 });
    await testDb().prepare('UPDATE seed_accounts SET removed_at = ? WHERE investigation_id = ? AND account_identifier = ?')
      .bind(new Date().toISOString(), s.investigationId, s.accounts[0]).run();
    await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'plan_changed' });
  });

  it('a manifest that changed after plan: the batch and finish refuse', async () => {
    const { s, ops, plan } = await planned({ accounts: 3 });
    for (const hash of ['b'.repeat(64), null]) {
      manifest.hash = hash;
      await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'plan_changed' });
      await expect(ops.finish(s.params, plan)).rejects.toMatchObject({ code: 'plan_changed' });
    }
    expect(await runRows(s)).toHaveLength(0);
  });

  it('the manifest hash in the step output is compared on its own', async () => {
    const { s, ops, plan } = await planned({ accounts: 3 });
    // The stored value still matches the current manifest; only the step output disagrees.
    await expect(ops.runBatch(s.params, 0, { ...plan, manifestHash: 'b'.repeat(64) }))
      .rejects.toMatchObject({ code: 'plan_changed' });
    expect(await runRows(s)).toHaveLength(0);
  });

  it('the stored value covers the manifest hash on its own', async () => {
    const { s, ops, plan } = await planned({ accounts: 3 });
    // The step output matches the current manifest; only the stored value disagrees.
    manifest.hash = 'b'.repeat(64);
    await expect(ops.runBatch(s.params, 0, { ...plan, manifestHash: 'b'.repeat(64) }))
      .rejects.toMatchObject({ code: 'plan_changed' });
    expect(await runRows(s)).toHaveLength(0);
  });

  it('the plan value depends on the job, the investigation, the manifest, each pair and their order', async () => {
    const scope = { jobId: 'j1', investigationId: 'i1' };
    const p = (a: string, b: string) => ({ account_a: a, account_b: b, platform_a: 'x', platform_b: 'x' });
    const pairs = [p('a', 'b'), p('a', 'c')];
    const values = await Promise.all([
      attributionPlanValue(scope, 'm1', pairs),
      attributionPlanValue({ ...scope, jobId: 'j2' }, 'm1', pairs),
      attributionPlanValue({ ...scope, investigationId: 'i2' }, 'm1', pairs),
      attributionPlanValue(scope, 'm2', pairs),
      attributionPlanValue(scope, 'm1', [p('a', 'b'), p('a', 'd')]),
      attributionPlanValue(scope, 'm1', [pairs[1], pairs[0]]),
    ]);
    expect(new Set(values).size).toBe(6);
    expect(values[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(await attributionPlanValue(scope, 'm1', pairs)).toBe(values[0]);
  });
});

describe('#528 N2 and N6: the reads that decide run in a transaction', () => {
  it('the seed list of plan, each batch and finish, the run list, the count and the done check', async () => {
    const log: { sql: string; inTx: boolean }[] = [];
    const { s, ops, plan } = await planned({ accounts: 3 }, watchedDb((sql, inTx) => { log.push({ sql, inTx }); }));
    const read = (pattern: RegExp) => log.filter((l) => pattern.test(l.sql)).map((l) => l.inTx);
    expect(read(PAIR_LIST_SQL)).toEqual([true]);
    log.length = 0;
    await ops.runBatch(s.params, 0, plan);
    expect(read(PAIR_LIST_SQL)).toEqual([true]);
    expect(read(/SELECT id FROM attribution_runs WHERE job_id = \? AND pair_key = \?/)).not.toContain(false);
    expect(read(/SELECT id FROM attribution_runs WHERE job_id = \? AND pair_key = \?/).length).toBeGreaterThan(0);
    log.length = 0;
    await ops.finish(s.params, plan);
    expect(read(PAIR_LIST_SQL)).toEqual([true, true]); // before the metadata and before the completion
    expect(read(/SELECT COUNT\(\*\) AS n FROM attribution_runs/)).toEqual([true]);
    expect(read(/confidence_band\s+FROM attribution_runs/)).toEqual([true]);
  });
});

describe('#528 N3: the plan value lives on the job row only and is written once', () => {
  it('the plan output is exactly the manifest hash and the pair count; no step output or log holds the value', async () => {
    const s = await scenario({ accounts: 3 });
    const logs: unknown[] = [];
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a); }));
    const step = new ReplayStep();
    try {
      await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    expect(step.cache.get('plan')).toEqual({ manifestHash: 'a'.repeat(64), pairCount: 3 });
    const value = await planValue(s);
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([s.params, ...step.cache.values(), logs])).not.toContain(value!);
  });

  it('a replayed plan with the same seeds returns the same output; with other seeds it refuses and keeps the value', async () => {
    const { s, ops, plan } = await planned({ accounts: 3 });
    const value = await planValue(s);
    expect(value).not.toBeNull();
    expect(await ops.plan(s.params)).toEqual(plan);
    await renameSeed(s);
    await expect(ops.plan(s.params)).rejects.toMatchObject({ code: 'plan_changed' });
    expect(await planValue(s)).toBe(value);
  });

  it('a plan write that changes no row refuses', async () => {
    const s = await scenario({ accounts: 2 });
    const ops = createAttributionOps(watchedDb((sql) => (/SET plan_sha256 = \?/.test(sql)
      ? { bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }) } : undefined)), opsEnv);
    await ops.claim(s.params);
    await expect(ops.plan(s.params)).rejects.toMatchObject({ code: 'job_not_running' });
  });
});

describe('#528 N4: a running job with no stored plan is refused', () => {
  it('the batch and finish refuse with plan_unbound, write nothing and do not bind late', async () => {
    const { s, ops, plan } = await planned({ accounts: 3 });
    await setPlanValue(s, null);
    await expect(ops.runBatch(s.params, 0, plan)).rejects.toMatchObject({ code: 'plan_unbound' });
    await expect(ops.finish(s.params, plan)).rejects.toMatchObject({ code: 'plan_unbound' });
    expect(await runRows(s)).toHaveLength(0);
    expect(await planValue(s)).toBeNull();
  });

  it('a job in flight over the upgrade: failed once, salt gone, written rows stay', async () => {
    const s = await scenario({ accounts: 4, encrypted: true });
    const step = new ReplayStep(async (name) => { if (name === 'pairs 0') await setPlanValue(s, null); });
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, step))
      .rejects.toThrow('The job has no stored pair plan. Attribution stopped. Start attribution again.');
    expect(step.attempts.get('pairs 1')).toBe(1);
    expect(await job(s)).toMatchObject({ status: 'failed' });
    expect(await saltRows(s)).toBe(0);
    expect(await runRows(s)).toHaveLength(PAIRS_PER_STEP);
  });
});

describe('#528 N5: every job-row write names the job, the investigation, the status and the executor', () => {
  it('ids that do not belong together change nothing: job A stays running with its salt', async () => {
    const { s: a, ops, plan } = await planned({ accounts: 3, encrypted: true });
    const b = await scenario({ accounts: 3 });
    const mixed: AttributionWorkflowParams = { jobId: a.jobId, investigationId: b.investigationId };
    await ops.fail(mixed, 'stop');
    await expect(ops.runBatch(mixed, 0, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    await expect(ops.finish(mixed, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await completeAttributionJob(testDb(), a.jobId, 1, 'workflow', b.investigationId)).toBe(false);
    expect(await job(a)).toMatchObject({ status: 'running', error_message: null });
    expect(await saltRows(a)).toBe(1);
    expect(await runRows(a)).toHaveLength(0);
    expect(await runRows(b)).toHaveLength(0);
  });

  it('a queued job of another investigation is not failed either', async () => {
    const a = await scenario({ accounts: 2, encrypted: true });
    const b = await scenario({ accounts: 2 });
    await createAttributionOps(testDb(), opsEnv).fail({ jobId: a.jobId, investigationId: b.investigationId }, 'stop');
    expect(await failAttributionJob(testDb(), a.jobId, 'stop', null, b.investigationId)).toBe(false);
    expect(await job(a)).toMatchObject({ status: 'queued' });
    expect(await saltRows(a)).toBe(1);
  });

  it('a job another executor runs is not claimed, failed or completed', async () => {
    const s = await scenario({ accounts: 2 });
    expect(await claimAttributionJob(testDb(), s.jobId, s.investigationId, 'inline-executor')).toBe(true);
    const ops = createAttributionOps(testDb(), opsEnv);
    await expect(ops.claim(s.params)).rejects.toMatchObject({ code: 'job_not_running' });
    await ops.fail(s.params, 'stop');
    expect(await completeAttributionJob(testDb(), s.jobId, 1, 'workflow', s.investigationId)).toBe(false);
    expect(await job(s)).toMatchObject({ status: 'running', container_name: 'inline-executor' });
  });

  it('a job of a sealed investigation still ends: fail takes no investigation lock', async () => {
    const { s } = await planned({ accounts: 2 });
    await testDb().prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(s.investigationId).run();
    const log: string[] = [];
    await createAttributionOps(watchedDb((sql) => { log.push(sql); }), opsEnv).fail(s.params, 'stop');
    expect(await job(s)).toMatchObject({ status: 'failed' });
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((sql) => !/\binvestigations\b/.test(sql) && !/FOR UPDATE/i.test(sql))).toBe(true);
  });
});

describe('#528 N6: finish writes only for its own running job, in one completion transaction', () => {
  /** Runs `hook` once, right after the first transaction that follows `arm()`. */
  function afterNextTx(hook: () => Promise<void>) {
    const real = testDb();
    let armed = false;
    const db: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: async (run) => {
        const out = await real.withTransaction(run);
        if (armed) { armed = false; await hook(); }
        return out;
      },
    };
    return { db, arm: () => { armed = true; } };
  }

  it('a job the sweep failed after the step opened: no metadata, refused, not completed', async () => {
    let current: Scenario | undefined;
    const { db, arm } = afterNextTx(async () => {
      await testDb().prepare("UPDATE attribution_jobs SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?").bind(current!.jobId).run();
      await recoverStalledJobs(testDb());
    });
    const { s, ops, plan } = await planned({ accounts: 3 }, db);
    current = s;
    await ops.runBatch(s.params, 0, plan);
    const before = await metadata(s);
    arm();
    await expect(ops.finish(s.params, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await metadata(s)).toBe(before);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });

  it('a throw between the job UPDATE and the salt delete leaves the job running, and the retry completes it', async () => {
    let crash = false;
    const { s, ops, plan } = await planned({ accounts: 3, encrypted: true }, watchedDb((sql) => {
      if (crash && /DELETE FROM workflow_key_handoffs/.test(sql)) { crash = false; throw new Error('injected'); }
    }));
    await ops.runBatch(s.params, 0, plan);
    crash = true;
    await expect(ops.finish(s.params, plan)).rejects.toThrow('injected');
    expect(await job(s)).toMatchObject({ status: 'running', pair_count: null });
    expect(await saltRows(s)).toBe(1);
    expect(await ops.finish(s.params, plan)).toEqual({ pairCount: 3 });
    expect(await job(s)).toMatchObject({ status: 'completed', pair_count: 3 });
    expect(await saltRows(s)).toBe(0);
  });

  it('a completion that changes no row is a refusal, never a success', async () => {
    let lose = false;
    const { s, ops, plan } = await planned({ accounts: 2 }, watchedDb((sql) => (lose && /SET status = 'completed'/.test(sql)
      ? { bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }) } : undefined)));
    await ops.runBatch(s.params, 0, plan);
    lose = true;
    await expect(ops.finish(s.params, plan)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await job(s)).toMatchObject({ status: 'running' });
  });
});

describe('#528 N7: a deadlock or a lock timeout is retried, never a refusal', () => {
  it.each([
    ['ER_LOCK_DEADLOCK', 1213, 'pairs 0', /INSERT INTO attribution_runs/],
    ['ER_LOCK_WAIT_TIMEOUT', 1205, 'plan', /SET plan_sha256 = \?/],
    ['ER_LOCK_DEADLOCK', 1213, 'finish', /DELETE FROM workflow_key_handoffs/],
  ] as const)('%s (%i) once in %s: the step runs again and the job completes', async (code, errno, name, pattern) => {
    const s = await scenario({ accounts: 3, encrypted: true });
    let fired = false;
    const db = watchedDb((sql) => {
      if (!fired && pattern.test(sql)) {
        fired = true;
        throw Object.assign(new Error('lock'), { code, errno });
      }
    });
    const step = new ReplayStep();
    expect(await runAttributionWorkflow(deps(createAttributionOps(db, opsEnv)), s.params, step)).toEqual({ pairCount: 3 });
    expect(step.attempts.get(name)).toBe(2);
    expect(await runRows(s)).toHaveLength(3);
    expect(await job(s)).toMatchObject({ status: 'completed' });
  });
});

describe('#528 N7: the completion against the sweep, on two connections', () => {
  it('the sweep holds the salt and waits for the job row: the job still completes and the salt goes', async () => {
    const s = await scenario({ accounts: 2, encrypted: true });
    const real = testDb();
    let sweep: Promise<unknown> | undefined;
    let waited = false; // checked at the end: a throw here would only make the step run again
    // Completion holds the job row. Start the salt delete of the sweep on another connection and
    // go on only when MySQL reports that it waits for a lock.
    const startSweep = async () => {
      sweep = deleteEndedWorkflowKeyHandoffs(real).then(() => null, (err) => err);
      for (let i = 0; i < 200 && !waited; i++) {
        // Not information_schema.innodb_trx: its cache never refreshes under a fast poll.
        const w = await real.prepare(
          "SELECT COUNT(*) AS c FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID WHERE l.OBJECT_NAME = 'attribution_jobs'"
        ).first<{ c: number }>();
        waited = Number(w?.c) > 0;
        if (!waited) await new Promise((done) => setTimeout(done, 10));
      }
    };
    const db: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: (run) => real.withTransaction((tx) => run({
        ...tx,
        prepare: (sql: string) => {
          const statement = tx.prepare(sql);
          if (sweep || !/DELETE FROM workflow_key_handoffs/.test(sql)) return statement;
          return {
            bind: (...args: unknown[]) => ({
              run: async () => { await startSweep(); return statement.bind(...args as never[]).run(); },
            }),
          } as never;
        },
      })),
    };
    const step = new ReplayStep();
    expect(await runAttributionWorkflow(deps(createAttributionOps(db, opsEnv)), s.params, step)).toEqual({ pairCount: 1 });
    const sweepError = await sweep as { errno?: number } | null;
    expect(waited).toBe(true);
    // A real deadlock: InnoDB ends one side with errno 1213. A step that loses runs again.
    const stepLost = step.attempts.get('finish') === 2;
    expect([stepLost, sweepError?.errno === 1213].filter(Boolean)).toHaveLength(1);
    await recoverStalledJobs(testDb());
    expect(await job(s)).toMatchObject({ status: 'completed', pair_count: 1 });
    expect(await saltRows(s)).toBe(0);
  });
});

describe('#528 SHOULD 1: job options that cannot be read are refused, not taken as all seeds', () => {
  it.each(['{not json', '[]', 'null', '7', '{"accountFilter":"one"}', '{"accountFilter":[1]}'])('%s', async (json) => {
    const s = await scenario({ accounts: 3 });
    await testDb().prepare('UPDATE attribution_jobs SET options_json = ? WHERE job_id = ?').bind(json, s.jobId).run();
    await expect(runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, new ReplayStep()))
      .rejects.toThrow('The job options are not readable. Attribution stopped.');
    expect(await runRows(s)).toHaveLength(0);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });

  it('an account filter still limits the pairs', async () => {
    const s = await scenario({ accounts: 4 });
    await testDb().prepare('UPDATE attribution_jobs SET options_json = ? WHERE job_id = ?')
      .bind(JSON.stringify({ accountFilter: s.accounts.slice(0, 2) }), s.jobId).run();
    expect(await runAttributionWorkflow(deps(createAttributionOps(testDb(), opsEnv)), s.params, new ReplayStep()))
      .toEqual({ pairCount: 1 });
  });
});
