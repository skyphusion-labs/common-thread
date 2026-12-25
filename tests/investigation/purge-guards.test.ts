/**
 * The guards of a DELETE that was overtaken between its two transactions
 * (#376, #543; paper §3.1.1, §3.1.2), one at a time. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { resolveDatabase, type DatabaseClient } from '../../implementation/db';
import { investigationManifestPath, investigationSignaturesPath, encryptedArtifactPrefix } from '../../implementation/archive/paths';
import { callManifestCoordinator } from '../../implementation/archive/manifest-coordinator-client';
import { hashAccessToken } from '../../implementation/investigations/access';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import { createInvestigation } from '../helpers/db';
import { fakeCoordinatorNamespace } from '../helpers/fake-coordinator';
import { env, testDb } from '../helpers/test-env';

function recordingDeletes(deleted: string[]): R2Bucket {
  return new Proxy(env.ARCHIVE, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === 'delete') {
        return async (key: string) => {
          deleted.push(key);
          return (value as (k: string) => Promise<void>).call(target, key);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as R2Bucket;
}

/** Hold the caller after its first transaction, like a request that stalled between steps. */
function parkedAfterFirstTransaction(real: DatabaseClient) {
  let calls = 0;
  const parked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const client: DatabaseClient = {
    prepare: (sql) => real.prepare(sql),
    withTransaction: async (run) => {
      calls += 1;
      const out = await real.withTransaction(run);
      if (calls === 1) {
        parked.resolve();
        await gate.promise;
      }
      return out;
    },
  };
  return { client, parked: parked.promise, resume: () => gate.resolve() };
}

async function generationOf(id: string): Promise<string> {
  const row = await testDb().prepare('SELECT archive_generation FROM investigations WHERE id = ?')
    .bind(id).first<{ archive_generation: string }>();
  return row!.archive_generation;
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

const CHANGES = [
  { guard: 'the token match', column: 'access_token_hash', value: () => crypto.randomUUID().replaceAll('-', '').repeat(2) },
  { guard: 'the generation check', column: 'archive_generation', value: () => crypto.randomUUID() },
];

describe.each(CHANGES)('step 2 of purge: $guard alone', ({ column, value }) => {
  it.each([true, false])('refuses and deletes nothing (coordinator: %s)', async (withCoordinator) => {
    const { id, accessToken } = await createInvestigation(testDb(), { id: `purge-guard-${crypto.randomUUID()}` });
    const generation = await generationOf(id);
    const deleted: string[] = [];
    const bucket = recordingDeletes(deleted);
    const coordinator = withCoordinator ? fakeCoordinatorNamespace(bucket) : undefined;
    const append = (n: number) => callManifestCoordinator(
      coordinator!, { op: 'append', investigationId: id, generation, line: lineFor(id, n) }
    );
    if (coordinator) await append(1);
    else await env.ARCHIVE.put(investigationManifestPath(id), lineFor(id, 1));
    await env.ARCHIVE.put(`${encryptedArtifactPrefix(id)}one`, 'synthetic');

    const park = parkedAfterFirstTransaction(resolveDatabase(env.DB));
    const purge = purgeInvestigation(park.client, bucket, id, await hashAccessToken(accessToken), { coordinator })
      .then(() => 'purged', () => 'refused');
    await park.parked;
    // One column changes, so only one guard can see the difference.
    await testDb().prepare(`UPDATE investigations SET ${column} = ? WHERE id = ?`).bind(value(), id).run();
    park.resume();

    expect(await purge).toBe('refused');
    expect(deleted).toEqual([]);
    expect(await (await env.ARCHIVE.get(investigationManifestPath(id)))!.text()).toBe(lineFor(id, 1));
    // The coordinator record was not closed.
    if (coordinator) await append(2);
  });
});

it('with a coordinator, the Worker purge leaves the manifest and its signatures to the coordinator', async () => {
  const { id, accessToken } = await createInvestigation(testDb(), { id: `purge-skip-${crypto.randomUUID()}` });
  const paths = [investigationManifestPath(id), investigationSignaturesPath(id)];
  for (const path of paths) await env.ARCHIVE.put(path, lineFor(id, 1));
  // The control: the Worker does delete an artifact, and the list records it.
  const artifact = `${encryptedArtifactPrefix(id)}one`;
  await env.ARCHIVE.put(artifact, 'synthetic');
  const deletedByWorker: string[] = [];

  const result = await purgeInvestigation(env.DB, recordingDeletes(deletedByWorker), id, await hashAccessToken(accessToken), {
    coordinator: fakeCoordinatorNamespace(env.ARCHIVE),
  });

  expect(deletedByWorker).toContain(artifact);
  for (const path of paths) {
    expect(deletedByWorker).not.toContain(path);
    expect(result.archiveKeysDeleted).not.toContain(path);
    expect(await env.ARCHIVE.head(path)).toBeNull();
  }
});
