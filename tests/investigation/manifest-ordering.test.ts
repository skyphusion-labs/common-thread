/**
 * Order of manifest append, seal and purge across MySQL, R2 and the manifest
 * coordinator (#376; paper §3.1, §3.1.1, §3.1.2). Synthetic data only.
 *
 * "Inline" writes go through ManifestStore with the SQL row-lock guard. "Remote"
 * writes go through the INGEST_SECRET route that the VPC container uses. Both
 * reach the coordinator through the same guard, so each ordering test runs on
 * both.
 */
import { describe, expect, it } from 'vitest';
import worker from '../../implementation/workers/index';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import {
  fakeCoordinatorNamespace,
  gatedBucket,
} from '../helpers/fake-coordinator';
import { resolveDatabase, type DatabaseClient } from '../../implementation/db';
import { hashAccessToken } from '../../implementation/investigations/access';
import { investigationManifestPath, encryptedArtifactPrefix } from '../../implementation/archive/paths';
import { manifestStoreFor } from '../../implementation/ingest/manifest-env';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import { sealInvestigation } from '../../implementation/investigations/seal';
import {
  callManifestCoordinator,
  ManifestBusyError,
  ManifestClosedError,
} from '../../implementation/archive/manifest-coordinator-client';
import { lockIngestWrite, recordIngestManifestHashes } from '../../implementation/ingest/jobs';
import { enqueueAttributionJob } from '../../implementation/attribution/enqueue';
import { beginExtractorRun } from '../../implementation/extractors/run-record';
import type { Env } from '../../implementation/workers/index';

const SECRET = 'synthetic-ingest-secret';
const BOUND_MS = 300;

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

function lineFor(id: string, n: number): string {
  return JSON.stringify({
    hash: n.toString(16).padStart(64, '0'),
    source: 'synthetic',
    collectedAt: new Date(1700000000000 + n * 1000).toISOString(),
    investigationId: id,
    collectionMethod: { tool: 'test', version: '1' },
    status: 'present',
  }) + '\n';
}

async function createJob(id: string): Promise<string> {
  const jobId = `job_${crypto.randomUUID()}`;
  await testDb().prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'running', ?)"
  ).bind(jobId, id, new Date().toISOString()).run();
  return jobId;
}

async function rowOf(id: string): Promise<{ status: string; archive_generation: string } | null> {
  return testDb().prepare('SELECT status, archive_generation FROM investigations WHERE id = ?')
    .bind(id).first<{ status: string; archive_generation: string }>();
}

async function manifestText(id: string): Promise<string | null> {
  const object = await env.ARCHIVE.get(investigationManifestPath(id));
  return object ? object.text() : null;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not reached');
}

type Outcome = 'ok' | 'busy' | 'closed' | 'read_only';

interface Harness {
  id: string;
  token: string;
  generation: string;
  namespace: DurableObjectNamespace;
  workerEnv: Env;
  /** Resolves when the coordinator's R2 put of the manifest has started. */
  reached: Promise<void>;
  release: () => void;
  appendInline(line: string): Promise<Outcome>;
  appendRemote(line: string): Promise<Outcome>;
  fetchAs(method: string, path: string, init?: RequestInit): Promise<Response>;
}

