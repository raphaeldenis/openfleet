import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface ReceivedRequest { headers: IncomingHttpHeaders; body: string }

describe('a fetch of a test to a server of the same process', () => {
  let server: Server;
  let url: string;
  let received: ReceivedRequest[];

  beforeEach(async () => {
    received = [];
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => { received.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') }); response.end('{}'); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterEach(() => { server.closeAllConnections(); server.close(); });

  it('asks the server to close the connection after the answer, so no socket is left to reuse after the event loop stalls', async () => {
    await fetch(url);

    expect(received[0]!.headers.connection).toBe('close');
  });

  it('leaves a body over the size cap of the daemon alone, so the server can refuse it with a 413 without cutting the upload', async () => {
    const bodyOverTheCapOfTheDaemon = 'x'.repeat(2 * 1024 * 1024);

    await fetch(url, { method: 'POST', body: bodyOverTheCapOfTheDaemon });

    expect(received[0]!.headers.connection).toBe('keep-alive');
  });

  it('keeps the method, the headers and the body the caller gave', async () => {
    await fetch(url, { method: 'POST', headers: { 'x-probe': 'kept' }, body: 'payload' });

    expect(received[0]).toMatchObject({ headers: { 'x-probe': 'kept' }, body: 'payload' });
  });
});
