import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { makeFeatureCostFixtures } from './fixtures.mjs';
import { probeImageFeatures } from './probe.mjs';

const worker = new URL('/features', process.argv[2] ?? 'http://127.0.0.1:38227/');
assert.equal(worker.protocol, 'http:');
assert.ok(['127.0.0.1', 'localhost'].includes(worker.hostname));
const module = await WebAssembly.compile(await readFile(
  new URL('target/wasm32-unknown-unknown/release/ct_image_probe.wasm', import.meta.url),
));

async function measureWorkerd(bytes) {
  const response = await fetch(worker, {
    method: 'POST', body: bytes, redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

function checkResult(result, sha256) {
  assert.equal(result.decodeStatus, 'decoded');
  assert.equal(result.sha256, sha256);
  assert.match(result.dhash, /^[a-f0-9]{16}$/);
  assert.match(result.phash, /^[a-f0-9]{16}$/);
  assert.ok(result.paletteColors > 1);
  assert.ok(result.wasmBytes > 0 && result.wasmBytes <= 48 * 1024 * 1024);
}

function parity(node, workerd) {
  assert.equal(workerd.rgbaSha256, node.rgbaSha256);
  assert.equal(workerd.dhash, node.dhash);
  assert.equal(workerd.integerPhash, node.integerPhash);
  assert.equal(workerd.paletteColors, node.paletteColors);
}

function median(values) {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
}

const fixtures = makeFeatureCostFixtures();
const referenceResults = new Map();
for (const [file, bytes] of Object.entries(fixtures)) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const results = { node: [], workerd: [] };
  // One warmup followed by three measured runs.
  for (let trial = 0; trial < 4; trial++) {
    const node = await probeImageFeatures(module, bytes);
    const workerd = await measureWorkerd(bytes);
    checkResult(node, sha256);
    checkResult(workerd, sha256);
    parity(node, workerd);
    if (trial === 0) {
      referenceResults.set(file, node);
    } else {
      results.node.push(node);
      results.workerd.push(workerd);
    }
  }
  for (const [runtime, samples] of Object.entries(results)) {
    console.log(JSON.stringify({
      runtime, file, encodedBytes: bytes.length,
      decodeMedianMs: median(samples.map(result => result.decodeElapsedMs)),
      featuresMedianMs: median(samples.map(result => result.featureElapsedMs)),
      wasmBytes: Math.max(...samples.map(result => result.wasmBytes)),
    }));
  }
}

const concurrent = ['texture.png', 'texture-progressive.jpg'];
const start = performance.now();
const results = await Promise.all(concurrent.map(file => measureWorkerd(fixtures[file])));
const roundTripMs = performance.now() - start;
for (const [index, file] of concurrent.entries()) {
  const node = referenceResults.get(file);
  checkResult(results[index], node.sha256);
  parity(node, results[index]);
}
console.log(JSON.stringify({ runtime: 'workerd', concurrent, roundTripMs }));
