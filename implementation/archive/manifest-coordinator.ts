/**
 * ManifestCoordinator: a Durable Object that owns every write to one
 * investigation's manifest: append, seal and purge (issues #70 and #376).
 *
 * The manifest is the chain-of-custody log (§3.1.2, §5.4.3). R2 has no native
 * append, so an append reads the object, concatenates and writes it back. This
 * DO is keyed by investigationId, so every operation for one investigation runs
 * in one instance, one at a time, in an in-memory promise chain.
 *
 * The DO also keeps a small durable record per investigation:
 * `{ generation, status, retired }`. The SQL row lock does not reach this DO.
 * A caller can lose its connection while its append is still in flight. The
 * record closes that gap, because the DO itself refuses a write after the
 * manifest is closed:
 *
 *   - `seal` waits for any in-flight append, then marks the record `sealed`.
 *     No append lands after `seal` answers (§3.1.1).
 *   - `purge` marks the record `purged` first, then deletes the manifest and
 *     signature objects. A late append cannot create the manifest again.
 *   - Each call carries the archive generation of the investigation row that the
 *     caller locked (migration 0019). A call from an earlier use of a public id
 *     is refused (§3.1.1, §3.1.2). `retired` keeps the last purged generations
 *     so that a late call from an older use is not mistaken for a new use.
 *
 * An append may carry an idempotency key (#379). A Workflow step can run again
 * after a partial failure, and each encryption uses a fresh nonce, so a repeated
 * entry has different bytes and a dedupe on bytes cannot work. The key is
 * deterministic (job id, step name, position in the step). The DO stores one
 * marker per applied key and answers a repeated key with 204 and no write. A key
 * whose write may or may not have landed (the PUT threw after R2 stored it, or
 * the DO restarted) is kept as `inflight` with the manifest size before the PUT;
 * the next call compares sizes and settles it, so a retry never writes twice.
 * Keys are cleared on seal and purge.
 *
 * The manifest bytes stay canonical in R2, so ManifestStore.list() and
 * ManifestStore.manifestHash() are unchanged and the §3.4 hash contract holds.
 *
 * Limit: the guarantee holds only for writers that go through this DO. A
 * deployment with no MANIFEST_COORDINATOR binding keeps the SQL row lock as its
 * only serialization (see ManifestStore).
 */

import { appendManifestLine } from './manifest';
import { resolveArchiveBucket } from './dual-write';
import { investigationManifestPath, investigationSignaturesPath } from './paths';
import { LEGACY_GENERATION, MANIFEST_LOCK_BOUND_MS, type ManifestOp } from './manifest-coordinator-client';


/** Retired generations kept per investigation id. */
const MAX_RETIRED_GENERATIONS = 32;

const RECORD_KEY = 'manifest-record';
const INFLIGHT_KEY = 'manifest-inflight';
const APPLIED_PREFIX = 'applied:';

/** Longest idempotency key the DO accepts. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 512;

interface InflightAppend {
  generation: string;
  key: string;
  /** Manifest size, in bytes, before the PUT started. */
  baseSize: number;
  /** Artifact hash the append carries, kept with the key once applied. */
  hash: string;
}

/** Minimal env subset the coordinator needs (structural subset of the Worker Env). */
interface ManifestCoordinatorEnv {
  ARCHIVE: R2Bucket;
  ARCHIVE_REPLICA?: R2Bucket;
  ARCHIVE_DUAL_WRITE?: string;
}

interface RequestBody {
  op?: ManifestOp;
  investigationId: string;
  generation?: string;
  line?: string;
  /** Idempotency key of an append (#379). */
  key?: string;
  /** Artifact hash of a keyed append. */
  hash?: string;
  /** For `applied`: list the hashes of every key that starts with this prefix. */
  prefix?: string;
  /** Longest time, in ms, that seal or purge waits for an in-flight operation. */
  waitMs?: number;
}

interface CoordinatorRecord {
  generation: string;
  status: 'open' | 'sealed' | 'purged';
  retired: string[];
}

const BUSY = Symbol('busy');

export class ManifestCoordinator {
  /** Tail of the operation chain. It never rejects. */
  private tail: Promise<unknown> = Promise.resolve();

  private readonly env: ManifestCoordinatorEnv;

