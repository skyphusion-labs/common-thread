import { ManifestStore } from '../archive/manifest';
import { openArchiveStore, type R2BucketLike } from '../archive/store';
import type { DatabaseClient } from '../db';
import { lockActiveInvestigation } from '../investigations/write-guard';
import { lockRunningIngestJob } from './jobs';

export interface ArchiveManifestBinding {
  ARCHIVE: R2Bucket;
  manifestDatabase?: DatabaseClient;
  expectedAccessTokenHash?: string;
  runningIngestJobId?: string;
  MANIFEST_COORDINATOR?: DurableObjectNamespace;
  MANIFEST_REMOTE_APPEND?: {
    appendUrl: string;
    secret: string;
    jobId: string;
  };
}

function guardInvestigationWrite(
  db: DatabaseClient,
  investigationId: string,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string
) {
  return <T>(write: () => Promise<T>): Promise<T> => db.withTransaction(async (transaction) => {
    await lockActiveInvestigation(transaction, investigationId, expectedAccessTokenHash);
    if (runningIngestJobId !== undefined) {
      await lockRunningIngestJob(transaction, investigationId, runningIngestJobId);
    }
    return write();
  });
}

/** Prevent new encrypted artifacts after the investigation is sealed or purged (§3.1.1, §3.5). */
export function ingestArchiveStoreFor(
  bucket: R2BucketLike,
  investigationId: string,
  encKey: CryptoKey | null | undefined,
  db: DatabaseClient | undefined,
  expectedAccessTokenHash?: string,
  runningIngestJobId?: string
) {
  return openArchiveStore(
    bucket, investigationId, encKey,
    db && encKey ? guardInvestigationWrite(db, investigationId, expectedAccessTokenHash) : undefined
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
    remoteAppend: env.MANIFEST_REMOTE_APPEND,
    // The remote callback takes the guard. Holding it before the callback would
    // block the receiver on a lock owned by its caller.
    // Keep guarded appends sequential within each ingest invocation so waiting
    // database connections leave room for the lock holder's archive request.
    guardAppend: db && !env.MANIFEST_REMOTE_APPEND
      ? guardInvestigationWrite(db, investigationId, env.expectedAccessTokenHash, env.runningIngestJobId)
      : undefined,
  });
}

export function buildManifestRemoteAppend(
  baseUrl: string | undefined,
  secret: string | undefined,
  investigationId: string,
  jobId: string
): ArchiveManifestBinding['MANIFEST_REMOTE_APPEND'] {
  if (!baseUrl || !secret) return undefined;
  const base = baseUrl.replace(/\/$/, '');
  return {
    appendUrl: `${base}/${encodeURIComponent(investigationId)}/append`,
    secret,
    jobId,
  };
}
