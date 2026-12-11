/**
 * Seal is enforced at WRITE time, not only at the capability guard.
 *
 * The requireWrite guard (investigations/access.ts) reads investigations.status
 * through Hyperdrive query caching, which can serve a stale `active` for the
 * cache TTL after a seal commits. These tests pin that every seal-sensitive
 * mutation refuses on committed-sealed status at the DB-enforcement layer, so a
 * stale-active guard read can no longer admit a write (§3.1 immutable
 * archival). The DB-layer cases exercise the enforcement functions directly:
 * that is exactly the situation where the (stale) guard read admitted the
 * request, so the write layer must be the backstop.
 */
import { describe, expect, it, vi } from 'vitest';
import { env, testDb } from '../helpers/test-env';
import worker from '../../implementation/workers/index';
import { createInvestigation, addSeedAccount } from '../helpers/db';
import {
  assertInvestigationActiveForWrite,
  insertSeedIfActive,
  sealInvestigationIfActive,
  softDeleteSeedIfActive,
  updateInvestigationMetadataIfActive,
} from '../../implementation/investigations/write-guard';
import { hashAccessToken, InvestigationAccessError } from '../../implementation/investigations/access';
import { persistAttributionMetadata } from '../../implementation/investigations/attribution-metadata';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { ingestArchiveStoreFor, manifestStoreFor } from '../../implementation/ingest/manifest-env';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import * as ingestSeeds from '../../implementation/ingest/register-seeds';
import { runTwitterIngestPipeline } from '../../implementation/ingest/pipeline';
import { APIFY_PLATFORM_ADAPTERS } from '../../implementation/ingest/platform-adapters';
import blueskyFixture from '../fixtures/bluesky-posts.json';

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

async function createManifestJob(id: string, status = 'running'): Promise<string> {
  const jobId = `job_${crypto.randomUUID()}`;
  await testDb().prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', ?, ?)"
  ).bind(jobId, id, status, new Date().toISOString()).run();
  return jobId;
}

async function statusOf(id: string): Promise<string | null> {
  const row = await testDb()
    .prepare('SELECT status FROM investigations WHERE id = ?')
    .bind(id)
    .first<{ status: string }>();
  return row?.status ?? null;
}

async function activeSeedCount(id: string): Promise<number> {
  const row = await testDb()
    .prepare(
      'SELECT COUNT(*) AS c FROM seed_accounts WHERE investigation_id = ? AND removed_at IS NULL'
    )
    .bind(id)
    .first<{ c: number }>();
  return Number(row?.c ?? 0);
}