  constructor(
    private readonly state: DurableObjectState,
    env: ManifestCoordinatorEnv
  ) {
    // Same dual-write resolve as the Worker fetch path (§5.4.4 / #154).
    this.env = {
      ...env,
      ARCHIVE: resolveArchiveBucket(env) as R2Bucket,
    };
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    let body: RequestBody;
    try {
      body = (await request.json()) as RequestBody;
    } catch {
      return new Response('Invalid JSON body', { status: 400 });
    }

    const op: ManifestOp = body?.op ?? 'append';
    if (!body || typeof body.investigationId !== 'string' || !['append', 'seal', 'purge', 'applied'].includes(op)) {
      return new Response('Missing investigationId', { status: 400 });
    }
    if (op === 'append' && typeof body.line !== 'string') {
      return new Response('Missing line', { status: 400 });
    }
    if (body.generation !== undefined && typeof body.generation !== 'string') {
      return new Response('Invalid generation', { status: 400 });
    }
    if (
      body.key !== undefined &&
      (typeof body.key !== 'string' || body.key.length === 0 || body.key.length > MAX_IDEMPOTENCY_KEY_LENGTH)
    ) {
      return new Response('Invalid key', { status: 400 });
    }
    if (body.hash !== undefined && (typeof body.hash !== 'string' || body.hash.length > 128)) {
      return new Response('Invalid hash', { status: 400 });
    }
    if (body.prefix !== undefined && (typeof body.prefix !== 'string' || body.prefix.length > MAX_IDEMPOTENCY_KEY_LENGTH)) {
      return new Response('Invalid prefix', { status: 400 });
    }
    const generation = body.generation || LEGACY_GENERATION;

    try {
      if (op === 'append') {
        return await this.enqueue(() => this.append(body.investigationId, generation, body.line as string, body.key, body.hash));
      }
      if (op === 'applied') {
        if (body.key === undefined && body.prefix === undefined) return new Response('Missing key', { status: 400 });
        return await this.enqueue(() => this.lookup(body.investigationId, generation, body.key, body.prefix));
      }
      const waitMs = boundedWait(body.waitMs);
      const result = await this.enqueueBounded(waitMs, () =>
        op === 'seal'
          ? this.seal(generation)
          : this.purge(body.investigationId, generation)
      );
      if (result === BUSY) {
        return new Response('manifest_busy', { status: 503 });
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Manifest ${op} failed: ${message}`, { status: 500 });
    }
  }

  /** Run `fn` after every earlier operation. A failure never wedges the chain. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Like enqueue, but give up when `fn` has not started within `waitMs`. A call
   * that gave up never runs `fn` later, so a caller that was told "busy" does not
   * get a seal or purge it did not wait for.
   */
  private async enqueueBounded<T>(waitMs: number, fn: () => Promise<T>): Promise<T | typeof BUSY> {
    let phase: 'waiting' | 'started' | 'abandoned' = 'waiting';
    const run = this.enqueue(async () => {
      if (phase === 'abandoned') return BUSY;
      phase = 'started';
      return fn();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof BUSY>((resolve) => {
      timer = setTimeout(() => {
        if (phase === 'waiting') {
          phase = 'abandoned';
          resolve(BUSY);
        }
      }, waitMs);
    });
    try {
      return await Promise.race([run, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async load(): Promise<CoordinatorRecord | null> {
    return (await this.state.storage.get<CoordinatorRecord>(RECORD_KEY)) ?? null;
  }

  private async save(record: CoordinatorRecord): Promise<void> {
    await this.state.storage.put(RECORD_KEY, record);
  }

  private async append(
    investigationId: string,
    generation: string,
    line: string,
    key?: string,
    hash?: string
  ): Promise<Response> {
    let record = await this.load();
    if (record?.retired.includes(generation)) return refusal('manifest_purged');
    if (!record) {
      record = { generation, status: 'open', retired: [] };
      await this.save(record);
    } else if (record.generation !== generation) {
      // A new use of a purged id may open its own manifest. Any other
      // difference means the caller belongs to a different use. Refuse it.
      if (record.status !== 'purged') return refusal('manifest_generation_mismatch');
      record = rotate(record, generation, 'open');
      await this.save(record);
      await this.clearAppendKeys();
    } else if (record.status === 'sealed') {
      return refusal('manifest_sealed');
    } else if (record.status === 'purged') {
      return refusal('manifest_purged');
    }

    const path = investigationManifestPath(investigationId);
    // Settle an earlier append that may or may not have landed, before anything else.
    await this.settleInflight(path);
    if (key !== undefined && (await this.state.storage.get(appliedKey(generation, key))) !== undefined) {
      return new Response(null, { status: 204 });
    }
    if (key === undefined) {
      await appendManifestLine(this.env.ARCHIVE, path, line);
      return new Response(null, { status: 204 });
    }
    const baseSize = await manifestSize(this.env.ARCHIVE, path);
    await this.state.storage.put(INFLIGHT_KEY, { generation, key, baseSize, hash: hash ?? '' } satisfies InflightAppend);
    await appendManifestLine(this.env.ARCHIVE, path, line);
    await this.state.storage.put(appliedKey(generation, key), hash ?? '');
    await this.state.storage.delete(INFLIGHT_KEY);
    return new Response(null, { status: 204 });
  }

  /**
   * The artifact hash a key was applied with, or 404. Settles an append that
   * may have landed first, so a put that stored its bytes and then failed is
   * seen here. A manifest that is closed, or of another generation, answers
   * 404: the caller then writes, and the append refuses it.
   */
  private async lookup(investigationId: string, generation: string, key?: string, prefix?: string): Promise<Response> {
    const record = await this.load();
    if (!record || record.generation !== generation || record.status !== 'open') {
      return new Response('none', { status: 404 });
    }
    await this.settleInflight(investigationManifestPath(investigationId));
    if (key === undefined) {
      // Every hash a step recorded, so a job can name the entries of the log, not the ones one attempt made.
      const listed = (await this.state.storage.list?.({ prefix: appliedKey(generation, prefix ?? '') })) ?? new Map();
      const hashes = [...listed.values()].filter((v): v is string => typeof v === 'string' && v !== '');
      return new Response(JSON.stringify(hashes), { status: 200 });
    }
    const value = await this.state.storage.get<string | boolean>(appliedKey(generation, key));
    if (value === undefined) return new Response('none', { status: 404 });
    return new Response(typeof value === 'string' ? value : '', { status: 200 });
  }

  /**
   * An append that threw after its PUT may have landed. The manifest only grows,
   * so a size above the recorded base means it did: mark its key applied. A size
   * equal to the base means it did not: drop the record and let the retry write.
   */
  private async settleInflight(path: string): Promise<void> {
    const inflight = await this.state.storage.get<InflightAppend>(INFLIGHT_KEY);
    if (!inflight) return;
    if ((await manifestSize(this.env.ARCHIVE, path)) > inflight.baseSize) {
      await this.state.storage.put(appliedKey(inflight.generation, inflight.key), inflight.hash);
    }
    await this.state.storage.delete(INFLIGHT_KEY);
  }

  /** Forget every idempotency key. Used when the manifest closes or is replaced. */
  private async clearAppendKeys(): Promise<void> {
    const { storage } = this.state;
    await storage.delete(INFLIGHT_KEY);
    if (!storage.list) return;
    for (;;) {
      const keys = [...(await storage.list({ prefix: APPLIED_PREFIX, limit: 128 })).keys()];
      if (keys.length === 0) return;
      await storage.delete(keys);
    }
  }

  /** Close the manifest. Repeating it is safe. */
  private async seal(generation: string): Promise<Response> {
    const record = await this.load();
    if (record?.retired.includes(generation)) return refusal('manifest_purged');
    if (record && record.generation === generation && record.status === 'purged') {
      return refusal('manifest_purged');
    }
    // The caller holds the investigation row lock for this generation, so its
    // generation is the current one. A leftover record of another use is retired.
    const next = !record
      ? { generation, status: 'sealed' as const, retired: [] }
      : record.generation === generation
        ? { ...record, status: 'sealed' as const }
        : rotate(record, generation, 'sealed');
    await this.save(next);
    // No append lands after a seal, so no key can be asked for again.
    await this.clearAppendKeys();
    return new Response(null, { status: 204 });
  }

  /** Close the manifest for good, then delete its objects. Repeating it is safe. */
  private async purge(investigationId: string, generation: string): Promise<Response> {
    const record = await this.load();
    // Same rule as append: a generation that was retired, or that is not the one
    // this coordinator holds, belongs to another use of the id. Touch nothing.
    if (record?.retired.includes(generation)) return refusal('manifest_purged');
    if (record && record.generation !== generation && record.status !== 'purged') {
      return refusal('manifest_generation_mismatch');
    }
    const next = !record
      ? { generation, status: 'purged' as const, retired: [] }
      : record.generation === generation
        ? { ...record, status: 'purged' as const }
        : rotate(record, generation, 'purged');
    // Record first: if a delete fails, no append can recreate the manifest
    // while the caller retries.
    await this.save(next);
    const bucket = this.env.ARCHIVE;
    if (!bucket.delete) throw new Error('bucket has no delete');
    await bucket.delete(investigationManifestPath(investigationId));
    await bucket.delete(investigationSignaturesPath(investigationId));
    await this.clearAppendKeys();
    return new Response(null, { status: 204 });
  }
}

function appliedKey(generation: string, key: string): string {
  return `${APPLIED_PREFIX}${generation}:${key}`;
}

async function manifestSize(bucket: R2Bucket, path: string): Promise<number> {
  return (await bucket.head(path))?.size ?? 0;
}

function rotate(
  record: CoordinatorRecord,
  generation: string,
  status: CoordinatorRecord['status']
): CoordinatorRecord {
  const retired = [...record.retired.filter((g) => g !== generation), record.generation]
    .slice(-MAX_RETIRED_GENERATIONS);
  return { generation, status, retired };
}

function refusal(code: 'manifest_sealed' | 'manifest_purged' | 'manifest_generation_mismatch'): Response {
  return new Response(code, { status: 409 });
}

function boundedWait(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return MANIFEST_LOCK_BOUND_MS;
  return Math.min(value, 60_000);
}
