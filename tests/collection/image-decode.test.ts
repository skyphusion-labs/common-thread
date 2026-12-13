import { describe, expect, it } from 'vitest';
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

  const damagedPng = png.slice();
  // Alter the IDAT data while retaining the chunk structure and original CRC.
  damagedPng[43] ^= 1;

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
