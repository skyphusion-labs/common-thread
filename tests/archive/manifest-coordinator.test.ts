/**
 * ManifestCoordinator serialization (issue #70).
 *
 * Tests the Durable Object append serializer directly (as a plain class), not
 * through the bound DO: the class imports only the archive layer (no mysql2), so
 * it loads in the workers pool, whereas instantiating the *bound* DO would pull
 * in the Worker entrypoint and its mysql2 dependency (which cannot load in this
 * pool -- see vitest.config.mts). The serialization mechanism (an in-instance
 * promise chain) is exercised with buckets that would lose entries without it.
 */
import { describe, expect, it, vi } from "vitest";
import { ManifestStore } from "../../implementation/archive/manifest";
import { ManifestCoordinator } from "../../implementation/archive/manifest-coordinator";
import { investigationManifestPath } from "../../implementation/archive/paths";
import type { ManifestEntry } from "../../implementation/archive/types";
import type { R2BucketLike } from "../../implementation/archive/store";
import { createCoordinator, fakeStorage } from "../helpers/fake-coordinator";

function makeEntry(investigationId: string, i: number): ManifestEntry {
  return {
    hash: i.toString(16).padStart(64, "0"),
    source: "test",
    collectedAt: new Date(1700000000000 + i * 1000).toISOString(),
    investigationId,
    collectionMethod: { tool: "test", version: "1" },
    status: "present",
  } as ManifestEntry;
}

/** In-memory R2 stand-in that yields the event loop between read and write,
 *  so an un-serialized read-modify-write would interleave and lose entries. */
class DelayBucket implements R2BucketLike {
  data = new Map<string, Uint8Array>();
  async head() {
    return null;
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async get(key: string) {
    const snapshot = this.data.get(key) ?? new Uint8Array(0);
    await new Promise((resolve) => setTimeout(resolve, 1));
    return {
      arrayBuffer: async () =>
        snapshot.buffer.slice(
          snapshot.byteOffset,
          snapshot.byteOffset + snapshot.byteLength
        ) as ArrayBuffer,
      text: async () => new TextDecoder().decode(snapshot),
    };
  }
  async put(key: string, value: Uint8Array | ArrayBuffer | string) {
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : value;
    this.data.set(key, bytes);
    return {};
  }
  countLines(investigationId: string): number {
    const bytes = this.data.get(investigationManifestPath(investigationId));
    if (!bytes) return 0;
    return new TextDecoder()
      .decode(bytes)
      .split("\n")
      .filter((l) => l.trim().length > 0).length;
  }
}

/** A racy bucket that holds every concurrent get() at a gate until N reads have
 *  started, forcing them all to observe the same base. Makes the un-serialized
 *  read-modify-write race deterministic (only the last put survives). */
class GatedRacyBucket implements R2BucketLike {
  data = new Map<string, Uint8Array>();
  private started = 0;
  private release!: () => void;
  private gate: Promise<void>;
  constructor(private readonly n: number) {
    this.gate = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  async head() {
    return null;
  }
  async get(key: string) {
    const snapshot = this.data.get(key) ?? new Uint8Array(0);
    this.started += 1;
    if (this.started >= this.n) this.release();
    await this.gate;
    return {
      arrayBuffer: async () =>
        snapshot.buffer.slice(
          snapshot.byteOffset,
          snapshot.byteOffset + snapshot.byteLength
        ) as ArrayBuffer,
      text: async () => new TextDecoder().decode(snapshot),
    };
  }
  async put(key: string, value: Uint8Array | ArrayBuffer | string) {
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : value;
    this.data.set(key, bytes);
    return {};
  }
}

/** Minimal DurableObjectNamespace that routes every stub to one coordinator
 *  instance, mirroring idFromName(investigationId) determinism. */
function fakeNamespace(coordinator: ManifestCoordinator): DurableObjectNamespace {
  const stub = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      coordinator.fetch(new Request(input as string, init)),
  };
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get: () => stub,
  } as unknown as DurableObjectNamespace;
}

function coordinatorFor(bucket: R2BucketLike): ManifestCoordinator {
  return createCoordinator(bucket);
}

async function postAppend(
  coordinator: ManifestCoordinator,
  investigationId: string,
  entry: ManifestEntry
): Promise<Response> {
  const line = JSON.stringify(entry) + "\n";
  return coordinator.fetch(
    new Request("https://manifest-coordinator/append", {
      method: "POST",
      body: JSON.stringify({ investigationId, line }),
    })
  );
}