/** The coordinator holds its manifest put at a gate, like a writer whose caller is gone. */
async function harness(prefix: string, options: { hold?: boolean; encrypted?: boolean; id?: string } = {}): Promise<Harness> {
  const id = options.id ?? uid(prefix);
  const created = await createInvestigation(testDb(), { id, encrypted: options.encrypted });
  const generation = (await rowOf(id))!.archive_generation;
  const gate = gatedBucket(env.ARCHIVE as object, {
    holdPutOf: options.hold ? investigationManifestPath(id) : undefined,
  });
  const namespace = fakeCoordinatorNamespace(gate.bucket);
  const workerEnv: Env = {
    ...env,
    INGEST_SECRET: SECRET,
    MANIFEST_COORDINATOR: namespace,
    MANIFEST_LOCK_BOUND_MS: String(BOUND_MS),
  };
  const tokenHash = await hashAccessToken(created.accessToken);
  const toOutcome = (err: unknown): Outcome => {
    if (err instanceof ManifestBusyError) return 'busy';
    if (err instanceof ManifestClosedError) return 'closed';
    if (err && typeof err === 'object' && 'code' in err && err.code === 'read_only') return 'read_only';
    throw err;
  };
  return {
    id,
    token: created.accessToken,
    generation,
    namespace,
    workerEnv,
    reached: gate.reached,
    release: gate.release,
    async appendInline(line) {
      const store = manifestStoreFor(
        {
          ARCHIVE: env.ARCHIVE,
          manifestDatabase: resolveDatabase(env.DB),
          expectedAccessTokenHash: tokenHash,
          MANIFEST_COORDINATOR: namespace,
          lockBoundMs: BOUND_MS,
        },
        id
      );
      try {
        await store.writeLine(line);
        return 'ok';
      } catch (err) {
        return toOutcome(err);
      }
    },
    async appendRemote(line) {
      const jobId = await createJob(id);
      const res = await worker.fetch(
        new Request(`http://localhost/internal/manifest/${id}/append`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId, line }),
        }),
        workerEnv
      );
      if (res.status === 204) return 'ok';
      if (res.status === 503) return 'busy';
      if (res.status === 409) return 'closed';
      if (res.status === 403) return 'read_only';
      throw new Error(`unexpected status ${res.status}`);
    },
    fetchAs: (method, path, init) =>
      worker.fetch(
        new Request(`http://localhost${path}`, {
          method,
          ...init,
          headers: { 'X-Investigation-Token': created.accessToken, ...(init?.headers ?? {}) },
        }),
        workerEnv
      ),
  };
}

describe.each(['Inline', 'Remote'] as const)('%s manifest append against seal and purge (#376)', (mode) => {
  const append = (h: Harness, line: string) => (mode === 'Inline' ? h.appendInline(line) : h.appendRemote(line));

  it('MUST 1: a manifest put that outlives its caller cannot land after a committed seal', async () => {
    const h = await harness(`m1-${mode}`, { hold: true });
    // The append reaches the coordinator, then its caller gives up at the bound.
    const first = append(h, lineFor(h.id, 1));
    await h.reached;
    expect(await first).toBe('busy');
    expect(await manifestText(h.id)).toBeNull();

    // Seal cannot commit while that put is in flight: it answers a retry error
    // within the bound, and the row stays active.
    const started = Date.now();
    const busy = await h.fetchAs('POST', `/investigations/${h.id}/seal`);
    expect(busy.status).toBe(503);
    expect(((await busy.json()) as { code: string }).code).toBe('busy_retry');
    expect(Date.now() - started).toBeLessThan(BOUND_MS + 2000);
    expect((await rowOf(h.id))!.status).toBe('active');

    // The held put lands before the seal. Then the seal commits.
    h.release();
    await until(async () => (await manifestText(h.id)) !== null);
    const sealed = await h.fetchAs('POST', `/investigations/${h.id}/seal`);
    expect(sealed.status).toBe(200);
    expect((await rowOf(h.id))!.status).toBe('sealed');
    const atSeal = await manifestText(h.id);
    expect(atSeal).toBe(lineFor(h.id, 1));

    // A write that reaches the coordinator after the commit is refused.
    await expect(callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation: h.generation, line: lineFor(h.id, 2) },
      BOUND_MS
    )).rejects.toMatchObject({ code: 'manifest_sealed' });
    expect(await manifestText(h.id)).toBe(atSeal);
    // And the route refuses on the SQL side.
    expect(await append(h, lineFor(h.id, 3))).toBe('read_only');
    expect(await manifestText(h.id)).toBe(atSeal);
  });

  it('MUST 2: a manifest put cannot land after a completed purge', async () => {
    const h = await harness(`m2-${mode}`, { hold: true });
    const first = append(h, lineFor(h.id, 1));
    await h.reached;
    expect(await first).toBe('busy');

    // Purge waits behind the in-flight put, within the bound. It leaves the row purging.
    const busy = await h.fetchAs('DELETE', `/investigations/${h.id}`);
    expect(busy.status).toBe(503);
    expect((await rowOf(h.id))!.status).toBe('purging');

    h.release();
    await until(async () => (await manifestText(h.id)) !== null);
    const done = await h.fetchAs('DELETE', `/investigations/${h.id}`);
    expect(done.status).toBe(200);
    expect(await rowOf(h.id)).toBeNull();
    expect(await manifestText(h.id)).toBeNull();

    // A put from the finished use reaches the coordinator after the purge.
    await expect(callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation: h.generation, line: lineFor(h.id, 2) },
      BOUND_MS
    )).rejects.toMatchObject({ code: 'manifest_purged' });
    expect(await manifestText(h.id)).toBeNull();
  });

  it('MUST 3: an append from an earlier use of an id cannot write to a later use', async () => {
    const id = uid(`m3-${mode}`);
    const old = await harness('unused', { id });
    const oldGeneration = old.generation;
    expect((await old.fetchAs('DELETE', `/investigations/${id}`)).status).toBe(200);

    // The same public id, created again, has a new generation and a clean manifest.
    const fresh = await harness('unused', { id });
    expect(fresh.generation).not.toBe(oldGeneration);
    const late = (generation: string) => callManifestCoordinator(
      old.namespace,
      { op: 'append', investigationId: id, generation, line: lineFor(id, 99) },
      BOUND_MS
    );
    await expect(late(oldGeneration)).rejects.toBeInstanceOf(ManifestClosedError);
    expect(await manifestText(id)).toBeNull();

    // The new use writes through its own namespace. The late old append stays refused.
    expect(await append(fresh, lineFor(id, 1))).toBe('ok');
    await expect(callManifestCoordinator(
      fresh.namespace,
      { op: 'append', investigationId: id, generation: oldGeneration, line: lineFor(id, 99) },
      BOUND_MS
    )).rejects.toBeInstanceOf(ManifestClosedError);
    expect(await manifestText(id)).toBe(lineFor(id, 1));
  });
});

