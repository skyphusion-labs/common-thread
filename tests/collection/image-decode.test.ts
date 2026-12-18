import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '../../implementation/archive/hash';
import { extractDownloadedImageFeatures } from '../../implementation/collection/image-decode';
import { MAX_IMAGE_DECODE_PIXELS } from '../../implementation/collection/image-dimensions';

// The same synthetic gradient encoded as a 10 by 9 RGB PNG and as a baseline JPEG.
const png = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAJCAIAAACExCpEAAAAIElEQVQY02P8z4APsDxgUKCd9ENCuuVpZjcjAwM+nwMAeLsJHU1QFoIAAAAASUVORK5CYII='
), (character) => character.charCodeAt(0));
const jpeg = Uint8Array.from(atob(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAJAAoDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAYH/8QAFhABAQEAAAAAAAAAAAAAAAAAABVi/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAYEQACAwAAAAAAAAAAAAAAAAAABRdSof/aAAwDAQACEQMRAD8Awu3st7Sov8UpK4IZLcW0/9k='
), (character) => character.charCodeAt(0));

function damagedPngBytes(): Uint8Array {
  const damaged = png.slice();
  // Alter the IDAT data while retaining the chunk structure and original CRC.
  damaged[43] ^= 1;
  return damaged;
}

describe('default image decoder on Node and workerd', () => {
  it.each([
    ['PNG', png, 'v2:8080008080800080'],
    ['JPEG', jpeg, 'v2:8080808080800080'],
  ] as const)('extracts features from a normal %s', async (_format, bytes, phash) => {
    expect(await extractDownloadedImageFeatures(bytes)).toMatchObject({
      decodeStatus: 'decoded',
      dhash: '0000000000000000',
      phash,
      sha256: await sha256(bytes),
      paletteHist: expect.any(Map),
    });
  });

  const oversizedPng = png.slice();
  new DataView(oversizedPng.buffer).setUint32(16, MAX_IMAGE_DECODE_PIXELS + 1);

  const damagedPng = damagedPngBytes();

  it.each([
    ['an oversized PNG', oversizedPng],
    ['a damaged PNG', damagedPng],
    ['a truncated PNG', png.subarray(0, -2)],
    ['a JPEG missing its end marker', jpeg.subarray(0, -2)],
    ['a JPEG with a truncated scan', jpeg.subarray(0, -15)],
  ] as const)('keeps the SHA-256 for %s', async (_description, bytes) => {
    expect(await extractDownloadedImageFeatures(bytes)).toMatchObject({
      decodeStatus: 'failed',
      dhash: null,
      phash: null,
      sha256: await sha256(bytes),
      paletteHist: null,
    });
  });
});

describe('decoder instance lifecycle', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reuses one Wasm instance across decodes', async () => {
    const created = vi.spyOn(WebAssembly, 'Instance');
    await extractDownloadedImageFeatures(png);
    await extractDownloadedImageFeatures(jpeg);
    await extractDownloadedImageFeatures(png);
    // Zero or one: an earlier test in this file may already hold the instance.
    expect(created.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('discards a trapped instance and decodes on a fresh one', async () => {
    // A failed decode drops the shared instance, so the next decode builds one.
    await extractDownloadedImageFeatures(damagedPngBytes());
    const trapping = {
      exports: {
        memory: new WebAssembly.Memory({ initial: 1 }),
        input_buffer: () => 8,
        decode: () => {
          throw new WebAssembly.RuntimeError('unreachable');
        },
        output_buffer: () => 0,
      },
    };
    const created = vi.spyOn(WebAssembly, 'Instance').mockImplementationOnce(
      function () {
        return trapping as unknown as WebAssembly.Instance;
      } as never
    );
    expect((await extractDownloadedImageFeatures(png)).decodeStatus).toBe('failed');
    expect(created).toHaveBeenCalledTimes(1);

    // The trapped instance was discarded: this decode creates a real one.
    expect(await extractDownloadedImageFeatures(png)).toMatchObject({
      decodeStatus: 'decoded',
      phash: 'v2:8080008080800080',
    });
    expect(created).toHaveBeenCalledTimes(2);
  });
});
