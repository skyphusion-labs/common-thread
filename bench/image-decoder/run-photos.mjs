import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hammingDistance, dhashFromHex } from '../../implementation/extractors/visual/dhash.ts';
import { probeImageFeatures } from './probe.mjs';

const host = new URL(process.argv[2] ?? 'http://127.0.0.1:38227/');
assert.equal(host.protocol, 'http:');
assert.ok(['127.0.0.1', 'localhost'].includes(host.hostname));
const endpoint = new URL('/features', host);
const source = 'https://raw.githubusercontent.com/scikit-image/scikit-image/v0.20.0/skimage/data/';
const fixtures = {
  'astronaut.png': '88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5',
  'chelsea.png': '596aa1e7cb875eb79f437e310381d26b338a81c2da23439704a73c4651e8c4bb',
  'hubble_deep_field.jpg': '3a19c5dd8a927a9334bb1229a6d63711b1c0c767fb27e2286e7c84a3e2c2f5f4',
  'rocket.jpg': 'c2dd0de7c538df8d111e479619b129464d0269d0ae5fd18ca91d33a7fdfea95c',
};
const module = await WebAssembly.compile(await readFile(
  new URL('../../implementation/collection/image-decoder/target/wasm32-unknown-unknown/release/ct_image_decoder.wasm', import.meta.url),
));

function convert(bytes, ...options) {
  return execFileSync('magick', ['-', '-colorspace', 'sRGB', '-alpha', 'off', ...options], {
    input: bytes, maxBuffer: 8 * 1024 * 1024,
  });
}

async function decode(bytes) {
  const node = await probeImageFeatures(module, bytes);
  const response = await fetch(endpoint, {
    method: 'POST',
    body: bytes,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  const workerd = await response.json();
  assert.equal(node.decodeStatus, 'decoded');
  assert.equal(workerd.decodeStatus, 'decoded');
  assert.equal(node.rgbaSha256, workerd.rgbaSha256);
  assert.equal(node.integerPhash, workerd.integerPhash);
  return { node, workerd };
}

function distance(a, b) {
  return hammingDistance(dhashFromHex(a), dhashFromHex(b));
}

function pairDistances(a, b) {
  return {
    currentNode: distance(a.node.phash, b.node.phash),
    currentWorkerd: distance(a.workerd.phash, b.workerd.phash),
    candidate: distance(a.node.integerPhash, b.node.integerPhash),
  };
}

const originals = [];
for (const [file, hash] of Object.entries(fixtures)) {
  const response = await fetch(new URL(file, source), {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  const photo = await decode(convert(bytes, '-strip', 'PNG24:-'));
  const recompressed = await decode(convert(bytes, '-strip', '-quality', '65', 'JPEG:-'));
  const resized = await decode(convert(bytes, '-strip', '-resize', '75%', 'PNG24:-'));
  const variants = { original: photo, recompressed, resized };
  const currentCrossRuntime = Object.values(variants)
    .map(({ node, workerd }) => distance(node.phash, workerd.phash));
  assert.deepEqual(currentCrossRuntime, [0, 0, 0], `Current pHash differs across runtimes for ${file}`);
  const candidateEqualsCurrent = Object.fromEntries(
    Object.entries(variants).map(([name, { node }]) => [name, node.integerPhash === node.phash])
  );
  console.log(JSON.stringify({
    file,
    currentCrossRuntime,
    candidateEqualsCurrent,
    recompressed: pairDistances(photo, recompressed),
    resized: pairDistances(photo, resized),
  }));
  originals.push({ file, photo });
}

for (let i = 0; i < originals.length; i++) {
  for (const other of originals.slice(i + 1)) {
    const { file, photo } = originals[i];
    console.log(JSON.stringify({ unrelated: [file, other.file], ...pairDistances(photo, other.photo) }));
  }
}