describe('MUST 5: remote entry branch and encrypted investigations (#376)', () => {
  const entryFor = (id: string) => ({
    hash: 'a'.repeat(64),
    source: 'synthetic',
    collectedAt: '2026-01-01T00:00:00.000Z',
    investigationId: id,
    collectionMethod: { tool: 'test', version: '1' },
    status: 'present',
  });
  const post = async (h: Harness, jobId: string) => worker.fetch(
    new Request(`http://localhost/internal/manifest/${h.id}/append`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, entry: entryFor(h.id) }),
    }),
    h.workerEnv
  );

  it('refuses a plaintext entry for an encrypted investigation and adds no line', async () => {
    const h = await harness('m5-enc', { encrypted: true });
    const res = await post(h, await createJob(h.id));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('encrypted_requires_prepared_line');
    expect(await manifestText(h.id)).toBeNull();
  });

  it('still accepts the entry for a plaintext investigation (control)', async () => {
    const h = await harness('m5-plain');
    const res = await post(h, await createJob(h.id));
    expect(res.status).toBe(204);
    expect((await manifestText(h.id))?.split('\n').filter(Boolean)).toHaveLength(1);
  });
});

/** A client whose Nth transaction fails after its body ran, as a failed COMMIT does. */
function failingCommit(real: DatabaseClient, failOn: number): DatabaseClient {
  let calls = 0;
  return {
    prepare: (sql) => real.prepare(sql),
    withTransaction: async (run) => {
      calls += 1;
      if (calls !== failOn) return real.withTransaction(run);
      return real.withTransaction(async (tx) => {
        await run(tx);
        throw new Error('COMMIT failed');
      });
    },
  };
}

