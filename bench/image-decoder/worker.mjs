import module from './target/wasm32-unknown-unknown/release/ct_image_probe.wasm';
import { probe, verifyLimit } from './probe.mjs';
export default {
  async fetch(request) {
    if (request.method === 'GET') return Response.json(verifyLimit(module));
    return Response.json(probe(module, new Uint8Array(await request.arrayBuffer())));
  }
};
