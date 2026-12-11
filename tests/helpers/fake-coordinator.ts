/**
 * Test stand-ins for the ManifestCoordinator Durable Object (#376).
 *
 * The class runs as a plain object. `fakeStorage` keeps its record in a Map and
 * `fakeCoordinatorNamespace` routes every id to one instance, as idFromName
 * does in production. The module imports no mysql2, so the workers pool can
 * load it as well as the node project.
 */
import { ManifestCoordinator } from '../../implementation/archive/manifest-coordinator';

export function fakeStorage(map: Map<string, unknown> = new Map()): DurableObjectState {
  return {
    storage: {
      get: async (key: string) => map.get(key),
      put: async (key: string, value: unknown) => {
        map.set(key, value);
      },
      delete: async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key);
      },
      list: async (options?: { prefix?: string; limit?: number }) => {
        const out = new Map<string, unknown>();
        for (const [key, value] of map) {
          if (options?.prefix && !key.startsWith(options.prefix)) continue;
          if (options?.limit !== undefined && out.size >= options.limit) break;
          out.set(key, value);
        }
        return out;
      },
    },
  } as unknown as DurableObjectState;
}

export function createCoordinator(bucket: unknown): ManifestCoordinator {
  return new ManifestCoordinator(fakeStorage(), { ARCHIVE: bucket as R2Bucket });
}

/** One coordinator instance per investigation id, like idFromName. */
export function fakeCoordinatorNamespace(bucket: unknown): DurableObjectNamespace {
  const instances = new Map<string, ManifestCoordinator>();
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get: (id: { toString(): string }) => {
      const key = id.toString();
      if (!instances.has(key)) instances.set(key, createCoordinator(bucket));
      const coordinator = instances.get(key)!;
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          coordinator.fetch(new Request(input as string, init)),
      };
    },
  } as unknown as DurableObjectNamespace;
}

/**
 * Wrap an R2 bucket so a test can hold one call at a gate. The held call has
 * already started, so it models a writer whose caller has gone away.
 */
export function gatedBucket<T extends object>(
  inner: T,
  options: { holdPutOf?: string }
): { bucket: T; reached: Promise<void>; release: () => void } {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  const bucket = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'put' && typeof value === 'function') {
        return async (key: string, ...rest: unknown[]) => {
          if (key === options.holdPutOf && !held) {
            held = true;
            reached.resolve();
            await gate.promise;
          }
          return (value as (...args: unknown[]) => unknown).call(target, key, ...rest);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { bucket, reached: reached.promise, release: () => gate.resolve() };
}
