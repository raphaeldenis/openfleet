import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { DirectoryOpener } from './directory-opener';
import { NotesViewComponent } from './notes-view.component';
import { aNoteSummary, aNoteVersion, aNoteView } from './notes.fixtures';
import type { NoteSummary, NoteVersionSummary, NoteView, Project } from '@openfleet/shared';

const OPENFLEET: Project = { id: 'p1', name: 'OpenFleet', docsFolderPath: '/Users/me/docs' };
const OTHER: Project = { id: 'p2', name: 'Other', docsFolderPath: null };

const NOTE_SUMMARIES: Record<string, NoteSummary[]> = {
  p1: [aNoteSummary({ id: 'n1', title: 'daemon-protocol', rev: 3 }), aNoteSummary({ id: 'n2', title: 'voice' })],
  p2: [aNoteSummary({ id: 'n9', title: 'other-note' })],
};

const NOTE_VIEWS: Record<string, NoteView> = {
  n1: aNoteView({ id: 'n1', title: 'daemon-protocol', rev: 3, bodyMd: 'Original body' }),
  n2: aNoteView({ id: 'n2', title: 'voice', bodyMd: 'Voice body' }),
  n9: aNoteView({ id: 'n9', title: 'other-note', projectId: 'p2', bodyMd: 'Other body' }),
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
};
const page = <T>(items: T[]) => ({ items, total: items.length, limit: 100, offset: 0 });

function fakeApi(overrides: Record<string, unknown> = {}) {
  return {
    listProjects: vi.fn().mockResolvedValue(page([OPENFLEET, OTHER])),
    listNotes: vi.fn((projectId: string) => Promise.resolve(page(NOTE_SUMMARIES[projectId] ?? []))),
    getNote: vi.fn((_projectId: string, noteId: string) => Promise.resolve(NOTE_VIEWS[noteId])),
    createNote: vi.fn().mockResolvedValue(aNoteView({ id: 'new', title: 'Untitled note', bodyMd: '' })),
    updateNote: vi.fn().mockResolvedValue(aNoteView({ id: 'n1', rev: 6, bodyMd: 'updated' })),
    listNoteVersions: vi.fn().mockResolvedValue(page([aNoteVersion({ id: 'v1', rev: 1 }), aNoteVersion({ id: 'v2', rev: 2 })])),
    restoreNoteVersion: vi.fn().mockResolvedValue(aNoteView({ id: 'n1', rev: 4, bodyMd: 'Restored body' })),
    ...overrides,
  };
}

function fakeOpener(isAvailable = true) {
  return { isAvailable, open: vi.fn().mockResolvedValue(undefined) };
}

async function renderView(options: { api?: ReturnType<typeof fakeApi>; opener?: ReturnType<typeof fakeOpener>; queryParams?: Record<string, string> } = {}) {
  const api = options.api ?? fakeApi();
  const opener = options.opener ?? fakeOpener();
  const queryParamMap = new BehaviorSubject(convertToParamMap(options.queryParams ?? {}));
  await render(NotesViewComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: api },
      { provide: DirectoryOpener, useValue: opener },
      { provide: ActivatedRoute, useValue: { queryParamMap } },
    ],
  });
  const navigateTo = (queryParams: Record<string, string>) => queryParamMap.next(convertToParamMap(queryParams));
  return { api, opener, navigateTo };
}

const editorTitle = () => screen.findByTestId('note-editor-title');

