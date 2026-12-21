import { connect } from 'node:net';
import { LONG_WALL_CLOCK_WAIT_MS } from '../__testing__/wallClockWait.js';

const END_OF_STATUS_LINE = '\r\n';

export interface RawRequest {
  port: number;
  /** The bytes written verbatim on the socket, request line included. */
  request: string;
  /** How long the server may stay silent before the wait fails; defaults to the long wall-clock wait. */
  silenceDeadlineMs?: number;
}

/**
 * Writes a request on a raw socket and returns the first line the server answers.
 * It returns on the first complete status line, or when the server closes the socket (or the socket errors) with whatever
 * arrived, so a server that closes without answering returns ''. A server that stays silent past the deadline rejects.
 * The socket is destroyed and the deadline cleared on every path.
 */
export function sendRawRequest({ port, request, silenceDeadlineMs = LONG_WALL_CLOCK_WAIT_MS }: RawRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    let received = '';
    const settle = (outcome: () => void) => {
      clearTimeout(silenceDeadline);
      socket.destroy();
      outcome();
    };
    const answerWithWhatArrived = () => settle(() => resolve(received.split(END_OF_STATUS_LINE)[0] ?? ''));
    const silenceDeadline = setTimeout(() => settle(() => reject(new Error(`no status line received in ${silenceDeadlineMs} ms`))), silenceDeadlineMs);
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8');
      const hasCompleteStatusLine = received.includes(END_OF_STATUS_LINE);
      if (hasCompleteStatusLine) answerWithWhatArrived();
    });
    socket.on('close', answerWithWhatArrived);
    socket.on('error', answerWithWhatArrived);
  });
}
