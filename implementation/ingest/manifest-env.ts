import { ManifestStore } from '../archive/manifest';
import { openArchiveStore, type R2BucketLike } from '../archive/store';
import type { DatabaseClient, TransactionHandle } from '../db';
import { lockIngestWrite } from './jobs';
import { MANIFEST_LOCK_BOUND_MS, ManifestBusyError } from '../archive/manifest-coordinator-client';

export interface ArchiveManifestBinding {
  ARCHIVE: R2Bucket;
  manifestDatabase?: DatabaseClient;
  expectedAccessTokenHash?: string;
  runningIngestJobId?: string;
  MANIFEST_COORDINATOR?: DurableObjectNamespace;
  /**
   * Longest time, in ms, that a write holds the investigation row lock.
   * Default 10000. Only tests set it: the Worker does not, and
   * MANIFEST_LOCK_BOUND_MS changes seal and purge only.
   */
  lockBoundMs?: number;
  /**
   * Idempotency keys for manifest appends (#379). One source per Workflow step,
   * shared by every store that step opens, so the Nth append of a step always
   * gets the same key.
   */
  appendKeys?: AppendKeySource;
}

/** Deterministic keys: `<job>:<step>:<sha256 of the entry identity>`. */
export interface AppendKeySource {
  /**
   * A lookup ('lookup') may repeat. An append ('append') names an entry the
   * attempt writes: a second append for one key in one source throws, so a
   * collision of two entries on one identity stops the step and never drops a
   * line (#379, ernst REVIEW-CT1211K-482 K1).
   */
  keyFor(identity: string, use?: 'lookup' | 'append'): Promise<string>;
  /** `<job>:<step>:`. */
  prefix: string;
}

/**
 * Keys name the entry, not its position (#379, ernst REVIEW-CT1211J-482 F1): an
 * attempt of a step may make a different list of appends than the one before it
 * (a best-effort image fetch that failed once and then worked), so the Nth append
 * is not the same entry on every attempt. The identity is the tool, the source and
 * the image type; the key is job, step and a SHA-256 of that identity. Never of
 * the line, which has a fresh nonce when encrypted.
 */
export function appendKeySource(jobId: string, stepName: string): AppendKeySource {
  const appended = new Set<string>();
  return {
    prefix: `${jobId}:${stepName}:`,
    keyFor: async (identity, use = 'lookup') => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const key = `${jobId}:${stepName}:${hex}`;
      if (use === 'append') {
        if (appended.has(key)) {
          // Constant text: the identity holds an account name.
          throw new Error('manifest append: two entries share one identity in one attempt');
        }
        appended.add(key);
      }
      return key;
    },
  };
}

/**
 * Run `write` under the investigation row lock, and give the lock up after
 * `boundMs` (#376). A seal or a purge waits on this lock, so the bound is the
 * longest it waits for a writer. When the bound ends the transaction rolls
 * back. The write may still finish in the background. Manifest writes are safe
 * then, because the coordinator checks its own record (§3.1.1). Artifact
 * writes can leave an unreferenced encrypted object.
 */
export function guardInvestigationWrite(
  db: DatabaseClient,
  investigationId: string,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string,
  boundMs: number = MANIFEST_LOCK_BOUND_MS
) {
  return <T>(write: (generation: string, transaction: TransactionHandle) => Promise<T>): Promise<T> => db.withTransaction(async (transaction) => {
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
      return await Promise.race([write(generation, transaction), bound]);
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
    appendKey: env.appendKeys ? (identity, use) => env.appendKeys!.keyFor(identity, use) : undefined,
    appendKeyPrefix: env.appendKeys?.prefix,
    // Keep guarded appends sequential within each ingest invocation so waiting
    // database connections leave room for the lock holder's archive request.
    guardAppend: db
      ? guardInvestigationWrite(
        db, investigationId, env.expectedAccessTokenHash, env.runningIngestJobId, env.lockBoundMs
      )
      : undefined,
  });
}