describe("ManifestCoordinator serialization (issue #70)", () => {
  it("serializes concurrent appends so no entry is lost", async () => {
    const investigationId = "concurrent";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);

    const N = 25;
    const responses = await Promise.all(
      Array.from({ length: N }, (_unused, i) =>
        postAppend(coordinator, investigationId, makeEntry(investigationId, i))
      )
    );

    expect(responses.every((r) => r.status === 204)).toBe(true);
    expect(bucket.countLines(investigationId)).toBe(N);
  });

  it("returns 500 on a failing append without wedging the queue", async () => {
    const investigationId = "recovers";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);

    // First append succeeds.
    expect((await postAppend(coordinator, investigationId, makeEntry(investigationId, 1))).status).toBe(204);

    // Force the next append to fail inside the DO.
    const originalPut = bucket.put.bind(bucket);
    let failNext = true;
    bucket.put = async (k: string, v: Uint8Array | ArrayBuffer | string) => {
      if (failNext) {
        failNext = false;
        throw new Error("simulated R2 put failure");
      }
      return originalPut(k, v);
    };

    const failed = await postAppend(coordinator, investigationId, makeEntry(investigationId, 2));
    expect(failed.status).toBe(500);

    // The queue is not wedged: a subsequent append still completes.
    expect((await postAppend(coordinator, investigationId, makeEntry(investigationId, 3))).status).toBe(204);
    expect(bucket.countLines(investigationId)).toBe(2);
  });

  it("rejects non-POST with 405 and a malformed body with 400", async () => {
    const coordinator = coordinatorFor(new DelayBucket());
    expect(
      (await coordinator.fetch(new Request("https://manifest-coordinator/append", { method: "GET" }))).status
    ).toBe(405);
    expect(
      (
        await coordinator.fetch(
          new Request("https://manifest-coordinator/append", { method: "POST", body: "not json" })
        )
      ).status
    ).toBe(400);
  });

  it("ManifestStore.append delegates to the coordinator and preserves all entries", async () => {
    const investigationId = "delegated";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    const store = new ManifestStore({
      bucket,
      investigationId,
      coordinator: fakeNamespace(coordinator),
    });

    const N = 20;
    await Promise.all(
      Array.from({ length: N }, (_unused, i) => store.append(makeEntry(investigationId, i)))
    );

    const entries = await store.list();
    expect(entries.length).toBe(N);
    expect(new Set(entries.map((e) => e.hash)).size).toBe(N);
  });

  it("demonstrates the hazard: the un-coordinated inline path loses entries under a forced interleave", async () => {
    const investigationId = "racy";
    const N = 10;
    const bucket = new GatedRacyBucket(N);
    // No coordinator: exercises the inline read-modify-write fallback.
    const store = new ManifestStore({ bucket, investigationId });

    await Promise.all(
      Array.from({ length: N }, (_unused, i) => store.append(makeEntry(investigationId, i)))
    );

    const entries = await store.list();
    expect(entries.length).toBeLessThan(N);
  });
});

