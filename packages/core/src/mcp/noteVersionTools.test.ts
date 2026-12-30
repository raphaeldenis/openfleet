import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startServer } from '../api/server.js';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { identifySections } from '../notes/noteSections.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { SessionService } from '../sessions/sessionService.js';
import { WorkingStateService } from '../workingState/workingStateService.js';
import { DataStoreRepository } from '../stores/dataStoreRepository.js';
import { DataStoreService } from '../stores/dataStoreService.js';
import { createMcpHandler } from './mcpServer.js';
import { NOTE_READ_SAFE_BYTES } from './noteReadPaging.js';
import { knowledgeSearchFor } from './knowledgeTools.testkit.js';
import { governanceQueueFor } from '../governance/governanceQueueFor.testkit.js';

let server: Awaited<ReturnType<typeof startServer>>;
let db: DatabaseSync;
let noteRepo: NoteRepository;
let docs: DocsFolderService;
let scopedToken: string;
let otherToken: string;
let fileBackedToken: string;
let unscopedToken: string;
let fileBackedProjectId: string;

function assignProject(sessionId: string, projectId: string): void {
  db.prepare('UPDATE sessions SET project_id = ? WHERE id = ?').run(projectId, sessionId);
}

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const text = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content[0]!).text);
async function bodyOf(client: Awaited<ReturnType<typeof connect>>, noteId: string): Promise<string> {
  return text(await client.callTool({ name: 'get_note', arguments: { note: noteId } })).bodyMd;
}
const errorText = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const listSectionsOf = async (client: Client, note: string, offset?: number) =>
  text(await client.callTool({ name: 'list_note_sections', arguments: { note, ...(offset === undefined ? {} : { offset }) } }));

beforeEach(async () => {
  db = openDatabase(':memory:');
  const bus = new EventBus();
  const harness = new FakeHarness();
  const sessions = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', submitKeystrokeDelayMs: 0 });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const approvals = new ApprovalService({ db, bus });
  const modelTable = { ...DEFAULT_MODEL_TABLE };

  const projects = new ProjectRepository(db);
  projects.insert({ id: 'p1', name: 'One', docsFolderPath: null, createdAt: 't0' });
  projects.insert({ id: 'p2', name: 'Two', docsFolderPath: null, createdAt: 't0' });
  fileBackedProjectId = 'p-fb';
  const docsFolderPath = mkdtempSync(join(tmpdir(), 'of-docs-'));
  projects.insert({ id: fileBackedProjectId, name: 'FileBacked', docsFolderPath, createdAt: 't0' });

  const storeRepo = new DataStoreRepository(db);
  const stores = new DataStoreService({ repo: storeRepo, db, clock: () => '2026-01-01T00:00:00.000Z', newId });
  noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => '2026-01-01T00:00:00.000Z', newId });
  docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => '2026-01-01T00:00:00.000Z' });
  docs.ensureLayout(docsFolderPath);

  server = await startServer({
    host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: '/tmp/of-unused/config.json',
    mcp: createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db), sessions, approvals, managers, pulseScheduler, modelTable, worktreesRoot: '/tmp/of-wt', stores, storeRepo, notes, noteRepo, docs, projects, workingStates: new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: '/tmp/of-unused/state', maxBytes: 6144 }) }),
  });

  const scoped = await sessions.create({ directory: '/tmp', name: 'Gimli', harness: 'fake', emoji: '⛏️' });
  assignProject(scoped.id, 'p1');
  const other = await sessions.create({ directory: '/tmp', name: 'Legolas', harness: 'fake', emoji: '🏹' });
  assignProject(other.id, 'p2');
  const fileBacked = await sessions.create({ directory: '/tmp', name: 'Frodo', harness: 'fake', emoji: '💍' });
  assignProject(fileBacked.id, fileBackedProjectId);
  scopedToken = harness.launches[0]!.mcpToken;
  otherToken = harness.launches[1]!.mcpToken;
  fileBackedToken = harness.launches[2]!.mcpToken;
  await sessions.create({ directory: '/tmp', name: 'Gollum', harness: 'fake', emoji: '💧' });
  unscopedToken = harness.launches[3]!.mcpToken;
});
afterEach(() => server.close());

async function createNote(client: Client, overrides: Partial<{ title: string; body_md: string; folder: string }> = {}) {
  return text(await client.callTool({ name: 'create_note', arguments: { title: 'Untitled', body_md: '## Log\nentry 1', ...overrides } }));
}

