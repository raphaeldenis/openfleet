import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendRawRequest } from './rawHttp.testkit.js';

const STATUS_LINE = 'HTTP/1.1 400 Bad Request';
const ANY_REQUEST = 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
const FORMER_FIXED_WAIT_MS = 1500;
const ANSWER_DELAY_PAST_THE_FORMER_FIXED_WAIT_MS = FORMER_FIXED_WAIT_MS + 100;
const SHORT_SILENCE_DEADLINE_MS = 50;

let fakeServer: Server;
const openSockets = new Set<Socket>();

async function listenAnsweringWith(answer: (socket: Socket) => void): Promise<number> {
  fakeServer = createServer((socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.on('error', () => undefined);
    socket.once('data', () => answer(socket));
  });
  await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
  return (fakeServer.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const socket of openSockets) socket.destroy();
  await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
});

describe('sendRawRequest', () => {
  it('returns the status line of a keep-alive answer that arrives after the former fixed wait', async () => {
    const port = await listenAnsweringWith((socket) => {
      setTimeout(() => socket.write(`${STATUS_LINE}\r\nContent-Length: 0\r\n\r\n`), ANSWER_DELAY_PAST_THE_FORMER_FIXED_WAIT_MS);
    });

    const statusLine = await sendRawRequest({ port, request: ANY_REQUEST });

    expect(statusLine).toBe(STATUS_LINE);
  });

  it('returns an empty string when the server closes the socket without answering', async () => {
    const port = await listenAnsweringWith((socket) => socket.destroy());

    const statusLine = await sendRawRequest({ port, request: ANY_REQUEST });

    expect(statusLine).toBe('');
  });

  it('rejects, instead of returning an empty string, when the server stays silent past the deadline', async () => {
    const port = await listenAnsweringWith(() => undefined);

    const silentServerWait = sendRawRequest({ port, request: ANY_REQUEST, silenceDeadlineMs: SHORT_SILENCE_DEADLINE_MS });

    await expect(silentServerWait).rejects.toThrow(`no status line received in ${SHORT_SILENCE_DEADLINE_MS} ms`);
  });
});
