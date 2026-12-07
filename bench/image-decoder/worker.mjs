import module from './target/wasm32-unknown-unknown/release/ct_image_probe.wasm';
import { probe, probeImageFeatures, verifyLimit } from './probe.mjs';
export default {
  async fetch(request) {
    if (request.method === 'GET') return Response.json(verifyLimit(module));
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (new URL(request.url).pathname === '/features') {
      return Response.json(await probeImageFeatures(module, bytes));
    }
    return Response.json(probe(module, bytes));
  }
};
