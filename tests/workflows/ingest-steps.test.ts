/**
 * Ingest Workflow steps against real MySQL (#379, PR B2).
 *
 * The step module (ingest/workflow-steps.ts) and the real operations
 * (ingest/workflow-ops.ts) run here with a REPLAYING FAKE of WorkflowStep: it
 * caches each step result, retries a failing step the way the platform does,
 * and can be restarted with an empty cache. The ManifestCoordinator is the real
 * class over an in-memory storage and the fake R2. A fault injected after a
 * partial write proves the replay writes nothing twice, in all three stores:
 * MySQL rows, manifest lines and R2 objects (TM-CT1211-ERNST #379 MUST 7).
 *
 * LIMIT, stated in the PR body: no test runs the real Workflow runtime and real
 * MySQL together (mysql2 does not load in the workers pool, see
 * vitest.config.mts). The workerd project (tests/workflows/ingest) proves the
 * runtime side with fake ops.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseClient } from '../../implementation/db';
import { errorCodes } from '../../implementation/error-codes';
import {
  openWorkflowKeyHandoff,
  WorkflowHandoffInactiveError,
} from '../../implementation/crypto/workflow-handoff';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { ingestApifyTwitter } from '../../implementation/ingest/apify-ingest';
import { manifestStoreFor } from '../../implementation/ingest/manifest-env';
import { createIngestOps, type IngestOpsEnv } from '../../implementation/ingest/workflow-ops';
import {
  GENERIC_INGEST_STEP_ERROR,
  INGEST_PARAM_FIELDS,
  runIngestWorkflow,
  type IngestOps,
  type IngestStepDeps,
  type IngestWorkflowParams,
} from '../../implementation/ingest/workflow-steps';
import type { StepConfigLike, WorkflowStepLike } from '../../implementation/attribution/workflow-steps';
import { createInvestigation } from '../helpers/db';
import { fakeCoordinatorNamespace } from '../helpers/fake-coordinator';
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

function deps(ops: IngestOps): IngestStepDeps {
  return {
    ops,
    nonRetryable: (m) => new NonRetryableLike(m),
    logError: () => {},
    codesOf: (e) => errorCodes(e) as Record<string, unknown>,
  };
}

const TWEETS = ['alpha', 'bravo', 'charlie'].map((name, i) => ({
  type: 'tweet',
  id: String(2000 + i),
  url: `https://x.com/${name}_synth/status/${2000 + i}`,
  text: `Synthetic post number ${i}`,
  createdAt: `2026-01-0${i + 1}T10:00:00.000Z`,
  author: { userName: `${name}_synth` },
}));

interface Scenario {
  investigationId: string;
  jobId: string;
  accessToken: string;
  encKey: CryptoKey | null;
  params: IngestWorkflowParams;
  opsEnv: IngestOpsEnv;
  bucket: R2Bucket;
}

/** Store the export and queue the job exactly as the handler does; capture the instance params. */
async function scenario(opts: { encrypted?: boolean; sealedKey?: boolean; bucket?: R2Bucket; coordinator?: boolean } = {}): Promise<Scenario> {
  const investigationId = `wfi-${crypto.randomUUID()}`;
  const inv = await createInvestigation(testDb(), { id: investigationId, encrypted: opts.encrypted });
  const bucket = opts.bucket ?? env.ARCHIVE;
  const created: Array<{ id: string; params: IngestWorkflowParams }> = [];
  const startEnv = {
    ...env,
    INGEST_WORKFLOW: { create: async (o: { id: string; params: IngestWorkflowParams }) => { created.push(o); } } as unknown as Workflow,
    WORKFLOW_HANDOFF_SECRET: SECRET,
  };
  const result = await ingestApifyTwitter(startEnv, investigationId, TWEETS, {
    encKey: inv.encKey,
    accessToken: opts.encrypted ? inv.accessToken : undefined,
  });
  expect(result.delegatedToWorkflow).toBe(true);
  expect(created).toHaveLength(1);
  const params = { ...created[0].params };
  if (opts.sealedKey === false) delete params.sealedKey;
  return {
    investigationId,
    jobId: created[0].id,
    accessToken: inv.accessToken,
    encKey: inv.encKey,
    params,
    bucket,
    opsEnv: {
      ARCHIVE: bucket,
      WORKFLOW_HANDOFF_SECRET: SECRET,
      MANIFEST_COORDINATOR: opts.coordinator === false ? undefined : fakeCoordinatorNamespace(bucket),
    },
  };
}

