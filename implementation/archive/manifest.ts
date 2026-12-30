/**
 * Manifest: append-only JSONL log of artifacts collected for investigations.
 *
 * The manifest is the index that makes the archive queryable. Per §3.1.2
 * and §5.4.3 of the methodology paper:
 *
 *   - Line-oriented JSON, one record per line (.jsonl format)
 *   - Append-only: existing entries are never mutated
 *   - Corrections take the form of new entries that supersede prior
 *     entries with a reference to the superseded entry's hash
 *
 * Atomicity: R2 does not provide native append. This implementation performs
 * append by reading the current manifest, concatenating the new entry, and
 * writing the result. Concurrent appends from multiple Worker instances would
 * otherwise produce last-write-wins races that lose entries. To close that race
 * (issue #70), pass a coordinator (the MANIFEST_COORDINATOR Durable Object
 * namespace): appends are then routed by investigationId to a single DO instance
 * that serializes the read-modify-write, so no entry is lost. Without a
 * coordinator (tests, local dev, migration tooling) append falls back to the
 * inline read-modify-write, which is NOT concurrency-safe. The manifest bytes are
 * identical either way, so list() and manifestHash() (the reproducibility
 * contract in the paper section 3.4) are unaffected; only the write path is gated.
 */

import { sha256 } from './hash';
import { investigationManifestPath } from './paths';
import { callManifestCoordinator, listManifestKeyHashes, lookupManifestKey, LEGACY_GENERATION, MANIFEST_LOCK_BOUND_MS } from './manifest-coordinator-client';
import { manifestLineAad } from './encryption';
import { encryptCell, decryptCell, isEncryptedCell } from '../crypto/investigation-key';
import type { R2BucketLike } from './store';
import type { ManifestEntry, ManifestFilter } from './types';

export class EncryptedManifestKeyError extends Error {
  constructor(scope: string) {
    super(`Manifest for ${scope} is encrypted and no investigation key was provided`);
    this.name = 'EncryptedManifestKeyError';
  }
}

export class InvalidManifestLineError extends Error {
  constructor() {
    super('Manifest line must be a single JSONL record');
    this.name = 'InvalidManifestLineError';
  }
}

export class CorruptManifestLineError extends Error {
  constructor(public readonly lineNumber: number, cause: unknown) {
    super(`Manifest line ${lineNumber} is corrupt`, { cause });
    this.name = 'CorruptManifestLineError';
  }
}

export interface ManifestStoreOptions {
  /** R2 bucket binding. */
  bucket: R2BucketLike;

  /**
   * Scope storage to one investigation. Preferred for all production use;
   * manifests are keyed per investigation in R2.
   */
  investigationId?: string;

  /**
   * Path to the manifest JSONL file in the bucket.
   * Use only for tests or migration tooling; production code should pass
   * investigationId instead.
   */
  manifestPath?: string;

  /**
   * Durable Object namespace (Env.MANIFEST_COORDINATOR) used to serialize
   * appends per investigation and close the last-write-wins race (issue #70).
   * Optional: when omitted, append falls back to a non-serialized inline
   * read-modify-write. Only used together with investigationId.
   */
  coordinator?: DurableObjectNamespace;

  /**
   * Hold the investigation write lock until a local append finishes (§3.1.1).
   * The guard passes the archive generation of the row it locked, and the
   * coordinator refuses an append from any other generation (§3.1.2).
   */
  guardAppend?: <T>(write: (generation: string) => Promise<T>) => Promise<T>;

  /** Longest time, in ms, that one coordinator call may take. Default 10000. */
  lockBoundMs?: number;

  /**
   * Gives each append a deterministic idempotency key (#379). A Workflow step
   * that runs again then appends nothing twice. Needs the coordinator: the
   * inline read-modify-write cannot dedupe, so a store with a key source and no
   * coordinator refuses to append.
   */
  appendKey?: (identity: string, use: 'lookup' | 'append') => string | Promise<string>;
  /** The `<job>:<step>:` prefix of every key of this step. Needed by appliedHashes. */
  appendKeyPrefix?: string;

  /**
   * When set, each new line is encrypted before it is stored. List decrypts
   * those lines. Legacy plaintext lines still parse. The stored bytes, which
   * manifestHash and the signature cover, are the ciphertext lines.
   */
  encKey?: CryptoKey | null;
}

