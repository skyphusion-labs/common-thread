import { describe, expect, it } from 'vitest';
import worker from '../../implementation/workers/index';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { hashAccessToken } from '../../implementation/investigations/access';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import { createInvestigation, addSeedAccount } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';
import { sealInvestigationIfActive } from '../../implementation/investigations/write-guard';

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

describe('DELETE /investigations/:id', () => {
  it('hard-deletes an active investigation and manifest sidecars', async () => {
    const id = uid('del-active');
    const { accessToken } = await createInvestigation(testDb(), { id });
    await addSeedAccount(testDb(), {
      investigationId: id,
      platform: 'twitter',
      account: 'alpha',
    });
    await env.ARCHIVE.put(
      investigationManifestPath(id),
      new TextEncoder().encode('{"hash":"sample"}\n')
    );

    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}`, {
        method: 'DELETE',
        headers: { 'X-Investigation-Token': accessToken },
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      deleted: boolean;
      tables_purged: string[];
      archive_keys_deleted: string[];
    };
    expect(body.deleted).toBe(true);
    expect(body.tables_purged).toContain('investigations');
    expect(body.archive_keys_deleted).toContain(investigationManifestPath(id));

    const inv = await testDb()
      .prepare('SELECT id FROM investigations WHERE id = ?')
      .bind(id)
      .first();
    expect(inv).toBeNull();
    const seeds = await testDb()
      .prepare('SELECT COUNT(*) AS c FROM seed_accounts WHERE investigation_id = ?')
      .bind(id)
      .first<{ c: number }>();
    expect(Number(seeds?.c ?? 0)).toBe(0);
    expect(await env.ARCHIVE.head(investigationManifestPath(id))).toBeNull();
  });

  it('blocks a concurrent seal until archive cleanup and purge commit', async () => {
    const id = uid('del-seal-race');
    const { accessToken } = await createInvestigation(testDb(), { id });
    const manifestKey = investigationManifestPath(id);
    await env.ARCHIVE.put(manifestKey, new TextEncoder().encode('{"hash":"synthetic"}\n'));

    const archiveStarted = Promise.withResolvers<void>();
    const resumeArchive = Promise.withResolvers<void>();
    const archive = {
      ...env.ARCHIVE,
      async delete(key: string) {
        if (key === manifestKey) {
          archiveStarted.resolve();
          await resumeArchive.promise;
        }
        await env.ARCHIVE.delete(key);
      },
    } as R2Bucket;

    const purge = worker.fetch(
      new Request(`http://localhost/investigations/${id}`, {
        method: 'DELETE',
        headers: { 'X-Investigation-Token': accessToken },
      }),
      { ...env, ARCHIVE: archive }
    );
    await Promise.race([archiveStarted.promise, purge]);
    const seal = sealInvestigationIfActive(env.DB, id, new Date().toISOString());

    try {
      const settled = await Promise.race([
        seal.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(settled).toBe(false);
    } finally {
      resumeArchive.resolve();
      await Promise.allSettled([purge, seal]);
    }

    expect((await purge).status).toBe(200);
    expect(await seal).toBe(false);
    expect(await env.ARCHIVE.head(manifestKey)).toBeNull();
  });

  it('keeps the MySQL graph available for retry when archive cleanup fails', async () => {
    const id = uid('del-archive-error');
    const db = testDb();
    const { accessToken } = await createInvestigation(db, { id });
    const generation = crypto.randomUUID();
    await db.prepare('UPDATE investigations SET archive_generation = ? WHERE id = ?')
      .bind(generation, id).run();
    const readRetiredGeneration = () => db.prepare(
      'SELECT archive_generation FROM retired_archive_generations WHERE archive_generation = ?'
    ).bind(generation).first<string>('archive_generation');
    await addSeedAccount(db, { investigationId: id, platform: 'twitter', account: 'alpha_synth' });
    const manifestKey = investigationManifestPath(id);
    await env.ARCHIVE.put(manifestKey, new TextEncoder().encode('{"hash":"synthetic"}\n'));
    const archive = {
      ...env.ARCHIVE,
      async delete() {
        throw new Error('Synthetic archive failure');
      },
    } as R2Bucket;
    const request = () => new Request(`http://localhost/investigations/${id}`, {
      method: 'DELETE',
      headers: { 'X-Investigation-Token': accessToken },
    });

    const failed = await worker.fetch(request(), { ...env, ARCHIVE: archive });
    expect(failed.status).toBe(500);
    const seed = await db.prepare('SELECT id FROM seed_accounts WHERE investigation_id = ?')
      .bind(id)
      .first();
    expect(seed).not.toBeNull();
    expect(await readRetiredGeneration()).toBeNull();
    expect(await env.ARCHIVE.head(manifestKey)).not.toBeNull();

    expect((await worker.fetch(request(), env)).status).toBe(200);
    expect(await readRetiredGeneration()).toBe(generation);
    expect(await env.ARCHIVE.head(manifestKey)).toBeNull();
  });

  it('keeps a replacement investigation when a purge carries the earlier capability', async () => {
    const id = uid('del-reused-id');
    const db = testDb();
    const previous = await createInvestigation(db, { id });
    const previousHash = await hashAccessToken(previous.accessToken);
    await purgeInvestigation(env.DB, env.ARCHIVE, id, previousHash);
    const current = await createInvestigation(db, { id });
    const currentHash = await hashAccessToken(current.accessToken);
    const manifestKey = investigationManifestPath(id);
    const line = '{"hash":"replacement"}\n';
    await env.ARCHIVE.put(manifestKey, line);

    await expect(purgeInvestigation(env.DB, env.ARCHIVE, id, previousHash))
      .rejects.toMatchObject({ code: 'invalid_token' });
    expect(await db.prepare('SELECT access_token_hash FROM investigations WHERE id = ?')
      .bind(id).first<string>('access_token_hash')).toBe(currentHash);
    expect(await (await env.ARCHIVE.get(manifestKey))?.text()).toBe(line);
  });

  it('refuses deletion for a sealed investigation and keeps the manifest', async () => {
    const id = uid('del-sealed');
    const { accessToken } = await createInvestigation(testDb(), { id, status: 'sealed' });
    const manifestKey = investigationManifestPath(id);
    await env.ARCHIVE.put(manifestKey, new TextEncoder().encode('{"hash":"sealed"}\n'));

    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}`, {
        method: 'DELETE',
        headers: { 'X-Investigation-Token': accessToken },
      }),
      env
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('read_only');
    expect(await env.ARCHIVE.head(manifestKey)).not.toBeNull();
  });
});