async function job(s: Scenario) {
  return testDb().prepare('SELECT status, container_name, heartbeat_at, error_message FROM ingest_jobs WHERE job_id = ?')
    .bind(s.jobId).first<{ status: string; container_name: string | null; heartbeat_at: string | null; error_message: string | null }>();
}

async function saltRows(s: Scenario): Promise<number> {
  const r = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE job_id = ?').bind(s.jobId).first<{ c: number }>();
  return Number(r?.c ?? 0);
}

async function count(sql: string, ...args: unknown[]): Promise<number> {
  const r = await testDb().prepare(sql).bind(...args).first<{ c: number }>();
  return Number(r?.c ?? 0);
}

/** What the three stores hold for a scenario, in a form two runs can be compared on. */
async function snapshot(s: Scenario) {
  const id = s.investigationId;
  const entries = await manifestStoreFor({ ARCHIVE: env.ARCHIVE }, id, s.encKey).list();
  const manifest = entries.map((e) => `${e.source}|${e.status}|${e.hash}`).sort();
  const objects = (await env.ARCHIVE.list({ prefix: `investigations/${id}/` })).objects.length;
  const raw = await env.ARCHIVE.get(investigationManifestPath(id));
  const rawText = raw ? await raw.text() : '';
  return {
    manifest,
    manifestLines: rawText.split('\n').filter(Boolean).length,
    rawManifest: s.encKey ? null : rawText,
    objects,
    seeds: await count('SELECT COUNT(*) AS c FROM seed_accounts WHERE investigation_id = ? AND removed_at IS NULL', id),
    accountFeatures: await count('SELECT COUNT(*) AS c FROM account_features WHERE investigation_id = ? AND superseded_at IS NULL', id),
    pairFeatures: await count('SELECT COUNT(*) AS c FROM pair_features WHERE investigation_id = ? AND superseded_at IS NULL', id),
    eventFeatures: await count('SELECT COUNT(*) AS c FROM event_features WHERE investigation_id = ? AND superseded_at IS NULL', id),
    runs: await count('SELECT COUNT(*) AS c FROM extractor_runs WHERE investigation_id = ?', id),
    duplicateStepKeys: await count(
      `SELECT COUNT(*) AS c FROM (SELECT step_key FROM extractor_runs WHERE investigation_id = ? AND step_key IS NOT NULL
         GROUP BY ingest_job_id, step_key HAVING COUNT(*) > 1) d`, id
    ),
  };
}

