import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { SessionService } from '../sessions/sessionService.js';
import { startServer } from './server.js';
import { sendRawRequest } from './rawHttp.testkit.js';
import { tryConnectWebSocket, type HandshakeOutcome } from './webSocketConnect.testkit.js';

let server: Awaited<ReturnType<typeof startServer>>;

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  const sessions = new SessionService({ db, bus, harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt' });
  const approvals = new ApprovalService({ db, bus });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable: DEFAULT_MODEL_TABLE, modelConfigPath: '/tmp/of-unused/config.json' });
});
afterEach(() => server.close());

const wsServerUrl = (): string => server.url.replace('http', 'ws');

const api = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: 'Bearer admin', ...(init.headers ?? {}) } });

async function issueTicket(): Promise<string> {
  const res = await api('/api/ws-ticket', { method: 'POST' });
  const body = (await res.json()) as { ticket: string };
  return body.ticket;
}

// The 'ws' package's client, not the native global WebSocket: only it lets a test set a custom Origin
// header, which a real browser's WebSocket constructor never allows a page to override.
async function tryConnect(headers: Record<string, string> = {}): Promise<HandshakeOutcome> {
  const ticket = await issueTicket();
  return tryConnectWebSocket({ url: `${wsServerUrl()}/ws?ticket=${ticket}`, headers });
}

const tryConnectWithQuery = (query: string): Promise<HandshakeOutcome> => tryConnectWebSocket({ url: `${wsServerUrl()}/ws${query}` });

// Bypasses the 'ws' client (which validates the URL client-side and never sends one malformed enough
// to make node:url's own constructor throw) with a raw socket that writes exactly the request line asked
// for, the way an adversarial client could.
async function rawUpgrade(requestTarget: string): Promise<void> {
  const { hostname, port } = new URL(server.url);
  const request = `GET ${requestTarget} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
  await sendRawRequest({ port: Number(port), request });
}

describe('WS Origin allowlist', () => {
  it('accepts a connection with no Origin header, for non-browser clients', async () => {
    expect(await tryConnect()).toBe('accepted');
  });

  it('accepts a connection from the desktop shell\'s dev front origin', async () => {
    expect(await tryConnect({ Origin: 'http://localhost:1420' })).toBe('accepted');
  });

  it('refuses a connection from a foreign Origin even with a valid ticket', async () => {
    expect(await tryConnect({ Origin: 'https://evil.example' })).toBe('refused');
  });
});

describe('WS ticket', () => {
  it('refuses a connection with an unknown ticket', async () => {
    expect(await tryConnectWithQuery('?ticket=wrong')).toBe('refused');
  });

  it('refuses a connection with no ticket at all', async () => {
    expect(await tryConnectWithQuery('')).toBe('refused');
  });

  it('never logs any part of the ticket from a malformed upgrade request, even though node:url\'s own parse error carries the full URL on its .input property', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // node:url's URL constructor throws ERR_INVALID_URL for this shape (an "authority" with an
    // unterminated IPv6-literal host) while still preserving ?ticket=SECRET in the string it throws.
    await rawUpgrade('//x@[/ws?ticket=SECRET');

    expect(consoleErrorSpy).toHaveBeenCalled();
    const loggedText = consoleErrorSpy.mock.calls
      .flat()
      .map((value) => (typeof value === 'string' ? value : JSON.stringify(value, Object.getOwnPropertyNames(value ?? {}))))
      .join('\n');
    expect(loggedText).not.toContain('SECRET');
    consoleErrorSpy.mockRestore();
  });
});
