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
    if (!body || typeof body.investigationId !== 'string' || !['append', 'seal', 'purge'].includes(op)) {
      return new Response('Missing investigationId', { status: 400 });
    }
    if (op === 'append' && typeof body.line !== 'string') {
      return new Response('Missing line', { status: 400 });
    }
    if (body.generation !== undefined && typeof body.generation !== 'string') {
      return new Response('Invalid generation', { status: 400 });
    }
    const generation = body.generation || LEGACY_GENERATION;

    try {
      if (op === 'append') {
        return await this.enqueue(() => this.append(body.investigationId, generation, body.line as string));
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

  private async append(investigationId: string, generation: string, line: string): Promise<Response> {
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
    } else if (record.status === 'sealed') {
      return refusal('manifest_sealed');
    } else if (record.status === 'purged') {
      return refusal('manifest_purged');
    }
    await appendManifestLine(this.env.ARCHIVE, investigationManifestPath(investigationId), line);
    return new Response(null, { status: 204 });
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
    return new Response(null, { status: 204 });
  }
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
