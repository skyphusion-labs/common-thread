import { readFileSync } from 'node:fs';

// Node loads the same build that Wrangler imports as a compiled Wasm module.
const file = new URL('../implementation/collection/image-decoder/target/wasm32-unknown-unknown/release/ct_image_decoder.wasm', import.meta.url);
export default new WebAssembly.Module(readFileSync(file));
