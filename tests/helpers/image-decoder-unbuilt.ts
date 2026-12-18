// Stand-in for `#image-decoder-wasm` when the Rust build is absent (#518).
// vitest.config.mts aliases to this file only if the build is missing and CI is
// not set. A suite that never decodes an image loads and runs. A suite that
// decodes fails in acquireDecoder with "Image decoder wasm is not built".
const unbuilt = undefined as unknown as WebAssembly.Module;
export default unbuilt;
