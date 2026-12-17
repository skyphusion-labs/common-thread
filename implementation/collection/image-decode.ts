/**
 * Image decode helpers for the collection layer.
 *
 * Uses createImageBitmap and OffscreenCanvas when the runtime provides them.
 * Encoded image decoding is unavailable in the current Workers and Node runtimes.
 */

import { sha256 } from '../archive/hash';
import { parseJpegExif, type ParsedExif } from '../extractors/visual/exif-parser';
import { computeHistogram } from '../extractors/visual/color-palette';
import { dhash, dhashToHex } from '../extractors/visual/dhash';
import { phash, phashToHex } from '../extractors/visual/phash';
import { checkImagePixelCount, readImageDimensions } from './image-dimensions';
import { MAX_IMAGE_FETCH_BYTES, validateImageFetchUrl } from './safe-image-url';

export interface FetchedImageFeatures {
  decodeStatus: 'decoded' | 'unavailable' | 'failed';
  dhash: string | null;
  phash: string | null;
  sha256: string | null;
  exif: ParsedExif | null;
  paletteHist: Map<number, number> | null;
}

type WorkersCanvas = {
  width: number;
  height: number;
  getContext(type: '2d'): {
    drawImage(image: { width: number; height: number }, dx: number, dy: number): void;
    getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
  } | null;
};

type WorkersImageBitmap = {
  width: number;
  height: number;
  close(): void;
};

const workersGlobal = globalThis as unknown as {
  Blob?: new (parts: Uint8Array[]) => { readonly size: number };
  createImageBitmap?: (source: { readonly size: number }) => Promise<WorkersImageBitmap>;
  OffscreenCanvas?: new (width: number, height: number) => WorkersCanvas;
};

const MAX_IMAGE_BYTES = MAX_IMAGE_FETCH_BYTES;
const FETCH_TIMEOUT_MS = 15_000;

export interface DecodedImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export class ImageDecoderUnavailableError extends Error {
  override name = 'ImageDecoderUnavailableError';
}

/**
 * Decode image bytes to an RGBA buffer via createImageBitmap.
 */
export async function decodeImageBytesToRgba(bytes: Uint8Array): Promise<DecodedImage> {
  if (bytes.length === 0) {
    throw new Error('decodeImageBytesToRgba: empty input');
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`decodeImageBytesToRgba: image exceeds ${MAX_IMAGE_BYTES} bytes`);
  }

  if (!workersGlobal.createImageBitmap || !workersGlobal.OffscreenCanvas || !workersGlobal.Blob) {
    throw new ImageDecoderUnavailableError('Image APIs unavailable in this runtime');
  }

  // Paper §4.5.1: derive hashes only when the encoded input can pass a pixel
  // bound before the decoder runs. Keep byte hashes for skipped images.
  const dimensions = readImageDimensions(bytes);
  if (!dimensions) throw new Error('Unsupported or invalid image dimensions');
  checkImagePixelCount(dimensions);
  const blob = new workersGlobal.Blob([bytes]);

  const bitmap = await workersGlobal.createImageBitmap(blob);
  try {
    const width = bitmap.width;
    const height = bitmap.height;
    checkImagePixelCount({ width, height });
    if (width * height !== dimensions.width * dimensions.height) {
      throw new Error('Decoded image dimensions differ from the header');
    }

    const canvas = new workersGlobal.OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('decodeImageBytesToRgba: 2d context unavailable');
    }
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    return {
      rgba: new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength),
      width,
      height,
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Fetch a remote image URL and return perceptual hash, content SHA-256,
 * and parsed JPEG EXIF when available. Returns null on hard failure.
 */
export async function fetchUrlImageFeatures(url: string): Promise<FetchedImageFeatures | null> {
  try {
    const validated = validateImageFetchUrl(url);
    if ('error' in validated) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let buf: Uint8Array | null;
    try {
      const response = await fetch(validated.url, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { Accept: 'image/*' },
      });
      if (!response.ok) return null;

      const declared = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) return null;

      // Paper §4.5.1. Fingerprint a complete download within the time bound.
      buf = await readBodyCapped(response, MAX_IMAGE_BYTES);
    } finally {
      clearTimeout(timer);
    }
    if (!buf || buf.length === 0) return null;

    return await extractDownloadedImageFeatures(buf);
  } catch {
    return null;
  }
}

/** Derive image features from a complete, byte-capped download (§4.5.1). */
export async function extractDownloadedImageFeatures(
  bytes: Uint8Array,
  decode: (bytes: Uint8Array) => Promise<DecodedImage> = decodeImageBytesToRgba
): Promise<FetchedImageFeatures> {
  const contentHash = await sha256(bytes);
  const exif = parseJpegExif(bytes);

  try {
    const { rgba, width, height } = await decode(bytes);
    let paletteHist: Map<number, number> | null = null;
    try {
      paletteHist = computeHistogram(rgba, width, height);
    } catch {
      paletteHist = null;
    }
    return {
      decodeStatus: 'decoded',
      dhash: dhashToHex(dhash(rgba, width, height)),
      phash: phashToHex(phash(rgba, width, height)),
      sha256: contentHash,
      exif,
      paletteHist,
    };
  } catch (err) {
    return {
      decodeStatus: err instanceof ImageDecoderUnavailableError ? 'unavailable' : 'failed',
      dhash: null,
      phash: null,
      sha256: contentHash,
      exif,
      paletteHist: null,
    };
  }
}

async function readBodyCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const body = response.body;
  if (!body) {
    const fallback = new Uint8Array(await response.arrayBuffer());
    return fallback.length > maxBytes ? null : fallback;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Fetch a remote image URL and return its dHash hex string, or null on failure. */
export async function fetchUrlDhash(url: string): Promise<string | null> {
  const features = await fetchUrlImageFeatures(url);
  return features?.dhash ?? null;
}
