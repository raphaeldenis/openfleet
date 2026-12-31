import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Session } from '@openfleet/shared';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { startDaemon } from '../daemon.js';
import { createTempDirTracker } from '../tempDirTracker.js';

async function bootDaemon() {
  const directories = createTempDirTracker();
  const home = directories.make('spawn-model-');
  const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
  const daemon = await startDaemon(config, { claudeConfigPath: join(home, 'harness-config.json'), power: { api: { acquire: () => ({ release: () => {} }) } } });
  const clients: Client[] = [];

  const api = (path: string, options: RequestInit = {}) => fetch(`${daemon.server.url}${path}`, {
    ...options, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` },
  });
  const worktree = (name: string) => {
    const directory = join(config.worktreesRoot, name);
    mkdirSync(directory, { recursive: true });
    return directory;
  };
  const createOverRest = async (name: string, extra: Record<string, unknown> = {}) => {
    const response = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: worktree(name), name, emoji: '🤖', harness: 'fake', ...extra }) });
    expect(response.status).toBe(201);
    return (await response.json()) as Session;
  };
  const listSessions = async () => (await (await api('/api/sessions')).json()) as Session[];
  const clientOf = async (session: Session) => {
    const { mcp_token: token } = daemon.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(session.id) as { mcp_token: string };
    const client = new Client({ name: 'spawn-model', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.server.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  };
  const spawn = async (client: Client, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: 'create_session', arguments: { name: 'Quenthira', directory: worktree('quenthira'), ...args } });
    return { isError: result.isError === true, text: (result.content as { text: string }[])[0]!.text };
  };
  const close = async () => {
    for (const client of clients) await client.close();
    await daemon.close();
    daemon.db.close();
    directories.removeAll();
  };
  return { createOverRest, listSessions, clientOf, spawn, close };
}

let world: Awaited<ReturnType<typeof bootDaemon>>;
beforeEach(async () => { world = await bootDaemon(); });
afterEach(async () => { await world.close(); });

const bootManagerWithOneChildSlot = async () => {
  const manager = await world.createOverRest('Zorbulax', { manager: { childrenCap: 1, mission: 'Keep the invented backlog moving.', pulseSeconds: 3600 } });
  const client = await world.clientOf(manager);
  await client.callTool({ name: 'get_manager_base', arguments: {} });
  return { manager, client };
};

describe('create_session: a manager names the model of its child', () => {
  it('refuses a manager that names none, and creates nothing', async () => {
    const { client } = await bootManagerWithOneChildSlot();
    const sessionsBefore = await world.listSessions();

    const refusal = await world.spawn(client);

    expect(refusal.isError).toBe(true);
    expect(refusal.text).toContain('error invalid_body: a manager must name the model of its child: haiku, sonnet, opus or fable');
    expect((await world.listSessions()).map((session) => session.id)).toEqual(sessionsBefore.map((session) => session.id));
  });

  it('spawns on the next call that names an alias, with the single child slot and the name still free', async () => {
    const { manager, client } = await bootManagerWithOneChildSlot();
    await world.spawn(client);

    const spawned = await world.spawn(client, { model: 'sonnet' });

    expect(spawned.isError).toBe(false);
    expect(JSON.parse(spawned.text)).toMatchObject({ name: 'Quenthira', model: 'sonnet' });
    expect((await world.listSessions()).filter((session) => session.parentId === manager.id)).toHaveLength(1);
  });

  it('spawns for a root session that is not a manager and names no model', async () => {
    const root = await world.createOverRest('Zorbulax');

    const spawned = await world.spawn(await world.clientOf(root));

    expect(spawned.isError).toBe(false);
    expect(JSON.parse(spawned.text).model).toBeUndefined();
  });

  it('creates a session over REST without a model', async () => {
    const session = await world.createOverRest('Zorbulax');

    expect(session.model).toBeUndefined();
  });

  it('says in the tool description that a manager must pass a model', async () => {
    const { client } = await bootManagerWithOneChildSlot();

    const { tools } = await client.listTools();

    expect(tools.find((tool) => tool.name === 'create_session')?.description).toContain('A manager must pass model');
  });
});