describe('note version tools', () => {
  it('lists the note version tools', async () => {
    const client = await connect(scopedToken);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['append_to_note', 'update_note_section', 'get_note_version', 'list_note_versions', 'restore_note_version']),
    );
  });

  describe('append_to_note', () => {
    it('appends without requiring a rev and always bumps it', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);

      const updated = text(await client.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'entry 2' } }));

      expect(await bodyOf(client, note.id)).toContain('entry 2');
      expect(updated.rev).toBe(note.rev + 1);
    });

    it('on another project\'s note fails exactly like a missing note', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const stranger = await connect(otherToken);

      const strangerResult = await stranger.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'x' } });
      const missingResult = await stranger.callTool({ name: 'append_to_note', arguments: { note: 'does-not-exist', content: 'x' } });

      expect(strangerResult.isError).toBe(true);
      expect(missingResult.isError).toBe(true);
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });

    it('refuses a file-backed note clearly rather than racing a rev-free write against writeThrough\'s CAS', async () => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: '## Log\nentry 1', author: 'seed' });
      const client = await connect(fileBackedToken);

      const result = await client.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'entry 2' } });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/file-backed/);
    });
  });

  describe('update_note_section', () => {
    it('replaces a section\'s content, sending content without the heading line', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nold entry' });

      const updated = text(await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'new entry', expected_rev: note.rev } }));

      expect(updated.rev).toBe(note.rev + 1);
      expect(await bodyOf(client, note.id)).toBe('## Log\nnew entry');
    });

    it('on a stale rev returns a non-throwing error result with the current rev', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nv1' });
      await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'v2', expected_rev: note.rev } });

      const result = await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'v3-stale', expected_rev: note.rev } });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/^error stale_revision: .*current rev: 2\. .* \(retry: after_refresh\)$/);
    });

    it('a stale caller gets stale_revision even when the section no longer exists', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nv1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: '## Other\nv2', expected_rev: note.rev } });

      const result = await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'x', expected_rev: note.rev } });

      expect(errorText(result)).toMatch(/^error stale_revision: .*current rev: 2\. .* \(retry: after_refresh\)$/);
    });

    it('a fresh caller naming a missing section gets the section error', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nv1' });

      const result = await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Nope', content: 'x', expected_rev: note.rev } });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toBe('error invalid_body: section "Nope" not found (retry: never)');
    });

    it('on another project\'s note fails exactly like a missing note', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner, { body_md: '## Log\nv1' });
      const stranger = await connect(otherToken);

      const strangerResult = await stranger.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'x', expected_rev: note.rev } });
      const missingResult = await stranger.callTool({ name: 'update_note_section', arguments: { note: 'does-not-exist', heading: 'Log', content: 'x', expected_rev: 1 } });

      expect(strangerResult.isError).toBe(true);
      expect(missingResult.isError).toBe(true);
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });

    it('writes through to disk for a file-backed note', async () => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: '## Log\nold entry', author: 'seed' });
      const client = await connect(fileBackedToken);

      const updated = text(await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'new entry', expected_rev: note.rev } }));

      expect(updated.rev).toBe(note.rev + 1);
      expect(await bodyOf(client, note.id)).toBe('## Log\nnew entry');
      expect(nodeDocsFolderFs.readFileSync(note.filePath!)).toBe('## Log\nnew entry');
    });
  });

  describe('a file-backed note whose file cannot be read', () => {
    it.skipIf(process.getuid?.() === 0)('fails with an actionable message and leaves the file and the note untouched', async () => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: '## Log\nold entry', author: 'seed' });
      const client = await connect(fileBackedToken);
      chmodSync(note.filePath!, 0o000);

      const result = await client.callTool({ name: 'update_note_section', arguments: { note: note.id, heading: 'Log', content: 'new entry', expected_rev: note.rev } });

      chmodSync(note.filePath!, 0o600);
      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/file-backed.*cannot be read/);
      expect(nodeDocsFolderFs.readFileSync(note.filePath!)).toBe('## Log\nold entry');
      expect(noteRepo.get(note.id)).toMatchObject({ bodyMd: '## Log\nold entry', rev: 1 });
    });

    it('tells the agent the note is file-backed, nothing was written, and to retry once the docs folder is back, without leaking the path', async () => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: '## Log\nold entry', author: 'seed' });
      const client = await connect(fileBackedToken);
      rmSync(dirname(dirname(note.filePath!)), { recursive: true });

      const result = await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'new body', expected_rev: note.rev } });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/file-backed/);
      expect(errorText(result)).toMatch(/nothing was written/);
      expect(errorText(result)).toMatch(/retry/);
      expect(errorText(result)).not.toContain(note.filePath!);
      expect(noteRepo.get(note.id)).toMatchObject({ bodyMd: '## Log\nold entry', rev: 1 });
    });
  });

  describe('QE probes: every write-through tool on a file-backed note whose storage disappears', () => {
    const OLD_BODY = '## Log\nold entry';
    const writeTools = [
      { tool: 'update_note', args: (note: { id: string; rev: number }) => ({ note: note.id, body_md: 'new body', expected_rev: note.rev }) },
      { tool: 'update_note_section', args: (note: { id: string; rev: number }) => ({ note: note.id, heading: 'Log', content: 'new entry', expected_rev: note.rev }) },
      { tool: 'restore_note_version', args: (note: { id: string; rev: number }) => ({ note: note.id, rev: 1, expected_rev: note.rev }) },
      { tool: 'add_note_section', args: (note: { id: string; rev: number }) => ({ note: note.id, heading: 'Added', content: 'new entry' }) },
      { tool: 'delete_note_section', args: (note: { id: string; rev: number }) => ({ note: note.id, section_id: identifySections({ ...note, bodyMd: OLD_BODY })[0]!.sectionId, expected_content_rev: note.rev }) },
    ];
    const strayTempFiles = (note: { filePath: string | null }) => readdirSync(dirname(note.filePath!)).filter((entry) => entry.includes('.tmp') || entry.startsWith('.'));

    it.each(writeTools)('$tool with the whole docs folder removed answers the fixed message, leaks no path, writes nothing, and works again once the file is back', async ({ tool, args }) => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: OLD_BODY, author: 'seed' });
      const client = await connect(fileBackedToken);
      const docsRoot = dirname(dirname(note.filePath!));
      rmSync(docsRoot, { recursive: true });

      const result = await client.callTool({ name: tool, arguments: args(note) });

      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/^error file_unreadable: note is file-backed and its file or docs folder cannot be read; nothing was written\. .*retry\. \(retry: later\)$/);
      expect(errorText(result)).not.toContain(docsRoot);
      expect(errorText(result)).not.toMatch(/ENOENT|EACCES|\/of-docs-/);
      expect(noteRepo.get(note.id)).toMatchObject({ bodyMd: OLD_BODY, rev: 1 });
      expect(noteRepo.listVersions(note.id)).toHaveLength(1);

      mkdirSync(dirname(note.filePath!), { recursive: true });
      writeFileSync(note.filePath!, OLD_BODY);
      const retry = await client.callTool({ name: tool, arguments: args(note) });
      expect(retry.isError).toBeFalsy();
      expect(strayTempFiles(note)).toEqual([]);
    });

    it.each(writeTools)('$tool with only the file removed repairs it: the database is the source of truth while the docs folder exists, so the file is recreated from the committed revision', async ({ tool, args }) => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: OLD_BODY, author: 'seed' });
      const client = await connect(fileBackedToken);
      unlinkSync(note.filePath!);

      const result = await client.callTool({ name: tool, arguments: args(note) });

      expect(result.isError).toBeFalsy();
      expect(existsSync(note.filePath!)).toBe(true);
      expect(noteRepo.get(note.id)!.rev).toBe(2);
      expect(nodeDocsFolderFs.readFileSync(note.filePath!)).toBe(noteRepo.get(note.id)!.bodyMd);
      expect(strayTempFiles(note)).toEqual([]);
    });

    it.skipIf(process.getuid?.() === 0).each(writeTools)('$tool with the file chmod 000 answers the fixed message and works again after chmod 600', async ({ tool, args }) => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: OLD_BODY, author: 'seed' });
      const client = await connect(fileBackedToken);
      chmodSync(note.filePath!, 0o000);

      const result = await client.callTool({ name: tool, arguments: args(note) });

      chmodSync(note.filePath!, 0o600);
      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/file-backed.*nothing was written.*retry/);
      expect(errorText(result)).not.toContain(note.filePath!);
      expect(nodeDocsFolderFs.readFileSync(note.filePath!)).toBe(OLD_BODY);
      expect(noteRepo.get(note.id)).toMatchObject({ bodyMd: OLD_BODY, rev: 1 });
      const retry = await client.callTool({ name: tool, arguments: args(note) });
      expect(retry.isError).toBeFalsy();
      expect(strayTempFiles(note)).toEqual([]);
    });

    it('a plain note keeps working while a file-backed note of the same server has lost its docs folder', async () => {
      const fileBackedNote = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: OLD_BODY, author: 'seed' });
      rmSync(dirname(dirname(fileBackedNote.filePath!)), { recursive: true });
      const client = await connect(scopedToken);
      const plain = await createNote(client, { body_md: 'plain v1' });

      const updated = await client.callTool({ name: 'update_note', arguments: { note: plain.id, body_md: 'plain v2', expected_rev: plain.rev } });

      expect(updated.isError).toBeFalsy();
      expect(await bodyOf(client, plain.id)).toBe('plain v2');
    });
  });

  describe('get_note_version', () => {
    it('returns the full body of a past revision', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: 'v1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });

      const version = text(await client.callTool({ name: 'get_note_version', arguments: { note: note.id, rev: 1 } }));

      expect(version.bodyMd).toBe('v1');
    });

    it('fails clearly for a rev that does not exist', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);

      const result = await client.callTool({ name: 'get_note_version', arguments: { note: note.id, rev: 99 } });

      expect(result.isError).toBe(true);
    });

    it('on another project\'s note fails exactly like a missing note', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const stranger = await connect(otherToken);

      const strangerResult = await stranger.callTool({ name: 'get_note_version', arguments: { note: note.id, rev: 1 } });
      const missingResult = await stranger.callTool({ name: 'get_note_version', arguments: { note: 'does-not-exist', rev: 1 } });

      expect(strangerResult.isError).toBe(true);
      expect(missingResult.isError).toBe(true);
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });
  });

  describe('get_note_version across projects', () => {
    it('returns the caller\'s own body, never another project\'s version of the same rev', async () => {
      const owner = await connect(scopedToken);
      const ownerNote = await createNote(owner, { body_md: 'owner secret' });
      const stranger = await connect(otherToken);
      const strangerNote = await createNote(stranger, { body_md: 'stranger body' });

      const ownVersion = text(await stranger.callTool({ name: 'get_note_version', arguments: { note: strangerNote.id, rev: 1 } }));
      const guessed = await stranger.callTool({ name: 'get_note_version', arguments: { note: ownerNote.id, rev: 1 } });

      expect(ownVersion.bodyMd).toBe('stranger body');
      expect(guessed.isError).toBe(true);
      expect(errorText(guessed)).not.toContain('owner secret');
    });
  });

  describe('list_note_versions', () => {
    it('lists one version per write, newest last, without bodies', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: 'v1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });

      const result = text(await client.callTool({ name: 'list_note_versions', arguments: { note: note.id } }));

      expect(result.versions).toHaveLength(2);
      expect(result.versions.map((v: { rev: number }) => v.rev)).toEqual([1, 2]);
      expect(result.versions[0].bodyMd).toBeUndefined();
    });

    it('attributes every version to "<emoji> <name>" after create, update, append and restore', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: 'v1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });
      await client.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'more' } });
      await client.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1, expected_rev: 3 } });

      const result = text(await client.callTool({ name: 'list_note_versions', arguments: { note: note.id } }));

      expect(result.versions.map((v: { author: string }) => v.author)).toEqual(Array(4).fill('⛏️ Gimli'));
    });

    it('on another project\'s note fails exactly like a missing note', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const stranger = await connect(otherToken);

      const strangerResult = await stranger.callTool({ name: 'list_note_versions', arguments: { note: note.id } });
      const missingResult = await stranger.callTool({ name: 'list_note_versions', arguments: { note: 'does-not-exist' } });

      expect(strangerResult.isError).toBe(true);
      expect(missingResult.isError).toBe(true);
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });
  });

  describe('restore_note_version', () => {
    it('creates a new revision rather than mutating the restored one', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: 'v1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });

      const restored = text(await client.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1, expected_rev: 2 } }));

      expect(await bodyOf(client, note.id)).toBe('v1');
      expect(restored.rev).toBe(3);
      const versions = text(await client.callTool({ name: 'list_note_versions', arguments: { note: note.id } }));
      expect(versions.versions.map((v: { rev: number }) => v.rev)).toEqual([1, 2, 3]);
      const originalVersion = text(await client.callTool({ name: 'get_note_version', arguments: { note: note.id, rev: 1 } }));
      expect(originalVersion.bodyMd).toBe('v1');
    });

    it('with expected_rev, refuses a stale caller and leaves the note untouched', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: 'v1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });

      const stale = await client.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1, expected_rev: 1 } });
      const fresh = text(await client.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1, expected_rev: 2 } }));

      expect(errorText(stale)).toMatch(/^error stale_revision: .*current rev: 2\. .* \(retry: after_refresh\)$/);
      expect(fresh.rev).toBe(3);
      expect(await bodyOf(client, note.id)).toBe('v1');
    });

    it('without expected_rev, refuses with invalid_body telling to call get_note and pass its rev, and leaves the note untouched', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: 'v1' });
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });

      const refused = await client.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1 } });

      expect(refused.isError).toBe(true);
      expect(errorText(refused)).toMatch(/^error invalid_body: .*get_note.*expected_rev/);
      expect(await bodyOf(client, note.id)).toBe('v2');
    });

    it('on another project\'s note fails exactly like a missing note', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const stranger = await connect(otherToken);

      const strangerResult = await stranger.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1 } });
      const missingResult = await stranger.callTool({ name: 'restore_note_version', arguments: { note: 'does-not-exist', rev: 1 } });

      expect(strangerResult.isError).toBe(true);
      expect(missingResult.isError).toBe(true);
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });

    it('writes through to disk for a file-backed note', async () => {
      const note = docs.createFileBackedNote({ projectId: fileBackedProjectId, folder: 'specs', title: 'log', bodyMd: 'v1', author: 'seed' });
      const client = await connect(fileBackedToken);
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: 'v2', expected_rev: note.rev } });

      const restored = text(await client.callTool({ name: 'restore_note_version', arguments: { note: note.id, rev: 1, expected_rev: 2 } }));

      expect(restored.rev).toBe(3);
      expect(nodeDocsFolderFs.readFileSync(note.filePath!)).toBe('v1');
    });
  });

  describe('list_note_sections', () => {
    it('returns the ## sections in order with a title, a preview, a size and the note rev', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Plan\nship it\n\n### Detail\nmore\n\n## Log\nentry' });

      const listed = await listSectionsOf(client, note.id);

      expect(listed).toEqual({
        contentRev: note.rev,
        hasContentOutsideSections: false,
        sections: [
          { section_id: expect.any(String), kind: 'heading', title: 'Plan', preview: 'ship it\n\n### Detail\nmore', size: 32 },
          { section_id: expect.any(String), kind: 'heading', title: 'Log', preview: 'entry', size: 12 },
        ],
      });
    });

    it('gives two same-titled sections two ids, even with identical bytes', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nsame\n\n## Log\nsame' });

      const [first, second] = (await listSectionsOf(client, note.id)).sections;

      expect(first.section_id).not.toBe(second.section_id);
    });

    it('changes every id with each revision, even of an untouched section', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## A\none\n\n## B\ntwo' });
      const [a] = (await listSectionsOf(client, note.id)).sections;

      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: '## A\none\n\n## B\ntwo changed', expected_rev: note.rev } });
      const [aAfter] = (await listSectionsOf(client, note.id)).sections;

      expect(aAfter.section_id).not.toBe(a.section_id);
    });

    it('gives the same body in two notes different ids', async () => {
      const client = await connect(scopedToken);
      const first = await createNote(client, { body_md: '## A\none' });
      const second = await createNote(client, { body_md: '## A\none' });

      const [inFirst] = (await listSectionsOf(client, first.id)).sections;
      const [inSecond] = (await listSectionsOf(client, second.id)).sections;

      expect(inFirst.section_id).not.toBe(inSecond.section_id);
    });

    it.each([
      ['text before the first section', 'intro\n\n## A\nx', true],
      ['a # heading above a section', '# Title\n\n## A\nx', true],
      ['content under a # heading after a section', '## A\nx\n\n# Appendix\ny', true],
      ['blank lines before the first section', '\n\n## A\nx\n\n### deeper\ny', false],
    ])('announces content outside every section: %s', async (_label, body, expected) => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: body });

      expect((await listSectionsOf(client, note.id)).hasContentOutsideSections).toBe(expected);
    });

    it('pages a long list within the safe read size, every section once', async () => {
      const client = await connect(scopedToken);
      const body = Array.from({ length: 300 }, (_, index) => `## ${'t'.repeat(300)} ${index}\n${'é'.repeat(200)}`).join('\n\n');
      const note = await createNote(client, { body_md: body });

      const ids: string[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const result = await client.callTool({ name: 'list_note_sections', arguments: { note: note.id, offset } });
        expect(Buffer.byteLength(errorText(result), 'utf8')).toBeLessThanOrEqual(NOTE_READ_SAFE_BYTES);
        const page = text(result);
        ids.push(...page.sections.map((section: { section_id: string }) => section.section_id));
        offset = page.nextOffset;
      }

      expect(new Set(ids).size).toBe(300);
      expect(ids).toHaveLength(300);
    });

    it('on another project\'s note fails exactly like a missing note', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const stranger = await connect(otherToken);

      const strangerResult = await stranger.callTool({ name: 'list_note_sections', arguments: { note: note.id } });
      const missingResult = await stranger.callTool({ name: 'list_note_sections', arguments: { note: 'does-not-exist' } });

      expect(errorText(strangerResult)).toContain('error note_not_found:');
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });
  });

  describe('update_note_section by section_id', () => {
    type Client_ = Awaited<ReturnType<typeof connect>>;
    const writeById = (client: Client_, args: { note: string; section_id: string; content: string; expected_rev: number }) =>
      client.callTool({ name: 'update_note_section', arguments: args });
    const sectionIdAt = async (client: Client_, noteId: string, index: number): Promise<string> =>
      (await listSectionsOf(client, noteId)).sections[index].section_id;

    it('replaces the second of two identical sections and nothing else', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nsame\n\n## Log\nsame\n\n# End\nkeep' });

      const updated = text(await writeById(client, { note: note.id, section_id: await sectionIdAt(client, note.id, 1), content: 'rewritten', expected_rev: note.rev }));

      expect(updated.rev).toBe(note.rev + 1);
      expect(await bodyOf(client, note.id)).toBe('## Log\nsame\n\n## Log\nrewritten\n\n# End\nkeep');
    });

    it.each([
      ['both heading and section_id', { heading: 'Log', section_id: 'x' }],
      ['neither heading nor section_id', {}],
    ])('refuses %s', async (_label, target) => {
      const client = await connect(scopedToken);
      const note = await createNote(client);

      const result = await client.callTool({ name: 'update_note_section', arguments: { note: note.id, ...target, content: 'x', expected_rev: note.rev } });

      expect(errorText(result)).toBe('error invalid_body: pass exactly one of heading or section_id (retry: never)');
      expect(await bodyOf(client, note.id)).toBe('## Log\nentry 1');
    });

    it('refuses an unknown id', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);

      const result = await writeById(client, { note: note.id, section_id: 'nope', content: 'x', expected_rev: note.rev });

      expect(errorText(result)).toContain('error invalid_body: section_id matches no section');
      expect(await bodyOf(client, note.id)).toBe('## Log\nentry 1');
    });

    it('refuses the id of a section changed since it was read, at the current rev', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);
      const sectionId = await sectionIdAt(client, note.id, 0);
      const appended = text(await client.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'entry 2' } }));

      const result = await writeById(client, { note: note.id, section_id: sectionId, content: 'x', expected_rev: appended.rev });

      expect(errorText(result)).toContain('error invalid_body: section_id matches no section');
      expect(await bodyOf(client, note.id)).toContain('entry 2');
    });

    it('refuses with stale_revision when the section changed since a stale rev', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);
      const sectionId = await sectionIdAt(client, note.id, 0);
      await client.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'entry 2' } });

      const result = await writeById(client, { note: note.id, section_id: sectionId, content: 'x', expected_rev: note.rev });

      expect(errorText(result)).toMatch(/^error stale_revision: .*current rev: 2\. /);
      expect(await bodyOf(client, note.id)).toContain('entry 2');
    });

    it('refuses a stale write when an identical twin of the section is gone', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\nsame\n\n## Log\nsame' });
      const firstId = await sectionIdAt(client, note.id, 0);
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: '## Log\nsame', expected_rev: note.rev } });

      const result = await writeById(client, { note: note.id, section_id: firstId, content: 'x', expected_rev: note.rev });

      expect(errorText(result)).toContain('error stale_revision:');
      expect(await bodyOf(client, note.id)).toBe('## Log\nsame');
    });

    it('never merges a stale write by id, even when its section is untouched', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## A\none\n\n## B\ntwo' });
      const sectionId = await sectionIdAt(client, note.id, 1);
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: '## A\nchanged\n\n## B\ntwo', expected_rev: note.rev } });

      const result = await writeById(client, { note: note.id, section_id: sectionId, content: 'x', expected_rev: note.rev });

      expect(errorText(result)).toBe('error stale_revision: the note revision is stale, current rev: 2. Call list_note_sections again, then write with its section_id and contentRev. (retry: after_refresh)');
      expect(await bodyOf(client, note.id)).toBe('## A\nchanged\n\n## B\ntwo');
    });

    it('never writes under another folder after the folders are reordered', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '# Alice\n## Statut\nEn attente\n# Bob\n## Statut\nEn attente' });
      const aliceId = await sectionIdAt(client, note.id, 0);
      const reordered = '# Bob\n## Statut\nEn attente\n# Alice\n## Statut\nValidé';
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: reordered, expected_rev: note.rev } });

      const result = await writeById(client, { note: note.id, section_id: aliceId, content: 'Refusé', expected_rev: note.rev });

      expect(errorText(result)).toContain('error stale_revision:');
      expect(await bodyOf(client, note.id)).toBe(reordered);
    });

    it('never writes under another folder with an old id and the new rev', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '# Alice\n## Statut\nEn attente\n# Bob\n## Statut\nEn attente' });
      const aliceId = await sectionIdAt(client, note.id, 0);
      const reordered = '# Bob\n## Statut\nEn attente\n# Alice\n## Statut\nValidé';
      const moved = text(await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: reordered, expected_rev: note.rev } }));

      const result = await writeById(client, { note: note.id, section_id: aliceId, content: 'Refusé', expected_rev: moved.rev });

      expect(errorText(result)).toContain('error invalid_body: section_id matches no section');
      expect(await bodyOf(client, note.id)).toBe(reordered);
    });

    it('refuses an old id with the new rev after an identical twin is prepended under the same heading', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '# Team\n## Status\nPending' });
      const oldId = await sectionIdAt(client, note.id, 0);
      const twinned = '# Team\n## Status\nPending\n## Status\nPending';
      const moved = text(await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: twinned, expected_rev: note.rev } }));

      const result = await writeById(client, { note: note.id, section_id: oldId, content: 'Done', expected_rev: moved.rev });

      expect(errorText(result)).toBe('error invalid_body: section_id matches no section of this revision: an id is valid only for the contentRev it was listed with; call list_note_sections again (retry: never)');
      expect(await bodyOf(client, note.id)).toBe(twinned);
    });

    it('refuses another project\'s note exactly like a missing one', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const sectionId = await sectionIdAt(owner, note.id, 0);
      const stranger = await connect(otherToken);

      const strangerResult = await writeById(stranger, { note: note.id, section_id: sectionId, content: 'x', expected_rev: note.rev });
      const missingResult = await writeById(stranger, { note: 'does-not-exist', section_id: sectionId, content: 'x', expected_rev: 1 });

      expect(errorText(strangerResult)).toContain('error note_not_found:');
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
    });

    it('refuses content that would change the section structure', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);

      const result = await writeById(client, { note: note.id, section_id: await sectionIdAt(client, note.id, 0), content: 'x\n## Another', expected_rev: note.rev });

      expect(errorText(result)).toBe('error invalid_body: content would change the section structure (retry: never)');
      expect(await bodyOf(client, note.id)).toBe('## Log\nentry 1');
    });

    it.each([
      ['a table followed by a # heading with a pipe', 'a | b\n--- | ---\n1 | 2', '\n\n# Budget | 2026'],
      ['a list item followed by an indented # heading', '- item', '\n\n # Title\n\nafter'],
      ['a table with a list-like row and a quote', 'a | b\n--- | ---\n- item | x\n> keep', ''],
      ['a bullet list then an ordered list', '- a\n- b\n\n1. Deploy\n2. Check', ''],
      ['a reference definition followed by prose', '[x]:\n  https://example.org\nDeploy only after approval.', ''],
    ])('keeps %s whole inside its section, moving nothing outside', async (_label, sectionContent, afterSection) => {
      const client = await connect(scopedToken);
      const before = '# Doc\nintro\n\n## Target\n';
      const after = `${afterSection}\n\n## Next\nkeep\n`;
      const note = await createNote(client, { body_md: `${before}${sectionContent}${after}` });
      const sectionId = await sectionIdAt(client, note.id, 0);

      await writeById(client, { note: note.id, section_id: sectionId, content: `${sectionContent}\nadded`, expected_rev: note.rev });

      expect(await bodyOf(client, note.id)).toBe(`${before}${sectionContent}\nadded${after}`);
    });
  });

  const NO_PROJECT_REFUSAL = 'error project_not_found: this session has no project';

  describe('add_note_section', () => {
    const addTo = (client: Client, note: string, content = 'two') =>
      client.callTool({ name: 'add_note_section', arguments: { note, heading: 'Log', content } });

    it('adds a new ## section at the end, under an existing title too', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## Log\none' });

      const updated = text(await addTo(client, note.id));

      expect(updated.rev).toBe(note.rev + 1);
      expect(await bodyOf(client, note.id)).toBe('## Log\none\n\n## Log\ntwo');
    });

    it('refuses content that would change the section structure', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);

      const result = await addTo(client, note.id, 'x\n## Another');

      expect(errorText(result)).toBe('error invalid_body: content would change the section structure (retry: never)');
      expect(await bodyOf(client, note.id)).toBe('## Log\nentry 1');
    });

    it('refuses another project\'s note exactly like a missing one', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const stranger = await connect(otherToken);

      const strangerResult = await addTo(stranger, note.id);
      const missingResult = await addTo(stranger, 'does-not-exist');

      expect(errorText(strangerResult)).toContain('error note_not_found:');
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
      expect(await bodyOf(owner, note.id)).toBe('## Log\nentry 1');
    });

    it('refuses a session with no project', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);

      const result = await addTo(await connect(unscopedToken), note.id);

      expect(errorText(result)).toContain(NO_PROJECT_REFUSAL);
      expect(await bodyOf(owner, note.id)).toBe('## Log\nentry 1');
    });
  });

  describe('delete_note_section', () => {
    const deleteFrom = (client: Client, args: { note: string; section_id: string; expected_content_rev: number }) =>
      client.callTool({ name: 'delete_note_section', arguments: args });
    const firstSectionIdOf = async (client: Client, note: string): Promise<string> => (await listSectionsOf(client, note)).sections[0].section_id;

    it('removes one section and nothing else', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## A\none\n\n## B\ntwo' });

      const updated = text(await deleteFrom(client, { note: note.id, section_id: await firstSectionIdOf(client, note.id), expected_content_rev: note.rev }));

      expect(updated.rev).toBe(note.rev + 1);
      expect(await bodyOf(client, note.id)).toBe('## B\ntwo');
    });

    it('never merges a stale delete, even when its section is untouched', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client, { body_md: '## A\none\n\n## B\ntwo' });
      const sectionId = await firstSectionIdOf(client, note.id);
      await client.callTool({ name: 'update_note', arguments: { note: note.id, body_md: '## A\none\n\n## B\nchanged', expected_rev: note.rev } });

      const result = await deleteFrom(client, { note: note.id, section_id: sectionId, expected_content_rev: note.rev });

      expect(errorText(result)).toBe('error stale_revision: the note revision is stale, current rev: 2. Call list_note_sections again, then write with its section_id and contentRev. (retry: after_refresh)');
      expect(await bodyOf(client, note.id)).toBe('## A\none\n\n## B\nchanged');
    });

    it('refuses an id that is not of the current revision', async () => {
      const client = await connect(scopedToken);
      const note = await createNote(client);
      const oldId = await firstSectionIdOf(client, note.id);
      const appended = text(await client.callTool({ name: 'append_to_note', arguments: { note: note.id, content: 'entry 2' } }));

      const result = await deleteFrom(client, { note: note.id, section_id: oldId, expected_content_rev: appended.rev });

      expect(errorText(result)).toContain('error invalid_body: section_id matches no section');
      expect(await bodyOf(client, note.id)).toContain('entry 2');
    });

    it('refuses another project\'s note exactly like a missing one', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const sectionId = await firstSectionIdOf(owner, note.id);
      const stranger = await connect(otherToken);

      const strangerResult = await deleteFrom(stranger, { note: note.id, section_id: sectionId, expected_content_rev: note.rev });
      const missingResult = await deleteFrom(stranger, { note: 'does-not-exist', section_id: sectionId, expected_content_rev: 1 });

      expect(errorText(strangerResult)).toContain('error note_not_found:');
      expect(errorText(strangerResult)).toBe(errorText(missingResult));
      expect(await bodyOf(owner, note.id)).toBe('## Log\nentry 1');
    });

    it('refuses a session with no project', async () => {
      const owner = await connect(scopedToken);
      const note = await createNote(owner);
      const sectionId = await firstSectionIdOf(owner, note.id);

      const result = await deleteFrom(await connect(unscopedToken), { note: note.id, section_id: sectionId, expected_content_rev: note.rev });

      expect(errorText(result)).toContain(NO_PROJECT_REFUSAL);
      expect(await bodyOf(owner, note.id)).toBe('## Log\nentry 1');
    });
  });
});
