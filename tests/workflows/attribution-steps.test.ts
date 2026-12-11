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

vi.mock('../../implementation/archive/manifest', () => ({
  ManifestStore: class {
    constructor(_opts: unknown) {}
    async manifestHash(): Promise<string> {
      return 'a'.repeat(64);
    }
  },
}));

import type { DatabaseClient } from '../../implementation/db';
import { errorCodes } from '../../implementation/error-codes';
import { createWorkflowKeyHandoff, openWorkflowKeyHandoff, WorkflowHandoffInactiveError } from '../../implementation/crypto/workflow-handoff';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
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
