import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { tryConnectWebSocket } from './webSocketConnect.testkit.js';

const SHORT_SILENCE_DEADLINE_MS = 50;
const UNAUTHORIZED_ANSWER = 'HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

let rawServer: Server | undefined;
let webSocketServer: WebSocketServer | undefined;
const openSockets = new Set<Socket>();

async function listenAnsweringWith(answer: (socket: Socket) => void): Promise<string> {
  const server = createServer((socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.on('error', () => undefined);
    socket.once('data', () => answer(socket));
  });
  rawServer = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
}

async function listenAsAWebSocketServer(): Promise<string> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  webSocketServer = server;
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
}

afterEach(async () => {
  for (const socket of openSockets) socket.destroy();
  const closingRawServer = rawServer;
  const closingWebSocketServer = webSocketServer;
  rawServer = undefined;
  webSocketServer = undefined;
  if (closingRawServer) await new Promise<void>((resolve) => closingRawServer.close(() => resolve()));
  if (closingWebSocketServer) await new Promise<void>((resolve) => closingWebSocketServer.close(() => resolve()));
});

describe('tryConnectWebSocket', () => {
  it('returns accepted when the server completes the handshake', async () => {
    const url = await listenAsAWebSocketServer();

    const outcome = await tryConnectWebSocket({ url });

    expect(outcome).toBe('accepted');
  });

  it('returns refused when the server answers the handshake with an HTTP error', async () => {
    const url = await listenAnsweringWith((socket) => socket.end(UNAUTHORIZED_ANSWER));

    const outcome = await tryConnectWebSocket({ url });

    expect(outcome).toBe('refused');
  });

  it('rejects, instead of returning refused, when the server leaves the handshake unanswered past the deadline', async () => {
    const url = await listenAnsweringWith(() => undefined);

    const silentServerWait = tryConnectWebSocket({ url, silenceDeadlineMs: SHORT_SILENCE_DEADLINE_MS });

    await expect(silentServerWait).rejects.toThrow(`no handshake outcome received in ${SHORT_SILENCE_DEADLINE_MS} ms`);
  });
});
