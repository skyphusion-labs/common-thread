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
import { encryptedArtifactPrefix, investigationManifestPath } from '../../implementation/archive/paths';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { ingestApifyTwitter } from '../../implementation/ingest/apify-ingest';
import { appendKeySource, manifestStoreFor } from '../../implementation/ingest/manifest-env';
import { manifestEntryIdentity } from '../../implementation/archive/manifest';
import { archiveExifCorpora } from '../../implementation/ingest/apify-exif-corpus';
import { openArchiveStore } from '../../implementation/archive/store';
import { completeIngestJob, recordWorkflowManifestHashes } from '../../implementation/ingest/jobs';
import { recordJobHeartbeat } from '../../implementation/workers/job-recovery';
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
import { FeatureBatchWriteError } from '../../implementation/extractors/feature-batch';
import { createInvestigation } from '../helpers/db';
import { fakeCoordinatorNamespace } from '../helpers/fake-coordinator';
import { env, testDb } from '../helpers/test-env';

// A job is many MySQL round trips per step, and the coverage job (istanbul) runs several times slower
// than a plain run: the 5 s default timed out there (ernst F2, REVIEW-CT1211J-482).
vi.setConfig({ testTimeout: 30_000 });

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

// The codes of each failed step of the current test, printed only when it fails.
// Codes only: no message and no params (#573).
const stepCodes: string[] = [];
beforeEach(({ onTestFailed }) => {
  stepCodes.length = 0;
  onTestFailed(() => console.error('Failed step codes:', stepCodes.join(' ') || 'none'));
});

