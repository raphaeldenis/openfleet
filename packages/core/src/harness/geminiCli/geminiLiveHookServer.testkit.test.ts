import { afterEach, describe, expect, it } from 'vitest';
import { startLiveHookServer, type LiveHookServer } from './geminiLiveHookServer.testkit.js';

const CANARY = 'hook-body-canary';

describe('the hook server of the live test', () => {
  const servers: LiveHookServer[] = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });

  async function started(): Promise<LiveHookServer> {
    const server = await startLiveHookServer();
    servers.push(server);
    return server;
  }

  const post = (server: LiveHookServer, body: unknown) => fetch(server.url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

  it('keeps the event names in order and whether the last Stop had a message', async () => {
    const server = await started();

    await post(server, { hook_event_name: 'SessionStart' });
    await post(server, { hook_event_name: 'Stop', last_assistant_message: 'OK' });

    expect(server.eventNames()).toEqual(['SessionStart', 'Stop']);
    expect(server.lastStopHadAMessage()).toBe(true);
  });

  it('tells a blank message and the absence of a Stop from a message', async () => {
    const server = await started();
    expect(server.lastStopHadAMessage()).toBe(false);

    await post(server, { hook_event_name: 'Stop', last_assistant_message: '  ' });

    expect(server.lastStopHadAMessage()).toBe(false);
  });

  it('answers 200 and keeps nothing for a body that is not a JSON object', async () => {
    const server = await started();

    const responses = await Promise.all([post(server, 'not json'), post(server, '[1]'), post(server, 'null')]);

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(server.eventNames()).toEqual([]);
  });

  it('keeps no text of a body, whether it sits in the message, a path, a failure notice or an unknown event name', async () => {
    const server = await started();

    await post(server, { hook_event_name: 'Notification', notification_type: 'gemini_turn_failed', message: `${CANARY} stderr` });
    await post(server, { hook_event_name: `${CANARY}-event`, path: `/login/${CANARY}` });
    await post(server, { hook_event_name: 'Stop', last_assistant_message: `${CANARY} answer` });

    const everythingItOffers = JSON.stringify({ names: server.eventNames(), stop: server.lastStopHadAMessage(), own: Object.keys(server), shown: String(server.url) });
    expect(everythingItOffers).not.toContain(CANARY);
    expect(server.eventNames()).toEqual(['Notification', 'unknown', 'Stop']);
    expect(Object.keys(server).sort()).toEqual(['close', 'eventNames', 'lastStopHadAMessage', 'url']);
  });

  it('closes, after which the port refuses connections', async () => {
    const server = await started();

    await server.close();

    await expect(fetch(server.url)).rejects.toThrow();
  });
});
