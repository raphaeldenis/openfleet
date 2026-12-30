import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startKnowledgeFixture } from './knowledgeTools.testkit.js';

let fixture: Awaited<ReturnType<typeof startKnowledgeFixture>>;

interface Hit { type: string; id: string; title: string; projectId: string; excerpt?: string; agentLocked?: boolean }

async function createThrough(path: string, body: Record<string, unknown>): Promise<string> {
  const response = await fixture.api(path, { method: 'POST', body: JSON.stringify(body) });
  if (response.status !== 201) throw new Error(`fixture ${path}: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { id: string }).id;
}

async function search(query: string, client: Client = fixture.childClient) {
  const result = await client.callTool({ name: 'unified_search', arguments: { query } });
  const text = (result.content as { text: string }[])[0]!.text;
  const json = result.isError ? undefined : (JSON.parse(text) as { results: Hit[]; count: number; truncated: boolean });
  return { text, isError: result.isError === true, hits: json?.results ?? [], truncated: json?.truncated };
}

async function searchAsHuman(queryString: string, headers?: Record<string, string>) {
  const response = await fixture.api(`/api/search${queryString}`, headers === undefined ? {} : { headers });
  return { status: response.status, body: (await response.json()) as { results: Hit[]; error?: string } };
}

const titlesOf = (hits: Hit[]) => hits.map((hit) => `${hit.type}:${hit.title}`);

const LONG_BODY = `${'filler '.repeat(400)}zebra ${'x'.repeat(5000)}`;

beforeAll(async () => {
  fixture = await startKnowledgeFixture();
  await createThrough('/api/notes', { projectId: 'p', title: 'Zebra plan', bodyMd: LONG_BODY });
  await createThrough('/api/notes', { projectId: 'other', title: 'Zebra secret', bodyMd: 'zebra of the other project' });
  await createThrough('/api/playbooks', { projectId: 'p', name: 'Zebra locked routine', agentLocked: true });
  await createThrough('/api/playbooks', { projectId: 'p', name: 'Zebra open routine' });
  await createThrough('/api/playbooks', { projectId: 'other', name: 'Zebra foreign routine' });
  await createThrough('/api/data-stores', { projectId: 'p', displayName: 'Zebra ledger' });
  await createThrough('/api/data-stores', { projectId: 'other', displayName: 'Zebra vault' });
}, 30_000);

afterAll(async () => { await fixture.close(); });

describe('unified_search', () => {
  it('returns the notes, playbooks and tables of the caller project in one list', async () => {
    const { hits, truncated } = await search('zebra');

    expect(titlesOf(hits)).toEqual(['playbook:Zebra locked routine', 'playbook:Zebra open routine', 'table:Zebra ledger', 'note:Zebra plan']);
    expect(truncated).toBe(false);
  });

  it('gives a note a bounded excerpt and never its whole body', async () => {
    const { hits, text } = await search('zebra');

    const note = hits.find((hit) => hit.type === 'note')!;
    expect(note.excerpt).toContain('zebra');
    expect(note.excerpt!.length).toBeLessThanOrEqual(240);
    expect(text.length).toBeLessThan(1500);
  });

  it('finds the caller project by its name', async () => {
    expect(titlesOf((await search('flee')).hits)).toEqual(['project:Fleet']);
  });

  it('keeps every other project out, its name included', async () => {
    expect((await search('secret')).hits).toEqual([]);
    expect((await search('foreign')).hits).toEqual([]);
    expect((await search('vault')).hits).toEqual([]);
    expect((await search('Other')).hits).toEqual([]);
  });

  it('flags an agent-locked playbook, as list_playbooks does, and leaves an open one unflagged', async () => {
    const { hits } = await search('routine');

    expect(hits.map((hit) => [hit.title, hit.agentLocked])).toEqual([['Zebra locked routine', true], ['Zebra open routine', false]]);
  });

  it('returns nothing for a blank query', async () => {
    expect((await search('   ')).hits).toEqual([]);
  });

  it('refuses a query over the bounds search_notes sets', async () => {
    expect((await search('z'.repeat(513))).text).toContain('error query_too_long');
    expect((await search(Array.from({ length: 17 }, (_, index) => `t${index}`).join(' '))).text).toContain('error query_too_long');
  });

  it('refuses a session with no project', async () => {
    const session = await fixture.createSession({ projectId: null });
    const client = await fixture.connect(fixture.tokenOf(session.id));

    expect((await search('zebra', client)).text).toContain('error project_not_found');
  });

  it('is not published to a reviewer, and is published to a child', async () => {
    const reviewer = await fixture.createSession();
    fixture.db.prepare("UPDATE sessions SET role = 'reviewer' WHERE id = ?").run(reviewer.id);
    const reviewerClient = await fixture.connect(fixture.tokenOf(reviewer.id));
    const namesFor = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

    expect(await namesFor(reviewerClient)).not.toContain('unified_search');
    expect(await namesFor(fixture.childClient)).toContain('unified_search');
  });
});

describe('GET /api/search', () => {
  it('searches every project for the admin', async () => {
    const { status, body } = await searchAsHuman('?q=zebra');

    expect(status).toBe(200);
    expect(titlesOf(body.results)).toEqual(expect.arrayContaining(['note:Zebra plan', 'note:Zebra secret', 'playbook:Zebra foreign routine', 'table:Zebra vault']));
  });

  it('refuses a caller without the admin token', async () => {
    const { status, body } = await searchAsHuman('?q=zebra', { authorization: `Bearer ${fixture.tokenOf(fixture.child.id)}` });

    expect(status).toBe(401);
    expect(body.error).toBe('unauthorized');
  });

  it('refuses a missing or oversized query', async () => {
    expect((await searchAsHuman('')).status).toBe(400);
    expect((await searchAsHuman(`?q=${'z'.repeat(513)}`)).body.error).toBe('query_too_long');
  });
});
