import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateNoteRequestSchema, RestoreNoteRequestSchema, UpdateNoteRequestSchema, MAX_NOTE_PAGE_LIMIT, pageQuerySchema } from '@openfleet/shared';
import { FleetApiService } from './fleet-api.service';

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response;
}

describe('FleetApiService notes', () => {
  let api: FleetApiService;
  let fetchMock: ReturnType<typeof vi.fn>;

  function lastRequest() {
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return { url: new URL(url), init };
  }

  function sentBody() {
    return JSON.parse(lastRequest().init.body as string);
  }

  function sentQuery() {
    return Object.fromEntries(lastRequest().url.searchParams);
  }

  beforeEach(() => {
    api = new FleetApiService();
    fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists the projects the notes are scoped to', async () => {
    const page = { items: [{ id: 'p1', name: 'OpenFleet', docsFolderPath: '/docs' }], total: 1, limit: 100, offset: 0 };
    fetchMock.mockResolvedValue(jsonResponse(200, page));

    await expect(api.listProjects()).resolves.toMatchObject({ items: page.items, total: page.total });

    expect(lastRequest().url.pathname).toBe('/api/projects');
    expect(lastRequest().init.method ?? 'GET').toBe('GET');
  });

  it('lists the notes of a project', async () => {
    await api.listNotes('p 1');

    expect(lastRequest().url.pathname).toBe('/api/notes');
    expect(lastRequest().url.searchParams.get('projectId')).toBe('p 1');
  });

  it('asks for a given page of notes', async () => {
    await api.listNotes('p1', { limit: 200, offset: 400 });

    expect(pageQuerySchema(MAX_NOTE_PAGE_LIMIT).parse(sentQuery())).toEqual({ limit: 200, offset: 400 });
  });

  it('sends no paging parameter when none is asked for', async () => {
    await api.listNotes('p1');

    expect(lastRequest().url.searchParams.has('limit')).toBe(false);
    expect(lastRequest().url.searchParams.has('offset')).toBe(false);
  });

  it('lists every note of one docs folder, page after page', async () => {
    const noteNamed = (id: string) => ({ id, folder: 'specs' });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { items: [noteNamed('n1'), noteNamed('n2')], total: 3 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [noteNamed('n3')], total: 3 }));

    const page = await api.listNotesInFolder('p1', 'specs');

    expect(page.items.map((note) => note.id)).toEqual(['n1', 'n2', 'n3']);
    expect(sentQuery()).toMatchObject({ projectId: 'p1', folder: 'specs', offset: '2' });
  });

  it('asks for a given page of projects', async () => {
    await api.listProjects({ limit: 200, offset: 200 });

    expect(lastRequest().url.pathname).toBe('/api/projects');
    expect(pageQuerySchema(MAX_NOTE_PAGE_LIMIT).parse(sentQuery())).toEqual({ limit: 200, offset: 200 });
  });

  it('asks for a given page of versions', async () => {
    await api.listNoteVersions('p1', 'n1', { limit: 200, offset: 200 });

    expect(lastRequest().url.searchParams.get('projectId')).toBe('p1');
    expect(pageQuerySchema(MAX_NOTE_PAGE_LIMIT).parse(sentQuery())).toEqual({ limit: 200, offset: 200 });
  });

  it('reads one note within its project', async () => {
    await api.getNote('p1', 'n/1');

    expect(lastRequest().url.pathname).toBe('/api/notes/n%2F1');
    expect(lastRequest().url.searchParams.get('projectId')).toBe('p1');
  });

  it('creates a note with a POST carrying the project in the body', async () => {
    await api.createNote({ projectId: 'p1', title: 'voice', bodyMd: 'hello' });

    expect(lastRequest().url.pathname).toBe('/api/notes');
    expect(lastRequest().init.method).toBe('POST');
    expect(CreateNoteRequestSchema.parse(sentBody())).toEqual({ projectId: 'p1', title: 'voice', bodyMd: 'hello' });
  });

  it('updates a note with the project and the revision the user last saw in the body', async () => {
    await api.updateNote('p1', 'n1', { expectedRev: 3, bodyMd: 'new body' });

    expect(lastRequest().url.pathname).toBe('/api/notes/n1');
    expect(lastRequest().init.method).toBe('PATCH');
    expect(UpdateNoteRequestSchema.parse(sentBody())).toEqual({ projectId: 'p1', expectedRev: 3, bodyMd: 'new body' });
  });

  it('reports a stale revision as a 409 the caller can recognise', async () => {
    fetchMock.mockResolvedValue(jsonResponse(409, { error: 'stale_revision', currentRev: 5 }));

    await expect(api.updateNote('p1', 'n1', { expectedRev: 3, bodyMd: 'x' })).rejects.toMatchObject({ status: 409, code: 'stale_revision' });
  });

  it('lists the versions of a note', async () => {
    await api.listNoteVersions('p1', 'n1');

    expect(lastRequest().url.pathname).toBe('/api/notes/n1/versions');
    expect(lastRequest().url.searchParams.get('projectId')).toBe('p1');
  });

  it('names the author of one revision by reading only that revision', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [{ rev: 3, author: 'disk' }] }));

    await expect(api.noteRevisionAuthor('p1', 'n1', 3)).resolves.toBe('disk');

    expect(sentQuery()).toEqual({ projectId: 'p1', limit: '1', offset: '2' });
  });

  it('names no author when the history does not hold the revision', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [{ rev: 4, author: 'You' }] }));

    await expect(api.noteRevisionAuthor('p1', 'n1', 3)).resolves.toBe('');
  });

  it('restores a version by its revision', async () => {
    await api.restoreNoteVersion('p1', 'n1', { rev: 2, expectedRev: 4 });

    expect(lastRequest().url.pathname).toBe('/api/notes/n1/restore');
    expect(lastRequest().init.method).toBe('POST');
    expect(RestoreNoteRequestSchema.parse(sentBody())).toEqual({ projectId: 'p1', rev: 2, expectedRev: 4 });
  });
});