describe('write-guard: DB-enforcement layer (guard read assumed stale-active)', () => {
  it('assertInvestigationActiveForWrite refuses a committed-sealed investigation', async () => {
    const id = uid('wg-assert-sealed');
    await createInvestigation(testDb(), { id, status: 'sealed' });
    await expect(
      assertInvestigationActiveForWrite(env.DB, id)
    ).rejects.toMatchObject({ code: 'read_only' });
    await expect(
      assertInvestigationActiveForWrite(env.DB, id)
    ).rejects.toBeInstanceOf(InvestigationAccessError);
  });

  it('assertInvestigationActiveForWrite refuses an archived investigation', async () => {
    const id = uid('wg-assert-archived');
    await createInvestigation(testDb(), { id, status: 'archived' });
    await expect(
      assertInvestigationActiveForWrite(env.DB, id)
    ).rejects.toMatchObject({ code: 'read_only' });
  });

  it('assertInvestigationActiveForWrite reports not_found for a missing investigation', async () => {
    await expect(
      assertInvestigationActiveForWrite(env.DB, uid('wg-missing'))
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('assertInvestigationActiveForWrite resolves for an active investigation', async () => {
    const id = uid('wg-assert-active');
    await createInvestigation(testDb(), { id, status: 'active' });
    await expect(
      assertInvestigationActiveForWrite(env.DB, id)
    ).resolves.toBeUndefined();
  });

  it('insertSeedIfActive inserts nothing on a sealed investigation', async () => {
    const id = uid('wg-addseed-sealed');
    await createInvestigation(testDb(), { id, status: 'sealed' });
    const inserted = await insertSeedIfActive(env.DB, {
      investigationId: id,
      platform: 'twitter',
      account: 'acct',
      basis: 'test',
      now: new Date().toISOString(),
      addedBy: 'test',
      isControl: 0,
    });
    expect(inserted).toBe(false);
    expect(await activeSeedCount(id)).toBe(0);
  });

  it('insertSeedIfActive inserts on an active investigation', async () => {
    const id = uid('wg-addseed-active');
    await createInvestigation(testDb(), { id, status: 'active' });
    const inserted = await insertSeedIfActive(env.DB, {
      investigationId: id,
      platform: 'twitter',
      account: 'acct',
      basis: 'test',
      now: new Date().toISOString(),
      addedBy: 'test',
      isControl: 0,
    });
    expect(inserted).toBe(true);
    expect(await activeSeedCount(id)).toBe(1);
  });

  it('softDeleteSeedIfActive changes nothing on a sealed investigation', async () => {
    const id = uid('wg-delseed-sealed');
    // Seed while active, then seal, then attempt the soft-delete.
    await createInvestigation(testDb(), { id, status: 'active' });
    await addSeedAccount(testDb(), { investigationId: id, platform: 'twitter', account: 'acct' });
    await sealInvestigationIfActive(env.DB, id, new Date().toISOString());
    const changes = await softDeleteSeedIfActive(env.DB, {
      investigationId: id,
      platform: 'twitter',
      account: 'acct',
      now: new Date().toISOString(),
      reason: 'test',
    });
    expect(changes).toBe(0);
    expect(await activeSeedCount(id)).toBe(1);
  });

  it('softDeleteSeedIfActive soft-deletes on an active investigation', async () => {
    const id = uid('wg-delseed-active');
    await createInvestigation(testDb(), { id, status: 'active' });
    await addSeedAccount(testDb(), { investigationId: id, platform: 'twitter', account: 'acct' });
    const changes = await softDeleteSeedIfActive(env.DB, {
      investigationId: id,
      platform: 'twitter',
      account: 'acct',
      now: new Date().toISOString(),
      reason: 'test',
    });
    expect(changes).toBe(1);
    expect(await activeSeedCount(id)).toBe(0);
  });

  it('updateInvestigationMetadataIfActive writes nothing on a sealed investigation', async () => {
    const id = uid('wg-meta-sealed');
    await createInvestigation(testDb(), {
      id,
      status: 'sealed',
      metadata: { triggering_events: [{ id: 'keep', timestamp: '2026-01-01T00:00:00.000Z' }] },
    });
    const updated = await updateInvestigationMetadataIfActive(
      env.DB,
      id,
      JSON.stringify({ triggering_events: [{ id: 'new', timestamp: '2026-02-01T00:00:00.000Z' }] }),
      new Date().toISOString()
    );
    expect(updated).toBe(false);
    const row = await testDb()
      .prepare('SELECT metadata_json FROM investigations WHERE id = ?')
      .bind(id)
      .first<{ metadata_json: string | null }>();
    expect(row?.metadata_json).toContain('"id":"keep"');
    expect(row?.metadata_json).not.toContain('"id":"new"');
  });

  it('updateInvestigationMetadataIfActive writes on an active investigation', async () => {
    const id = uid('wg-meta-active');
    await createInvestigation(testDb(), { id, status: 'active' });
    const payload = JSON.stringify({
      triggering_events: [{ id: 'evt', timestamp: '2026-01-01T00:00:00.000Z' }],
    });
    const updated = await updateInvestigationMetadataIfActive(
      env.DB,
      id,
      payload,
      new Date().toISOString()
    );
    expect(updated).toBe(true);
    const row = await testDb()
      .prepare('SELECT metadata_json FROM investigations WHERE id = ?')
      .bind(id)
      .first<{ metadata_json: string | null }>();
    expect(row?.metadata_json).toContain('"id":"evt"');
  });

  it('preserves investigation metadata and its timestamp when an attribution job finishes after a seal', async () => {
    const id = uid('wg-attribution-meta');
    const db = testDb();
    await createInvestigation(db, {
      id,
      status: 'sealed',
      metadata: { triggering_events: [{ id: 'keep', timestamp: '2026-01-01T00:00:00.000Z' }] },
    });
    const readMetadata = () => db.prepare(
      'SELECT metadata_json, updated_at FROM investigations WHERE id = ?'
    ).bind(id).first();
    const before = await readMetadata();

    await expect(persistAttributionMetadata(db, id, {}))
      .rejects.toMatchObject({ code: 'read_only' });
    expect(await readMetadata()).toEqual(before);
  });

  it('sealInvestigationIfActive is atomic and idempotent', async () => {
    const id = uid('wg-seal');
    await createInvestigation(testDb(), { id, status: 'active' });
    const first = await sealInvestigationIfActive(env.DB, id, new Date().toISOString());
    expect(first).toBe(true);
    expect(await statusOf(id)).toBe('sealed');
    // Second call sees committed-sealed and performs no transition.
    const second = await sealInvestigationIfActive(env.DB, id, new Date().toISOString());
    expect(second).toBe(false);
    expect(await statusOf(id)).toBe('sealed');
  });
});

describe('sealed investigation refuses every guarded mutation end-to-end', () => {
  async function sealedFixture() {
    const id = uid('seal-e2e');
    const { accessToken } = await createInvestigation(testDb(), { id, status: 'active' });
    const headers = { 'X-Investigation-Token': accessToken };
    // Seal through the API so the seal path itself is exercised.
    const sealRes = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/seal`, { method: 'POST', headers }),
      env
    );
    expect(sealRes.status).toBe(200);
    expect(await statusOf(id)).toBe('sealed');
    return { id, headers };
  }

  it('POST /seeds is refused', async () => {
    const { id, headers } = await sealedFixture();
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/seeds`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'twitter', account: 'nope' }),
      }),
      env
    );
    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe('read_only');
    expect(await activeSeedCount(id)).toBe(0);
  });

  it('DELETE /seeds is refused (seed added before seal survives)', async () => {
    const id = uid('seal-del-e2e');
    const { accessToken } = await createInvestigation(testDb(), { id, status: 'active' });
    const headers = { 'X-Investigation-Token': accessToken };
    await addSeedAccount(testDb(), { investigationId: id, platform: 'twitter', account: 'acct' });
    await worker.fetch(
      new Request(`http://localhost/investigations/${id}/seal`, { method: 'POST', headers }),
      env
    );
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/seeds`, {
        method: 'DELETE',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'twitter', account: 'acct' }),
      }),
      env
    );
    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe('read_only');
    expect(await activeSeedCount(id)).toBe(1);
  });

  it('POST /attribute is refused', async () => {
    const { id, headers } = await sealedFixture();
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/attribute`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env
    );
    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe('read_only');
  });

  it('POST /ingest/apify-twitter is refused', async () => {
    const { id, headers } = await sealedFixture();
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/ingest/apify-twitter`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify([]),
      }),
      env
    );
    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe('read_only');
  });

  it('PATCH /metadata is refused and existing metadata survives', async () => {
    const id = uid('seal-meta-e2e');
    const { accessToken } = await createInvestigation(testDb(), {
      id,
      status: 'active',
      metadata: { triggering_events: [{ id: 'keep', timestamp: '2026-01-01T00:00:00.000Z' }] },
    });
    const headers = { 'X-Investigation-Token': accessToken };
    await worker.fetch(
      new Request(`http://localhost/investigations/${id}/seal`, { method: 'POST', headers }),
      env
    );
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/metadata`, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          triggering_events: [{ id: 'new', timestamp: '2026-02-01T00:00:00.000Z' }],
        }),
      }),
      env
    );
    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe('read_only');
    const row = await testDb()
      .prepare('SELECT metadata_json FROM investigations WHERE id = ?')
      .bind(id)
      .first<{ metadata_json: string | null }>();
    expect(row?.metadata_json).toContain('"id":"keep"');
    expect(row?.metadata_json).not.toContain('"id":"new"');
  });

  it.each(['seal', 'purge'] as const)('orders an in-flight manifest append before %s', async (operation) => {
    const id = uid('manifest-lifecycle');
    const { accessToken } = await createInvestigation(testDb(), { id });
    const accessTokenHash = await hashAccessToken(accessToken);
    const jobId = await createManifestJob(id);
    const key = investigationManifestPath(id);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const archive = {
      ...env.ARCHIVE,
      async get(path: string) {
        if (path === key) {
          started.resolve();
          await resume.promise;
        }
        return env.ARCHIVE.get(path);
      },
    } as R2Bucket;
    const line = '{"hash":"synthetic"}\n';
    const manifest = manifestStoreFor({ ARCHIVE: archive, manifestDatabase: testDb() }, id);
    // What an ingest Workflow step does: the same store, with the running job checked under the lock.
    const workflowStore = () => manifestStoreFor(
      { ARCHIVE: archive, manifestDatabase: testDb(), runningIngestJobId: jobId }, id
    );
    const append = operation === 'seal' ? manifest.writeLine(line) : workflowStore().writeLine(line);
    await Promise.race([started.promise, append]);

    const lifecycle = operation === 'seal'
      ? sealInvestigationIfActive(env.DB, id, new Date().toISOString())
      : purgeInvestigation(env.DB, archive, id, accessTokenHash);
    try {
      const wentFirst = await Promise.race([
        lifecycle.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100)),
      ]);
      expect(wentFirst).toBe(false);
    } finally {
      resume.resolve();
      await Promise.allSettled([append, lifecycle]);
    }
    await append;
    await lifecycle;

    if (operation === 'seal') {
      await expect(manifest.writeLine(line)).rejects.toMatchObject({ code: 'read_only' });
      expect(await (await env.ARCHIVE.get(key))?.text()).toBe(line);
    } else {
      await expect(workflowStore().writeLine(line)).rejects.toMatchObject({ code: 'not_found' });
      expect(await env.ARCHIVE.head(key)).toBeNull();
    }
  });

  it('refuses the encrypted upload if the investigation seals before the artifact write', async () => {
    const id = uid('seal-encrypted-upload');
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const head = vi.fn(async (key: string) => {
      expect(key).toContain(`investigations/${id}/artifacts/`);
      await sealInvestigationIfActive(env.DB, id, new Date().toISOString());
      return null;
    });
    const put = vi.fn();
    const archive = { ...env.ARCHIVE, head, put } as R2Bucket;
    const response = await worker.fetch(new Request(`http://localhost/investigations/${id}/ingest/apify-twitter`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([{
        type: 'tweet', id: '101', url: 'https://x.com/fixture/status/101', text: 'Synthetic fixture',
        author: { userName: 'fixture' }, createdAt: '2026-01-01T00:00:00.000Z',
      }]),
    }), { ...env, ARCHIVE: archive });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'read_only' });
    expect(head).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    { pausedAt: 'raw archive', encrypted: true },
    { pausedAt: 'raw archive', encrypted: false },
    { pausedAt: 'media download', encrypted: true },
    { pausedAt: 'media download', encrypted: false },
    { pausedAt: 'seed registration', encrypted: true },
  ])(
    'keeps the replacement untouched when inline ingest resumes from $pausedAt (encrypted=$encrypted)',
    async ({ pausedAt, encrypted }) => {
      const id = uid('reused-inline');
      const db = testDb();
      const { accessToken } = await createInvestigation(db, { id, encrypted });
      const previousHash = await hashAccessToken(accessToken);
      let replacementHash: string | undefined;
      const replaceInvestigation = async () => {
        await purgeInvestigation(env.DB, env.ARCHIVE, id, previousHash);
        const replacement = await createInvestigation(db, { id, encrypted });
        replacementHash = await hashAccessToken(replacement.accessToken);
      };
      const archive = {
        ...env.ARCHIVE,
        async head(key: string) {
          if (pausedAt === 'raw archive' && !replacementHash) await replaceInvestigation();
          return env.ARCHIVE.head(key);
        },
      } as R2Bucket;
      const download = vi.fn(async () => {
        await replaceInvestigation();
        return new Response(Uint8Array.of(1, 2, 3));
      });
      const realRegister = ingestSeeds.registerIngestSeeds;
      const seeds = pausedAt === 'seed registration'
        ? vi.spyOn(ingestSeeds, 'registerIngestSeeds').mockImplementationOnce(async (...args) => {
            await replaceInvestigation();
            return realRegister(...args);
          })
        : undefined;
      // Replace during the download only in the media case. Other cases use
      // the same synthetic response without a live fetch.
      vi.stubGlobal('fetch', pausedAt === 'media download' ? download : async () => new Response(Uint8Array.of(1, 2, 3)));

      try {
        const response = await worker.fetch(new Request(`http://localhost/investigations/${id}/ingest/apify-twitter`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([{
            type: 'tweet', id: '101', url: 'https://x.com/fixture/status/101', text: 'Synthetic fixture',
            author: { userName: 'fixture' }, createdAt: '2026-01-01T00:00:00.000Z',
            media: [{ media_url_https: 'https://pbs.twimg.com/media/fixture.png' }],
          }]),
        }), { ...env, ARCHIVE: archive });
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ code: 'invalid_token' });
        expect(replacementHash).toBeDefined();
        expect(await db.prepare('SELECT access_token_hash FROM investigations WHERE id = ?')
          .bind(id).first<string>('access_token_hash')).toBe(replacementHash);
        expect(await db.prepare('SELECT job_id FROM ingest_jobs WHERE investigation_id = ?')
          .bind(id).first()).toBeNull();
        expect(await db.prepare('SELECT id FROM seed_accounts WHERE investigation_id = ?')
          .bind(id).first()).toBeNull();
        expect((await env.ARCHIVE.list({ prefix: `investigations/${id}/` })).objects).toEqual([]);
      } finally {
        seeds?.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );

  it('leaves the encrypted artifact prefix empty when a stale writer arrives after purge', async () => {
    const id = uid('purge-encrypted-writer');
    const { accessToken, encKey } = await createInvestigation(testDb(), { id, encrypted: true });
    expect(encKey).toBeTruthy();
    const archive = ingestArchiveStoreFor(env.ARCHIVE, id, encKey, testDb());
    await purgeInvestigation(env.DB, env.ARCHIVE, id, await hashAccessToken(accessToken));

    await expect(archive.put(new TextEncoder().encode('Synthetic fixture'), { extension: 'json' }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect((await env.ARCHIVE.list({ prefix: `investigations/${id}/artifacts/` })).objects).toEqual([]);
  });

  it('rejects artifacts and seeds from a retired ingest job after purge and ID reuse', async () => {
    const id = uid('local-write-identity');
    const db = testDb();
    const { accessToken, encKey } = await createInvestigation(db, { id, encrypted: true });
    const jobId = await createManifestJob(id);
    const archive = ingestArchiveStoreFor(env.ARCHIVE, id, encKey, db, undefined, jobId);
    const register = () => ingestSeeds.registerIngestSeeds(db, ['fixture'], {
      investigationId: id,
      platform: 'twitter',
      basisStatement: 'Synthetic fixture',
      now: new Date().toISOString(),
      encKey,
      runningIngestJobId: jobId,
    });
    await expect(register()).resolves.toBe(1);

    await purgeInvestigation(env.DB, env.ARCHIVE, id, await hashAccessToken(accessToken));
    await createInvestigation(db, { id, encrypted: true });
    // A different running job for this public ID cannot authorize old writes.
    await createManifestJob(id);

    await expect(archive.put(new TextEncoder().encode('Synthetic delayed artifact')))
      .rejects.toMatchObject({ code: 'not_found' });
    await expect(register()).rejects.toMatchObject({ code: 'not_found' });
    expect(await db.prepare('SELECT id FROM seed_accounts WHERE investigation_id = ?')
      .bind(id).first()).toBeNull();
    expect((await env.ARCHIVE.list({ prefix: `investigations/${id}/` })).objects).toEqual([]);
  });

  it.each([
    { platform: 'twitter', pause: 'media' },
    { platform: 'twitter', pause: 'seeds' },
    { platform: 'bluesky', pause: 'seeds' },
  ] as const)('refuses $platform pipeline writes after its job is retired at $pause', async ({ platform, pause }) => {
    const id = uid('pipeline-write-identity');
    const db = testDb();
    const { accessToken, encKey } = await createInvestigation(db, { id, encrypted: true });
    const accessTokenHash = await hashAccessToken(accessToken);
    const jobId = await createManifestJob(id);
    const replaceInvestigation = vi.fn(async () => {
      await purgeInvestigation(env.DB, env.ARCHIVE, id, accessTokenHash);
      await createInvestigation(db, { id, encrypted: true });
      return createManifestJob(id);
    });
    const registerSeeds = ingestSeeds.registerIngestSeeds;
    const seedPause = pause === 'seeds'
      ? vi.spyOn(ingestSeeds, 'registerIngestSeeds').mockImplementationOnce(async (...args) => {
          await replaceInvestigation();
          return registerSeeds(...args);
        })
      : undefined;
    if (pause === 'media') {
      vi.stubGlobal('fetch', async () => {
        await replaceInvestigation();
        return new Response(Uint8Array.of(1, 2, 3));
      });
    }

    const pipelineEnv = { db, archive: env.ARCHIVE };
    const common = { investigationId: id, rawHash: 'a'.repeat(64), jobId, requireRunningJob: true, encKey };
    try {
      const result = platform === 'bluesky'
        ? APIFY_PLATFORM_ADAPTERS.bluesky.run(pipelineEnv, { ...common, payload: blueskyFixture })
        : runTwitterIngestPipeline(pipelineEnv, {
            ...common,
            payload: [{
              type: 'tweet', id: '101', url: 'https://x.com/fixture/status/101',
              text: 'Synthetic fixture', author: { userName: 'fixture' },
              createdAt: '2026-01-01T00:00:00.000Z',
              ...(pause === 'media' ? { media: [{ media_url_https: 'https://pbs.twimg.com/media/fixture.png' }] } : {}),
            }],
          });
      await expect(result).rejects.toMatchObject({ code: 'not_found', message: 'Running ingest job not found.' });
      expect(replaceInvestigation).toHaveBeenCalledOnce();
      const replacementJob = await replaceInvestigation.mock.results[0]?.value;
      expect(await db.prepare('SELECT job_id FROM ingest_jobs WHERE investigation_id = ?')
        .bind(id).first<string>('job_id')).toBe(replacementJob);
      expect(await activeSeedCount(id)).toBe(0);
      expect((await env.ARCHIVE.list({ prefix: `investigations/${id}/` })).objects).toEqual([]);
    } finally {
      seedPause?.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
