export function probe(module, bytes) {
  const start = performance.now();
  const { exports } = new WebAssembly.Instance(module);
  const pointer = exports.input_buffer(bytes.length);
  const answer = (length, trap) => ({
    length,
    trap,
    wasmBytes: exports.memory.buffer.byteLength,
    sample: length > 0 ? [...new Uint8Array(exports.memory.buffer, exports.output_buffer(), 4)] : null,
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
