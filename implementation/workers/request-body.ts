import { DEFAULT_MAX_JSON_BODY_BYTES } from '../ingest/collect-limit';

/** Bound both the declared and streamed size before buffering a request. */
export async function readRequestBytes(request: Pick<Request, 'headers' | 'body'>): Promise<ArrayBuffer | Response> {
  const limit = DEFAULT_MAX_JSON_BODY_BYTES;
  const oversized = (attempted: number) => Response.json(
    { error: 'Request body exceeds the size limit', code: 'body_too_large', limit, attempted },
    { status: 413 }
  );

  const declared = Number(request.headers.get('content-length'));
  if (declared > limit) return oversized(declared);
  if (!request.body) return new ArrayBuffer(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return oversized(size);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}
