import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '../../implementation/archive/hash';
import { fetchUrlImageFeatures } from '../../implementation/collection/image-decode';

const url = 'https://pbs.twimg.com/media/fixture.png';
const bytes = Uint8Array.of(1, 2, 3);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('applies the download deadline after the headers and partial body arrive', async () => {
  vi.useFakeTimers();
  const downloaded = Promise.withResolvers<AbortSignal>();
  vi.stubGlobal('fetch', async (_input: string, options: RequestInit) => {
    const signal = options.signal!;
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(bytes);
        signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
        downloaded.resolve(signal);
      },
    }));
  });

  const result = fetchUrlImageFeatures(url);
  const signal = await downloaded.promise;
  await vi.advanceTimersByTimeAsync(14_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await expect(result).resolves.toBeNull();
});

it('fingerprints a complete response and clears the download timer', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async () => new Response(bytes));

  await expect(fetchUrlImageFeatures(url)).resolves.toMatchObject({ sha256: await sha256(bytes) });
  expect(vi.getTimerCount()).toBe(0);
});
