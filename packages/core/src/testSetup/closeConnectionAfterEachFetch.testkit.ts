const fetchWithKeepAlive = globalThis.fetch;

/** A body above this size may be refused by the server before the upload ends: closing the connection then cuts the upload (EPIPE). */
const LARGE_BODY_BYTES = 64 * 1024;

const sizeOfBody = (body: RequestInit['body']): number => {
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
};

/**
 * The tests run their server in their own process and stall the event loop with synchronous calls (git, file loops):
 * a reused keep-alive socket may be closed by the server meanwhile and the next request fails with ECONNRESET.
 * One connection per request leaves nothing to reuse.
 */
globalThis.fetch = (input, init) => {
  const isLargeUpload = sizeOfBody(init?.body) > LARGE_BODY_BYTES;
  if (isLargeUpload) return fetchWithKeepAlive(input, init);
  const request = new Request(input, init);
  request.headers.set('connection', 'close');
  return fetchWithKeepAlive(request);
};
