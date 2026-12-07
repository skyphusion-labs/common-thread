import { sha256 } from '../../implementation/archive/hash.ts';
import { extractDownloadedImageFeatures } from '../../implementation/collection/image-decode.ts';
import { checkImagePixelCount, readImageDimensions } from '../../implementation/collection/image-dimensions.ts';
import { fixedPointPhash } from './fixed-point-phash.mjs';

function decode(module, bytes) {
  const start = performance.now();
  const { exports } = new WebAssembly.Instance(module);
  const pointer = exports.input_buffer(bytes.length);
  const answer = (length, trap) => ({
    length,
    trap,
    wasmBytes: exports.memory.buffer.byteLength,
    rgba: length > 0 ? new Uint8Array(exports.memory.buffer, exports.output_buffer(), length) : null,
    elapsedMs: performance.now() - start,
  });
  if (!pointer) return answer(0, false);
  new Uint8Array(exports.memory.buffer, pointer, bytes.length).set(bytes);
  try {
    return answer(exports.decode(), false);
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    return answer(0, true);
  }
}

export function probe(module, bytes) {
  const { rgba, ...stats } = decode(module, bytes);
  return { ...stats, sample: rgba ? [...rgba.subarray(0, 4)] : null };
}

export async function probeImageFeatures(module, bytes) {
  let rgbaSha256 = null;
  let integerPhash = null;
  const { paletteHist, ...features } = await extractDownloadedImageFeatures(bytes, async (input) => {
    const dimensions = readImageDimensions(input);
    if (!dimensions) throw new Error('Unsupported image dimensions');
    checkImagePixelCount(dimensions);
    const { rgba } = decode(module, input);
    if (rgba?.byteLength !== dimensions.width * dimensions.height * 4) {
      throw new Error('Decoder declined the image');
    }
    rgbaSha256 = await sha256(rgba);
    integerPhash = fixedPointPhash(rgba, dimensions.width, dimensions.height);
    return { rgba, ...dimensions };
  });
  return { ...features, rgbaSha256, integerPhash, paletteColors: paletteHist?.size ?? 0 };
}

export function verifyLimit(module) {
  const { exports: { memory } } = new WebAssembly.Instance(module);
  const maxPages = 768;
  memory.grow(maxPages - memory.buffer.byteLength / 65536);
  try {
    memory.grow(1);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { maxBytes: memory.buffer.byteLength };
  }
  throw new Error('Wasm memory grew beyond its configured maximum');
}
