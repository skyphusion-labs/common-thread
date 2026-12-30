/**
 * Optional dual-write wrapper for archive R2 (§5.4.4).
 *
 * When ARCHIVE_DUAL_WRITE is enabled and ARCHIVE_REPLICA is bound, every
 * mutating call is applied to the primary ARCHIVE bucket and then to the
 * replica. Reads always use the primary (authoritative for the Worker).
 *
 * Default deploys leave the flag unset / replica unbound and behave exactly
 * as before (single-bucket). Operator-managed rclone sync remains valid;
 * this path is for deployments that want synchronous second-bucket writes.
 */

import type { R2BucketLike } from './store';

export interface DualWriteEnv {
  ARCHIVE: R2BucketLike;
  /** Optional second R2 bucket for synchronous replication. */
  ARCHIVE_REPLICA?: R2BucketLike;
  /**
   * Set to "true" or "1" to enable dual-write. Requires ARCHIVE_REPLICA.
   * Any other value (or unset) keeps single-bucket behavior.
   */
  ARCHIVE_DUAL_WRITE?: string;
}

export function isArchiveDualWriteEnabled(env: DualWriteEnv): boolean {
  const flag = (env.ARCHIVE_DUAL_WRITE ?? '').trim().toLowerCase();
  return (flag === 'true' || flag === '1') && env.ARCHIVE_REPLICA != null;
}

/**
 * Return the bucket callers should use for archive I/O. When dual-write is
 * off, returns the primary binding unchanged (no wrapper allocation).
 */
export function resolveArchiveBucket(env: DualWriteEnv): R2BucketLike {
  if (!isArchiveDualWriteEnabled(env)) {
    return env.ARCHIVE;
  }
  return new DualWriteBucket(env.ARCHIVE, env.ARCHIVE_REPLICA!);
}

type PutOptions = {
  httpMetadata?: { contentType?: string };
  onlyIf?: { etagDoesNotMatch?: string };
};

/**
 * Structural R2 surface used by ArchiveStore / ManifestStore / purge.
 * delete and list live on R2BucketLike. Purge uses both.
 */
export type DualWriteBucketLike = R2BucketLike;

export class DualWriteBucket implements DualWriteBucketLike {
  constructor(
    private readonly primary: DualWriteBucketLike,
    private readonly replica: DualWriteBucketLike
  ) {}

  head(key: string): Promise<{ size: number } | null> {
    return this.primary.head(key);
  }

  get(
    key: string
  ): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string>; httpMetadata?: { contentType?: string } } | null> {
    return this.primary.get(key);
  }

  /** Copy the stored primary bytes after an interrupted replica write (§5.4.4). */
  async repairReplica(key: string): Promise<void> {
    if (await this.replica.head(key)) return;
    const object = await this.primary.get(key);
    if (!object) throw new Error(`Archive primary object missing during replica repair: ${key}`);
    const bytes = new Uint8Array(await object.arrayBuffer());
    const result = await this.replica.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: object.httpMetadata,
    });
    if (result === null && !(await this.replica.head(key))) {
      throw new Error(`Archive replica object missing after repair: ${key}`);
    }
  }

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: PutOptions
  ): Promise<unknown | null> {
    const primaryResult = await this.primary.put(key, value, options);

    // Mirror to replica. Content-addressed puts use onlyIf create-if-absent;
    // a null return on the replica means the object already exists there
    // (same bytes by construction) and is still a success.
    const replicaResult = await this.replica.put(key, value, options);
    if (replicaResult === null && options?.onlyIf?.etagDoesNotMatch === '*') {
      // Ensure replica has the object even if a prior primary-only write
      // left it behind: unconditional put when create-only raced.
      const missing = (await this.replica.head(key)) === null;
      if (missing) {
        await this.replica.put(key, value, {
          httpMetadata: options.httpMetadata,
        });
      }
    } else if (replicaResult === null && primaryResult !== null) {
      // Non-conditional put returned null unexpectedly; force-write.
      await this.replica.put(key, value, {
        httpMetadata: options?.httpMetadata,
      });
    }

    return primaryResult;
  }

  async delete(key: string): Promise<void> {
    const primaryDelete = this.primary.delete?.bind(this.primary);
    const replicaDelete = this.replica.delete?.bind(this.replica);
    if (primaryDelete) await primaryDelete(key);
    if (replicaDelete) await replicaDelete(key);
  }

  /**
   * List the primary. Purge enumerates here, then delete() removes each key
   * from both buckets. A primary that cannot list yields an empty page, and
   * the prefix is left in place.
   */
  async list(options: { prefix?: string; cursor?: string }): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
  }> {
    if (!this.primary.list) {
      return { objects: [], truncated: false };
    }
    return this.primary.list(options);
  }
}
