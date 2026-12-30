import { describe, expect, it } from 'vitest';
import {
  DualWriteBucket,
  isArchiveDualWriteEnabled,
  resolveArchiveBucket,
} from '../../implementation/archive/dual-write';
import { ArchiveStore } from '../../implementation/archive/store';
import { purgeInvestigationArchive } from '../../implementation/investigations/archive-purge';
import { createFakeR2 } from '../helpers/fake-r2';

describe('archive dual-write (§5.4.4)', () => {
  it('stays single-bucket when flag unset', () => {
    const primary = createFakeR2();
    expect(
      isArchiveDualWriteEnabled({ ARCHIVE: primary, ARCHIVE_DUAL_WRITE: undefined })
    ).toBe(false);
    expect(resolveArchiveBucket({ ARCHIVE: primary })).toBe(primary);
  });

  it('stays single-bucket when flag set but replica missing', () => {
    const primary = createFakeR2();
    expect(
      isArchiveDualWriteEnabled({
        ARCHIVE: primary,
        ARCHIVE_DUAL_WRITE: 'true',
      })
    ).toBe(false);
  });

  it('mirrors ArchiveStore.put to the replica bucket', async () => {
    const primary = createFakeR2();
    const replica = createFakeR2();
    const bucket = resolveArchiveBucket({
      ARCHIVE: primary,
      ARCHIVE_REPLICA: replica,
      ARCHIVE_DUAL_WRITE: '1',
    });
    expect(bucket).toBeInstanceOf(DualWriteBucket);

    const store = new ArchiveStore({ bucket });
    const bytes = new TextEncoder().encode('dual-write-probe');
    const result = await store.put(bytes, { mimeType: 'text/plain', extension: 'txt' });

    expect(result.newlyWritten).toBe(true);
    expect(await primary.head(result.path)).not.toBeNull();
    expect(await replica.head(result.path)).not.toBeNull();

    const again = await store.put(bytes, { mimeType: 'text/plain', extension: 'txt' });
    expect(again.newlyWritten).toBe(false);
  });

  it('repairs a missing replica when a first replica write failed', async () => {
    const primary = createFakeR2();
    const replica = createFakeR2();
    let failOnce = true;
    const interruptedReplica = new Proxy(replica, {
      get(target, property) {
        if (property === 'put') return async (...args: Parameters<typeof target.put>) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('replica write interrupted');
          }
          return target.put(...args);
        };
        const value = target[property as keyof typeof target];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new ArchiveStore({ bucket: new DualWriteBucket(primary, interruptedReplica) });
    const bytes = new TextEncoder().encode('interrupted-replica-write');
    await expect(store.put(bytes, { mimeType: 'text/plain' }))
      .rejects.toThrow('replica write interrupted');

    const primaryKeys = (await primary.list({})).objects.map(({ key }) => key);
    expect(primaryKeys).toHaveLength(1);
    expect(await replica.head(primaryKeys[0])).toBeNull();

    const repeated = await store.put(bytes, { mimeType: 'text/plain' });
    expect(repeated.newlyWritten).toBe(false);
    expect(repeated.path).toBe(primaryKeys[0]);
    expect(new Uint8Array(await (await replica.get(repeated.path))!.arrayBuffer()))
      .toEqual(new Uint8Array(await (await primary.get(repeated.path))!.arrayBuffer()));
    expect((await replica.get(repeated.path))!.httpMetadata?.contentType).toBe('text/plain');
  });

  it('deletes from both buckets on purge-style delete', async () => {
    const primary = createFakeR2();
    const replica = createFakeR2();
    const bucket = new DualWriteBucket(primary, replica);
    await primary.put('investigations/x/manifest.jsonl', 'a');
    await replica.put('investigations/x/manifest.jsonl', 'a');
    await bucket.delete('investigations/x/manifest.jsonl');
    expect(await primary.head('investigations/x/manifest.jsonl')).toBeNull();
    expect(await replica.head('investigations/x/manifest.jsonl')).toBeNull();
  });

  it('purges an encrypted artifact prefix from both buckets', async () => {
    const primary = createFakeR2();
    const replica = createFakeR2();
    const bucket = new DualWriteBucket(primary, replica);
    const artifact = 'investigations/inv1/artifacts/sha256/ab/cd/dead';
    const legacy = 'sha256/ab/cd/dead';
    await bucket.put(artifact, 'cipher');
    await bucket.put('investigations/inv1/manifest.jsonl', 'm\n');
    await primary.put(legacy, 'plain');
    await replica.put(legacy, 'plain');

    const result = await purgeInvestigationArchive(bucket, 'inv1');
    expect(result.deletedKeys).toContain(artifact);
    expect(await primary.head(artifact)).toBeNull();
    expect(await replica.head(artifact)).toBeNull();
    expect(await replica.head('investigations/inv1/manifest.jsonl')).toBeNull();
    expect(await primary.head(legacy)).not.toBeNull();
    expect(await replica.head(legacy)).not.toBeNull();
  });
});