/**
 * What an append is ABOUT: the tool, the source and the image type, not the
 * artifact bytes. Two attempts that collect the same thing from the network may
 * see different bytes; they are still one entry (#379).
 */
export function manifestEntryIdentity(tool: string | undefined, source: string, imageType?: string): string {
  return `${tool ?? ''}\n${source}\n${imageType ?? ''}`;
}

export class ManifestStore {
  private readonly manifestPath: string;
  private readonly investigationId?: string;

  constructor(private readonly options: ManifestStoreOptions) {
    if (options.manifestPath && options.investigationId) {
      throw new Error('ManifestStore: pass investigationId or manifestPath, not both');
    }
    this.investigationId = options.investigationId;
    this.manifestPath =
      options.manifestPath ??
      (options.investigationId
        ? investigationManifestPath(options.investigationId)
        : 'manifest.jsonl');
  }

  /**
   * Append an entry to the manifest. The manifest is append-only;
   * existing entries are never modified.
   *
   * @param entry - The manifest entry to append
   * @throws Error if the entry fails validation
   */
  async append(entry: ManifestEntry): Promise<void> {
    this.validateEntry(entry);
    if (this.investigationId && entry.investigationId !== this.investigationId) {
      throw new Error(
        `Manifest entry investigationId ${entry.investigationId} does not match store scope ${this.investigationId}`
      );
    }
    const payload = JSON.stringify(entry);
    let line = payload + '\n';
    if (this.options.encKey) {
      if (!this.investigationId) {
        throw new Error('ManifestStore: encKey requires investigationId');
      }
      const cell = await encryptCell(
        this.options.encKey,
        payload,
        manifestLineAad(this.investigationId)
      );
      line = cell + '\n';
    }

    const key = this.options.appendKey
      ? await this.options.appendKey(
          manifestEntryIdentity(entry.collectionMethod?.tool, entry.source, entry.platformMetadata?.imageType as string | undefined),
          'append'
        )
      : undefined;
    await this.writeLine(line, key, entry.hash);
  }

  /**
   * The artifact hash that an earlier attempt recorded for this entry identity
   * in this job, or null (#379). A replay reuses it instead of putting a second
   * object, so the log holds one line per entry and the job holds the hash of
   * that line. Null without a key source or a coordinator: nothing can answer.
   */
  /**
   * The hashes of every entry this step has put in the log, across all its
   * attempts (#379). A job records these, not the entries one attempt made, so
   * what the job names is what the log holds. Null when nothing is keyed.
   */
  async appliedHashes(): Promise<string[] | null> {
    const { appendKeyPrefix, coordinator, guardAppend } = this.options;
    if (appendKeyPrefix === undefined || !coordinator || !this.investigationId) return null;
    const ask = (generation?: string) => listManifestKeyHashes(
      coordinator,
      { investigationId: this.investigationId as string, generation: generation ?? LEGACY_GENERATION, prefix: appendKeyPrefix },
      this.options.lockBoundMs ?? MANIFEST_LOCK_BOUND_MS
    );
    return guardAppend ? guardAppend((generation) => ask(generation)) : ask();
  }

  async priorHash(identity: string): Promise<string | null> {
    const { appendKey, coordinator, guardAppend } = this.options;
    if (!appendKey || !coordinator || !this.investigationId) return null;
    const key = await appendKey(identity, 'lookup');
    const ask = (generation?: string) => lookupManifestKey(
      coordinator,
      { investigationId: this.investigationId as string, generation: generation ?? LEGACY_GENERATION, key },
      this.options.lockBoundMs ?? MANIFEST_LOCK_BOUND_MS
    );
    return guardAppend ? guardAppend((generation) => ask(generation)) : ask();
  }

  /**
   * Store one already-serialized JSONL line, including its trailing newline.
   * The line may be a plaintext entry or an enc:1: cell. This does not
   * encrypt again.
   */
  async writeLine(line: string, key?: string, hash?: string): Promise<void> {
    if (!line.endsWith('\n') || line.slice(0, -1).includes('\n')) {
      throw new InvalidManifestLineError();
    }
    if (key !== undefined && !(this.options.coordinator && this.investigationId)) {
      // Without the coordinator nothing can dedupe, so a retry would append twice.
      throw new Error('ManifestStore: an idempotent append needs the manifest coordinator');
    }

    if (this.options.guardAppend) {
      await this.options.guardAppend((generation) => this.persistLine(line, generation, key, hash));
      return;
    }
    await this.persistLine(line, undefined, key, hash);
  }

