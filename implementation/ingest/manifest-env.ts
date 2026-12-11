import { ManifestStore } from '../archive/manifest';
import { openArchiveStore, type R2BucketLike } from '../archive/store';
import type { DatabaseClient } from '../db';
import { lockIngestWrite } from './jobs';
import { MANIFEST_LOCK_BOUND_MS, ManifestBusyError } from '../archive/manifest-coordinator-client';

export interface ArchiveManifestBinding {
  ARCHIVE: R2Bucket;
  manifestDatabase?: DatabaseClient;
  expectedAccessTokenHash?: string;
  runningIngestJobId?: string;
  MANIFEST_COORDINATOR?: DurableObjectNamespace;
  /** Longest time, in ms, that a write holds the investigation row lock. Default 10000. */
  lockBoundMs?: number;
  /**
   * Idempotency keys for manifest appends (#379). One source per Workflow step,
   * shared by every store that step opens, so the Nth append of a step always
   * gets the same key.
   */
  appendKeys?: AppendKeySource;
}

/** Deterministic keys: `<job>:<step>:<n>`. The order of appends in a step is fixed. */
export interface AppendKeySource {
  next(): string;
}

export function appendKeySource(jobId: string, stepName: string): AppendKeySource {
  let n = 0;
  return { next: () => `${jobId}:${stepName}:${n++}` };
}

/**
 * Run `write` under the investigation row lock, and give the lock up after
 * `boundMs` (#376). A seal or a purge waits on this lock, so the bound is the
 * longest it waits for a writer. When the bound ends the transaction rolls
 * back. The write may still finish in the background. Manifest writes are safe
 * then, because the coordinator checks its own record (§3.1.1). Artifact
 * writes can leave an unreferenced encrypted object.
 */
function guardInvestigationWrite(
  db: DatabaseClient,
  investigationId: string,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string,
  boundMs: number = MANIFEST_LOCK_BOUND_MS
) {
  return <T>(write: (generation: string) => Promise<T>): Promise<T> => db.withTransaction(async (transaction) => {
    const { generation } = await lockIngestWrite(
      transaction, investigationId, expectedAccessTokenHash, runningIngestJobId
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new ManifestBusyError(`write held the investigation lock for ${boundMs} ms`)),
        boundMs
      );
    });
    try {
      return await Promise.race([write(generation), bound]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });
}

/** Prevent new encrypted artifacts after the investigation is sealed or purged (§3.1.1, §3.5). */
export function ingestArchiveStoreFor(
  bucket: R2BucketLike,
  investigationId: string,
  encKey: CryptoKey | null | undefined,
  db: DatabaseClient | undefined,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string,
  lockBoundMs?: number
) {
  const guard = db && encKey
    ? guardInvestigationWrite(db, investigationId, expectedAccessTokenHash, runningIngestJobId, lockBoundMs)
    : undefined;
  return openArchiveStore(
    bucket, investigationId, encKey,
    guard ? (write) => guard(() => write()) : undefined
  );
}

export function manifestStoreFor(
  env: ArchiveManifestBinding,
  investigationId: string,
  encKey?: CryptoKey | null
): ManifestStore {
  const db = env.manifestDatabase;
  return new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId,
    encKey: encKey ?? null,
    coordinator: env.MANIFEST_COORDINATOR,
    lockBoundMs: env.lockBoundMs,
    appendKey: env.appendKeys ? () => env.appendKeys!.next() : undefined,
    // Keep guarded appends sequential within each ingest invocation so waiting
    // database connections leave room for the lock holder's archive request.
    guardAppend: db
      ? guardInvestigationWrite(
        db, investigationId, env.expectedAccessTokenHash, env.runningIngestJobId, env.lockBoundMs
      )
      : undefined,
  });
}