/** A bucket whose Nth manifest put fails: before it stores, or after (a put whose answer was lost). */
function flakyManifestBucket(failOn: number, mode: 'before' | 'after'): R2Bucket {
  let puts = 0;
  let fired = false;
  return new Proxy(env.ARCHIVE as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'put' && typeof value === 'function') {
        return async (key: string, ...rest: unknown[]) => {
          const isManifest = key === key.replace(/\/[^/]*$/, '') + '/manifest.jsonl' || key.includes('manifest');
          if (isManifest && !fired && ++puts === failOn) {
            fired = true;
            if (mode === 'before') throw new Error('injected manifest put failure (not stored)');
            await (value as (...a: unknown[]) => unknown).call(target, key, ...rest);
            throw new Error('injected manifest put failure (stored, answer lost)');
          }
          return (value as (...a: unknown[]) => unknown).call(target, key, ...rest);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as R2Bucket;
}

/** Throws once, the first time a statement matching `pattern` is prepared, in or out of a transaction. */
function crashOnce(real: DatabaseClient, pattern: RegExp): DatabaseClient {
  let fired = false;
  const check = (sql: string) => {
    if (!fired && pattern.test(sql)) {
      fired = true;
      throw new Error('injected crash after a partial write: SELECT secret-feature-value');
    }
  };
  return {
    prepare: (sql) => { check(sql); return real.prepare(sql); },
    withTransaction: (run) => real.withTransaction((tx) => run({
      ...tx,
      prepare: (sql: string) => { check(sql); return tx.prepare(sql); },
    })),
  };
}

async function cleanRun(opts: { encrypted?: boolean } = {}) {
  const s = await scenario(opts);
  const step = new ReplayStep();
  await runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, step);
  return { s, step, snap: await snapshot(s) };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('clean run', () => {
  it('claims, plans, archives and extracts per platform, completes, and kills the salt', async () => {
    const { s, step, snap } = await cleanRun();
    expect([...step.cache.keys()]).toEqual(['claim', 'plan', 'archive 0:twitter', 'extract 0:twitter', 'finish']);
    expect(await job(s)).toMatchObject({ status: 'completed', container_name: 'workflow' });
    expect(snap.manifestLines).toBeGreaterThan(0);
    expect(snap.seeds).toBe(3);
    expect(snap.runs).toBeGreaterThan(0);
    expect(snap.duplicateStepKeys).toBe(0);
    expect(await saltRows(s)).toBe(0);
  });
});

describe('MUST 7: a replayed step writes nothing twice (SQL, manifest, R2)', () => {
  const FAULTS: Array<{ name: string; wrap: (s: Scenario) => Promise<{ ops: IngestOps; step: ReplayStep }>; retried: string }> = [
    {
      name: 'archive result lost after the step committed',
      retried: 'archive 0:twitter',
      wrap: async (s) => {
        const real = createIngestOps(testDb(), s.opsEnv);
        let lost = false;
        return {
          step: new ReplayStep(),
          ops: { ...real, archive: async (...a) => { const out = await real.archive(...a); if (!lost) { lost = true; throw new Error('lost'); } return out; } },
        };
      },
    },
    {
      name: 'extract result lost after the step committed',
      retried: 'extract 0:twitter',
      wrap: async (s) => {
        const real = createIngestOps(testDb(), s.opsEnv);
        let lost = false;
        return {
          step: new ReplayStep(),
          ops: { ...real, extract: async (...a) => { const out = await real.extract(...a); if (!lost) { lost = true; throw new Error('lost'); } return out; } },
        };
      },
    },
    {
      name: 'a manifest put fails after two lines stored (not stored)',
      retried: 'archive 0:twitter',
      wrap: async (s) => {
        const bucket = flakyManifestBucket(3, 'before');
        const opsEnv = { ...s.opsEnv, ARCHIVE: bucket, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(bucket) };
        return { step: new ReplayStep(), ops: createIngestOps(testDb(), opsEnv) };
      },
    },
    {
      name: 'a manifest put is stored but its answer is lost',
      retried: 'archive 0:twitter',
      wrap: async (s) => {
        const bucket = flakyManifestBucket(2, 'after');
        const opsEnv = { ...s.opsEnv, ARCHIVE: bucket, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(bucket) };
        return { step: new ReplayStep(), ops: createIngestOps(testDb(), opsEnv) };
      },
    },
    {
      name: 'extract crashes after the run row and some feature rows were written',
      retried: 'extract 0:twitter',
      wrap: async (s) => {
        const db = crashOnce(testDb(), /INSERT INTO (pair_features|event_features)/);
        return { step: new ReplayStep(), ops: createIngestOps(db, s.opsEnv) };
      },
    },
  ];

  it.each([false, true])('equals a clean run for every fault (encrypted=%s)', async (encrypted) => {
    const clean = await cleanRun({ encrypted });
    for (const fault of FAULTS) {
      const s = await scenario({ encrypted });
      const { ops, step } = await fault.wrap(s);
      await runIngestWorkflow(deps(ops), s.params, step);
      expect(step.attempts.get(fault.retried), fault.name).toBeGreaterThan(1); // the fault fired and the step was retried
      const snap = await snapshot(s);
      expect(snap.manifest, fault.name).toEqual(clean.snap.manifest);
      expect(snap.manifestLines, fault.name).toBe(clean.snap.manifestLines);
      expect(snap.objects, fault.name).toBe(clean.snap.objects);
      expect(snap.seeds, fault.name).toBe(clean.snap.seeds);
      expect(snap.accountFeatures, fault.name).toBe(clean.snap.accountFeatures);
      expect(snap.pairFeatures, fault.name).toBe(clean.snap.pairFeatures);
      expect(snap.eventFeatures, fault.name).toBe(clean.snap.eventFeatures);
      expect(snap.runs, fault.name).toBe(clean.snap.runs);
      expect(snap.duplicateStepKeys, fault.name).toBe(0);
      expect(await job(s), fault.name).toMatchObject({ status: 'completed' });
    }
  });

  it('a plaintext manifest has the same entry hashes as a clean run after a lost manifest answer', async () => {
    const clean = await cleanRun();
    const s = await scenario();
    const bucket = flakyManifestBucket(2, 'after');
    const opsEnv = { ...s.opsEnv, ARCHIVE: bucket, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(bucket) };
    await runIngestWorkflow(deps(createIngestOps(testDb(), opsEnv)), s.params, new ReplayStep());
    const hashes = (text: string) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l).hash).sort();
    expect(hashes((await snapshot(s)).rawManifest!)).toEqual(hashes(clean.snap.rawManifest!));
  });
});

