import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { makeFixtures } from './fixtures.mjs';
import { probe, probeImageFeatures, verifyLimit } from './probe.mjs';

const server = process.argv[2];
if (server) {
  const url = new URL(server);
  assert.equal(url.protocol, 'http:');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
}
const module = await WebAssembly.compile(await readFile(
  new URL('../../implementation/collection/image-decoder/target/wasm32-unknown-unknown/release/ct_image_decoder.wasm', import.meta.url),
));

async function readProbe(body, path = '/') {
  const response = await fetch(new URL(path, server), {
    method: body ? 'POST' : 'GET',
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

const limit = server ? await readProbe() : verifyLimit(module);
assert.equal(limit.maxBytes, 48 * 1024 * 1024);

const fixtures = makeFixtures();
const cases = {
  'tiny.png': 256,
  'tiny.jpg': 256,
  'progressive.jpg': 256,
  'near.png': 16_000_000,
  'near.jpg': 16_000_000,
  'near-progressive.jpg': 16_000_000,
  'grayscale.png': 0,
  'bad-png': 0,
  'bad-jpeg': 0,
  'over.png': 0,
  'over-bytes': 0,
};

async function check(file, decodedBytes) {
  const bytes = fixtures[file];
  const result = server ? await readProbe(bytes) : probe(module, bytes);
  assert.equal(result.length, decodedBytes);
  assert.equal(result.trap, false);
  if (decodedBytes) assert.deepEqual(result.sample, [14, 81, 188, 255]);
  console.log(file, result);
}

for (const [file, decodedBytes] of Object.entries(cases)) {
  await check(file, decodedBytes);
}

if (server) {
  await Promise.all([check('near.png', cases['near.png']), check('near-progressive.jpg', cases['near-progressive.jpg'])]);
}

for (const [file, decodeStatus] of Object.entries({
  'tiny.png': 'decoded',
  'tiny.jpg': 'decoded',
  'progressive.jpg': 'decoded',
  'gradient.png': 'decoded',
  'texture.png': 'decoded',
  'grayscale.png': 'failed',
  'over.png': 'failed',
})) {
  const bytes = fixtures[file];
  const result = server ? await readProbe(bytes, '/features') : await probeImageFeatures(module, bytes);
  assert.equal(result.decodeStatus, decodeStatus);
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
  if (decodeStatus === 'decoded') {
    assert.match(result.dhash, /^[a-f0-9]{16}$/);
    assert.match(result.phash, /^[a-f0-9]{16}$/);
    assert.match(result.rgbaSha256, /^[a-f0-9]{64}$/);
    assert.match(result.integerPhash, /^[a-f0-9]{16}$/);
    if (server) {
      const local = await probeImageFeatures(module, bytes);
      assert.equal(result.rgbaSha256, local.rgbaSha256);
      assert.equal(result.integerPhash, local.integerPhash);
      console.log('pHash comparison', file, {
        previousNode: local.phash,
        previousWorker: result.phash,
        candidate: result.integerPhash,
      });
    }
    if (file === 'gradient.png' || file === 'texture.png') {
      assert.ok(result.paletteColors > 1);
    } else {
      assert.equal(result.paletteColors, 1);
    }
  } else {
    assert.equal(result.rgbaSha256, null);
    assert.equal(result.integerPhash, null);
    assert.equal(result.dhash, null);
    assert.equal(result.phash, null);
    assert.equal(result.paletteColors, 0);
  }
  console.log('features', file, result);
}
