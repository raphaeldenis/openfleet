import { WebSocket } from 'ws';
import { LONG_WALL_CLOCK_WAIT_MS } from '../__testing__/wallClockWait.js';

export type HandshakeOutcome = 'accepted' | 'refused';

export interface WebSocketConnection {
  url: string;
  headers?: Record<string, string>;
  /** How long the server may leave the handshake unanswered before the wait fails; defaults to the long wall-clock wait. */
  silenceDeadlineMs?: number;
}

/**
 * Opens a WebSocket and returns how the server answered the handshake: 'accepted' when it opens, 'refused' when the
 * server answers with an HTTP error or the connection fails. A server that leaves the handshake unanswered past the
 * deadline rejects, so a slow answer never reads as a refusal. The socket is terminated and the deadline cleared on every path.
 */
export function tryConnectWebSocket({ url, headers = {}, silenceDeadlineMs = LONG_WALL_CLOCK_WAIT_MS }: WebSocketConnection): Promise<HandshakeOutcome> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const settle = (outcome: () => void) => {
      clearTimeout(silenceDeadline);
      socket.terminate();
      outcome();
    };
    const silenceDeadline = setTimeout(() => settle(() => reject(new Error(`no handshake outcome received in ${silenceDeadlineMs} ms`))), silenceDeadlineMs);
    socket.on('open', () => settle(() => resolve('accepted')));
    socket.on('error', () => settle(() => resolve('refused')));
    socket.on('unexpected-response', () => settle(() => resolve('refused')));
  });
}