describe('MUST 6: restarting a finished instance writes nothing', () => {
  it('an empty cache on a completed job is refused at claim, with no retry, and the data is unchanged', async () => {
    const s = await scenario();
    const step = new ReplayStep();
    await runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, step);
    const before = await snapshot(s);
    step.restart();
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, step))
      .rejects.toThrow('The job is not running. Ingest stopped.');
    expect(await snapshot(s)).toEqual(before);
    expect(step.attempts.get('claim')).toBe(1);
    expect(await job(s)).toMatchObject({ status: 'completed' });
  });
});

describe('MUST 5: the seal, the running job and a live heartbeat are checked in each step', () => {
  it('a seal after the archive step: the extract step writes nothing, the job fails, the salt dies', async () => {
    const s = await scenario({ encrypted: true });
    let after: Awaited<ReturnType<typeof snapshot>> | undefined;
    const step = new ReplayStep(async (name) => {
      if (name === 'archive 0:twitter') {
        const out = await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.accessToken), new Date().toISOString());
        expect(out.sealed).toBe(true);
        after = await snapshot(s);
      }
    });
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, step))
      .rejects.toThrow('Investigation is read-only. Ingest stopped.');
    expect(await snapshot(s)).toEqual(after);
    expect(step.attempts.get('extract 0:twitter')).toBe(1); // refusal is not retried
    expect(await job(s)).toMatchObject({ status: 'failed', error_message: 'Investigation is read-only. Ingest stopped.' });
    expect(await saltRows(s)).toBe(0);
  });

  it('a seal before the first step: nothing is written to the manifest or R2 beyond the stored export', async () => {
    const s = await scenario();
    const objectsBefore = (await env.ARCHIVE.list({ prefix: `investigations/${s.investigationId}/` })).objects.length;
    await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.accessToken), new Date().toISOString());
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, new ReplayStep())).rejects.toThrow('read-only');
    expect((await env.ARCHIVE.list({ prefix: `investigations/${s.investigationId}/` })).objects).toHaveLength(objectsBefore);
    expect(await env.ARCHIVE.head(investigationManifestPath(s.investigationId))).toBeNull();
  });

  it('a job that is no longer running refuses the write', async () => {
    const s = await scenario();
    const ops = createIngestOps(testDb(), s.opsEnv);
    const clock = await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    await testDb().prepare("UPDATE ingest_jobs SET status = 'failed' WHERE job_id = ?").bind(s.jobId).run();
    await expect(ops.archive(s.params, clock, { index: 0, platform: plan.platforms[0], stepName: 'archive 0:twitter' }))
      .rejects.toMatchObject({ code: 'job_not_running' });
    expect((await snapshot(s)).manifestLines).toBe(0);
  });

  it.each([
    ['NULL', 'NULL'],
    ['stale', "'2000-01-01 00:00:00'"],
  ])('a %s heartbeat is refused at the step UPDATE and writes nothing', async (_label, value) => {
    const s = await scenario();
    const ops = createIngestOps(testDb(), s.opsEnv);
    const clock = await ops.claim(s.params);
    const plan = await ops.plan(s.params);
    await testDb().prepare(`UPDATE ingest_jobs SET heartbeat_at = ${value} WHERE job_id = ?`).bind(s.jobId).run();
    await expect(ops.archive(s.params, clock, { index: 0, platform: plan.platforms[0], stepName: 'archive 0:twitter' }))
      .rejects.toMatchObject({ code: 'job_not_running' });
    expect((await snapshot(s)).manifestLines).toBe(0);
  });
});

