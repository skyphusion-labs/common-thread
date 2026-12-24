import { describe, expect, it, vi } from 'vitest';
import worker from '../../implementation/workers/index';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { hashAccessToken } from '../../implementation/investigations/access';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import { createInvestigation, addSeedAccount } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';
import { fakeCoordinatorNamespace } from '../helpers/fake-coordinator';
import { sealInvestigationIfActive } from '../../implementation/investigations/write-guard';
import { sealInvestigation } from '../../implementation/investigations/seal';
import {
  createWorkflowKeyHandoff,
  openWorkflowKeyHandoff,
  WorkflowHandoffInactiveError,
} from '../../implementation/crypto/workflow-handoff';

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

  it('refuses a seal while archive cleanup runs, without waiting for it (#376)', async () => {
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

    let blindSeal: Promise<boolean> = Promise.resolve(true);
    try {
      // The purge marked the row `purging`. A seal answers at once and is
      // refused; it does not wait for R2 and does not win. A blind status
      // write waits for the purge lock, then finds no row to change.
      const seal = await Promise.race([
        sealInvestigation(env.DB, id, await hashAccessToken(accessToken), new Date().toISOString()).then(
          () => 'sealed',
          (err: { code?: string }) => err.code ?? 'error'
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 1000)),
      ]);
      expect(seal).toBe('read_only');
      blindSeal = sealInvestigationIfActive(env.DB, id, new Date().toISOString());
    } finally {
      resumeArchive.resolve();
      await Promise.allSettled([purge]);
    }
    expect(await blindSeal).toBe(false);

    expect((await purge).status).toBe(200);
    expect(await env.ARCHIVE.head(manifestKey)).toBeNull();
  });

  it('keeps the MySQL graph, frozen as purging, for a retry when archive cleanup fails', async () => {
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
    expect(await db.prepare('SELECT status FROM investigations WHERE id = ?').bind(id).first<string>('status'))
      .toBe('purging');
    expect(await readRetiredGeneration()).toBeNull();
    expect(await env.ARCHIVE.head(manifestKey)).not.toBeNull();

    expect((await worker.fetch(request(), env)).status).toBe(200);
    expect(await readRetiredGeneration()).toBe(generation);
    expect(await env.ARCHIVE.head(manifestKey)).toBeNull();
  });

  it('deletes the job salts in step 1, so a failed step 2 leaves no key handoff (#529)', async () => {
    const id = uid('del-handoff');
    const db = testDb();
    const secret = 'workflow-handoff-secret-for-tests-0001';
    const { accessToken } = await createInvestigation(db, { id, encrypted: true });
    const jobId = uid('job');
    const now = new Date().toISOString();
    await db.prepare(
      `INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at, container_name, heartbeat_at)
       VALUES (?, ?, 'twitter', 'running', ?, 'wf', ?)`
    ).bind(jobId, id, now, now).run();
    const scope = { investigationId: id, jobId, kind: 'ingest' as const };
    const blob = await createWorkflowKeyHandoff(db, secret, accessToken, scope);
    await env.ARCHIVE.put(investigationManifestPath(id), new TextEncoder().encode('{"hash":"synthetic"}\n'));
    const archive = {
      ...env.ARCHIVE,
      async delete() {
        throw new Error('Synthetic archive failure');
      },
    } as R2Bucket;

    const failed = await worker.fetch(
      new Request(`http://localhost/investigations/${id}`, {
        method: 'DELETE',
        headers: { 'X-Investigation-Token': accessToken },
      }),
      { ...env, ARCHIVE: archive }
    );

    expect(failed.status).toBe(500);
    expect(await db.prepare('SELECT status FROM investigations WHERE id = ?').bind(id).first<string>('status'))
      .toBe('purging');
    const salts = await db.prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE investigation_id = ?')
      .bind(id).first<{ c: number }>();
    expect(Number(salts?.c)).toBe(0);
    await expect(openWorkflowKeyHandoff(db, secret, blob, scope)).rejects.toThrow(WorkflowHandoffInactiveError);
  });

  it.each([
    ['holds a record of another generation', ['append:other']],
    ['has retired the generation', ['append:row', 'purge:row', 'append:other']],
  ])('answers 409 with a fixed code when the coordinator %s (#529)', async (_name, steps) => {
    const id = uid('del-conflict');
    const db = testDb();
    const { accessToken } = await createInvestigation(db, { id });
    const generation = crypto.randomUUID();
    const other = crypto.randomUUID();
    await db.prepare('UPDATE investigations SET archive_generation = ? WHERE id = ?')
      .bind(generation, id).run();
    const namespace = fakeCoordinatorNamespace(env.ARCHIVE);
    const stub = namespace.get(namespace.idFromName(id));
    for (const step of steps) {
      const [op, which] = step.split(':');
      const answer = await stub.fetch('https://manifest-coordinator/op', {
        method: 'POST',
        body: JSON.stringify({
          op, investigationId: id, generation: which === 'row' ? generation : other,
          line: '{"hash":"synthetic"}',
        }),
      });
      expect(answer.status).toBe(204);
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await worker.fetch(
          new Request(`http://localhost/investigations/${id}`, {
            method: 'DELETE',
            headers: { 'X-Investigation-Token': accessToken },
          }),
          { ...env, MANIFEST_COORDINATOR: namespace }
        );
        expect(res.status).toBe(409);
        const text = await res.text();
        expect((JSON.parse(text) as { code: string }).code).toBe('purge_manifest_conflict');
        expect(text).not.toContain(generation);
        expect(text).not.toContain(other);
        expect(await db.prepare('SELECT status FROM investigations WHERE id = ?').bind(id).first<string>('status'))
          .toBe('purging');
      }
      const logged = log.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(logged).toContain('manifest_');
      expect(logged).not.toContain(generation);
      expect(logged).not.toContain(other);
    } finally {
      log.mockRestore();
    }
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
