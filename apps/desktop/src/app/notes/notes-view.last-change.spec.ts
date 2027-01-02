import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { BehaviorSubject, Subject } from 'rxjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { DirectoryOpener } from './directory-opener';
import { NotesViewComponent } from './notes-view.component';
import { aNoteSummary, aNoteVersion, aNoteView } from './notes.fixtures';
import type { NoteChangeEvent, NoteView } from '@openfleet/shared';

const page = <T>(items: T[]) => ({ items, total: items.length, limit: 200, offset: 0 });
const fileNote = (rev: number, bodyMd: string): NoteView =>
  aNoteView({ id: 'n1', projectId: 'p1', rev, bodyMd, fileBacked: true, docsRelativePath: 'specs/daemon-protocol.md' });

async function renderView({ author = 'Nori · T7' as string | null, isOpenerAvailable = false, firstAuthorResponse = null as Promise<string> | null } = {}) {
  const versions = author === null ? [] : [aNoteVersion({ rev: 1, author })];
  const api = {
    listProjects: vi.fn().mockResolvedValue(page([{ id: 'p1', name: 'OpenFleet', docsFolderPath: '/docs/openfleet' }])),
    listNotes: vi.fn().mockResolvedValue(page([aNoteSummary({ id: 'n1', folder: 'specs', fileBacked: true })])),
    getNote: vi.fn().mockResolvedValue(fileNote(1, 'Original body')),
    listNoteVersions: vi.fn(() => Promise.resolve(page(versions))),
    noteRevisionAuthor: vi.fn((_project: string, _note: string, rev: number) =>
      Promise.resolve(versions.find((version) => version.rev === rev)?.author ?? '')),
  };
  if (firstAuthorResponse) api.noteRevisionAuthor.mockReturnValueOnce(firstAuthorResponse);
  const noteChanges = new Subject<NoteChangeEvent>();
  const opener = { isAvailable: isOpenerAvailable, open: vi.fn().mockResolvedValue(undefined) };
  const { fixture } = await render(NotesViewComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: api },
      { provide: FleetEventsService, useValue: fakeFleetEvents({ noteChanges }) },
      { provide: DirectoryOpener, useValue: opener },
      { provide: ActivatedRoute, useValue: { queryParamMap: new BehaviorSubject(convertToParamMap({})) } },
    ],
  });
  await screen.findByText('Original body');

  const writeRevisionTwo = (revisionAuthor: string, { updatedAt = new Date().toISOString() } = {}) => {
    versions.push(aNoteVersion({ id: 'version-2', rev: 2, author: revisionAuthor }));
    api.getNote.mockResolvedValue({ ...fileNote(2, 'Fresh body'), updatedAt });
    noteChanges.next({ type: 'note.updated', noteId: 'n1', projectId: 'p1', rev: 2, source: 'file' });
  };
  return { api, fixture, opener, writeRevisionTwo };
}

const lastChange = () => screen.getByTestId('note-editor-last-change');

describe('NotesViewComponent last change', () => {
  it('names who wrote the revision on screen', async () => {
    await renderView();

    await vi.waitFor(() => expect(lastChange()).toHaveTextContent('Last change · Nori · T7 · rev 1'));
  });

  it('names no author when the history does not hold the revision', async () => {
    const { api } = await renderView({ author: null });

    await vi.waitFor(() => expect(api.noteRevisionAuthor).toHaveBeenCalled());

    expect(lastChange()).toHaveTextContent('Last change · rev 1');
  });

  it('explains an update that came from disk and opens History from the notice', async () => {
    const { writeRevisionTwo } = await renderView();

    writeRevisionTwo('disk');

    const notice = await screen.findByText(/The file changed outside the app/);
    expect(notice).toBeInTheDocument();
    expect(screen.getByTestId('note-updated-notice')).toHaveTextContent('Updated from disk');
    await userEvent.click(screen.getByRole('button', { name: 'Show in History' }));
    expect(screen.getByRole('button', { name: 'History' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('tells the reader that earlier versions are kept after a disk change', async () => {
    const { writeRevisionTwo } = await renderView();

    writeRevisionTwo('disk');
    await screen.findByRole('button', { name: 'Show in History' });

    expect(screen.getByTestId('note-updated-notice')).toHaveTextContent(
      'The file changed outside the app. A new revision was added to History; earlier versions are kept.',
    );
  });

  it('says how long ago the file changed, and keeps counting', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const { writeRevisionTwo } = await renderView();

    writeRevisionTwo('disk', { updatedAt: new Date(Date.now() - 2 * 60_000).toISOString() });
    await screen.findByRole('button', { name: 'Show in History' });

    expect(screen.getByTestId('note-updated-notice')).toHaveTextContent('Updated from disk · 2 min ago');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.getByTestId('note-updated-notice')).toHaveTextContent('Updated from disk · 3 min ago');
  });

  it('keeps the plain notice for an update written by an agent', async () => {
    const { writeRevisionTwo } = await renderView();

    writeRevisionTwo('Gimli · T6');

    await vi.waitFor(() => expect(lastChange()).toHaveTextContent('Gimli · T6 · rev 2'));
    expect(screen.getByTestId('note-updated-notice')).toHaveTextContent('This note was updated');
    expect(screen.queryByRole('button', { name: 'Show in History' })).not.toBeInTheDocument();
  });

  it('keeps the disk explanation when the author of an older revision arrives late', async () => {
    let answerRevisionOne: (author: string) => void = () => undefined;
    const lateAuthor = new Promise<string>((resolve) => (answerRevisionOne = resolve));
    const { fixture, writeRevisionTwo } = await renderView({ firstAuthorResponse: lateAuthor });
    writeRevisionTwo('disk');
    await screen.findByRole('button', { name: 'Show in History' });

    answerRevisionOne('Nori · T7');
    await lateAuthor;
    await fixture.whenStable();

    expect(screen.getByRole('button', { name: 'Show in History' })).toBeInTheDocument();
    expect(lastChange()).toHaveTextContent('disk · rev 2');
  });

  it('opens the folder of the file from its path', async () => {
    const { opener } = await renderView({ isOpenerAvailable: true });

    await userEvent.click(screen.getByRole('button', { name: 'file · specs/daemon-protocol.md' }));

    expect(opener.open).toHaveBeenCalledWith('/docs/openfleet/specs');
  });

  it('shows the path as plain text where no folder can be opened', async () => {
    await renderView();

    expect(screen.getByTestId('note-editor-path')).toHaveTextContent('specs/daemon-protocol.md');
    expect(screen.queryByRole('button', { name: 'file · specs/daemon-protocol.md' })).not.toBeInTheDocument();
  });
});