  private async persistLine(line: string, generation?: string, key?: string, hash?: string): Promise<void> {
    // Serialized path (issue #70): route the append through the per-investigation
    // Durable Object so concurrent writers cannot lose each other entries. Only
    // available when scoped by investigationId (the DO is keyed by it).
    if (this.options.coordinator && this.investigationId) {
      await callManifestCoordinator(
        this.options.coordinator,
        {
          op: 'append',
          investigationId: this.investigationId,
          generation: generation ?? LEGACY_GENERATION,
          line,
          ...(key === undefined ? {} : { key, ...(hash === undefined ? {} : { hash }) }),
        },
        this.options.lockBoundMs ?? MANIFEST_LOCK_BOUND_MS
      );
      return;
    }

    // Fallback: inline read-modify-write. NOT concurrency-safe (see class docs).
    await appendManifestLine(this.options.bucket, this.manifestPath, line);
  }

  /**
   * Read all manifest entries, optionally filtered.
   *
   * A malformed line makes the whole read fail. Partial entries cannot support
   * a complete extraction or evidence packet (§3.1.2, §3.4, §5.4.3).
   *
   * @param filter - Optional filter to apply
   * @returns Array of matching manifest entries (preserves insertion order)
   */
  async list(filter?: ManifestFilter): Promise<ManifestEntry[]> {
    const object = await this.options.bucket.get(this.manifestPath);
    if (!object) {
      return [];
    }

    return this.parseText(await object.text(), filter);
  }

  /**
   * Read the manifest object ONCE and derive the hash and the entries from
   * that one buffer. A caller that decides on both (a signature check and the
   * entries it reports) must use this, not list() plus a second hash read: a
   * writer who changes the object between two reads could pair a valid
   * reading with other entries. A missing manifest hashes as empty bytes
   * (same rule as manifestSha256) and has `present: false`. The optional
   * filter narrows the entries only; the hash is of the whole object.
   */
  async snapshot(filter?: ManifestFilter): Promise<{ present: boolean; sha256: string; entries: ManifestEntry[] }> {
    const object = await this.options.bucket.get(this.manifestPath);
    if (!object) {
      return { present: false, sha256: await sha256(new Uint8Array(0)), entries: [] };
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    return {
      present: true,
      sha256: await sha256(bytes),
      // The hash is always of the whole object; the filter only narrows entries.
      entries: await this.parseText(new TextDecoder().decode(bytes), filter),
    };
  }

  private async parseText(text: string, filter?: ManifestFilter): Promise<ManifestEntry[]> {
    const entries: ManifestEntry[] = [];
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      if (index === lines.length - 1 && line === '') break;
      try {
        if (line.trim().length === 0) throw new InvalidManifestLineError();
        const entry = await this.parseLine(line);
        if (filter && !this.matches(entry, filter)) continue;
        entries.push(entry);
      } catch (err) {
        if (err instanceof EncryptedManifestKeyError) throw err;
        throw new CorruptManifestLineError(index + 1, err);
      }
    }

    return entries;
  }