describe('MUST 6: purge is re-drivable and an interrupted purge cannot be sealed (#376)', () => {
  async function seedArchive(id: string): Promise<string[]> {
    const keys = [
      `${encryptedArtifactPrefix(id)}aa`,
      `${encryptedArtifactPrefix(id)}bb`,
      investigationManifestPath(id),
    ];
    for (const key of keys) await env.ARCHIVE.put(key, new TextEncoder().encode(`synthetic ${key}`));
    return keys;
  }

  async function expectFrozen(h: Harness): Promise<void> {
    expect((await rowOf(h.id))!.status).toBe('purging');
    const seal = await h.fetchAs('POST', `/investigations/${h.id}/seal`);
    expect(seal.status).toBe(403);
    expect(((await seal.json()) as { code: string }).code).toBe('read_only');
    expect(await h.appendRemote(lineFor(h.id, 1))).toBe('read_only');
    expect(await h.appendInline(lineFor(h.id, 1))).toBe('read_only');
    await expect(testDb().withTransaction((tx) => lockIngestWrite(tx, h.id))).rejects.toMatchObject({ code: 'read_only' });
  }

  it('R2 delete fails after the first object', async () => {
    const h = await harness('m6-r2');
    const keys = await seedArchive(h.id);
    let deletes = 0;
    const flaky = new Proxy(env.ARCHIVE, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'delete') {
          return async (key: string) => {
            deletes += 1;
            if (deletes === 2) throw new Error('synthetic R2 failure');
            return (value as (k: string) => Promise<void>).call(target, key);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as R2Bucket;

    const failed = await worker.fetch(
      new Request(`http://localhost/investigations/${h.id}`, {
        method: 'DELETE',
        headers: { 'X-Investigation-Token': h.token },
      }),
      { ...h.workerEnv, ARCHIVE: flaky }
    );
    expect(failed.status).toBe(500);
    expect(((await failed.json()) as { code: string }).code).toBe('purge_incomplete');
    expect((await Promise.all(keys.map((k) => env.ARCHIVE.head(k)))).filter(Boolean).length).toBeGreaterThan(0);
    await expectFrozen(h);

    const done = await h.fetchAs('DELETE', `/investigations/${h.id}`);
    expect(done.status).toBe(200);
    expect(await rowOf(h.id)).toBeNull();
    for (const key of keys) expect(await env.ARCHIVE.head(key)).toBeNull();
  });

  it('COMMIT fails after R2 succeeded', async () => {
    const h = await harness('m6-commit');
    const keys = await seedArchive(h.id);
    const hash = await hashAccessToken(h.token);
    await expect(purgeInvestigation(
      failingCommit(resolveDatabase(env.DB), 2), env.ARCHIVE, h.id, hash, { coordinator: h.namespace }
    )).rejects.toThrow('COMMIT failed');
    for (const key of keys) expect(await env.ARCHIVE.head(key)).toBeNull();
    await expectFrozen(h);

    expect((await h.fetchAs('DELETE', `/investigations/${h.id}`)).status).toBe(200);
    expect(await rowOf(h.id)).toBeNull();
  });
});

describe('MUST 7: seal is re-drivable (#376)', () => {
  it('finishes both stores when the status write fails after the manifest closed', async () => {
    const h = await harness('m7-seal');
    expect(await h.appendInline(lineFor(h.id, 1))).toBe('ok');
    const real = resolveDatabase(env.DB);
    const failing: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: (run) => real.withTransaction((tx) => run({
        prepare: (sql) => sql.includes("SET status = 'sealed'")
          ? { ...tx.prepare(sql), bind: () => ({ run: async () => { throw new Error('status write failed'); } }) } as never
          : tx.prepare(sql),
      })),
    };
    await expect(sealInvestigation(failing, h.id, await hashAccessToken(h.token), new Date().toISOString(), { coordinator: h.namespace }))
      .rejects.toThrow('status write failed');
    // Manifest closed, row still active.
    expect((await rowOf(h.id))!.status).toBe('active');
    await expect(callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation: h.generation, line: lineFor(h.id, 2) },
      BOUND_MS
    )).rejects.toMatchObject({ code: 'manifest_sealed' });

    // The repeat call completes the seal.
    const again = await h.fetchAs('POST', `/investigations/${h.id}/seal`);
    expect(again.status).toBe(200);
    expect((await rowOf(h.id))!.status).toBe('sealed');
    expect(await manifestText(h.id)).toBe(lineFor(h.id, 1));
  });

  it('a repeat seal closes the manifest of a row an older version sealed half way', async () => {
    const h = await harness('m7-legacy');
    expect(await h.appendInline(lineFor(h.id, 1))).toBe('ok');
    // SQL says sealed; the coordinator never heard of it.
    await testDb().prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(h.id).run();
    const again = await h.fetchAs('POST', `/investigations/${h.id}/seal`);
    expect(again.status).toBe(200);
    await expect(callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation: h.generation, line: lineFor(h.id, 2) },
      BOUND_MS
    )).rejects.toMatchObject({ code: 'manifest_sealed' });
  });
});