/** Coordinator-level proofs for #376: seal and purge go through the same chain as append. */
describe("ManifestCoordinator seal, purge and generations (#376)", () => {
  const call = (
    coordinator: ManifestCoordinator,
    body: Record<string, unknown>
  ): Promise<Response> =>
    coordinator.fetch(
      new Request("https://manifest-coordinator/op", { method: "POST", body: JSON.stringify(body) })
    );
  const line = (investigationId: string, i: number) =>
    JSON.stringify(makeEntry(investigationId, i)) + "\n";

  // #543: the record is `purged` under g2 here, so only the retired check can refuse g1.
  it("a late purge of a retired generation, after a later purge, deletes nothing", async () => {
    const id = "retired-late-purge";
    const bucket = new DelayBucket();
    const stored = new Map<string, unknown>();
    const coordinator = new ManifestCoordinator(fakeStorage(stored), { ARCHIVE: bucket as unknown as R2Bucket });
    for (const [generation, n] of [["g1", 1], ["g2", 2]] as const) {
      expect((await call(coordinator, { op: "append", investigationId: id, generation, line: line(id, n) })).status).toBe(204);
      expect((await call(coordinator, { op: "purge", investigationId: id, generation })).status).toBe(204);
    }
    const deletes = vi.spyOn(bucket, "delete");

    const late = await call(coordinator, { op: "purge", investigationId: id, generation: "g1" });
    expect(late.status).toBe(409);
    expect(await late.text()).toBe("manifest_purged");
    expect(deletes).not.toHaveBeenCalled();
    expect([...stored.values()]).toContainEqual(expect.objectContaining({ generation: "g2" }));
  });

  it("refuses an append after seal and leaves the bytes unchanged", async () => {
    const id = "seal-closes";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) })).status).toBe(204);
    const before = bucket.data.get(investigationManifestPath(id));

    expect((await call(coordinator, { op: "seal", investigationId: id, generation: "g1" })).status).toBe(204);
    const late = await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) });
    expect(late.status).toBe(409);
    expect(await late.text()).toBe("manifest_sealed");
    expect(bucket.data.get(investigationManifestPath(id))).toEqual(before);
    // Repeating seal is safe.
    expect((await call(coordinator, { op: "seal", investigationId: id, generation: "g1" })).status).toBe(204);
  });

  it("seal waits for an append already in flight, so its bytes are in the sealed manifest", async () => {
    const id = "seal-waits";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    const append = call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    const seal = call(coordinator, { op: "seal", investigationId: id, generation: "g1" });
    expect((await append).status).toBe(204);
    expect((await seal).status).toBe(204);
    expect(bucket.countLines(id)).toBe(1);
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) })).status).toBe(409);
    expect(bucket.countLines(id)).toBe(1);
  });

  it("a late append cannot recreate the manifest after purge", async () => {
    const id = "purge-closes";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    expect((await call(coordinator, { op: "purge", investigationId: id, generation: "g1" })).status).toBe(204);
    expect(bucket.data.has(investigationManifestPath(id))).toBe(false);

    const late = await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) });
    expect(late.status).toBe(409);
    expect(await late.text()).toBe("manifest_purged");
    expect(bucket.data.has(investigationManifestPath(id))).toBe(false);
  });

  it("an append from an earlier use of an id never reaches a later use", async () => {
    const id = "reused-id";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    await call(coordinator, { op: "purge", investigationId: id, generation: "g1" });

    // New use of the id: a new generation opens its own manifest.
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g2", line: line(id, 10) })).status).toBe(204);
    // Late append from the first use, after the new use has written.
    const late = await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) });
    expect(late.status).toBe(409);
    expect(bucket.countLines(id)).toBe(1);

    // Purge g2, then a late g1 append must not look like a new use either.
    await call(coordinator, { op: "purge", investigationId: id, generation: "g2" });
    const later = await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 3) });
    expect(later.status).toBe(409);
    expect(bucket.data.has(investigationManifestPath(id))).toBe(false);
  });

  it("purge from a retired or foreign generation is refused and changes nothing (B1)", async () => {
    const id = "purge-late";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    await call(coordinator, { op: "purge", investigationId: id, generation: "g1" });
    await call(coordinator, { op: "append", investigationId: id, generation: "g2", line: line(id, 10) });

    // g1 is retired: a late purge must not delete the new use or close it.
    const late = await call(coordinator, { op: "purge", investigationId: id, generation: "g1" });
    expect(late.status).toBe(409);
    expect(bucket.countLines(id)).toBe(1);
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g2", line: line(id, 11) })).status).toBe(204);
    expect(bucket.countLines(id)).toBe(2);

    // A generation the coordinator never saw, against an open record: mismatch.
    const foreign = await call(coordinator, { op: "purge", investigationId: id, generation: "g9" });
    expect(foreign.status).toBe(409);
    expect(bucket.countLines(id)).toBe(2);
  });

  it("a late append from an earlier use leaves a new use with zero lines", async () => {
    const id = "reused-id-empty";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    await call(coordinator, { op: "purge", investigationId: id, generation: "g1" });
    // The new use has not written yet. The late g1 append is still refused.
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) })).status).toBe(409);
    expect(bucket.countLines(id)).toBe(0);
  });

  it("purge is repeatable after a failed delete and still blocks appends meanwhile", async () => {
    const id = "purge-retry";
    const bucket = new DelayBucket();
    const coordinator = coordinatorFor(bucket);
    await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    const realDelete = bucket.delete.bind(bucket);
    bucket.delete = async () => {
      throw new Error("simulated R2 delete failure");
    };
    expect((await call(coordinator, { op: "purge", investigationId: id, generation: "g1" })).status).toBe(500);
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) })).status).toBe(409);

    bucket.delete = realDelete;
    expect((await call(coordinator, { op: "purge", investigationId: id, generation: "g1" })).status).toBe(204);
    expect(bucket.data.has(investigationManifestPath(id))).toBe(false);
  });

  it("answers busy, and never seals later, when seal cannot start within its bound", async () => {
    const id = "seal-busy";
    const bucket = new DelayBucket();
    const gate = Promise.withResolvers<void>();
    const originalPut = bucket.put.bind(bucket);
    bucket.put = async (k: string, v: Uint8Array | ArrayBuffer | string) => {
      await gate.promise;
      return originalPut(k, v);
    };
    const coordinator = coordinatorFor(bucket);
    const append = call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 1) });
    const started = Date.now();
    const seal = await call(coordinator, { op: "seal", investigationId: id, generation: "g1", waitMs: 100 });
    expect(seal.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(2000);

    gate.resolve();
    expect((await append).status).toBe(204);
    // The abandoned seal did not run: the next append still works.
    expect((await call(coordinator, { op: "append", investigationId: id, generation: "g1", line: line(id, 2) })).status).toBe(204);
    expect(bucket.countLines(id)).toBe(2);
  });
});

