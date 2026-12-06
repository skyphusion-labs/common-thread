/** Limit a single RGBA copy to 16 MB. The decoder and canvas can each hold a copy. */
export const MAX_IMAGE_DECODE_PIXELS = 4_000_000;

type Dimensions = { width: number; height: number };

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export function checkImagePixelCount({ width, height }: Dimensions): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('Invalid image dimensions');
  }
  if (width > Math.floor(MAX_IMAGE_DECODE_PIXELS / height)) {
    throw new Error('Image exceeds the decoded pixel limit');
  }
}

/** Read dimensions for static PNG and ordinary JPEG before allocating decoded pixels. */
export function readImageDimensions(bytes: Uint8Array): Dimensions | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (PNG_SIGNATURE.every((byte, index) => byte === bytes[index])) {
    return readPngDimensions(view);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return readJpegDimensions(view);
  }
  return null;
}

function readPngDimensions(view: DataView): Dimensions | null {
  if (view.byteLength < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
    return null;
  }
  const dimensions = { width: view.getUint32(16), height: view.getUint32(20) };
  // Walk the encoded chunks so the decoder only receives static PNGs.
  for (let offset = 33; offset + 12 <= view.byteLength;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const end = offset + length + 12;
    if (end > view.byteLength) return null;
    if (type === 0x49454e44) return length === 0 ? dimensions : null; // IEND
    if (
      type === 0x6163544c || // acTL (animation control)
      type === 0x6663544c || // fcTL (frame control)
      type === 0x66644154 || // fdAT (frame data)
      type === 0x49484452    // Duplicate IHDR
    ) return null;
    offset = end;
  }
  return null;
}

function readJpegDimensions(view: DataView): Dimensions | null {
  let dimensions: Dimensions | null = null;
  for (let offset = 2; offset + 1 < view.byteLength;) {
    if (view.getUint8(offset++) !== 0xff) return null;
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset + 3 > view.byteLength) return null;
    const marker = view.getUint8(offset++);
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > view.byteLength) return null;
    if (marker === 0xda) return dimensions; // Start of scan
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
      if (marker > 0xc2 || dimensions || length < 8) return null;
      dimensions = { height: view.getUint16(offset + 3), width: view.getUint16(offset + 5) };
    }
    offset += length;
  }
  return null;
}