function deps(ops: IngestOps): IngestStepDeps {
  return {
    ops,
    nonRetryable: (m) => new NonRetryableLike(m),
    logError: (codes) => { stepCodes.push(JSON.stringify(codes)); },
    // A feature batch error holds the driver codes in `driver`.
    codesOf: (e) => errorCodes(e instanceof FeatureBatchWriteError ? e.driver : e),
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
async function scenario(opts: { encrypted?: boolean; sealedKey?: boolean; bucket?: R2Bucket; coordinator?: boolean; tweets?: unknown[] } = {}): Promise<Scenario> {
  const investigationId = `wfi-${crypto.randomUUID()}`;
  const inv = await createInvestigation(testDb(), { id: investigationId, encrypted: opts.encrypted });
  const bucket = opts.bucket ?? env.ARCHIVE;
  const created: Array<{ id: string; params: IngestWorkflowParams }> = [];
  const startEnv = {
    ...env,
    INGEST_WORKFLOW: { create: async (o: { id: string; params: IngestWorkflowParams }) => { created.push(o); } } as unknown as Workflow,
    WORKFLOW_HANDOFF_SECRET: SECRET,
  };
  const result = await ingestApifyTwitter(startEnv, investigationId, opts.tweets ?? TWEETS, {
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
    // Each step key ends in one completed run. An attempt that stopped keeps its own failed row (#543).
    runs: await count("SELECT COUNT(*) AS c FROM extractor_runs WHERE investigation_id = ? AND status = 'completed'", id),
    runningRuns: await count("SELECT COUNT(*) AS c FROM extractor_runs WHERE investigation_id = ? AND status = 'running'", id),
    duplicateStepKeys: await count(
      `SELECT COUNT(*) AS c FROM (SELECT step_key FROM extractor_runs WHERE investigation_id = ? AND step_key IS NOT NULL
         AND status <> 'failed' GROUP BY ingest_job_id, step_key HAVING COUNT(*) > 1) d`, id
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

  // One test per fault and mode, each with its own bound. The coverage job runs under istanbul
  // (several times slower) and one test that ran a clean job plus five fault jobs hit the 5 s default
  // (ernst F2, REVIEW-CT1211J-482). The clean baseline of a mode is computed once and shared.
  const baselines = new Map<boolean, ReturnType<typeof cleanRun>>();
  const baseline = (encrypted: boolean) => {
    if (!baselines.has(encrypted)) baselines.set(encrypted, cleanRun({ encrypted }));
    return baselines.get(encrypted)!;
  };

  it.each(FAULTS.flatMap((fault) => [false, true].map((encrypted) => ({ fault, encrypted }))))(
    'equals a clean run: $fault.name (encrypted=$encrypted)',
    async ({ fault, encrypted }) => {
      const clean = await baseline(encrypted);
      const s = await scenario({ encrypted });
      const { ops, step } = await fault.wrap(s);
      await runIngestWorkflow(deps(ops), s.params, step);
      expect(step.attempts.get(fault.retried)).toBeGreaterThan(1); // the fault fired and the step was retried
      const snap = await snapshot(s);
      expect(snap.manifest).toEqual(clean.snap.manifest);
      expect(snap.manifestLines).toBe(clean.snap.manifestLines);
      expect(snap.objects).toBe(clean.snap.objects);
      expect(snap.seeds).toBe(clean.snap.seeds);
      expect(snap.accountFeatures).toBe(clean.snap.accountFeatures);
      expect(snap.pairFeatures).toBe(clean.snap.pairFeatures);
      expect(snap.eventFeatures).toBe(clean.snap.eventFeatures);
      expect(snap.runs).toBe(clean.snap.runs);
      expect(snap.runningRuns).toBe(0);
      expect(snap.duplicateStepKeys).toBe(0);
      expect(await job(s)).toMatchObject({ status: 'completed' });
    },
    // 30 s: a job is about 10 round trips of MySQL per step, ~0.3 s here, several times that under istanbul.
    30_000
  );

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

/** Two accounts post an image each; the third posts none. The fetches are best-effort (ernst F1). */
const MEDIA_TWEETS = TWEETS.map((t, i) => (i < 2
  ? { ...t, media: [{ media_url_https: `https://pbs.twimg.com/media/${t.author.userName}.png` }] }
  : t));

type FetchAnswer = 'ok' | '503';

/**
 * Stub the image host. `plan(attempt, account)` says what each attempt of the
 * archive step sees, so one attempt can lose an image that the next one gets.
 */
function stubImages(plan: (attempt: number, account: string) => FetchAnswer) {
  const state = { attempt: 0 };
  vi.stubGlobal('fetch', async (input: unknown) => {
    const account = String(input).match(/media\/([a-z]+_synth)\.png/)?.[1] ?? 'unknown';
    if (plan(state.attempt, account) === '503') return new Response('unavailable', { status: 503 });
    return new Response(Uint8Array.of(137, 80, 78, 71, ...Array.from(account, (c) => c.charCodeAt(0))));
  });
  return state;
}

/** An ops whose archive attempt counter moves the image plan on. */
function countingOps(real: IngestOps, state: { attempt: number }): IngestOps {
  return { ...real, archive: async (...a) => { state.attempt++; return real.archive(...a); } };
}

async function custody(s: Scenario) {
  const entries = await manifestStoreFor({ ARCHIVE: env.ARCHIVE }, s.investigationId, s.encKey).list();
  const identities = entries.map((e) => `${e.collectionMethod.tool}|${e.source}|${(e as { platformMetadata?: { imageType?: string } }).platformMetadata?.imageType ?? ''}`);
  const row = await testDb().prepare('SELECT manifest_hashes, raw_file_hashes FROM ingest_jobs WHERE job_id = ?').bind(s.jobId)
    .first<{ manifest_hashes: string | null; raw_file_hashes: string | null }>();
  // The job names the raw export in raw_file_hashes and every other entry in manifest_hashes.
  const recorded = [
    ...(JSON.parse(row?.manifest_hashes ?? '[]') as string[]),
    ...(JSON.parse(row?.raw_file_hashes ?? '[]') as string[]),
  ];
  const store = openArchiveStore(env.ARCHIVE, s.investigationId, s.encKey);
  const missingObjects: string[] = [];
  for (const e of entries) if (!(await store.get(e.hash, 'json'))) missingObjects.push(e.hash);
  return { entries, identities, recorded, missingObjects };
}

describe('F1: a replay whose image fetches answer differently still equals one line per entry', () => {
  const FAULTS: Array<{ name: string; make: (real: IngestOps, s: Scenario) => { ops: IngestOps; opsEnv?: IngestOpsEnv } }> = [
    {
      name: 'fault at the end of the step (recording the job hashes)',
      make: (_real, s) => ({ ops: createIngestOps(crashOnce(testDb(), /UPDATE ingest_jobs SET manifest_hashes/), s.opsEnv) }),
    },
    {
      name: 'fault in the middle of the append list',
      make: (_real, s) => {
        const bucket = flakyManifestBucket(8, 'before');
        const opsEnv = { ...s.opsEnv, ARCHIVE: bucket, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(bucket) };
        return { ops: createIngestOps(testDb(), opsEnv), opsEnv };
      },
    },
  ];
  const PLANS: Array<{ name: string; plan: (attempt: number, account: string) => FetchAnswer; exifAccounts: string[] }> = [
    { name: 'fail then good', plan: (n, a) => (n === 1 && a === 'alpha_synth' ? '503' : 'ok'), exifAccounts: ['alpha_synth', 'bravo_synth'] },
    { name: 'good then fail', plan: (n, a) => (n >= 2 && a === 'alpha_synth' ? '503' : 'ok'), exifAccounts: ['alpha_synth', 'bravo_synth'] },
  ];

  it.each(PLANS.flatMap((p) => FAULTS.flatMap((f) => [false, true].map((encrypted) => ({ p, f, encrypted })))))(
    '$p.name, $f.name (encrypted=$encrypted)',
    async ({ p, f, encrypted }) => {
      const s = await scenario({ encrypted, tweets: MEDIA_TWEETS });
      const state = stubImages(p.plan);
      try {
        const { ops } = f.make(createIngestOps(testDb(), s.opsEnv), s);
        const step = new ReplayStep();
        await runIngestWorkflow(deps(countingOps(ops, state)), s.params, step);
        expect(step.attempts.get('archive 0:twitter')).toBeGreaterThan(1);
        const c = await custody(s);
        // one line per entry
        expect(new Set(c.identities).size).toBe(c.identities.length);
        // the job names exactly the artifacts the log names, and each has its object
        expect([...c.recorded].sort()).toEqual(c.entries.map((e) => e.hash).sort());
        expect(c.missingObjects).toEqual([]);
        // No second object for an entry: the replay reused the first attempt's artifact. An encrypted
        // investigation keeps its artifacts under its own prefix, so they can be counted (plaintext artifacts
        // share one content-addressed namespace). A fault in the middle can strand the one object that its
        // attempt put before the append, so only the end fault is exact.
        if (encrypted && f.name.startsWith('fault at the end')) {
          const stored = (await env.ARCHIVE.list({ prefix: encryptedArtifactPrefix(s.investigationId) })).objects.length;
          expect(stored).toBe(c.entries.length);
        }
        // Every account that got an image in an attempt that reached the EXIF block has its line.
        // A fault in the middle stops attempt 1 before that block, so then only the last attempt counts.
        const exifAccounts = f.name.includes('middle') && p.name === 'good then fail' ? ['bravo_synth'] : p.exifAccounts;
        for (const account of exifAccounts) {
          expect(c.identities.filter((i) => i.startsWith('apify-twitter-exif-corpus|') && i.includes(`/${account}/`))).toHaveLength(1);
        }
        expect(await job(s)).toMatchObject({ status: 'completed' });
      } finally {
        vi.unstubAllGlobals();
      }
    },
    60_000
  );

  it('with every fetch good and a fault, the log equals a clean run (control)', async () => {
    const clean = await scenario({ tweets: MEDIA_TWEETS });
    stubImages(() => 'ok');
    try {
      await runIngestWorkflow(deps(createIngestOps(testDb(), clean.opsEnv)), clean.params, new ReplayStep());
      const a = await custody(clean);
      const s = await scenario({ tweets: MEDIA_TWEETS });
      const ops = createIngestOps(crashOnce(testDb(), /UPDATE ingest_jobs SET manifest_hashes/), s.opsEnv);
      await runIngestWorkflow(deps(ops), s.params, new ReplayStep());
      const b = await custody(s);
      expect(b.identities.sort()).toEqual(a.identities.sort());
      expect(b.entries.map((e) => e.hash).sort()).toEqual(a.entries.map((e) => e.hash).sort());
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

/**
 * K1 (ernst REVIEW-CT1211K-482): the manifest identity of an EXIF corpus must carry the image type, and an
 * identity collision in one attempt must stop the step. A RICH export: every account has a posted image, a
 * profile picture and a banner.
 */
const RICH_ACCOUNTS = ['alpha', 'bravo', 'charlie'].map((n) => `${n}_synth`);
const RICH_TWEETS = TWEETS.map((t, i) => {
  const account = `${['alpha', 'bravo', 'charlie'][i]}_synth`;
  return {
    ...t,
    media: [{ media_url_https: `https://pbs.twimg.com/media/${account}.png` }],
    author: {
      userName: account,
      profilePicture: `https://pbs.twimg.com/profile_images/1/${account}_p.png`,
      coverPicture: `https://pbs.twimg.com/profile_banners/1/${account}_b`,
    },
  };
});

type ImageKind = 'posted' | 'profile' | 'banner';

/** `plan(attempt, account, kind)` says what the image host answers; the bytes depend on the URL only. */
function stubRichImages(plan: (attempt: number, account: string, kind: ImageKind) => FetchAnswer) {
  const state = { attempt: 0 };
  vi.stubGlobal('fetch', async (input: unknown) => {
    const url = String(input);
    const account = url.match(/([a-z]+_synth)/)?.[1] ?? 'unknown';
    const kind: ImageKind = url.includes('/profile_images/') ? 'profile' : url.includes('/profile_banners/') ? 'banner' : 'posted';
    if (plan(state.attempt, account, kind) === '503') return new Response('unavailable', { status: 503 });
    return new Response(Uint8Array.of(137, 80, 78, 71, ...Array.from(url, (c) => c.charCodeAt(0) & 0x7f)));
  });
  return state;
}

const EXIF_TOOL = 'apify-twitter-exif-corpus';

async function richView(s: Scenario) {
  const entries = await manifestStoreFor({ ARCHIVE: env.ARCHIVE }, s.investigationId, s.encKey).list();
  const store = openArchiveStore(env.ARCHIVE, s.investigationId, s.encKey);
  const rows: Array<{ identity: string; hash: string; urls: string[] }> = [];
  for (const e of entries) {
    const imageType = (e as { platformMetadata?: { imageType?: string } }).platformMetadata?.imageType ?? '';
    const isExif = e.collectionMethod.tool === EXIF_TOOL;
    const read = isExif ? await store.get(e.hash, 'json') : null;
    const body = read ? (JSON.parse(new TextDecoder().decode(read.bytes)) as { images?: Array<{ url: string }> }) : null;
    rows.push({
      identity: `${e.collectionMethod.tool}|${e.source}|${imageType}`,
      hash: e.hash,
      urls: (body?.images ?? []).map((i) => i.url),
    });
  }
  return { entries, rows, exif: rows.filter((r) => r.identity.startsWith(`${EXIF_TOOL}|`)) };
}

/** The same export through the inline pipeline (no INGEST_WORKFLOW binding). */
async function inlineRich(encrypted: boolean) {
  const investigationId = `wfi-inline-${crypto.randomUUID()}`;
  const inv = await createInvestigation(testDb(), { id: investigationId, encrypted });
  await ingestApifyTwitter(
    { ...env, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(env.ARCHIVE) },
    investigationId, RICH_TWEETS,
    { encKey: inv.encKey, accessToken: encrypted ? inv.accessToken : undefined }
  );
  return richView({ investigationId, encKey: inv.encKey } as Scenario);
}

describe('K1: an EXIF corpus is one entry per account and image type, as in the inline path', () => {
  it.each([false, true])('a clean Workflow run of a rich export has the entries of the inline run (encrypted=%s)', async (encrypted) => {
    stubRichImages(() => 'ok');
    try {
      const inline = await inlineRich(encrypted);
      const s = await scenario({ encrypted, tweets: RICH_TWEETS });
      await runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, new ReplayStep());
      const wf = await richView(s);
      // 3 accounts x (posted, profile, banner) EXIF corpora
      expect(inline.exif).toHaveLength(9);
      expect(wf.exif).toHaveLength(9);
      expect(wf.entries).toHaveLength(inline.entries.length);
      expect(wf.rows.map((r) => `${r.identity}|${r.hash}`).sort()).toEqual(inline.rows.map((r) => `${r.identity}|${r.hash}`).sort());
      expect(new Set(wf.rows.map((r) => r.identity)).size).toBe(wf.rows.length);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);

  const FAULTS: Array<{ name: string; end: boolean; make: (s: Scenario) => IngestOps }> = [
    { name: 'fault at the end of the step', end: true, make: (s) => createIngestOps(crashOnce(testDb(), /UPDATE ingest_jobs SET manifest_hashes/), s.opsEnv) },
    {
      name: 'fault in the middle of the append list',
      end: false,
      make: (s) => {
        const bucket = flakyManifestBucket(8, 'before');
        return createIngestOps(testDb(), { ...s.opsEnv, ARCHIVE: bucket, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(bucket) });
      },
    },
  ];
  const PLANS: Array<{ name: string; plan: (n: number, a: string, k: ImageKind) => FetchAnswer; exact: boolean }> = [
    // attempt 1 loses two of alpha's images; attempt 2 gets them all
    { name: 'fail then good', plan: (n, a, k) => (n === 1 && a === 'alpha_synth' && k !== 'profile' ? '503' : 'ok'), exact: false },
    // attempt 1 gets all; attempt 2 loses alpha's profile picture
    { name: 'good then fail', plan: (n, a, k) => (n >= 2 && a === 'alpha_synth' && k === 'profile' ? '503' : 'ok'), exact: true },
  ];
  const CASES = PLANS.flatMap((p) => FAULTS.flatMap((f) => [false, true].map((encrypted) => ({ p, f, encrypted }))))
    // a fault in the middle stops attempt 1 before its EXIF block: with a loss in attempt 2 the set is not defined
    .filter(({ p, f }) => !(p.name === 'good then fail' && !f.end));

  it.each(CASES)('$p.name, $f.name (encrypted=$encrypted): every account, every image type, the right image', async ({ p, f, encrypted }) => {
    stubRichImages(() => 'ok');
    const cleanS = await scenario({ encrypted, tweets: RICH_TWEETS });
    await runIngestWorkflow(deps(createIngestOps(testDb(), cleanS.opsEnv)), cleanS.params, new ReplayStep());
    const clean = await richView(cleanS);
    vi.unstubAllGlobals();

    const s = await scenario({ encrypted, tweets: RICH_TWEETS });
    const state = stubRichImages(p.plan);
    try {
      const step = new ReplayStep();
      await runIngestWorkflow(deps(countingOps(f.make(s), state)), s.params, step);
      expect(step.attempts.get('archive 0:twitter')).toBeGreaterThan(1);
      const v = await richView(s);
      const c = await custody(s);
      expect(await job(s)).toMatchObject({ status: 'completed' });
      // same lines as a clean run: identities, count, and the EXIF lines
      expect(v.rows.map((r) => r.identity).sort()).toEqual(clean.rows.map((r) => r.identity).sort());
      expect(v.exif).toHaveLength(9);
      // the EXIF object of each line holds the image of its own account and type, and only that
      const marker = { posted: '/media/', profile: '/profile_images/', banner: '/profile_banners/' } as const;
      for (const account of RICH_ACCOUNTS) {
        for (const kind of ['posted', 'profile', 'banner'] as const) {
          const line = v.exif.find((r) => r.identity === `${EXIF_TOOL}|https://x.com/${account}/media|${kind}`);
          expect(line, `${account} ${kind}`).toBeDefined();
          expect(line!.urls).toHaveLength(1);
          expect(line!.urls[0]).toContain(marker[kind]);
          expect(line!.urls[0]).toContain(account);
        }
      }
      // the job names what the log holds; every line has its object
      expect([...c.recorded].sort()).toEqual(c.entries.map((e) => e.hash).sort());
      expect(c.missingObjects).toEqual([]);
      // a first line stays, so after a loss in a LATER attempt the log is byte-for-byte a clean run's
      if (p.exact) expect(v.rows.map((r) => `${r.identity}|${r.hash}`).sort()).toEqual(clean.rows.map((r) => `${r.identity}|${r.hash}`).sort());
    } finally {
      vi.unstubAllGlobals();
    }
  }, 90_000);

  it('a key source refuses a second append of one identity in one attempt, and lets a lookup repeat', async () => {
    const keys = appendKeySource('job_x', 'archive 0:twitter');
    const id = manifestEntryIdentity('tool', 'https://x.com/a/media', 'profile');
    expect(await keys.keyFor(id, 'lookup')).toBe(await keys.keyFor(id, 'lookup'));
    await keys.keyFor(id, 'append');
    await expect(keys.keyFor(id, 'append')).rejects.toThrow('two entries share one identity');
    // another identity, and the same identity from another step, are fine
    await keys.keyFor(manifestEntryIdentity('tool', 'https://x.com/a/media', 'banner'), 'append');
    await appendKeySource('job_x', 'archive 1:twitter').keyFor(id, 'append');
  });

  it('two EXIF corpora of one account and image type fail the step loudly and write one line', async () => {
    const investigationId = `wfi-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id: investigationId });
    const jobId = `job_${crypto.randomUUID()}`;
    const bucket = env.ARCHIVE;
    const binding = { ARCHIVE: bucket, MANIFEST_COORDINATOR: fakeCoordinatorNamespace(bucket), appendKeys: appendKeySource(jobId, 'archive 0:twitter') };
    const images = (url: string) => [{ url, exif: null }];
    await expect(archiveExifCorpora(binding, {
      investigationId, collectedAt: '2026-01-01T00:00:00.000Z',
      corpora: [
        { account: 'alpha_synth', imageType: 'profile', images: images('https://pbs.twimg.com/a.png') },
        { account: 'alpha_synth', imageType: 'profile', images: images('https://pbs.twimg.com/b.png') },
      ],
    })).rejects.toThrow('two entries share one identity');
    const lines = ((await bucket.get(investigationManifestPath(investigationId)).then((o) => o?.text())) ?? '').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    // distinct image types of one account are three entries
    const ok = await archiveExifCorpora(
      { ...binding, appendKeys: appendKeySource(jobId, 'archive 1:twitter') },
      {
        investigationId, collectedAt: '2026-01-01T00:00:00.000Z',
        corpora: (['posted', 'profile', 'banner'] as const).map((imageType) => ({ account: 'alpha_synth', imageType, images: images(`https://pbs.twimg.com/${imageType}.png`) })),
      }
    );
    expect(ok.manifestHashes).toHaveLength(3);
  });
});

describe('F3: the ingest step guards each have a test that goes red without them', () => {
  it('params that mix two investigations are refused: the job of A under the id of B', async () => {
    const a = await scenario();
    const b = await scenario();
    const ops = createIngestOps(testDb(), a.opsEnv);
    await ops.claim(a.params);
    const before = await job(a);
    const mixed = { jobId: a.params.jobId, investigationId: b.investigationId };
    await expect(ops.plan(mixed)).rejects.toMatchObject({ code: 'job_not_running' });
    await expect(ops.archive(mixed, { startedAt: new Date().toISOString() }, { index: 0, platform: 'twitter', stepName: 'archive 0:twitter' }))
      .rejects.toMatchObject({ code: 'job_not_running' });
    expect((await snapshot(b)).manifestLines).toBe(0);
    expect(await job(a)).toEqual(before); // not even a heartbeat from the foreign id
  });

  it('finish refuses a completion that changes no row', async () => {
    const s = await scenario();
    const real = testDb();
    // The check and the completion share one transaction, so only the completion itself can miss.
    const db: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: (run) => real.withTransaction((tx) => run({
        ...tx,
        prepare: (sql: string) => (/SET status = 'completed'/.test(sql)
          ? { bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }) } as never
          : tx.prepare(sql)),
      })),
    };
    const ops = createIngestOps(db, s.opsEnv);
    await ops.claim(s.params);
    await expect(ops.finish(s.params, 1)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await job(s)).toMatchObject({ status: 'running' }); // never flipped to completed
  });

  it('finish refuses a job the sweep failed before its transaction', async () => {
    const s = await scenario();
    const ops = createIngestOps(testDb(), s.opsEnv);
    await ops.claim(s.params);
    await testDb().prepare("UPDATE ingest_jobs SET status = 'failed' WHERE job_id = ?").bind(s.jobId).run();
    await expect(ops.finish(s.params, 1)).rejects.toMatchObject({ code: 'job_not_running' });
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });

  it('a seal after the last extract step: finish is refused once, and the job does not complete', async () => {
    const s = await scenario();
    const step = new ReplayStep(async (name) => {
      if (name === 'extract 0:twitter') {
        await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.accessToken), new Date().toISOString());
      }
    });
    await expect(runIngestWorkflow(deps(createIngestOps(testDb(), s.opsEnv)), s.params, step))
      .rejects.toThrow('Investigation is read-only. Ingest stopped.');
    expect(step.attempts.get('finish')).toBe(1);
    expect(await job(s)).toMatchObject({ status: 'failed' });
  });
});

/** Throws a MySQL lock conflict once, at the first statement that matches `pattern`. */
function lockConflictOnce(errno: number, pattern: RegExp): { db: DatabaseClient; fired: () => boolean } {
  const real = testDb();
  let fired = false;
  const check = (sql: string) => {
    if (!fired && pattern.test(sql)) {
      fired = true;
      throw Object.assign(new Error('injected lock conflict'), { errno });
    }
  };
  return {
    fired: () => fired,
    db: {
      prepare: (sql) => { check(sql); return real.prepare(sql); },
      withTransaction: (run) => real.withTransaction((tx) => run({
        ...tx, prepare: (sql: string) => { check(sql); return tx.prepare(sql); },
      })),
    },
  };
}

describe('#540: a lock conflict in an ingest step is retried, not refused', () => {
  const statements = [
    { step: 'claim', pattern: /SET status = 'running'/ },
    { step: 'finish', pattern: /SET status = 'completed'/ },
  ];
  it.each([1213, 1205].flatMap((errno) => statements.map((s) => ({ errno, ...s }))))(
    'errno $errno in $step: the step runs again and the job completes',
    async ({ errno, step: name, pattern }) => {
      const s = await scenario();
      const conflict = lockConflictOnce(errno, pattern);
      const step = new ReplayStep();
      await runIngestWorkflow(deps(createIngestOps(conflict.db, s.opsEnv)), s.params, step);
      expect(conflict.fired()).toBe(true);
      expect(step.attempts.get(name)).toBe(2);
      expect(await job(s)).toMatchObject({ status: 'completed', error_message: null });
    }
  );

  it('finish runs the seal check, the running job check, the completion and the salt delete in one transaction', async () => {
    const s = await scenario({ encrypted: true });
    const real = testDb();
    let transactions = 0;
    const seen: { sql: string; transaction: number }[] = [];
    const db: DatabaseClient = {
      prepare: (sql) => { seen.push({ sql, transaction: 0 }); return real.prepare(sql); },
      withTransaction: (run) => {
        const transaction = ++transactions;
        return real.withTransaction((tx) => run({
          ...tx, prepare: (sql: string) => { seen.push({ sql, transaction }); return tx.prepare(sql); },
        }));
      },
    };
    const ops = createIngestOps(db, s.opsEnv);
    await ops.claim(s.params);
    seen.length = 0;
    await ops.finish(s.params, 1);
    const of = (pattern: RegExp) => seen.filter((q) => pattern.test(q.sql)).map((q) => q.transaction);
    const found = [
      of(/FROM investigations[\s\S]*FOR UPDATE/),
      of(/SET heartbeat_at/),
      of(/SET status = 'completed'/),
      of(/DELETE FROM workflow_key_handoffs/),
    ];
    for (const transaction of found) expect(transaction).toEqual(found[0]);
    expect(found[0]).toHaveLength(1);
    expect(found[0][0]).toBeGreaterThan(0);
  });
});

describe('#528 N5 and N6: a Workflow writes only the row of its own job', () => {
  it('fail with the job of A under the id of B leaves A running with its salt', async () => {
    const a = await scenario({ encrypted: true });
    const b = await scenario();
    const ops = createIngestOps(testDb(), a.opsEnv);
    await ops.claim(a.params);
    await ops.fail({ jobId: a.jobId, investigationId: b.investigationId } as IngestWorkflowParams, 'stop');
    expect(await job(a)).toMatchObject({ status: 'running', error_message: null });
    expect(await saltRows(a)).toBe(1);
  });

  it('a running inline job is not claimed, failed, completed or rewritten by a Workflow with its ids', async () => {
    const s = await scenario();
    // The inline claim leaves container_name NULL.
    await testDb().prepare("UPDATE ingest_jobs SET status = 'running', heartbeat_at = ? WHERE job_id = ?")
      .bind(new Date().toISOString(), s.jobId).run();
    const row = () => testDb().prepare('SELECT * FROM ingest_jobs WHERE job_id = ?').bind(s.jobId).first();
    const before = await row();
    const ops = createIngestOps(testDb(), s.opsEnv);
    const owner = { investigationId: s.investigationId, containerName: 'workflow' };
    await expect(ops.claim(s.params)).rejects.toMatchObject({ code: 'job_not_running' });
    await ops.fail(s.params, 'stop');
    await expect(ops.finish(s.params, 1)).rejects.toMatchObject({ code: 'job_not_running' });
    await expect(completeIngestJob(testDb(), s.jobId, [], true, owner)).rejects.toThrow('Ingest job lost its running claim.');
    await expect(recordWorkflowManifestHashes(testDb(), s.jobId, owner, ['f'.repeat(64)])).rejects.toThrow('Running ingest job not found.');
    expect(await recordJobHeartbeat(testDb(), 'ingest_jobs', s.jobId, owner)).toBe(false);
    expect(await row()).toEqual(before);
  });

  it('a start that fails does not fail a queued row that an executor owns (#540)', async () => {
    const investigationId = `wfi-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id: investigationId });
    let jobId = '';
    const startEnv = {
      ...env,
      WORKFLOW_HANDOFF_SECRET: SECRET,
      INGEST_WORKFLOW: {
        create: async (o: { id: string }) => {
          jobId = o.id;
          await testDb().prepare("UPDATE ingest_jobs SET container_name = 'workflow' WHERE job_id = ?").bind(o.id).run();
          throw new Error('synthetic start failure');
        },
      } as unknown as Workflow,
    };
    await expect(ingestApifyTwitter(startEnv, investigationId, TWEETS, { encKey: null })).rejects.toThrow();
    const row = await testDb().prepare('SELECT status FROM ingest_jobs WHERE job_id = ?').bind(jobId).first();
    expect(row).toMatchObject({ status: 'queued' });
  });

  it('a whole run records manifest hashes only through the statement that names its executor', async () => {
    const s = await scenario();
    const real = testDb();
    const seen: { sql: string; inTx: boolean }[] = [];
    const db: DatabaseClient = {
      prepare: (sql) => { seen.push({ sql, inTx: false }); return real.prepare(sql); },
      withTransaction: (run) => real.withTransaction((tx) => run({
        ...tx, prepare: (sql: string) => { seen.push({ sql, inTx: true }); return tx.prepare(sql); },
      })),
    };
    await runIngestWorkflow(deps(createIngestOps(db, s.opsEnv)), s.params, new ReplayStep());
    const writes = seen.filter((q) => /UPDATE ingest_jobs/.test(q.sql));
    expect(writes.some((q) => /SET manifest_hashes/.test(q.sql))).toBe(true);
    for (const q of writes) {
      for (const part of [/job_id = \?/, /investigation_id = \?/, /status = '(queued|running)'/, /container_name (=|<=>|IS)/]) {
        expect(q.sql).toMatch(part);
      }
    }
  });

  it('a throw between the job UPDATE and the salt delete leaves the job running, and the retry completes it', async () => {
    const s = await scenario({ encrypted: true });
    const ops = createIngestOps(crashOnce(testDb(), /DELETE FROM workflow_key_handoffs/), s.opsEnv);
    await ops.claim(s.params);
    await expect(ops.finish(s.params, 1)).rejects.toThrow('injected');
    expect(await job(s)).toMatchObject({ status: 'running' });
    expect(await saltRows(s)).toBe(1);
    await ops.finish(s.params, 1);
    expect(await job(s)).toMatchObject({ status: 'completed' });
    expect(await saltRows(s)).toBe(0);
  });
});