/** Idempotency keys for manifest appends (#379, B2; ernst threat T6). */
describe("ManifestCoordinator idempotency keys (#379)", () => {
  class SizedBucket extends DelayBucket {
    async head(key?: string) {
      const bytes = key ? this.data.get(key) : undefined;
      return bytes ? ({ size: bytes.byteLength } as never) : null;
    }
  }
  const call = (coordinator: ManifestCoordinator, body: Record<string, unknown>) =>
    coordinator.fetch(new Request("https://manifest-coordinator/op", { method: "POST", body: JSON.stringify(body) }));
  const line = (id: string, i: number) => JSON.stringify(makeEntry(id, i)) + "\n";

  it("a repeated key writes one line; a different key writes another; no key always writes", async () => {
    const id = "key-repeat";
    const bucket = new SizedBucket();
    const c = coordinatorFor(bucket);
    const append = (i: number, key?: string) => call(c, { op: "append", investigationId: id, generation: "g1", line: line(id, i), key });
    expect((await append(1, "j:s:0")).status).toBe(204);
    expect((await append(1, "j:s:0")).status).toBe(204);
    expect(bucket.countLines(id)).toBe(1);
    expect((await append(2, "j:s:1")).status).toBe(204);
    expect(bucket.countLines(id)).toBe(2);
    await append(3);
    await append(3);
    expect(bucket.countLines(id)).toBe(4); // keyless appends are not deduped (inline path, unchanged)
  });

  it("the dedupe is on the key, not the bytes: the same line under a new key is written", async () => {
    const id = "key-not-bytes";
    const bucket = new SizedBucket();
    const c = coordinatorFor(bucket);
    await call(c, { op: "append", investigationId: id, generation: "g1", line: line(id, 1), key: "a" });
    await call(c, { op: "append", investigationId: id, generation: "g1", line: line(id, 1), key: "b" });
    expect(bucket.countLines(id)).toBe(2);
  });

  it("a put that stored its bytes but threw is settled by size: the retry adds nothing", async () => {
    const id = "key-inflight-stored";
    const bucket = new SizedBucket();
    const realPut = bucket.put.bind(bucket);
    let failOnce = true;
    bucket.put = async (k: string, v: Uint8Array | ArrayBuffer | string) => {
      await realPut(k, v);
      if (failOnce) { failOnce = false; throw new Error("answer lost"); }
      return {};
    };
    const c = coordinatorFor(bucket);
    const body = { op: "append", investigationId: id, generation: "g1", line: line(id, 1), key: "j:s:0" };
    expect((await call(c, body)).status).toBe(500);
    expect((await call(c, body)).status).toBe(204);
    expect(bucket.countLines(id)).toBe(1);
  });

  it("a put that did not store is retried and lands once", async () => {
    const id = "key-inflight-not-stored";
    const bucket = new SizedBucket();
    const realPut = bucket.put.bind(bucket);
    let failOnce = true;
    bucket.put = async (k: string, v: Uint8Array | ArrayBuffer | string) => {
      if (failOnce) { failOnce = false; throw new Error("not stored"); }
      return realPut(k, v);
    };
    const c = coordinatorFor(bucket);
    const body = { op: "append", investigationId: id, generation: "g1", line: line(id, 1), key: "j:s:0" };
    expect((await call(c, body)).status).toBe(500);
    expect((await call(c, body)).status).toBe(204);
    expect(bucket.countLines(id)).toBe(1);
  });

  it("a key is no licence after seal or purge, and a new use of the id starts clean", async () => {
    const id = "key-lifecycle";
    const bucket = new SizedBucket();
    const c = coordinatorFor(bucket);
    const append = (gen: string, i: number, key: string) =>
      call(c, { op: "append", investigationId: id, generation: gen, line: line(id, i), key });
    expect((await append("g1", 1, "k")).status).toBe(204);
    await call(c, { op: "seal", investigationId: id, generation: "g1" });
    // A replayed key after the seal is refused like any append, never answered 204 from the key record.
    expect((await append("g1", 1, "k")).status).toBe(409);
    expect((await append("g1", 2, "other")).status).toBe(409);
    await call(c, { op: "purge", investigationId: id, generation: "g1" });
    expect((await append("g1", 1, "k")).status).toBe(409);
    // New use of the id: the same key text writes, because the earlier use's keys are gone.
    expect((await append("g2", 5, "k")).status).toBe(204);
    expect(bucket.countLines(id)).toBe(1);
  });

  it("rejects a key that is empty, not a string, or too long", async () => {
    const c = coordinatorFor(new SizedBucket());
    for (const key of ["", 7, "x".repeat(1000)]) {
      const res = await call(c, { op: "append", investigationId: "k", generation: "g1", line: "{}\n", key });
      expect(res.status).toBe(400);
    }
  });

  it("seal, purge and a new use of the id leave no applied-key records behind", async () => {
    const id = "key-storage";
    const bucket = new SizedBucket();
    const map = new Map<string, unknown>();
    const c = new ManifestCoordinator(fakeStorage(map), { ARCHIVE: bucket as never });
    const append = (gen: string, key: string) =>
      call(c, { op: "append", investigationId: id, generation: gen, line: line(id, 1), key });
    const keys = () => [...map.keys()].filter((k) => k.startsWith("applied:") || k === "manifest-inflight");
    await append("g1", "a");
    expect(keys().length).toBeGreaterThan(0);
    await call(c, { op: "seal", investigationId: id, generation: "g1" });
    expect(keys()).toEqual([]);
    await call(c, { op: "purge", investigationId: id, generation: "g1" });
    await append("g2", "b"); // rotation to a new use
    expect(keys()).toEqual(["applied:g2:b"]);
    await call(c, { op: "purge", investigationId: id, generation: "g2" });
    expect(keys()).toEqual([]);
  });

  it("answers which hash a key was applied with, lists a prefix, and settles a put whose answer was lost", async () => {
    const id = "key-lookup";
    const bucket = new SizedBucket();
    const realPut = bucket.put.bind(bucket);
    let failOnce = false;
    bucket.put = async (k: string, v: Uint8Array | ArrayBuffer | string) => {
      await realPut(k, v);
      if (failOnce) { failOnce = false; throw new Error("answer lost"); }
      return {};
    };
    const c = coordinatorFor(bucket);
    const ask = async (body: Record<string, unknown>) =>
      call(c, { op: "applied", investigationId: id, generation: "g1", ...body });
    expect((await ask({ key: "j:s:a" })).status).toBe(404); // nothing yet, and no record
    await call(c, { op: "append", investigationId: id, generation: "g1", line: line(id, 1), key: "j:s:a", hash: "h1" });
    const hit = await ask({ key: "j:s:a" });
    expect([hit.status, await hit.text()]).toEqual([200, "h1"]);
    expect((await ask({ key: "j:s:other" })).status).toBe(404);
    failOnce = true;
    expect((await call(c, { op: "append", investigationId: id, generation: "g1", line: line(id, 2), key: "j:s:b", hash: "h2" })).status).toBe(500);
    const settled = await ask({ key: "j:s:b" }); // the bytes landed: the lookup settles the in-flight record
    expect([settled.status, await settled.text()]).toEqual([200, "h2"]);
    await call(c, { op: "append", investigationId: id, generation: "g1", line: line(id, 3), key: "j:other:c", hash: "h3" });
    const listed = await ask({ prefix: "j:s:" });
    expect((JSON.parse(await listed.text()) as string[]).sort()).toEqual(["h1", "h2"]);
    expect((await ask({ generation: "g9", key: "j:s:a" })).status).toBe(404); // another generation sees nothing
    await call(c, { op: "seal", investigationId: id, generation: "g1" });
    expect((await ask({ key: "j:s:a" })).status).toBe(404); // closed: the caller writes and the append refuses it
  });
});
