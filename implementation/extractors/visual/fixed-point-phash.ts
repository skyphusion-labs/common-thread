// Fixed-point pHash (paper §6.2.5). Use the bounded decoder's RGBA bytes.
export const FIXED_POINT_PHASH_PREFIX = 'v2:';

// Cosine basis for 32 samples and frequencies 0 through 7, scaled by 4096.
// The DC row includes its normalization. Keep these integers checked in.
const basis = [
  [
    2896, 2896, 2896, 2896, 2896, 2896, 2896, 2896,
    2896, 2896, 2896, 2896, 2896, 2896, 2896, 2896,
    2896, 2896, 2896, 2896, 2896, 2896, 2896, 2896,
    2896, 2896, 2896, 2896, 2896, 2896, 2896, 2896,
  ],
  [
    4091, 4052, 3973, 3857, 3703, 3513, 3290, 3035,
    2751, 2440, 2106, 1751, 1380, 995, 601, 201,
    -201, -601, -995, -1380, -1751, -2106, -2440, -2751,
    -3035, -3290, -3513, -3703, -3857, -3973, -4052, -4091,
  ],
  [
    4076, 3920, 3612, 3166, 2598, 1931, 1189, 401,
    -401, -1189, -1931, -2598, -3166, -3612, -3920, -4076,
    -4076, -3920, -3612, -3166, -2598, -1931, -1189, -401,
    401, 1189, 1931, 2598, 3166, 3612, 3920, 4076,
  ],
  [
    4052, 3703, 3035, 2106, 995, -201, -1380, -2440,
    -3290, -3857, -4091, -3973, -3513, -2751, -1751, -601,
    601, 1751, 2751, 3513, 3973, 4091, 3857, 3290,
    2440, 1380, 201, -995, -2106, -3035, -3703, -4052,
  ],
  [
    4017, 3406, 2276, 799, -799, -2276, -3406, -4017,
    -4017, -3406, -2276, -799, 799, 2276, 3406, 4017,
    4017, 3406, 2276, 799, -799, -2276, -3406, -4017,
    -4017, -3406, -2276, -799, 799, 2276, 3406, 4017,
  ],
  [
    3973, 3035, 1380, -601, -2440, -3703, -4091, -3513,
    -2106, -201, 1751, 3290, 4052, 3857, 2751, 995,
    -995, -2751, -3857, -4052, -3290, -1751, 201, 2106,
    3513, 4091, 3703, 2440, 601, -1380, -3035, -3973,
  ],
  [
    3920, 2598, 401, -1931, -3612, -4076, -3166, -1189,
    1189, 3166, 4076, 3612, 1931, -401, -2598, -3920,
    -3920, -2598, -401, 1931, 3612, 4076, 3166, 1189,
    -1189, -3166, -4076, -3612, -1931, 401, 2598, 3920,
  ],
  [
    3857, 2106, -601, -3035, -4091, -3290, -995, 1751,
    3703, 3973, 2440, -201, -2751, -4052, -3513, -1380,
    1380, 3513, 4052, 2751, 201, -2440, -3973, -3703,
    -1751, 995, 3290, 4091, 3035, 601, -2106, -3857,
  ],
];

const sampleSize = 32;
const frequencies = basis.length;

export function fixedPointPhash(rgba: Uint8Array, width: number, height: number): string {
  const rows = new Float64Array(sampleSize * frequencies);
  for (let y = 0; y < sampleSize; y++) {
    const srcY = Math.floor((y + 0.5) * height / sampleSize);
    for (let x = 0; x < sampleSize; x++) {
      const srcX = Math.floor((x + 0.5) * width / sampleSize);
      const offset = (srcY * width + srcX) * 4;
      const gray = 299 * rgba[offset] + 587 * rgba[offset + 1] + 114 * rgba[offset + 2];
      for (let u = 0; u < frequencies; u++) {
        rows[y * frequencies + u] += gray * basis[u][x];
      }
    }
  }

  // At most 255000 * (32 * 4096)^2. Every operation stays within the exact
  // integer range of JavaScript numbers.
  const low = [];
  for (let v = 0; v < frequencies; v++) {
    for (let u = 0; u < frequencies; u++) {
      let coefficient = 0;
      for (let y = 0; y < sampleSize; y++) {
        coefficient += rows[y * frequencies + u] * basis[v][y];
      }
      low.push(coefficient);
    }
  }

  const ac = low.slice(1).sort((a, b) => a - b);
  const median = ac[ac.length >> 1];
  let hash = 0n;
  for (const coefficient of low) {
    hash = (hash << 1n) | (coefficient > median ? 1n : 0n);
  }
  return hash.toString(16).padStart(16, '0');
}