describe('MUST 8: bounded lock waits (#376)', () => {
  it('a blocked append makes seal answer a retry error inside the bound, never a 500', async () => {
    const h = await harness('m8', { hold: true });
    const append = h.appendInline(lineFor(h.id, 1));
    await h.reached;
    const started = Date.now();
    const res = await h.fetchAs('POST', `/investigations/${h.id}/seal`);
    const elapsed = Date.now() - started;
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('5');
    expect(elapsed).toBeLessThan(BOUND_MS * 2 + 1500);
    expect(await append).toBe('busy');
    h.release();
  });
});

describe('MUST 9: writes that had no seal check now refuse a sealed investigation (#376)', () => {
  it('attribution enqueue inserts no job row for a sealed investigation', async () => {
    const id = uid('m9-enqueue');
    await createInvestigation(testDb(), { id, status: 'sealed' });
    await expect(enqueueAttributionJob(
      { DB: env.DB, ATTRIBUTION_WORKFLOW: { create: async () => { throw new Error('must not create an instance'); } } } as never, id, {}
    )).rejects.toMatchObject({ code: 'read_only' });
    const rows = await testDb().prepare('SELECT COUNT(*) AS c FROM attribution_jobs WHERE investigation_id = ?')
      .bind(id).first<{ c: number }>();
    expect(Number(rows?.c)).toBe(0);
  });

  it('recording manifest hashes fails after a seal and succeeds before it', async () => {
    const id = uid('m9-hashes');
    await createInvestigation(testDb(), { id });
    const jobId = await createJob(id);
    await recordIngestManifestHashes(testDb(), jobId, id, ['a'.repeat(64)]);
    const read = () => testDb().prepare('SELECT manifest_hashes FROM ingest_jobs WHERE job_id = ?')
      .bind(jobId).first<string>('manifest_hashes');
    expect(await read()).toBe(JSON.stringify(['a'.repeat(64)]));

    await testDb().prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(id).run();
    await expect(recordIngestManifestHashes(testDb(), jobId, id, ['b'.repeat(64)]))
      .rejects.toMatchObject({ code: 'read_only' });
    expect(await read()).toBe(JSON.stringify(['a'.repeat(64)]));
  });

  it('an extractor run record with no ingest job refuses a sealed investigation', async () => {
    const id = uid('m9-run');
    await createInvestigation(testDb(), { id, status: 'sealed' });
    await expect(beginExtractorRun(testDb(), {
      investigationId: id,
      extractorName: 'synthetic',
      extractorVersion: '1',
      manifestHash: null,
      startedAt: new Date().toISOString(),
    } as never)).rejects.toMatchObject({ code: 'read_only' });
    const rows = await testDb().prepare('SELECT COUNT(*) AS c FROM extractor_runs WHERE investigation_id = ?')
      .bind(id).first<{ c: number }>();
    expect(Number(rows?.c)).toBe(0);
  });
});