  /**
   * Compute the SHA-256 hash of the current manifest content.
   * Used as input to signing (see §3.1.3, deferred to v1.1).
   *
   * @returns Hash of the manifest bytes, or null if the manifest is empty
   */
  async manifestHash(): Promise<string | null> {
    const object = await this.options.bucket.get(this.manifestPath);
    if (!object) {
      return null;
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    return sha256(bytes);
  }

  /**
   * Find entries that supersede a given entry hash.
   * Used for tracing the correction chain when reconstructing the
   * authoritative state of a manifest record.
   *
   * @param entryHash - The hash of the entry potentially being superseded
   * @returns Entries whose `supersedes` field points to the given hash
   */
  async findSupersessions(entryHash: string): Promise<ManifestEntry[]> {
    const all = await this.list();
    return all.filter(e => e.supersedes === entryHash);
  }

  /**
   * Find the tombstone for a given artifact hash, if one exists.
   * A tombstone indicates that re-collection found the artifact missing
   * at source after some point.
   *
   * @param artifactHash - The hash of the original artifact
   * @returns The tombstone entry, or null if no tombstone exists
   */
  async findTombstone(artifactHash: string): Promise<ManifestEntry | null> {
    const all = await this.list();
    const tombstones = all.filter(
      e => e.status === 'absent' && e.tombstoneOf === artifactHash
    );
    if (tombstones.length === 0) return null;
    // Return the earliest tombstone. Later tombstones for the same artifact
    // are tolerated (re-collection events may be repeated) but the first
    // one establishes the deletion event.
    return tombstones.reduce((earliest, current) =>
      current.collectedAt < earliest.collectedAt ? current : earliest
    );
  }

  private validateEntry(entry: ManifestEntry): void {
    if (!entry.hash) {
      throw new Error('ManifestEntry.hash is required');
    }
    if (!/^[0-9a-f]{64}$/.test(entry.hash)) {
      throw new Error(`ManifestEntry.hash must be lowercase SHA-256 hex: ${entry.hash}`);
    }
    if (!entry.source) {
      throw new Error('ManifestEntry.source is required');
    }
    if (!entry.collectedAt) {
      throw new Error('ManifestEntry.collectedAt is required');
    }
    if (!entry.investigationId) {
      throw new Error('ManifestEntry.investigationId is required');
    }
    if (!entry.collectionMethod || !entry.collectionMethod.tool) {
      throw new Error('ManifestEntry.collectionMethod.tool is required');
    }
    if (!entry.collectionMethod.version) {
      throw new Error('ManifestEntry.collectionMethod.version is required');
    }
    if (entry.status !== 'present' && entry.status !== 'absent') {
      throw new Error(
        `ManifestEntry.status must be 'present' or 'absent', got: ${String(entry.status)}`
      );
    }
    if (entry.status === 'absent' && !entry.tombstoneOf) {
      throw new Error("Tombstone entries (status='absent') must specify tombstoneOf");
    }
    if (entry.tombstoneOf && !/^[0-9a-f]{64}$/.test(entry.tombstoneOf)) {
      throw new Error(`ManifestEntry.tombstoneOf must be lowercase SHA-256 hex: ${entry.tombstoneOf}`);
    }
    if (entry.supersedes && !/^[0-9a-f]{64}$/.test(entry.supersedes)) {
      throw new Error(`ManifestEntry.supersedes must be lowercase SHA-256 hex: ${entry.supersedes}`);
    }
  }

  private async parseLine(line: string): Promise<ManifestEntry> {
    if (isEncryptedCell(line)) {
      if (!this.options.encKey || !this.investigationId) {
        throw new EncryptedManifestKeyError(this.investigationId ?? this.manifestPath);
      }
      const payload = await decryptCell(
        this.options.encKey,
        line,
        manifestLineAad(this.investigationId)
      );
      return JSON.parse(payload) as ManifestEntry;
    }
    return JSON.parse(line) as ManifestEntry;
  }

  private matches(entry: ManifestEntry, filter: ManifestFilter): boolean {
    if (filter.investigationId && entry.investigationId !== filter.investigationId) return false;
    if (filter.account && entry.account !== filter.account) return false;
    if (filter.status && entry.status !== filter.status) return false;
    if (filter.collectedAfter && entry.collectedAt < filter.collectedAfter) return false;
    if (filter.collectedBefore && entry.collectedAt > filter.collectedBefore) return false;
    if (filter.hash && entry.hash !== filter.hash) return false;
    return true;
  }
}

/**
 * Read-modify-write a single already-serialized JSONL line onto the manifest at
 * manifestPath in bucket. Shared by ManifestStore.append (fallback path) and the
 * ManifestCoordinator Durable Object (serialized path) so both produce
 * byte-identical manifest content. NOT concurrency-safe on its own; the caller
 * provides serialization (the DO) when it is required (issue #70).
 *
 * @param bucket - R2 bucket binding
 * @param manifestPath - key of the manifest JSONL object
 * @param line - the entry serialized as a single line, including trailing newline
 */
export async function appendManifestLine(
  bucket: R2BucketLike,
  manifestPath: string,
  line: string
): Promise<void> {
  const existing = await bucket.get(manifestPath);
  const existingBytes = existing
    ? new Uint8Array(await existing.arrayBuffer())
    : new Uint8Array(0);

  const newLineBytes = new TextEncoder().encode(line);
  const combined = new Uint8Array(existingBytes.length + newLineBytes.length);
  combined.set(existingBytes, 0);
  combined.set(newLineBytes, existingBytes.length);

  await bucket.put(manifestPath, combined, {
    httpMetadata: { contentType: 'application/x-ndjson' },
  });
}
