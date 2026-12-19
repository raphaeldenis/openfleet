import { createServer, type Server } from 'node:http';

// The hook server of the live Gemini test. The bodies the harness posts can carry the failure text of the binary or a path of a login folder, so
// each body is read, two facts are drawn from it, and the body is kept nowhere: no variable, no file, no console, no log.

const KNOWN_HOOK_EVENTS: ReadonlySet<string> = new Set(['SessionStart', 'UserPromptSubmit', 'Stop', 'Notification', 'SessionEnd']);
const UNKNOWN_HOOK_EVENT = 'unknown';

export interface LiveHookServer {
  url: string;
  /** The names of the hook events received, in order; a name outside the five the harness sends is recorded as `unknown`. */
  eventNames(): string[];
  /** Whether the last `Stop` hook carried a message that is not blank. */
  lastStopHadAMessage(): boolean;
  close(): Promise<void>;
}

/** Starts a local server on a random port that keeps only the event names and whether the last Stop had a message. */
export async function startLiveHookServer(): Promise<LiveHookServer> {
  const eventNames: string[] = [];
  let lastStopHadAMessage = false;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const facts = factsOfTheBody(Buffer.concat(chunks).toString('utf8'));
      if (facts !== undefined) {
        eventNames.push(facts.eventName);
        if (facts.eventName === 'Stop') lastStopHadAMessage = facts.hadAMessage;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolveListening) => server.listen(0, '127.0.0.1', resolveListening));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/hooks/hook-token`,
    eventNames: () => [...eventNames],
    lastStopHadAMessage: () => lastStopHadAMessage,
    close: () => new Promise<void>((resolveClosed) => { server.closeIdleConnections(); server.close(() => resolveClosed()); }),
  };
}

function factsOfTheBody(text: string): { eventName: string; hadAMessage: boolean } | undefined {
  try {
    const body: unknown = JSON.parse(text);
    const isRecord = typeof body === 'object' && body !== null && !Array.isArray(body);
    if (!isRecord) return undefined;
    const eventName = String((body as Record<string, unknown>)['hook_event_name']);
    const message = (body as Record<string, unknown>)['last_assistant_message'];
    return {
      eventName: KNOWN_HOOK_EVENTS.has(eventName) ? eventName : UNKNOWN_HOOK_EVENT,
      hadAMessage: typeof message === 'string' && message.trim() !== '',
    };
  } catch {
    return undefined;
  }
}
