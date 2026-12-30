import { expect, it } from 'vitest';
import { CorruptManifestLineError, ManifestStore } from '../../implementation/archive/manifest';
import { createFakeR2 } from '../helpers/fake-r2';

it('fails list and snapshot on a malformed line after a valid entry', async () => {
  const bucket = createFakeR2();
  const store = new ManifestStore({ bucket });
  await bucket.put('manifest.jsonl', `${JSON.stringify({
    hash: 'a'.repeat(64), source: 'https://example.test/post', investigationId: 'test',
    collectedAt: '2026-01-01T00:00:00Z', status: 'present',
    collectionMethod: { tool: 'test', version: '1' },
  })}\n{broken\n`);

  for (const read of [() => store.list(), () => store.snapshot()]) {
    await expect(read()).rejects.toMatchObject({
      name: CorruptManifestLineError.name,
      lineNumber: 2,
    });
  }
});