describe('NotesViewComponent', () => {
  describe('loading', () => {
    it('user sees skeleton bars while the project list is loading', async () => {
      await renderView({ api: fakeApi({ listProjects: vi.fn(() => new Promise(() => undefined)) }) });

      expect(screen.getAllByTestId('note-skeleton-bar')).toHaveLength(6);
    });
  });

  describe('projects', () => {
    it('user is told when there is no project yet', async () => {
      await renderView({ api: fakeApi({ listProjects: vi.fn().mockResolvedValue(page([])) }) });

      expect(await screen.findByTestId('notes-no-project')).toBeInTheDocument();
    });

    it('the first project is selected by default and its first note is open', async () => {
      const { api } = await renderView();

      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
      expect(api.listNotes).toHaveBeenCalledWith('p1', { limit: 200, offset: 0 });
      expect(screen.getByTestId('notes-project-select')).toHaveValue('p1');
    });

    it('a projectId in the URL overrides the default project', async () => {
      const { api } = await renderView({ queryParams: { projectId: 'p2' } });

      expect(await editorTitle()).toHaveTextContent('other-note');
      expect(api.listNotes).toHaveBeenCalledWith('p2', { limit: 200, offset: 0 });
      expect(api.listNotes).not.toHaveBeenCalledWith('p1', expect.anything());
    });

    it('a noteId in the URL opens that note instead of the first one', async () => {
      await renderView({ queryParams: { projectId: 'p1', noteId: 'n2' } });

      expect(await editorTitle()).toHaveTextContent('voice');
    });

    it('a noteId that is not a note of the project says the note is not found and opens nothing', async () => {
      const { api } = await renderView({ queryParams: { projectId: 'p1', noteId: 'n9' } });

      expect(await screen.findByTestId('note-not-found')).toBeInTheDocument();
      expect(screen.queryByTestId('note-editor-title')).not.toBeInTheDocument();
      expect(api.getNote).not.toHaveBeenCalled();
    });

    it('labels an unknown note "Note not found" after reloading the list once', async () => {
      const { api } = await renderView({ queryParams: { projectId: 'p1', noteId: 'gone' } });

      expect(await screen.findByText('Note not found', { exact: true })).toBeVisible();
      expect(api.listNotes).toHaveBeenCalledTimes(2);
    });

    it('opens a linked note that was created while the view was open', async () => {
      const api = fakeApi();
      const { navigateTo } = await renderView({ api, queryParams: { projectId: 'p1' } });
      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
      api.listNotes.mockResolvedValue(page([...NOTE_SUMMARIES['p1']!, aNoteSummary({ id: 'n3', title: 'fresh' })]));
      api.getNote.mockResolvedValue(aNoteView({ id: 'n3', title: 'fresh' }));

      navigateTo({ projectId: 'p1', noteId: 'n3' });

      await waitFor(() => expect(screen.getByTestId('note-editor-title')).toHaveTextContent('fresh'));
      expect(screen.queryByTestId('note-not-found')).not.toBeInTheDocument();
    });

    it('opens a linked note that the first list does not hold yet', async () => {
      const api = fakeApi();
      api.listNotes.mockResolvedValueOnce(page([NOTE_SUMMARIES['p1']![0]!]));

      await renderView({ api, queryParams: { projectId: 'p1', noteId: 'n2' } });

      expect(await editorTitle()).toHaveTextContent('voice');
    });

    it('ignores the answer of an earlier visit to the same link', async () => {
      const api = fakeApi();
      const { navigateTo } = await renderView({ api, queryParams: { projectId: 'p1' } });
      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
      const answers: ((value: unknown) => void)[] = [];
      api.listNotes.mockImplementation(() => new Promise((resolve) => answers.push(resolve as (value: unknown) => void)));
      for (const [visit, noteId] of ['n3', 'gone', 'n3'].entries()) {
        navigateTo({ projectId: 'p1', noteId });
        await waitFor(() => expect(answers).toHaveLength(visit + 1));
      }
      api.getNote.mockResolvedValue(aNoteView({ id: 'n3', title: 'fresh' }));

      answers[0]!(page(NOTE_SUMMARIES['p1']!));
      await new Promise((resolve) => setTimeout(resolve));
      answers[2]!(page([...NOTE_SUMMARIES['p1']!, aNoteSummary({ id: 'n3', title: 'fresh' })]));

      await waitFor(() => expect(screen.getByTestId('note-editor-title')).toHaveTextContent('fresh'));
      expect(screen.queryByTestId('note-not-found')).not.toBeInTheDocument();
    });

    it('opens a valid link after the list could not be reloaded for another one', async () => {
      const api = fakeApi();
      const { navigateTo } = await renderView({ api, queryParams: { projectId: 'p1' } });
      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
      api.listNotes.mockRejectedValueOnce(new Error('offline'));
      navigateTo({ projectId: 'p1', noteId: 'gone' });
      await screen.findByTestId('note-error');

      navigateTo({ projectId: 'p1', noteId: 'n2' });

      await waitFor(() => expect(screen.getByTestId('note-editor-title')).toHaveTextContent('voice'));
      expect(screen.queryByTestId('note-error')).not.toBeInTheDocument();
    });

    it('a noteId of a project that holds no note says the note is not found', async () => {
      await renderView({ api: fakeApi({ listNotes: vi.fn().mockResolvedValue(page([])) }), queryParams: { projectId: 'p1', noteId: 'n9' } });

      expect(await screen.findByTestId('note-not-found')).toBeInTheDocument();
    });

    it('user picks another note from the list and leaves the not-found state', async () => {
      await renderView({ queryParams: { projectId: 'p1', noteId: 'gone' } });
      await screen.findByTestId('note-not-found');

      await userEvent.click(screen.getByTestId('note-list-item-n2'));

      expect(await editorTitle()).toHaveTextContent('voice');
      expect(screen.queryByTestId('note-not-found')).not.toBeInTheDocument();
    });

    it('user switches project after a not-found link and sees that project’s first note', async () => {
      await renderView({ queryParams: { projectId: 'p1', noteId: 'gone' } });
      await screen.findByTestId('note-not-found');

      await userEvent.selectOptions(screen.getByTestId('notes-project-select'), 'p2');

      expect(await editorTitle()).toHaveTextContent('other-note');
      expect(screen.queryByTestId('note-not-found')).not.toBeInTheDocument();
    });

    it('the first note opens when the URL no longer names the missing note', async () => {
      const { navigateTo } = await renderView({ queryParams: { projectId: 'p1', noteId: 'gone' } });
      await screen.findByTestId('note-not-found');

      navigateTo({ projectId: 'p1' });

      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
    });

    it('a noteId that appears in the URL while the project is already shown opens that note', async () => {
      const { navigateTo } = await renderView({ queryParams: { projectId: 'p1' } });
      expect(await editorTitle()).toHaveTextContent('daemon-protocol');

      navigateTo({ projectId: 'p1', noteId: 'n2' });

      await waitFor(() => expect(screen.getByTestId('note-editor-title')).toHaveTextContent('voice'));
    });

    it('a noteId that is not a note of the shown project replaces the open note with the not-found state', async () => {
      const { api, navigateTo } = await renderView({ queryParams: { projectId: 'p1' } });
      expect(await editorTitle()).toHaveTextContent('daemon-protocol');

      navigateTo({ projectId: 'p1', noteId: 'n9' });

      expect(await screen.findByTestId('note-not-found')).toBeInTheDocument();
      expect(screen.queryByTestId('note-editor-title')).not.toBeInTheDocument();
      expect(api.getNote).not.toHaveBeenCalledWith('p1', 'n9');
    });

    it('user can switch project and sees that project’s notes', async () => {
      await renderView();
      await editorTitle();

      await userEvent.selectOptions(screen.getByTestId('notes-project-select'), 'p2');

      expect(await screen.findByTestId('note-list-item-n9')).toBeInTheDocument();
      expect(screen.queryByTestId('note-list-item-n1')).not.toBeInTheDocument();
    });
  });

  describe('default', () => {
    it('user opens another note from the list', async () => {
      const { api } = await renderView();
      await editorTitle();

      await userEvent.click(screen.getByTestId('note-list-item-n2'));

      await waitFor(() => expect(screen.getByTestId('note-editor-title')).toHaveTextContent('voice'));
      expect(api.getNote).toHaveBeenCalledWith('p1', 'n2');
    });
  });

  describe('empty', () => {
    it('user creates the first note from the empty state', async () => {
      const createdSummary = aNoteSummary({ id: 'new', title: 'Untitled note' });
      const listNotes = vi.fn().mockResolvedValueOnce(page([])).mockResolvedValue(page([createdSummary]));
      const api = fakeApi({ listNotes, getNote: vi.fn().mockResolvedValue(aNoteView({ id: 'new', title: 'Untitled note', bodyMd: '' })) });
      await renderView({ api });

      await userEvent.click(await screen.findByTestId('note-empty-create'));

      expect(api.createNote).toHaveBeenCalledWith({ projectId: 'p1', title: 'Untitled note', bodyMd: '' });
      expect(await editorTitle()).toHaveTextContent('Untitled note');
    });

    it('user creates a note from the plus button of the list', async () => {
      const { api } = await renderView();
      await editorTitle();

      await userEvent.click(screen.getByTestId('note-list-new'));

      await waitFor(() => expect(api.createNote).toHaveBeenCalledOnce());
    });
  });

  describe('error', () => {
    it('user sees why a note could not be opened and can retry', async () => {
      const getNote = vi.fn().mockRejectedValueOnce(new ApiError(500, 'GET /api/notes/n1 → 500')).mockResolvedValue(NOTE_VIEWS['n1']);
      await renderView({ api: fakeApi({ getNote }) });

      expect(await screen.findByTestId('note-error-title')).toHaveTextContent('Couldn’t open “daemon-protocol”');

      await userEvent.click(screen.getByTestId('note-error-retry'));

      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
      expect(getNote).toHaveBeenCalledTimes(2);
    });

    it('user can retry when the notes of a project could not be listed', async () => {
      const listNotes = vi.fn().mockRejectedValueOnce(new ApiError(0, 'daemon unreachable')).mockResolvedValue(page(NOTE_SUMMARIES['p1']));
      await renderView({ api: fakeApi({ listNotes }) });

      await userEvent.click(await screen.findByTestId('note-error-retry'));

      expect(await editorTitle()).toHaveTextContent('daemon-protocol');
    });
  });

  describe('open in Finder', () => {
    const failingFileBackedNote = () => {
      const summaries = [aNoteSummary({ id: 'n1', title: 'daemon-protocol', folder: 'specs', fileBacked: true })];
      return fakeApi({
        listNotes: vi.fn().mockResolvedValue(page(summaries)),
        getNote: vi.fn().mockRejectedValue(new ApiError(500, 'not valid UTF-8')),
      });
    };

    it('user opens the folder that holds the note file, not the file itself', async () => {
      const opener = fakeOpener();
      await renderView({ api: failingFileBackedNote(), opener });

      await userEvent.click(await screen.findByTestId('note-error-open-in-finder'));

      expect(opener.open).toHaveBeenCalledExactlyOnceWith('/Users/me/docs/specs');
    });

    it('user opens the docs root when the note sits at the root of the docs folder', async () => {
      const summaries = [aNoteSummary({ id: 'n1', title: 'daemon-protocol', folder: null, fileBacked: true })];
      const api = fakeApi({
        listNotes: vi.fn().mockResolvedValue(page(summaries)),
        getNote: vi.fn().mockRejectedValue(new ApiError(500, 'not valid UTF-8')),
      });
      const opener = fakeOpener();
      await renderView({ api, opener });

      await userEvent.click(await screen.findByTestId('note-error-open-in-finder'));

      expect(opener.open).toHaveBeenCalledExactlyOnceWith('/Users/me/docs');
    });

    it('the action is hidden when the project has no docs folder', async () => {
      await renderView({ api: failingFileBackedNote(), opener: fakeOpener(), queryParams: { projectId: 'p2' } });
      // the failing note belongs to the fake list of every project; project p2 has no docs folder

      await screen.findByTestId('note-error-retry');
      expect(screen.queryByTestId('note-error-open-in-finder')).not.toBeInTheDocument();
    });

    it('the action is hidden when the docs folder path is not absolute', async () => {
      const relativeDocsFolder: Project = { id: 'p1', name: 'OpenFleet', docsFolderPath: '../docs' };
      const summaries = [aNoteSummary({ id: 'n1', title: 'daemon-protocol', folder: 'specs', fileBacked: true })];
      const api = fakeApi({
        listProjects: vi.fn().mockResolvedValue(page([relativeDocsFolder])),
        listNotes: vi.fn().mockResolvedValue(page(summaries)),
        getNote: vi.fn().mockRejectedValue(new ApiError(500, 'not valid UTF-8')),
      });
      await renderView({ api });

      await screen.findByTestId('note-error-retry');
      expect(screen.queryByTestId('note-error-open-in-finder')).not.toBeInTheDocument();
    });

    it('the action is hidden when the note is not backed by a file', async () => {
      const api = fakeApi({
        listNotes: vi.fn().mockResolvedValue(page([aNoteSummary({ id: 'n1', title: 'daemon-protocol', fileBacked: false })])),
        getNote: vi.fn().mockRejectedValue(new ApiError(500, 'boom')),
      });
      await renderView({ api });

      await screen.findByTestId('note-error-retry');
      expect(screen.queryByTestId('note-error-open-in-finder')).not.toBeInTheDocument();
    });

    it('the action is hidden when the app cannot open folders', async () => {
      await renderView({ api: failingFileBackedNote(), opener: fakeOpener(false) });

      await screen.findByTestId('note-error-retry');
      expect(screen.queryByTestId('note-error-open-in-finder')).not.toBeInTheDocument();
    });
  });

  describe('history', () => {
    it('user opens the history and restores a version onto the note', async () => {
      const { api } = await renderView();
      await editorTitle();

      await userEvent.click(screen.getByTestId('note-editor-history-toggle'));
      await userEvent.click(await screen.findByTestId('note-history-version-1'));
      await userEvent.click(screen.getByTestId('note-history-restore'));

      expect(api.listNoteVersions).toHaveBeenCalledWith('p1', 'n1', { limit: 200, offset: 0 });
      expect(api.restoreNoteVersion).toHaveBeenCalledWith('p1', 'n1', { rev: 1, expectedRev: 3 });
      await waitFor(() => expect(screen.getByTestId('note-editor-body')).toHaveTextContent('Restored body'));
    });

    it('the history panel sits below the full-width note header, inside the note pane', async () => {
      await renderView();
      const title = await editorTitle();

      await userEvent.click(screen.getByTestId('note-editor-history-toggle'));
      const history = (await screen.findByTestId('note-history-restore')).closest<HTMLElement>('of-note-history')!;

      const notePane = title.closest<HTMLElement>('of-note-editor')!;
      expect(notePane).toContainElement(history);
      expect(title.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(title).toBeVisible();
      expect(history).toBeVisible();
    });

    it('user cannot restore the same version twice in a row', async () => {
      await renderView();
      await editorTitle();
      await userEvent.click(screen.getByTestId('note-editor-history-toggle'));
      await userEvent.click(await screen.findByTestId('note-history-version-1'));
      await userEvent.click(screen.getByTestId('note-history-restore'));
      await waitFor(() => expect(screen.getByTestId('note-editor-body')).toHaveTextContent('Restored body'));

      expect(screen.getByTestId('note-history-restore')).toBeDisabled();
    });

    it('user closes the history by clicking the toggle again', async () => {
      await renderView();
      await editorTitle();

      await userEvent.click(screen.getByTestId('note-editor-history-toggle'));
      await screen.findByTestId('note-history-restore');
      await userEvent.click(screen.getByTestId('note-editor-history-toggle'));

      expect(screen.queryByTestId('note-history-restore')).not.toBeInTheDocument();
    });
  });

  describe('conflict', () => {
    async function renderConflictOnRestore({ versions, restoreAnyway }: { versions?: NoteVersionSummary[]; restoreAnyway?: () => Promise<NoteView> } = {}) {
      const latest = aNoteView({ id: 'n1', rev: 5, bodyMd: 'Body written by another editor' });
      const getNote = vi.fn((_projectId: string, noteId: string) => Promise.resolve(getNote.mock.calls.length > 1 ? latest : NOTE_VIEWS[noteId]));
      const restoreNoteVersion = vi.fn().mockRejectedValueOnce(new ApiError(409, 'stale', 'stale_revision')).mockResolvedValue(aNoteView({ id: 'n1', rev: 6, bodyMd: 'Restored body' }));
      if (restoreAnyway) restoreNoteVersion.mockImplementation(restoreAnyway);
      const api = fakeApi({ getNote, restoreNoteVersion, ...(versions ? { listNoteVersions: vi.fn().mockResolvedValue(page(versions)) } : {}) });
      await renderView({ api });
      await editorTitle();
      await userEvent.click(screen.getByTestId('note-editor-history-toggle'));
      await userEvent.click(await screen.findByTestId('note-history-version-1'));
      await userEvent.click(screen.getByTestId('note-history-restore'));
      await screen.findByTestId('note-conflict-bar');
      return { api };
    }

    it('user sees both versions when the note changed under them', async () => {
      await renderConflictOnRestore();

      expect(screen.getByTestId('note-conflict-ours')).toHaveTextContent('Original body');
      expect(screen.getByTestId('note-conflict-theirs')).toHaveTextContent('Body written by another editor');
    });

    it('user keeps the current note when a restore conflicts: the other editor’s save survives and nothing is written', async () => {
      const { api } = await renderConflictOnRestore();

      await userEvent.click(screen.getByTestId('note-conflict-keep-current'));

      await waitFor(() => expect(screen.getByTestId('note-editor-body')).toHaveTextContent('Body written by another editor'));
      expect(api.updateNote).not.toHaveBeenCalled();
      expect(api.restoreNoteVersion).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('note-conflict-bar')).not.toBeInTheDocument();
    });

    it('user cannot merge when the conflict comes from a restore', async () => {
      await renderConflictOnRestore();

      expect(screen.queryByTestId('note-conflict-merge')).not.toBeInTheDocument();
    });

    it('user sees the name of the editor who saved in the meantime', async () => {
      await renderConflictOnRestore({ versions: [aNoteVersion({ id: 'v1', rev: 1 }), aNoteVersion({ id: 'v5', rev: 5, author: 'Nori · T7' })] });

      expect(screen.getByTestId('note-conflict-theirs')).toHaveTextContent('Nori · T7');
      expect(screen.getByTestId('note-conflict-message')).toHaveTextContent('Nori · T7');
    });

    it('user is not blamed on an unknown editor when the author cannot be read', async () => {
      await renderConflictOnRestore({ versions: [aNoteVersion({ id: 'v1', rev: 1 })] });

      expect(screen.getByTestId('note-conflict-theirs')).toHaveTextContent('Another editor');
    });

    it('the history cannot restore again while a restore-anyway write is in flight', async () => {
      const write = deferred<NoteView>();
      await renderConflictOnRestore({ restoreAnyway: () => write.promise });
      await userEvent.click(screen.getByTestId('note-conflict-restore'));

      await waitFor(() => expect(screen.queryByTestId('note-conflict-bar')).not.toBeInTheDocument());
      expect(screen.getByTestId('note-history-restore')).toBeDisabled();
      write.resolve(aNoteView({ id: 'n1', rev: 6, bodyMd: 'Restored body' }));
    });
  });
});
