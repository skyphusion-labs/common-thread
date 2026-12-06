import { ManifestStore } from '../archive/manifest';
import type { DatabaseClient } from '../db';
import { lockActiveInvestigation } from '../investigations/write-guard';

export interface ArchiveManifestBinding {
  ARCHIVE: R2Bucket;
  manifestDatabase?: DatabaseClient;
  MANIFEST_COORDINATOR?: DurableObjectNamespace;
  MANIFEST_REMOTE_APPEND?: {
    appendUrl: string;
    secret: string;
  };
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
      ? (write) => db.withTransaction(async (transaction) => {
        await lockActiveInvestigation(transaction, investigationId);
        await write();
      })
      : undefined,
  });
}

export function buildManifestRemoteAppend(
  baseUrl: string | undefined,
  secret: string | undefined,
  investigationId: string
): ArchiveManifestBinding['MANIFEST_REMOTE_APPEND'] {
  if (!baseUrl || !secret) return undefined;
  const base = baseUrl.replace(/\/$/, '');
  return {
    appendUrl: `${base}/${encodeURIComponent(investigationId)}/append`,
    secret,
  };
}
