import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { HANDOFF_SECTION_KEYS } from '@openfleet/shared';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OWN_PROJECT_ID, startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';
import { carriesAgentMark } from '../sessions/agentLabel.testkit.js';
import { createTempDirTracker } from '../tempDirTracker.js';

const directories = createTempDirTracker();
let fixture: GovernanceFixture;
let scoutId: string;
let scout: Client;

const jsonOf = (result: unknown) => {
  const { content, isError } = result as { content: { text: string }[]; isError?: boolean };
  if (isError === true) throw new Error(content[0]!.text);
  return JSON.parse(content[0]!.text) as Record<string, any>;
};

beforeEach(async () => {
  fixture = await startGovernanceFixture();
  const manager = { pulseSeconds: 600, childrenCap: 1, mission: 'write things down' };
  scoutId = (await fixture.createSession('  Scout ', { emoji: '', manager })).id;
  scout = await fixture.connect(scoutId);
});
afterEach(async () => {
  await fixture.close();
  directories.removeAll();
});

const call = async (name: string, args: Record<string, unknown>) => jsonOf(await scout.callTool({ name, arguments: args }));
const authorsOf = async (noteId: string) => ((await call('list_note_versions', { note: noteId })).versions as { author: string }[]).map((version) => version.author);

describe("an author label built from an agent's name always carries a visible agent mark", () => {
  it('on the revisions of a note it creates, appends to and moves', async () => {
    const { id } = await call('create_note', { title: 'agent note', body_md: 'first' });
    await call('append_to_note', { note: id, content: 'second' });
    await call('move_note', { note: id, folder: 'reports', expected_rev: 2 });
    const authors = await authorsOf(id);

    expect(authors.length).toBeGreaterThanOrEqual(2);
    expect(authors.filter((author) => !carriesAgentMark(author))).toEqual([]);
  });

  it('on the changes of a table row', async () => {
    const store = await call('create_data_store', { display_name: 'Log' });
    await call('add_data_store_column', { store: store.id, display_name: 'Entry', column_type: 'text' });

    const inserted = await call('insert_data_store_rows', { store: store.id, rows: [{ Entry: 'a line' }] });
    const changes = (await call('list_row_changes', { row_id: inserted.ids[0] })).entries as { actorLabel: string }[];

    expect(changes).toHaveLength(1);
    expect(carriesAgentMark(changes[0]!.actorLabel)).toBe(true);
  });

  it('on the mission note of a project profile', async () => {
    const report = await call('bootstrap_project_profile', {});
    const authors = await authorsOf(report.missionNote.id);

    expect(authors).toHaveLength(1);
    expect(carriesAgentMark(authors[0]!)).toBe(true);
  });
});

describe('a value served by a route of the human carries no agent mark', () => {
  const posted = async (path: string, body: unknown) => {
    const response = await fixture.api(path, { method: 'POST', body: JSON.stringify(body) });
    expect(response.status).toBe(201);
    return await response.json() as Record<string, any>;
  };

  it('on a note written over REST', async () => {
    const noteId = await fixture.createNote(OWN_PROJECT_ID, 'written over REST');

    expect((await authorsOf(noteId)).map(carriesAgentMark)).toEqual([false]);
  });

  it('on a table row written over REST', async () => {
    const store = await call('create_data_store', { display_name: 'Log' });
    const column = await call('add_data_store_column', { store: store.id, display_name: 'Entry', column_type: 'text' });

    const { items } = await posted(`/api/data-stores/${store.id}/rows`, { projectId: OWN_PROJECT_ID, rows: [{ [column.id]: 'a line' }] });
    const history = await fixture.api(`/api/data-stores/${store.id}/rows/${items[0].id}/changes?projectId=${OWN_PROJECT_ID}`);
    const changes = (await history.json() as { items: { actorLabel: string }[] }).items;

    expect(changes.map((change) => carriesAgentMark(change.actorLabel))).toEqual([false]);
  });

  it('on a handoff saved over REST', async () => {
    const docsFolder = directories.make('of-agent-label-docs-');
    mkdirSync(join(docsFolder, 'handoffs'));
    fixture.db.prepare('UPDATE projects SET docs_folder_path = ? WHERE id = ?').run(docsFolder, OWN_PROJECT_ID);
    const content = Object.fromEntries(HANDOFF_SECTION_KEYS.map((key) => [key, 'a line']));

    const { note } = await posted(`/api/sessions/${scoutId}/handoff`, content);

    expect((await authorsOf(note.id)).map(carriesAgentMark)).toEqual([false]);
  });
});