describe('B1: a DELETE that was overtaken cannot touch a later use of the id (#376)', () => {
  /** Hold the caller after its first transaction, like a request that stalled between steps. */
  function parkedAfterFirstTransaction(real: DatabaseClient): { client: DatabaseClient; parked: Promise<void>; resume: () => void } {
    let calls = 0;
    let resume!: () => void;
    let parkedResolve!: () => void;
    const gate = new Promise<void>((r) => { resume = r; });
    const parked = new Promise<void>((r) => { parkedResolve = r; });
    const client: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: async (run) => {
        calls += 1;
        const out = await real.withTransaction(run);
        if (calls === 1) {
          parkedResolve();
          await gate;
        }
        return out;
      },
    };
    return { client, parked, resume };
  }

  it('B parked after step 1, A completes, the id is created again: the new use keeps its row, manifest and artifact', async () => {
    const h = await harness('b1-race');
    const oldHash = await hashAccessToken(h.token);
    expect(await h.appendInline(lineFor(h.id, 1))).toBe('ok');
    const oldArtifact = `${encryptedArtifactPrefix(h.id)}old`;
    await env.ARCHIVE.put(oldArtifact, new TextEncoder().encode('synthetic old'));

    const park = parkedAfterFirstTransaction(resolveDatabase(env.DB));
    const deletesByB: string[] = [];
    const bucketB = new Proxy(env.ARCHIVE, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'delete') {
          return async (key: string) => { deletesByB.push(key); return (value as (k: string) => Promise<void>).call(target, key); };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as R2Bucket;

    const b = purgeInvestigation(park.client, bucketB, h.id, oldHash, { coordinator: h.namespace, lockBoundMs: BOUND_MS })
      .then(() => 'done', (err: { code?: string }) => err.code ?? 'error');
    await park.parked;
    expect((await rowOf(h.id))!.status).toBe('purging');

    // A runs to the end. The row is gone.
    await purgeInvestigation(env.DB, env.ARCHIVE, h.id, oldHash, { coordinator: h.namespace, lockBoundMs: BOUND_MS });
    expect(await rowOf(h.id)).toBeNull();

    // The id is created again and writes through the same coordinator.
    const fresh = await createInvestigation(testDb(), { id: h.id });
    const freshGeneration = (await rowOf(h.id))!.archive_generation;
    expect(freshGeneration).not.toBe(h.generation);
    await callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation: freshGeneration, line: lineFor(h.id, 2) },
      BOUND_MS
    );
    const newArtifact = `${encryptedArtifactPrefix(h.id)}new`;
    await env.ARCHIVE.put(newArtifact, new TextEncoder().encode('synthetic new'));

    // B resumes with the old token and the old generation.
    park.resume();
    expect(await b).toBe('invalid_token');
    expect(deletesByB).toEqual([]);

    // The new use is intact and keeps working.
    expect((await rowOf(h.id))!.status).toBe('active');
    expect(await manifestText(h.id)).toBe(lineFor(h.id, 2));
    expect(await env.ARCHIVE.head(newArtifact)).not.toBeNull();
    await callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation: freshGeneration, line: lineFor(h.id, 3) },
      BOUND_MS
    );
    expect(await manifestText(h.id)).toBe(lineFor(h.id, 2) + lineFor(h.id, 3));
    const sealed = await sealInvestigation(env.DB, h.id, await hashAccessToken(fresh.accessToken), new Date().toISOString(), { coordinator: h.namespace, lockBoundMs: BOUND_MS });
    expect(sealed.sealed).toBe(true);
  });
});

describe('seal re-checks the token under the row lock, like purge (#376)', () => {
  it('a seal authorized for an earlier use of the id is refused and the new row stays active', async () => {
    const h = await harness('seal-token');
    const oldHash = await hashAccessToken(h.token);
    await purgeInvestigation(env.DB, env.ARCHIVE, h.id, oldHash, { coordinator: h.namespace, lockBoundMs: BOUND_MS });
    const fresh = await createInvestigation(testDb(), { id: h.id });

    await expect(sealInvestigation(env.DB, h.id, oldHash, new Date().toISOString(), { coordinator: h.namespace, lockBoundMs: BOUND_MS }))
      .rejects.toMatchObject({ code: 'invalid_token' });
    expect((await rowOf(h.id))!.status).toBe('active');
    // The new use's manifest was not closed either.
    const generation = (await rowOf(h.id))!.archive_generation;
    await callManifestCoordinator(
      h.namespace,
      { op: 'append', investigationId: h.id, generation, line: lineFor(h.id, 1) },
      BOUND_MS
    );
    const ok = await sealInvestigation(env.DB, h.id, await hashAccessToken(fresh.accessToken), new Date().toISOString(), { coordinator: h.namespace, lockBoundMs: BOUND_MS });
    expect(ok.sealed).toBe(true);
  });
});