describe('MUST 9, 10: an encrypted investigation with no usable blob refuses', () => {
  it('no blob in the params: refused at claim, nothing written, job failed', async () => {
    const s = await scenario({ encrypted: true, sealedKey: false });
    const step = new ReplayStep();
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, step))
      .rejects.toThrow('An encrypted investigation needs a key handoff. Ingest refused.');
    expect(step.attempts.get('claim')).toBe(1); // refusal is not retried
    expect(step.attempts.has('plan')).toBe(false); // and no later step was attempted
    expect((await snapshot(s)).manifestLines).toBe(0);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });

  it('a blob but no wrapping secret: refused, never plaintext', async () => {
    const s = await scenario({ encrypted: true });
    const ops = createIngestOps(testDb(), { ...s.opsEnv, WORKFLOW_HANDOFF_SECRET: undefined });
    await expect(runIngestWorkflow(deps(ops), s.params, new ReplayStep())).rejects.toThrow('needs a key handoff');
    expect((await snapshot(s)).manifestLines).toBe(0);
  });

  it('a blob from another job is refused', async () => {
    const a = await scenario({ encrypted: true });
    const b = await scenario({ encrypted: true });
    const mixed = { ...b.params, sealedKey: a.params.sealedKey };
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), b.opsEnv)), mixed, new ReplayStep())).rejects.toThrow();
    expect((await snapshot(b)).manifestLines).toBe(0);
  });

  it('with a good blob the run completes, the manifest is ciphertext, and the blob is dead after', async () => {
    const { s } = await cleanRun({ encrypted: true });
    const raw = await (await env.ARCHIVE.get(investigationManifestPath(s.investigationId)))!.text();
    expect(raw).not.toContain('synth');
    expect(await saltRows(s)).toBe(0);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.params.sealedKey!, {
      investigationId: s.investigationId, jobId: s.jobId, kind: 'ingest',
    })).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
  });

  it('no coordinator binding: refused, not a lossy write', async () => {
    const s = await scenario({ coordinator: false });
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, new ReplayStep()))
      .rejects.toThrow('The manifest coordinator is not available. Ingest refused.');
    expect((await snapshot(s)).manifestLines).toBe(0);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });
});

describe('MUST 1, 2, 11: params, step output, errors and logs hold no payload and no key', () => {
  it('params carry exactly the allowed fields; extra fields are refused before any work', async () => {
    expect([...INGEST_PARAM_FIELDS].sort()).toEqual(['investigationId', 'jobId', 'sealedKey']);
    const s = await scenario();
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), { ...s.params, accessToken: 'tok' }, new ReplayStep()))
      .rejects.toThrow('Invalid ingest workflow params.');
    expect(await job(s)).toMatchObject({ status: 'queued' });
  });

  it('step outputs hold counts and platform names only; logs are clean', async () => {
    const s = await scenario({ encrypted: true });
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    try {
      const step = new ReplayStep();
      const db = crashOnce(testDb(), /INSERT INTO (pair_features|event_features)/);
      await runIngestWorkflow(deps(createIngestOps(db, s.opsEnv)), s.params, step);
      const outputs = JSON.stringify([...step.cache.entries()]);
      for (const secret of [s.accessToken, 'wf-key-handoff', 'alpha_synth', 'bravo_synth', 'Synthetic post', 'enc:']) {
        expect(outputs).not.toContain(secret);
      }
      expect(step.cache.get('plan')).toEqual({ platforms: ['twitter'] });
      const logged = spies.flatMap((sp) => sp.mock.calls).map((c) => c.map(String).join(' ')).join('\n');
      expect(logged).not.toContain('wf-key-handoff');
      expect(logged).not.toContain(s.accessToken);
      expect(logged).not.toContain('secret-feature-value');
    } finally {
      spies.forEach((sp) => sp.mockRestore());
    }
  });

  it('an error that carries SQL and a value surfaces as the constant message', async () => {
    const s = await scenario();
    const real = createIngestOps(testDb(), s.opsEnv);
    const ops: IngestOps = { ...real, archive: async () => { throw new Error('ER_X: INSERT ... VALUES (secret-feature-value)'); } };
    await expect(runIngestWorkflow(deps(ops), s.params, new ReplayStep())).rejects.toThrow(GENERIC_INGEST_STEP_ERROR);
    const j = await job(s);
    expect(j).toMatchObject({ status: 'failed' });
    expect(j?.error_message ?? '').not.toContain('secret-feature-value');
    expect(await saltRows(s)).toBe(0);
  });
});
