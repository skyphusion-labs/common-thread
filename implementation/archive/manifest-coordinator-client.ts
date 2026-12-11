/**
 * Client for the ManifestCoordinator Durable Object (issue #376).
 *
 * Append, seal and purge all go through this one call, so the DO sees every
 * manifest write for an investigation. Each call has a time bound. A caller
 * that holds the investigation row lock gives the lock up when the bound ends,
 * and the DO decides what happens to the work already in flight.
 */

/** Generation used for investigation rows created before migration 0019. */
export const LEGACY_GENERATION = 'legacy';

/** Default bound, in ms, on any wait that a SQL lock holder or a waiter depends on. */
export const MANIFEST_LOCK_BOUND_MS = 10_000;

export type ManifestOp = 'append' | 'seal' | 'purge' | 'applied';

export type ManifestClosedCode =
  | 'manifest_sealed'
  | 'manifest_purged'
  | 'manifest_generation_mismatch';

/** The coordinator refused: the manifest is closed for this generation. */
export class ManifestClosedError extends Error {
  constructor(readonly code: ManifestClosedCode) {
    super(`Manifest is closed: ${code}`);
    this.name = 'ManifestClosedError';
  }
}

/** The coordinator did not answer within the bound. The caller may retry. */
export class ManifestBusyError extends Error {
  constructor(detail: string) {
    super(`Manifest coordinator is busy: ${detail}`);
    this.name = 'ManifestBusyError';
  }
}

export interface ManifestRequest {
  op: ManifestOp;
  investigationId: string;
  generation: string;
  line?: string;
  /**
   * Idempotency key of an append (#379). The coordinator applies one append per
   * key and answers a repeat with success and no write. Deterministic, never
   * derived from the line: each encryption uses a fresh nonce, so equal entries
   * differ in bytes.
   */
  key?: string;
  /**
   * Artifact hash of a keyed append (#379). The coordinator keeps it with the key,
   * so a replay can ask which artifact the first attempt recorded for an entry and
   * reuse it. A hash is not secret: it is in the object key of the archive.
   */
  hash?: string;
}

/**
 * Ask which artifact hash the key was applied with (#379). Null when the key was
 * never applied, or the manifest is sealed, purged or of another generation.
 */
export async function lookupManifestKey(
  namespace: DurableObjectNamespace,
  request: { investigationId: string; generation: string; key: string },
  boundMs: number = MANIFEST_LOCK_BOUND_MS
): Promise<string | null> {
  const stub = namespace.get(namespace.idFromName(request.investigationId));
  let response: Response;
  try {
    response = await stub.fetch('https://manifest-coordinator/op', {
      method: 'POST',
      body: JSON.stringify({ ...request, op: 'applied', waitMs: boundMs }),
      signal: AbortSignal.timeout(boundMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new ManifestBusyError(`applied timed out after ${boundMs} ms`);
    }
    throw err;
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Manifest lookup via coordinator failed: ${response.status}`);
  return (await response.text()) || null;
}

/** Every artifact hash recorded under keys that start with `prefix` (#379). Empty when closed or none. */
export async function listManifestKeyHashes(
  namespace: DurableObjectNamespace,
  request: { investigationId: string; generation: string; prefix: string },
  boundMs: number = MANIFEST_LOCK_BOUND_MS
): Promise<string[]> {
  const stub = namespace.get(namespace.idFromName(request.investigationId));
  const response = await stub.fetch('https://manifest-coordinator/op', {
    method: 'POST',
    body: JSON.stringify({ ...request, op: 'applied', waitMs: boundMs }),
    signal: AbortSignal.timeout(boundMs),
  });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`Manifest key listing via coordinator failed: ${response.status}`);
  return JSON.parse(await response.text()) as string[];
}

export async function callManifestCoordinator(
  namespace: DurableObjectNamespace,
  request: ManifestRequest,
  boundMs: number = MANIFEST_LOCK_BOUND_MS
): Promise<void> {
  const stub = namespace.get(namespace.idFromName(request.investigationId));
  let response: Response;
  try {
    response = await stub.fetch('https://manifest-coordinator/op', {
      method: 'POST',
      body: JSON.stringify({ ...request, waitMs: boundMs }),
      signal: AbortSignal.timeout(request.op === 'append' ? boundMs : boundMs + 1_000),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new ManifestBusyError(`${request.op} timed out after ${boundMs} ms`);
    }
    throw err;
  }
  if (response.ok) return;
  const detail = await response.text().catch(() => '');
  if (response.status === 409) {
    throw new ManifestClosedError(
      detail === 'manifest_sealed' || detail === 'manifest_purged'
        ? detail
        : 'manifest_generation_mismatch'
    );
  }
  if (response.status === 503) throw new ManifestBusyError(`${request.op} waited ${boundMs} ms`);
  throw new Error(`Manifest ${request.op} via coordinator failed: ${response.status} ${detail}`.trim());
}
