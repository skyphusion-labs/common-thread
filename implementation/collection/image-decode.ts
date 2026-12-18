import imageDecoderModule from '#image-decoder-wasm';
import { sha256 } from '../archive/hash';
import { parseJpegExif, type ParsedExif } from '../extractors/visual/exif-parser';
import { computeHistogram } from '../extractors/visual/color-palette';
import { dhash, dhashToHex } from '../extractors/visual/dhash';
import { FIXED_POINT_PHASH_PREFIX, fixedPointPhash } from '../extractors/visual/fixed-point-phash';
import { checkImagePixelCount, readImageDimensions } from './image-dimensions';
import { MAX_IMAGE_FETCH_BYTES, validateImageFetchUrl } from './safe-image-url';

export interface FetchedImageFeatures {
  decodeStatus: 'decoded' | 'failed';
  dhash: string | null;
  phash: string | null;
  sha256: string | null;
  exif: ParsedExif | null;
  paletteHist: Map<number, number> | null;
}

const MAX_IMAGE_BYTES = MAX_IMAGE_FETCH_BYTES;
const FETCH_TIMEOUT_MS = 15_000;

export interface DecodedImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

interface ImageDecoderExports {
  memory: WebAssembly.Memory;
  input_buffer(length: number): number;
  decode(): number;
  output_buffer(): number;
}

// One instance per isolate. Its linear memory (up to 48 MiB) is reused by
// every decode instead of lingering until GC for each image. The returned RGBA
// view aliases this memory, so callers must finish with it before the next
// decode; extractDownloadedImageFeatures does, in one synchronous section.
let sharedDecoder: ImageDecoderExports | null = null;

function acquireDecoder(): ImageDecoderExports {
  if (!sharedDecoder) {
    // Only a test run without the Rust build gets here with no module (#518).
    if (!imageDecoderModule) {
      throw new Error('Image decoder wasm is not built. Run npm run build:image-decoder.');
    }
    const { exports } = new WebAssembly.Instance(imageDecoderModule);
    sharedDecoder = exports as unknown as ImageDecoderExports;
  }
  return sharedDecoder;
}

function discardDecoder(): void {
  sharedDecoder = null;
}

/** Decode one bounded static PNG or JPEG to RGBA (paper §4.5.1). */
function decodeImageBytesToRgba(bytes: Uint8Array): DecodedImage {
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Encoded image exceeds the byte limit');
  const dimensions = readImageDimensions(bytes);
  if (!dimensions) throw new Error('Unsupported or invalid image dimensions');
  checkImagePixelCount(dimensions);
  // The JPEG decoder can return pixels even when the end marker is missing.
  if (bytes[0] === 0xff && (bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)) {
    throw new Error('JPEG does not end with an end-of-image marker');
  }

  const decoder = acquireDecoder();
  try {
    const input = decoder.input_buffer(bytes.byteLength);
    if (!input) throw new Error('Image decoder declined the input');
    new Uint8Array(decoder.memory.buffer, input, bytes.byteLength).set(bytes);

    const size = decoder.decode();
    if (size !== dimensions.width * dimensions.height * 4) {
      throw new Error('Image decoder did not return the expected RGBA bytes');
    }

    const rgba = new Uint8Array(decoder.memory.buffer, decoder.output_buffer(), size);
    return { rgba, ...dimensions };
  } catch (error) {
    // A trapped instance must never be reused, and a failed decode can leave
    // buffers behind, so drop the instance and let the next image start fresh.
    discardDecoder();
    throw error;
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
  decode: (bytes: Uint8Array) => DecodedImage = decodeImageBytesToRgba
): Promise<FetchedImageFeatures> {
  const contentHash = await sha256(bytes);
  const exif = parseJpegExif(bytes);

  try {
    // Keep decoding and all RGBA reads synchronous. An isolate runs this
    // section for one image at a time, and no decoded pixels cross an await.
    const { rgba, width, height } = decode(bytes);
    let paletteHist: Map<number, number> | null = null;
    try {
      paletteHist = computeHistogram(rgba, width, height);
    } catch {
      paletteHist = null;
    }
    return {
      decodeStatus: 'decoded',
      dhash: dhashToHex(dhash(rgba, width, height)),
      phash: FIXED_POINT_PHASH_PREFIX + fixedPointPhash(rgba, width, height),
      sha256: contentHash,
      exif,
      paletteHist,
    };
  } catch {
    return {
      decodeStatus: 'failed',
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
