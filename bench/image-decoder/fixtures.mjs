import { execFileSync } from 'node:child_process';
import { crc32, deflateSync } from 'node:zlib';

function chunk(kind, bytes) {
  const data = Buffer.concat([Buffer.from(kind), bytes]);
  const framed = Buffer.alloc(data.length + 8);
  framed.writeUInt32BE(bytes.length);
  data.copy(framed, 4);
  framed.writeUInt32BE(crc32(data), data.length + 4);
  return framed;
}

function solidPng(width, height, grayscale = false) {
  const pixel = grayscale ? [81] : [14, 81, 188];
  const row = Buffer.alloc(width * pixel.length + 1);
  row.fill(Buffer.from(pixel), 1);
  const scanlines = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(scanlines, y * row.length);

  return encodePng(width, height, scanlines, grayscale);
}

function patternedPng(width, height, textured) {
  const stride = width * 3 + 1;
  const scanlines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 3;
      const detail = textured ? (x * 37 ^ y * 57 ^ x * y * 11) & 63 : 0;
      scanlines[offset] = (x * 4 + detail) & 255;
      scanlines[offset + 1] = (y * 4 + detail) & 255;
      scanlines[offset + 2] = ((x + y) * 2 + detail) & 255;
    }
  }
  return encodePng(width, height, scanlines, false);
}

function encodePng(width, height, scanlines, grayscale) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = grayscale ? 0 : 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeJpeg(png, interlace) {
  return execFileSync('magick', ['png:-', '-interlace', interlace, 'jpeg:-'], {
    input: png, maxBuffer: 8 * 1024 * 1024,
  });
}

export function makeFixtures() {
  const tinyPng = solidPng(8, 8);
  const tinyJpeg = encodeJpeg(tinyPng, 'none');
  const nearPng = solidPng(2000, 2000);
  return {
    'tiny.png': tinyPng,
    'tiny.jpg': tinyJpeg,
    'progressive.jpg': encodeJpeg(tinyPng, 'plane'),
    'near.png': nearPng,
    'gradient.png': patternedPng(64, 64, false),
    'texture.png': patternedPng(64, 64, true),
    'near.jpg': encodeJpeg(nearPng, 'none'),
    'near-progressive.jpg': encodeJpeg(nearPng, 'plane'),
    'grayscale.png': solidPng(8, 8, true),
    'bad-png': tinyPng.subarray(0, -25),
    'bad-jpeg': tinyJpeg.subarray(0, tinyJpeg.indexOf(Buffer.from([0xff, 0xda])) + 10),
    'over.png': solidPng(2001, 2000),
    'over-bytes': Buffer.alloc(9 * 1024 * 1024),
  };
}

export function makeFeatureCostFixtures() {
  const texture = patternedPng(2000, 2000, true);
  return {
    'texture.png': texture,
    'texture.jpg': encodeJpeg(texture, 'none'),
    'texture-progressive.jpg': encodeJpeg(texture, 'plane'),
  };
}
