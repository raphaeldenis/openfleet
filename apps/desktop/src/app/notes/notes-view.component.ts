import { ChangeDetectionStrategy, Component, DestroyRef, Injector, afterNextRender, computed, effect, inject, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { ApiError, FleetApiService, type PageRequest } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { ErrorLineComponent } from '../design/error-line.component';
import { tickingNowWhile } from '../design/shared-clock';
import { ageLabel } from '../design/age-label';
import { DirectoryOpener } from './directory-opener';
import { NoteConflictBannerComponent, type ConflictingVersion, type ConflictResolution } from './note-conflict-banner.component';
import { NoteEditorComponent } from './note-editor.component';
import { NO_FAILURE, failureOf, type Failure } from './note-failure';
import { NoteHistoryComponent } from './note-history.component';
import { NoteListComponent } from './note-list.component';
import { NoteStatePanelComponent } from './note-state-panel.component';
import type { NoteChangeEvent, NoteSummary, NoteVersionSummary, NoteView, Page, Project } from '@openfleet/shared';

type LoadStatus = 'loading' | 'ready' | 'error';

interface EditConflict {
  ours: string;
  theirs: ConflictingVersion;
  latest: NoteView;
  restoreRev: number;
}

interface OfferedConflict extends EditConflict {
  id: number;
}

interface ActionFailure extends Failure {
  title: string;
}

interface FailedWrite {
  ours: string;
  restoreRev: number;
}

interface WriteAttempt {
  write: () => Promise<NoteView>;
  failedWrite: FailedWrite;
}

interface KnownChange {
  noteId: string;
  rev: number;
  author: string;
}

type WriteOutcome = 'written' | 'conflicted' | 'failed' | 'abandoned';

const NEW_NOTE_TITLE = 'Untitled note';
const CONCURRENT_EDITOR = 'Another editor';
/** The author the daemon records on a revision read from a file changed outside the app. */
const DISK_AUTHOR = 'disk';
const PAGE_LIMIT = 200;
const RESTORE_FAILURE_TITLE = 'Couldn’t restore the version';
const QUIET_PERIOD_BEFORE_REFRESH_MS = 300;
const LONGEST_WAIT_BEFORE_REFRESH_MS = 2000;

/** What the events received since the last refresh say about the open note. */
interface OpenNoteSignal {
  noteId: string;
  newestRevSeen: number;
  wasDeleted: boolean;
}

const isStaleRevision = (error: unknown) => error instanceof ApiError && error.code === 'stale_revision';

async function fetchAllPages<T>(fetchPage: (request: PageRequest) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = [];
  let isLastPage = false;
  do {
    const page = await fetchPage({ limit: PAGE_LIMIT, offset: items.length });
    items.push(...page.items);
    isLastPage = page.items.length === 0 || items.length >= page.total;
  } while (!isLastPage);
  return items;
}

@Component({
  selector: 'of-notes-view',
  imports: [ErrorLineComponent, NoteListComponent, NoteEditorComponent, NoteHistoryComponent, NoteConflictBannerComponent, NoteStatePanelComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'data-testid': 'notes-view' },
  template: `
    <aside class="sidebar">
      <select class="project-select" aria-label="Project" data-testid="notes-project-select" (change)="chooseProject($any($event.target).value)">
        @for (project of projects(); track project.id) {
          <option [value]="project.id" [selected]="project.id === projectId()">{{ project.name }}</option>
        }
      </select>
      <of-note-list
        [notes]="notes()"
        [selectedId]="selectedId()"
        [hasLoaded]="notesStatus() === 'ready'"
        [canCreate]="canCreateNote()"
        [(filter)]="filter"
        (selected)="openNote($event)"
        (create)="createNote()"
      />
    </aside>

    <section class="pane">
      @if (actionFailure(); as failure) {
        <div class="action-failure" role="alert" data-testid="note-action-error">
          <of-error-line class="action-failure-title" data-testid="note-action-error-title">{{ failure.title }}</of-error-line>
          <span class="action-failure-reason" [attr.title]="failure.detail || null" data-testid="note-action-error-reason">{{ failure.reason }}</span>
          <button type="button" class="of-btn of-btn--secondary" data-testid="note-action-error-dismiss" (click)="actionFailure.set(null)">Dismiss</button>
        </div>
      }
      @if (projectsStatus() === 'loading') {
        <of-note-state-panel state="loading" />
      } @else if (projectsStatus() === 'error') {
        <of-note-state-panel state="error" title="projects" [reason]="projectsError().reason" [reasonDetail]="projectsError().detail" [canOpenInFinder]="false" (retry)="loadProjects({ focusAfterLoad: true })" />
      } @else if (projects().length === 0) {
        <div class="no-project" data-testid="notes-no-project">
          <span class="no-project-headline">No project yet</span>
          <span>Create a project first: notes belong to a project.</span>
        </div>
      } @else if (notesStatus() === 'loading') {
        <of-note-state-panel state="loading" />
      } @else if (notesStatus() === 'error') {
        <of-note-state-panel state="error" [title]="projectName()" [reason]="notesError().reason" [reasonDetail]="notesError().detail" [canOpenInFinder]="false" (retry)="loadNotes({ focusAfterLoad: true })" />
      } @else if (missingNoteId() !== null) {
        <of-note-state-panel state="not-found" />
      } @else if (notes().length === 0) {
        <of-note-state-panel state="empty" (create)="createNote()" />
      } @else if (noteStatus() === 'loading') {
        <of-note-state-panel state="loading" />
      } @else if (noteStatus() === 'error') {
        <of-note-state-panel
          state="error"
          [title]="selectedSummary()?.title ?? ''"
          [reason]="noteError().reason"
          [reasonDetail]="noteError().detail"
          [canOpenInFinder]="canOpenSelectedFolder()"
          (retry)="retryOpenNote()"
          (openInFinder)="openSelectedFolder()"
        />
      } @else if (note(); as openNote) {
        <of-note-editor [note]="openNote" [historyOpen]="historyOpen()" (historyToggle)="toggleHistory()" [lastChangeAuthor]="lastChangeAuthor()" [canRevealFile]="canOpenSelectedFolder()" (revealFile)="openSelectedFolder()">
          @if (isUpdateNoticeShown()) {
            <div class="note-updated" role="status" data-testid="note-updated-notice">
              <span class="note-updated-title"><span class="note-updated-icon" aria-hidden="true">↻</span> {{ isUpdatedFromDisk() ? 'Updated from disk · ' + diskChangeAge() : 'This note was updated' }}</span>
              @if (isUpdatedFromDisk()) {
                <span class="note-updated-reason">The file changed outside the app. A new revision was added to History; earlier versions are kept.</span>
                <button type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="showInHistory()">Show in History</button>
              }
            </div>
          }
          @for (conflict of conflicts(); track conflict.id) {
            <of-note-conflict-banner [ours]="conflict.ours" [theirs]="conflict.theirs" [restoreRev]="conflict.restoreRev" (resolve)="resolveConflict($event)" />
          }
          @if (historyOpen()) {
            <of-note-history
              [versions]="versions()"
              [currentRev]="openNote.rev"
              [isRestoreBlocked]="isRestoreBlocked()"
              [error]="versionsError().reason"
              [errorDetail]="versionsError().detail"
              (restore)="restoreVersion($event)"
              (retry)="reloadVersions()"
              (close)="closeHistory()"
            />
          }
        </of-note-editor>
      }
    </section>
  `,
  styles: `
    :host { display: flex; flex: 1; min-width: 0; min-height: 0; background: var(--bg) }
    .sidebar { display: flex; flex-direction: column; width: 15rem; flex: none; min-height: 0; border-right: 1px solid var(--line); background: var(--panel) }
    .sidebar of-note-list { flex: 1; width: auto; min-height: 0; border-right: 0 }
    .project-select {
      margin: .625rem .75rem 0; height: 1.625rem; padding: 0 .5rem; border: 1px solid var(--line); border-radius: .375rem;
      background: var(--sunk); color: var(--fg); font: inherit; font-size: .75rem;
    }
    .project-select:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem }
    .pane { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column }
    .action-failure { flex: none; display: flex; align-items: center; gap: .75rem; padding: .5rem 1.25rem; border-bottom: 1px solid var(--line); font-size: .75rem }
    .action-failure-title { font-weight: 600 }
    .action-failure-reason { flex: 1; color: var(--mut) }
    .note-updated { flex: none; display: flex; align-items: center; gap: .75rem; padding: .5rem 1.25rem; background: var(--sunk); border-bottom: 1px solid var(--line); font-size: .75rem }
    .note-updated-title { color: var(--fg); font-weight: 600 }
    .note-updated-icon { color: var(--state-generating) }
    .note-updated-reason { flex: 1; min-width: 0; color: var(--fg) }
    .no-project { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .5rem; color: var(--mut) }
    .no-project-headline { color: var(--fg); font-weight: 500 }
  `,
})
export class NotesViewComponent {
  private readonly api = inject(FleetApiService);
  private readonly opener = inject(DirectoryOpener);
  private readonly injector = inject(Injector);
  private readonly queryParams = toSignal(inject(ActivatedRoute).queryParamMap);
  private readonly editor = viewChild(NoteEditorComponent);
  private readonly list = viewChild(NoteListComponent);

  protected readonly projects = signal<readonly Project[]>([]);
  protected readonly projectsStatus = signal<LoadStatus>('loading');
  protected readonly projectsError = signal<Failure>(NO_FAILURE);
  protected readonly projectId = signal<string | null>(null);

  protected readonly notes = signal<readonly NoteSummary[]>([]);
  protected readonly notesStatus = signal<LoadStatus>('loading');
  protected readonly notesError = signal<Failure>(NO_FAILURE);
  protected readonly selectedId = signal<string | null>(null);
  protected readonly filter = signal('');
  protected readonly isCreating = signal(false);
  protected readonly actionFailure = signal<ActionFailure | null>(null);

  protected readonly note = signal<NoteView | null>(null);
  protected readonly noteStatus = signal<LoadStatus>('loading');
  protected readonly noteError = signal<Failure>(NO_FAILURE);

  protected readonly historyOpen = signal(false);
  protected readonly versions = signal<readonly NoteVersionSummary[]>([]);
  protected readonly versionsError = signal<Failure>(NO_FAILURE);
  protected readonly isRestoring = signal(false);
  private readonly conflict = signal<OfferedConflict | null>(null);
  protected readonly isRestoreBlocked = computed(() => this.isRestoring() || this.conflict() !== null);
  protected readonly conflicts = computed(() => {
    const conflict = this.conflict();
    return conflict ? [conflict] : [];
  });

  private readonly requestedProjectId = computed(() => this.queryParams()?.get('projectId') ?? null);
  private readonly requestedNoteId = computed(() => this.queryParams()?.get('noteId') ?? null);
  /** A link stops applying once the user picks a project themselves; a link to another note applies again. */
  private readonly isLinkSetAside = linkedSignal({ source: this.requestedNoteId, computation: () => false });
  protected readonly missingNoteId = signal<string | null>(null);
  private readonly project = computed(() => this.projects().find((project) => project.id === this.projectId()));
  protected readonly projectName = computed(() => this.project()?.name ?? '');
  protected readonly selectedSummary = computed(() => this.notes().find((summary) => summary.id === this.selectedId()));

  // ponytail: POSIX absolute paths only until OPENER01 registers the opener plugin and its scope; validate against that scope then
  private readonly revealableDocsFolder = computed(() => {
    const docsFolderPath = this.project()?.docsFolderPath;
    return docsFolderPath?.startsWith('/') ? docsFolderPath : null;
  });

  protected readonly canOpenSelectedFolder = computed(() => {
    const isFileBacked = this.selectedSummary()?.fileBacked === true;
    const hasDocsFolder = this.revealableDocsFolder() !== null;
    return this.opener.isAvailable && isFileBacked && hasDocsFolder;
  });

  protected readonly canCreateNote = computed(() => {
    const hasProject = this.projectId() !== null;
    const isNoteListReady = this.notesStatus() === 'ready';
    return hasProject && isNoteListReady && !this.isCreating();
  });

  private readonly fleetEvents = inject(FleetEventsService);
  private readonly isUpdateNoticeVisible = signal(false);
  protected readonly isUpdateNoticeShown = this.isUpdateNoticeVisible.asReadonly();

  private readonly latestKnownChange = signal<KnownChange | null>(null);
  protected readonly lastChangeAuthor = computed(() => {
    const change = this.latestKnownChange();
    const note = this.note();
    const isOfRevisionOnScreen = change?.noteId === note?.id && change?.rev === note?.rev;
    return isOfRevisionOnScreen ? (change?.author ?? '') : '';
  });
  protected readonly isUpdatedFromDisk = computed(() => this.lastChangeAuthor() === DISK_AUTHOR);
  private readonly isDiskNoticeShown = computed(() => this.isUpdateNoticeShown() && this.isUpdatedFromDisk());
  private readonly now = tickingNowWhile(this.isDiskNoticeShown);
  protected readonly diskChangeAge = computed(() => {
    const changedAt = this.note()?.updatedAt ?? '';
    return ageLabel(changedAt, this.now());
  });

  private latestNotesRequest = 0;
  private latestLinkLookup = 0;
  private latestVersionsRequest = 0;
  private noteSession = 0;
  private latestCreation = 0;
  private offeredConflictCount = 0;
  private latestQuietRefresh = 0;
  private quietPeriodTimer: ReturnType<typeof setTimeout> | undefined;
  private longestWaitTimer: ReturnType<typeof setTimeout> | undefined;
  private openNoteSignal: OpenNoteSignal | null = null;
  private mustRefreshOpenNote = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.cancelPendingRefresh());
    this.fleetEvents.noteChanges.pipe(takeUntilDestroyed()).subscribe((change) => this.receiveNoteChange(change));
    this.refreshWhenConnectionComesBack();
    void this.loadProjects();
    effect(() => {
      const requestedProjectId = this.requestedProjectId();
      untracked(() => this.switchToRequestedProject(requestedProjectId));
    });
    effect(() => {
      const requestedNoteId = this.requestedNoteId();
      untracked(() => this.openRequestedNote(requestedNoteId));
    });
    effect(() => {
      const shownNote = this.note();
      if (shownNote) untracked(() => void this.loadLastChangeAuthor(shownNote));
    });
  }

  private async loadLastChangeAuthor({ projectId, id: noteId, rev }: NoteView): Promise<void> {
    try {
      const author = await this.api.noteRevisionAuthor(projectId, noteId, rev);
      const isStillOnScreen = this.note()?.id === noteId && this.note()?.rev === rev;
      if (isStillOnScreen) this.latestKnownChange.set({ noteId, rev, author });
    } catch {
      // the header names no author
    }
  }

  async loadProjects({ focusAfterLoad = false } = {}): Promise<void> {
    this.projectsStatus.set('loading');
    try {
      const items = await fetchAllPages((request) => this.api.listProjects(request));
      const requestedProject = items.find((project) => project.id === this.requestedProjectId());
      this.projects.set(items);
      this.projectId.set((requestedProject ?? items[0])?.id ?? null);
      this.projectsStatus.set('ready');
    } catch (error) {
      this.projectsError.set(failureOf(error));
      this.projectsStatus.set('error');
      return;
    }
    await this.loadNotes({ focusAfterLoad });
  }

  protected chooseProject(projectId: string): void {
    this.isLinkSetAside.set(true);
    this.switchProject(projectId);
  }

  private switchProject(projectId: string): void {
    this.projectId.set(projectId);
    this.filter.set('');
    this.latestCreation += 1;
    this.isCreating.set(false);
    void this.loadNotes();
  }

  protected async loadNotes({ focusAfterLoad = false } = {}): Promise<void> {
    const projectId = this.projectId();
    if (projectId === null) return;
    const request = ++this.latestNotesRequest;
    this.notesStatus.set('loading');
    this.resetOpenNote();
    this.notes.set([]);
    this.selectedId.set(null);
    try {
      const allNotes = await fetchAllPages((page) => this.api.listNotes(projectId, page));
      if (request !== this.latestNotesRequest) return;
      this.notes.set(allNotes);
      this.notesStatus.set('ready');
      const requestedNote = allNotes.find((summary) => summary.id === this.requestedNoteId());
      const linkedNoteId = this.isLinkSetAside() ? null : this.requestedNoteId();
      const isLinkedNoteMissing = linkedNoteId !== null && !requestedNote;
      if (isLinkedNoteMissing) await this.reloadNotesThenOpen(linkedNoteId);
      const noteIdToOpen = isLinkedNoteMissing ? undefined : (requestedNote?.id ?? allNotes[0]?.id);
      if (noteIdToOpen) await this.openNote(noteIdToOpen, { focusEditor: focusAfterLoad });
      const isOpenedNoteMissingOrUnreadable = !noteIdToOpen || this.noteStatus() === 'error';
      const isStillCurrent = request === this.latestNotesRequest;
      if (focusAfterLoad && isOpenedNoteMissingOrUnreadable && isStillCurrent) this.focusListAfterRender();
    } catch (error) {
      if (request !== this.latestNotesRequest) return;
      this.notesError.set(failureOf(error));
      this.notesStatus.set('error');
    }
  }

  protected async openNote(noteId: string, { focusEditor = false } = {}): Promise<void> {
    const projectId = this.projectId();
    if (projectId === null) return;
    const isAlreadyOpenOrOpening = noteId === this.selectedId() && this.noteStatus() !== 'error';
    if (isAlreadyOpenOrOpening) return;
    const session = this.resetOpenNote();
    this.selectedId.set(noteId);
    this.noteStatus.set('loading');
    try {
      const openedNote = await this.api.getNote(projectId, noteId);
      if (!this.isCurrentSession(session)) return;
      this.note.set(openedNote);
      this.noteStatus.set('ready');
      if (focusEditor) this.focusEditorAfterRender();
    } catch (error) {
      if (!this.isCurrentSession(session)) return;
      this.showNoteError(error);
    }
  }

  protected retryOpenNote(): Promise<void> {
    const selectedId = this.selectedId();
    return selectedId === null ? Promise.resolve() : this.openNote(selectedId, { focusEditor: true });
  }

  protected async createNote(): Promise<void> {
    const projectId = this.projectId();
    if (projectId === null || this.isCreating()) return;
    const session = this.noteSession;
    const creation = ++this.latestCreation;
    const isSupersededByProjectSwitch = () => creation !== this.latestCreation;
    this.isCreating.set(true);
    this.actionFailure.set(null);
    try {
      const createdNote = await this.api.createNote({ projectId, title: NEW_NOTE_TITLE, bodyMd: '' });
      const projectChangedMeanwhile = this.projectId() !== projectId;
      if (projectChangedMeanwhile || isSupersededByProjectSwitch()) return;
      this.filter.set('');
      this.notes.update((notes) => [...notes.filter((summary) => summary.id !== createdNote.id), createdNote]);
      const userSelectedAnotherNoteMeanwhile = !this.isCurrentSession(session);
      if (userSelectedAnotherNoteMeanwhile) return;
      await this.openNote(createdNote.id, { focusEditor: true });
    } catch (error) {
      if (isSupersededByProjectSwitch()) return;
      this.actionFailure.set({ title: 'Couldn’t create the note', ...failureOf(error) });
    } finally {
      if (!isSupersededByProjectSwitch()) this.isCreating.set(false);
    }
  }

  protected openSelectedFolder(): void {
    const docsFolderPath = this.revealableDocsFolder();
    const folder = this.selectedSummary()?.folder;
    if (docsFolderPath === null) return;
    const noteFolderPath = folder ? `${docsFolderPath}/${folder}` : docsFolderPath;
    void this.opener.open(noteFolderPath);
  }

  protected async toggleHistory(): Promise<void> {
    const willOpen = !this.historyOpen();
    this.historyOpen.set(willOpen);
    if (willOpen) await this.loadVersions();
  }

  protected showInHistory(): void {
    if (!this.historyOpen()) void this.toggleHistory();
  }

  protected closeHistory(): void {
    this.historyOpen.set(false);
    this.editor()?.focusHistoryToggle();
  }

  protected reloadVersions(): Promise<void> {
    return this.loadVersions();
  }

  protected async restoreVersion(rev: number): Promise<void> {
    const projectId = this.projectId();
    const openNote = this.note();
    if (projectId === null || openNote === null || this.isRestoreBlocked()) return;
    const session = this.noteSession;
    this.isRestoring.set(true);
    try {
      await this.writeNote({
        session,
        write: () => this.api.restoreNoteVersion(projectId, openNote.id, { rev, expectedRev: openNote.rev }),
        failedWrite: { ours: openNote.bodyMd, restoreRev: rev },
      });
    } finally {
      if (this.isCurrentSession(session)) this.isRestoring.set(false);
    }
  }

  protected async resolveConflict(resolution: ConflictResolution): Promise<void> {
    const conflict = this.conflict();
    const projectId = this.projectId();
    if (conflict === null || projectId === null) return;
    const session = this.noteSession;
    this.conflict.set(null);

    const isRestoreAnyway = resolution === 'restore';
    if (!isRestoreAnyway) {
      this.note.set(conflict.latest);
      this.focusEditorAfterRender();
      await this.reloadVersionsWhenOpen();
      return;
    }

    const { latest, restoreRev } = conflict;
    this.isRestoring.set(true);
    try {
      const outcome = await this.writeNote({
        session,
        write: () => this.api.restoreNoteVersion(projectId, latest.id, { rev: restoreRev, expectedRev: latest.rev }),
        failedWrite: { ours: conflict.ours, restoreRev },
      });
      const shouldOfferChoicesAgain = outcome === 'failed' && this.isCurrentSession(session);
      if (shouldOfferChoicesAgain) this.offerConflict(conflict);
    } finally {
      if (this.isCurrentSession(session)) this.isRestoring.set(false);
    }
  }

  private async writeNote({ session, write, failedWrite }: WriteAttempt & { session: number }): Promise<WriteOutcome> {
    this.actionFailure.set(null);
    try {
      const writtenNote = await write();
      if (!this.isCurrentSession(session)) return 'abandoned';
      this.note.set(writtenNote);
    } catch (error) {
      if (!this.isCurrentSession(session)) return 'abandoned';
      return this.handleWriteFailure({ error, session, failedWrite });
    }
    this.focusEditorAfterRender();
    await this.reloadVersionsWhenOpen();
    return 'written';
  }

  private async handleWriteFailure({ error, session, failedWrite }: { error: unknown; session: number } & Omit<WriteAttempt, 'write'>): Promise<WriteOutcome> {
    const projectId = this.projectId();
    const openNote = this.note();
    const isConcurrentEdit = isStaleRevision(error) && projectId !== null && openNote !== null;
    if (!isConcurrentEdit) {
      this.actionFailure.set({ title: RESTORE_FAILURE_TITLE, ...failureOf(error) });
      return 'failed';
    }
    try {
      const latest = await this.api.getNote(projectId, openNote.id);
      if (!this.isCurrentSession(session)) return 'abandoned';
      const { author, completeHistory } = await this.readLatestRevisionAuthor({ projectId, noteId: latest.id, rev: latest.rev });
      if (!this.isCurrentSession(session)) return 'abandoned';
      if (completeHistory !== null && this.historyOpen()) this.versions.set(completeHistory);
      const theirs = { author, at: ageLabel(latest.updatedAt), body: latest.bodyMd };
      this.offerConflict({ ours: failedWrite.ours, theirs, latest, restoreRev: failedWrite.restoreRev });
      return 'conflicted';
    } catch (lookupError) {
      if (!this.isCurrentSession(session)) return 'abandoned';
      this.showNoteError(lookupError);
      return 'failed';
    }
  }

  /** Versions are ordered oldest first, so the newest revision sits on the last page; `completeHistory` is set only when one page held the whole history. */
  private async readLatestRevisionAuthor({ projectId, noteId, rev }: { projectId: string; noteId: string; rev: number }): Promise<{ author: string; completeHistory: NoteVersionSummary[] | null }> {
    try {
      const firstPage = await this.api.listNoteVersions(projectId, noteId, { limit: PAGE_LIMIT, offset: 0 });
      const isWholeHistory = firstPage.total <= firstPage.items.length;
      const lastPage = isWholeHistory
        ? firstPage
        : await this.api.listNoteVersions(projectId, noteId, { limit: PAGE_LIMIT, offset: Math.max(0, firstPage.total - PAGE_LIMIT) });
      const author = lastPage.items.find((version) => version.rev === rev)?.author ?? CONCURRENT_EDITOR;
      return { author, completeHistory: isWholeHistory ? firstPage.items : null };
    } catch {
      return { author: CONCURRENT_EDITOR, completeHistory: null };
    }
  }

  // ponytail: one request per 200 revisions; add paging if a note ever reaches thousands of revisions
  private async loadVersions(): Promise<void> {
    const projectId = this.projectId();
    const openNote = this.note();
    if (projectId === null || openNote === null) return;
    const session = this.noteSession;
    const request = ++this.latestVersionsRequest;
    const isStale = () => !this.isCurrentSession(session) || request !== this.latestVersionsRequest;
    this.versionsError.set(NO_FAILURE);
    try {
      const allVersions = await fetchAllPages((page) => this.api.listNoteVersions(projectId, openNote.id, page));
      if (isStale()) return;
      this.versions.set(allVersions);
    } catch (error) {
      if (isStale()) return;
      this.versionsError.set(failureOf(error));
    }
  }

  private async reloadVersionsWhenOpen(): Promise<void> {
    if (this.historyOpen()) await this.loadVersions();
  }

  private offerConflict(conflict: EditConflict): void {
    this.conflict.set({ ...conflict, id: ++this.offeredConflictCount });
  }

  private showNoteError(error: unknown): void {
    this.noteError.set(failureOf(error));
    this.noteStatus.set('error');
  }

  private refreshWhenConnectionComesBack(): void {
    let lastSeenReconnectCount = this.fleetEvents.reconnectCount();
    effect(() => {
      const reconnectCount = this.fleetEvents.reconnectCount();
      const hasReconnected = reconnectCount !== lastSeenReconnectCount;
      lastSeenReconnectCount = reconnectCount;
      if (hasReconnected) untracked(() => this.scheduleRefresh({ openNoteToo: true }));
    });
  }

  private receiveNoteChange(change: NoteChangeEvent): void {
    const isOfShownProject = change.projectId === this.projectId();
    if (!isOfShownProject) return;
    if (change.noteId === this.selectedId()) this.rememberOpenNoteSignal(change);
    this.scheduleRefresh({ openNoteToo: false });
  }

  private rememberOpenNoteSignal(change: NoteChangeEvent): void {
    const previous = this.openNoteSignal?.noteId === change.noteId ? this.openNoteSignal : null;
    const newestRevSeen = change.type === 'note.deleted' ? (previous?.newestRevSeen ?? 0) : Math.max(previous?.newestRevSeen ?? 0, change.rev);
    this.openNoteSignal = { noteId: change.noteId, newestRevSeen, wasDeleted: change.type === 'note.deleted' || (previous?.wasDeleted ?? false) };
  }

  /** Waits for a quiet moment, but never longer than a fixed delay, so a burst of events costs one reload. */
  private scheduleRefresh({ openNoteToo }: { openNoteToo: boolean }): void {
    this.mustRefreshOpenNote ||= openNoteToo;
    clearTimeout(this.quietPeriodTimer);
    this.quietPeriodTimer = setTimeout(() => this.refreshQuietly(), QUIET_PERIOD_BEFORE_REFRESH_MS);
    this.longestWaitTimer ??= setTimeout(() => this.refreshQuietly(), LONGEST_WAIT_BEFORE_REFRESH_MS);
  }

  private cancelPendingRefresh(): void {
    clearTimeout(this.quietPeriodTimer);
    clearTimeout(this.longestWaitTimer);
    this.longestWaitTimer = undefined;
  }

  /** Reloads the list and, when the events call for it, the open note, without a loading state: what the reader sees stays until the fresh copy arrives. */
  private async refreshQuietly(): Promise<void> {
    this.cancelPendingRefresh();
    const projectId = this.projectId();
    const openNoteSignal = this.openNoteSignal;
    const mustRefreshOpenNote = this.mustRefreshOpenNote;
    this.openNoteSignal = null;
    this.mustRefreshOpenNote = false;
    if (projectId === null || this.notesStatus() !== 'ready') return;
    const refresh = ++this.latestQuietRefresh;
    await Promise.all([
      this.refreshListQuietly(projectId),
      this.refreshOpenNoteQuietly({ projectId, openNoteSignal, mustRefreshOpenNote, refresh }),
    ]);
  }

  private async refreshListQuietly(projectId: string): Promise<void> {
    const listRequest = this.latestNotesRequest;
    try {
      const allNotes = await fetchAllPages((page) => this.api.listNotes(projectId, page));
      const isStillTheListShown = listRequest === this.latestNotesRequest && projectId === this.projectId();
      if (!isStillTheListShown) return;
      this.notes.set(allNotes);
      const missingNoteId = this.missingNoteId();
      const hasMissingNoteAppeared = allNotes.some((summary) => summary.id === missingNoteId);
      if (missingNoteId !== null && hasMissingNoteAppeared) void this.openNote(missingNoteId);
    } catch {
      // the list on screen stays; the next event or reconnection tries again
    }
  }

  private async refreshOpenNoteQuietly({ projectId, openNoteSignal, mustRefreshOpenNote, refresh }: { projectId: string; openNoteSignal: OpenNoteSignal | null; mustRefreshOpenNote: boolean; refresh: number }): Promise<void> {
    const openNote = this.note();
    if (openNote === null) return;
    const isSignalForOpenNote = openNoteSignal?.noteId === openNote.id;
    const isNewerRevisionAnnounced = isSignalForOpenNote && openNoteSignal.newestRevSeen > openNote.rev;
    const isDeletionAnnounced = isSignalForOpenNote && openNoteSignal.wasDeleted;
    if (!mustRefreshOpenNote && !isNewerRevisionAnnounced && !isDeletionAnnounced) return;
    const session = this.noteSession;
    const isStale = () => !this.isCurrentSession(session) || refresh !== this.latestQuietRefresh;
    try {
      const freshNote = await this.api.getNote(projectId, openNote.id);
      if (isStale()) return;
      const isNewerThanShown = freshNote.rev > (this.note()?.rev ?? freshNote.rev);
      if (!isNewerThanShown) return;
      this.note.set(freshNote);
      this.isUpdateNoticeVisible.set(true);
      await this.reloadVersionsWhenOpen();
    } catch (error) {
      const isNoteGone = error instanceof ApiError && error.status === 404;
      if (isNoteGone && !isStale()) this.showNoteError(error);
    }
  }

  private switchToRequestedProject(requestedProjectId: string | null): void {
    const isKnownProject = this.projects().some((project) => project.id === requestedProjectId);
    const isAlreadyCurrent = requestedProjectId === this.projectId();
    if (requestedProjectId === null || !isKnownProject || isAlreadyCurrent) return;
    this.switchProject(requestedProjectId);
  }

  private openRequestedNote(requestedNoteId: string | null): void {
    const hasListFailed = this.notesStatus() === 'error';
    if (hasListFailed) {
      void this.loadNotes();
      return;
    }
    const isNoteListReady = this.notesStatus() === 'ready';
    if (!isNoteListReady) return;
    if (requestedNoteId === null) {
      this.openFirstNoteWhenNoneIsOpen();
      return;
    }
    const isNoteOfShownProject = this.notes().some((summary) => summary.id === requestedNoteId);
    if (isNoteOfShownProject) void this.openNote(requestedNoteId);
    else void this.reloadNotesThenOpen(requestedNoteId);
  }

  /** The note may be newer than the list on screen: reads the list once more before declaring it not found. */
  private async reloadNotesThenOpen(noteId: string): Promise<void> {
    const projectId = this.projectId();
    if (projectId === null) return;
    const listRequest = this.latestNotesRequest;
    const session = this.noteSession;
    const lookup = ++this.latestLinkLookup;
    const isSuperseded = () => lookup !== this.latestLinkLookup || listRequest !== this.latestNotesRequest || !this.isCurrentSession(session) || this.requestedNoteId() !== noteId;
    try {
      const allNotes = await fetchAllPages((page) => this.api.listNotes(projectId, page));
      if (isSuperseded()) return;
      this.notes.set(allNotes);
      if (allNotes.some((summary) => summary.id === noteId)) await this.openNote(noteId);
      else this.showMissingNote(noteId);
    } catch (error) {
      if (isSuperseded()) return;
      this.notesError.set(failureOf(error));
      this.notesStatus.set('error');
    }
  }

  private showMissingNote(noteId: string): void {
    this.resetOpenNote();
    this.selectedId.set(null);
    this.missingNoteId.set(noteId);
  }

  private openFirstNoteWhenNoneIsOpen(): void {
    if (this.selectedId() !== null) return;
    this.missingNoteId.set(null);
    const firstNoteId = this.notes()[0]?.id;
    if (firstNoteId) void this.openNote(firstNoteId);
  }

  private focusListAfterRender(): void {
    afterNextRender(() => this.list()?.focus(), { injector: this.injector });
  }

  private focusEditorAfterRender(): void {
    afterNextRender(() => this.editor()?.focus(), { injector: this.injector });
  }

  private isCurrentSession(session: number): boolean {
    return session === this.noteSession;
  }

  private resetOpenNote(): number {
    this.missingNoteId.set(null);
    this.note.set(null);
    this.conflict.set(null);
    this.historyOpen.set(false);
    this.versions.set([]);
    this.versionsError.set(NO_FAILURE);
    this.actionFailure.set(null);
    this.isRestoring.set(false);
    this.isUpdateNoticeVisible.set(false);
    this.openNoteSignal = null;
    return ++this.noteSession;
  }
}
