import { afterNextRender, ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, Injector, input, signal, untracked, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { Session, WorktreeEntry } from '@openfleet/shared';
import { showInvisibleControlsAsEscapes } from '../core/bidi-escapes';
import { copyFor } from '../core/error-copy';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { leftoverSentence, refusalSentence, UNREACHABLE_SENTENCE } from '../core/worktree-refusal';
import { ErrorLineComponent } from '../design/error-line.component';

type LoadState = { status: 'loading' } | { status: 'failed'; text: string } | { status: 'ready'; items: readonly WorktreeEntry[] };

interface Repository {
  readonly repoPath: string;
  readonly worktrees: readonly WorktreeEntry[];
}

interface RemovalAnswer {
  readonly isFailure: boolean;
  readonly text: string;
  readonly worktreePath: string;
}

const SHORT_HEAD_LENGTH = 7;

const folderNameOf = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

const pluralFilesIgnored = (count: number): string => `${count} ignored ${count === 1 ? 'file' : 'files'} deleted`;

/** git stopped tracking the folder: files remain in it, or it is unreachable. The listing marks no other worktree `removal_refused`. */
const isLeftover = ({ notRemovableReason }: WorktreeEntry): boolean => notRemovableReason === 'removal_refused';

/** The worktrees of one project's repositories: why each one stays or goes, and a confirmed removal that never forces. */
@Component({
  selector: 'of-project-worktrees',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent, RouterLink],
  template: `
    <section class="card" aria-labelledby="worktrees-title">
      <div class="card-head">
        <h2 id="worktrees-title" class="card-title">Repositories &amp; worktrees</h2>
        @if (countLabel(); as label) {
          <span class="count">{{ label }}</span>
        }
      </div>

      @for (answer of removalAnswers(); track answer) {
        <div class="banner" tabindex="-1" [attr.data-answer]="answer.worktreePath">
          @if (answer.isFailure) {
            <of-error-line role="alert">{{ answer.text }} <span class="path">{{ visible(answer.worktreePath) }}</span></of-error-line>
          } @else {
            <span role="status" aria-label="Removal result">{{ answer.text }}</span>
          }
        </div>
      }

      @switch (load().status) {
        @case ('loading') {
          <p class="note" role="status" aria-label="Loading worktrees">Loading worktrees…</p>
        }
        @case ('failed') {
          <div class="note">
            <of-error-line role="alert">{{ failedText() }}</of-error-line>
            <button type="button" class="of-btn of-btn--secondary of-btn--compact" data-retry (click)="reload()">Retry</button>
          </div>
        }
        @default {
          @if (repositories().length === 0) {
            <p class="note" data-empty tabindex="-1">No worktrees yet. The worktrees of the repositories this project's sessions work in appear here.</p>
          }
          @for (repository of repositories(); track repository.repoPath) {
            <h3 class="repo" [attr.title]="repository.repoPath">{{ visible(repository.repoPath) }}</h3>
            <ul class="rows" [attr.aria-label]="'Worktrees of ' + repository.repoPath">
              @for (entry of repository.worktrees; track entry.path) {
                <li [attr.data-row]="entry.path">
                  <div class="row">
                    <span class="glyph" aria-hidden="true">⑂</span>
                    <span class="identity">
                      <span class="branch">{{ branchLabelOf(entry) }}</span>
                      <span class="path">{{ visible(entry.path) }}</span>
                    </span>
                    <span class="state">{{ stateLabelOf(entry) }}</span>
                    @if (workingSessionOf(entry); as session) {
                      <a class="usage session-link" [routerLink]="['/session', session.id]">{{ usageLabelOf(entry) }}</a>
                    } @else {
                      <span class="usage">{{ usageLabelOf(entry) }}</span>
                    }
                    @if (offersRemoval(entry)) {
                      <button
                        type="button"
                        class="of-btn of-btn--secondary of-btn--compact"
                        [attr.data-remove]="entry.path"
                        [attr.aria-label]="'Remove worktree ' + nameOf(entry)"
                        [attr.aria-disabled]="entry.removable && !isRemoving() ? null : 'true'"
                        [attr.aria-describedby]="entry.removable ? null : refusalIdOf(entry)"
                        (click)="askToRemove(entry)"
                      >Remove</button>
                    }
                  </div>
                  @if (refusalOf(entry); as refusal) {
                    <p class="refusal" [id]="refusalIdOf(entry)">{{ refusal }}</p>
                  }
                  @if (confirming() === entry.path) {
                    <div class="confirm" role="group" [attr.aria-label]="'Confirm removing ' + nameOf(entry)" [attr.aria-busy]="isRemoving() || null" (keydown.escape)="cancelOnEscape($event)">
                      <span class="confirm-text">Removing {{ nameOf(entry) }} deletes its folder and every file git ignores there (node_modules, .env, build output). The branch and its commits are kept.</span>
                      <button #cancelButton type="button" class="of-btn of-btn--secondary of-btn--compact" [attr.aria-disabled]="isRemoving() ? 'true' : null" (click)="cancelConfirmation()">Cancel</button>
                      <button type="button" class="of-btn of-btn--danger of-btn--compact" [attr.aria-disabled]="isRemoving() ? 'true' : null" (click)="remove(entry)">{{ isRemoving() ? 'Removing…' : 'Remove worktree' }}</button>
                    </div>
                  }
                </li>
              }
            </ul>
          }
        }
      }
    </section>
  `,
  styles: `
    :host { display: block; }
    .card { border: 1px solid var(--line); border-radius: .625rem; background: var(--panel); }
    .card-head { display: flex; align-items: center; gap: .5rem; padding: .625rem .875rem; }
    .card-title { margin: 0; font-size: .8125rem; font-weight: 600; }
    .count { font-size: .6875rem; color: var(--mut); }
    .note { margin: 0; padding: .75rem .875rem; display: flex; align-items: center; gap: .5rem; font-size: .75rem; color: var(--mut); border-top: 1px solid var(--line); }
    .banner { margin: 0; min-width: 0; padding: .5rem .875rem; font-size: .75rem; border-top: 1px solid var(--line); background: var(--sunk); overflow-wrap: anywhere; }
    .banner:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
    .repo { margin: 0; padding: .5rem .875rem; border-top: 1px solid var(--line); background: var(--sunk); font-family: var(--mono); font-size: .75rem; font-weight: 500; overflow-wrap: anywhere; }
    .rows { list-style: none; margin: 0; padding: 0; }
    .rows li { border-top: 1px solid var(--line); }
    .rows li { --row-indent: 1.5rem; --row-gap: .625rem; --glyph-width: .75rem; }
    .row { display: flex; align-items: center; gap: var(--row-gap); padding: .4375rem .875rem .4375rem var(--row-indent); font-size: .75rem; }
    .glyph { flex: none; width: var(--glyph-width); color: var(--mut); }
    .state, .usage { font-size: .6875rem; color: var(--mut); white-space: nowrap; }
    .session-link { display: inline-flex; align-items: center; min-height: 1.5rem; color: var(--accent); text-decoration: underline; }
    .session-link:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; }
    .identity { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: .125rem; }
    .branch { font-family: var(--mono); overflow-wrap: anywhere; }
    .path { font-family: var(--mono); font-size: .6875rem; color: var(--mut); overflow-wrap: anywhere; }
    .refusal { margin: 0; padding: 0 .875rem .4375rem calc(var(--row-indent) + var(--glyph-width) + var(--row-gap));font-size: .6875rem; color: var(--mut); }
    .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: .5rem .875rem .5rem 1.5rem; background: color-mix(in oklch, var(--state-error) 8%, var(--panel)); font-size: .75rem; }
    .confirm-text { flex: 1 1 14rem; min-width: 0; overflow-wrap: anywhere; }
  `,
})
export class ProjectWorktreesComponent {
  private readonly api = inject(FleetApiService);
  private readonly events = inject(FleetEventsService);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly cancelButton = viewChild<ElementRef<HTMLButtonElement>>('cancelButton');
  private loadSequence = 0;
  /** Both stay true until the latest listing answers. */
  private mustReportLoadFailure = false;
  private mustRestoreFocus = false;

  readonly projectId = input.required<string>();

  protected readonly load = signal<LoadState>({ status: 'loading' });
  protected readonly confirming = signal<string | undefined>(undefined);
  /** Identifies the removal the screen waits for; one left behind by a project switch no longer is it. */
  private readonly awaitedRemoval = signal<symbol | undefined>(undefined);
  protected readonly isRemoving = computed(() => this.awaitedRemoval() !== undefined);
  protected readonly removalAnswers = signal<readonly RemovalAnswer[]>([]);

  protected readonly readyItems = computed(() => {
    const state = this.load();
    return state.status === 'ready' ? state.items : undefined;
  });
  protected readonly countLabel = computed(() => {
    const count = this.readyItems()?.length;
    if (count === undefined) return '';
    return `${count} ${count === 1 ? 'worktree' : 'worktrees'}`;
  });
  protected readonly failedText = computed(() => {
    const state = this.load();
    return state.status === 'failed' ? state.text : '';
  });
  protected readonly repositories = computed((): readonly Repository[] => {
    const byRepository = new Map<string, WorktreeEntry[]>();
    for (const entry of this.readyItems() ?? []) byRepository.set(entry.repoPath, [...(byRepository.get(entry.repoPath) ?? []), entry]);
    return [...byRepository].map(([repoPath, worktrees]) => ({ repoPath, worktrees }));
  });

  constructor() {
    effect(() => {
      const projectId = this.projectId();
      untracked(() => {
        this.resetForNewProject();
        void this.loadWorktrees({ projectId, isQuiet: false });
      });
    });
  }

  protected reload(): void {
    void this.loadWorktrees({ projectId: this.projectId(), isQuiet: false, restoresFocus: true });
  }

  protected visible(text: string): string {
    return showInvisibleControlsAsEscapes(text);
  }

  protected nameOf(entry: WorktreeEntry): string {
    const label = this.branchLabelOf(entry);
    const isDetached = entry.branch === null;
    const sharesLabelWithAnotherWorktree = (this.readyItems() ?? []).some((other) => other !== entry && other.branch === null && this.branchLabelOf(other) === label);
    return isDetached && sharesLabelWithAnotherWorktree ? `${label} (${showInvisibleControlsAsEscapes(folderNameOf(entry.path))})` : label;
  }

  protected branchLabelOf(entry: WorktreeEntry): string {
    if (entry.branch !== null) return showInvisibleControlsAsEscapes(entry.branch);
    return `detached · ${entry.head.slice(0, SHORT_HEAD_LENGTH)}`;
  }

  protected offersRemoval(entry: WorktreeEntry): boolean {
    return !isLeftover(entry);
  }

  protected stateLabelOf(entry: WorktreeEntry): string {
    if (entry.isUnreachable) return 'Unreachable';
    if (isLeftover(entry)) return 'Leftover files';
    // git also lists a directory that lost its .git file as prunable: a session may still work in it.
    if (entry.isPrunable) return entry.isInUse ? 'Not found by git' : 'Missing';
    return entry.isDirty ? 'Modified' : 'Clean';
  }

  protected workingSessionOf(entry: WorktreeEntry): Session | undefined {
    if (!entry.isInUse) return undefined;
    return this.events.sessions().find((candidate) => candidate.id === entry.inUseBySessionId);
  }

  protected usageLabelOf(entry: WorktreeEntry): string {
    if (!entry.isInUse) return 'No session';
    const session = this.workingSessionOf(entry);
    return `In use by ${session ? showInvisibleControlsAsEscapes(session.name) : 'a session'}`;
  }

  protected refusalOf(entry: WorktreeEntry): string | undefined {
    if (entry.isUnreachable) return UNREACHABLE_SENTENCE;
    if (isLeftover(entry)) return leftoverSentence(entry);
    return entry.notRemovableReason ? refusalSentence(entry.notRemovableReason) : undefined;
  }

  protected refusalIdOf(entry: WorktreeEntry): string {
    return `worktree-refusal-${entry.path.replace(/[^A-Za-z0-9_-]/g, '-')}`;
  }

  protected askToRemove(entry: WorktreeEntry): void {
    if (!entry.removable || this.isRemoving()) return;
    this.removalAnswers.set([]);
    this.confirming.set(entry.path);
    afterNextRender(() => this.cancelButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected cancelOnEscape(event: Event): void {
    event.stopPropagation();
    this.cancelConfirmation();
  }

  protected cancelConfirmation(): void {
    if (this.isRemoving()) return;
    const cancelledPath = this.confirming();
    this.confirming.set(undefined);
    afterNextRender(() => this.removeButtonOf(cancelledPath)?.focus(), { injector: this.injector });
  }

  protected async remove(entry: WorktreeEntry): Promise<void> {
    if (this.isRemoving()) return;
    const projectId = this.projectId();
    const confirmedName = this.nameOf(entry);
    const removal = Symbol(entry.path);
    this.awaitedRemoval.set(removal);
    try {
      const removed = await this.api.removeWorktree(projectId, entry.path);
      if (this.projectId() !== projectId) return;
      const resultText = this.resultTextOf(confirmedName, removed.ignoredFileCount);
      this.addAnswer({ isFailure: false, text: resultText, worktreePath: entry.path });
      this.dropFromList(entry.path);
      void this.loadWorktrees({ projectId, isQuiet: true });
      if (this.awaitedRemoval() !== removal) return;
      this.confirming.set(undefined);
      this.focusAnswerAbout(entry.path);
    } catch (error) {
      if (this.projectId() !== projectId) return;
      this.addAnswer({ isFailure: true, text: copyFor(error, { action: 'remove_worktree' }).text, worktreePath: entry.path });
      if (this.awaitedRemoval() === removal) {
        this.confirming.set(undefined);
        this.handBackFocusTo(() => this.removeButtonOf(entry.path));
      }
      const isResultUnknown = !(error instanceof ApiError);
      void this.loadWorktrees({ projectId, isQuiet: true, reportsFailure: isResultUnknown });
    } finally {
      const isStillAwaited = this.awaitedRemoval() === removal;
      if (isStillAwaited) this.awaitedRemoval.set(undefined);
    }
  }

  private resultTextOf(removedName: string, ignoredFileCount: number | undefined): string {
    const deleted = ignoredFileCount ? ` — ${pluralFilesIgnored(ignoredFileCount)}` : '';
    return `Removed ${removedName}${deleted}. The branch is kept.`;
  }

  private dropFromList(removedPath: string): void {
    const items = this.readyItems();
    if (items) this.showList(items.filter((entry) => entry.path !== removedPath));
  }

  /**
   * A row that leaves the list, or stops offering removal, takes its confirmation with it, and hands the focus it loses to the answer about
   * it, or to the first landing point when no answer names it. A focused session link that goes hands the focus to the Remove button of its
   * row, or to the first landing point when there is none. Retry and the empty state hand theirs to the first landing point.
   */
  private showList(items: readonly WorktreeEntry[]): void {
    const focusedPath = this.focusedRowPath();
    const isSessionLinkFocused = !!document.activeElement?.matches('a');
    const wasPlaceholderFocused = this.isPlaceholderFocused();
    const entryAt = (path: string): WorktreeEntry | undefined => items.find((entry) => entry.path === path);
    const keepsRemoval = (path: string): boolean => {
      const entry = entryAt(path);
      return entry !== undefined && this.offersRemoval(entry);
    };
    const keepsSessionLink = (path: string): boolean => {
      const entry = entryAt(path);
      return entry !== undefined && this.workingSessionOf(entry) !== undefined;
    };
    const keepsFocusedElement = isSessionLinkFocused ? keepsSessionLink : keepsRemoval;
    this.load.set({ status: 'ready', items });
    const confirmedPath = this.confirming();
    if (confirmedPath && !keepsRemoval(confirmedPath)) this.confirming.set(undefined);
    if (focusedPath && !keepsFocusedElement(focusedPath)) {
      // A row that only loses its session link still has its Remove button.
      if (isSessionLinkFocused) this.handBackFocusTo(() => this.removeButtonOf(focusedPath) ?? this.firstLandingPoint());
      else this.focusAnswerAbout(focusedPath);
    }
    if (wasPlaceholderFocused) this.focusFirstLandingPoint();
  }

  private focusedRowPath(): string | undefined {
    const row = document.activeElement?.closest<HTMLElement>('[data-row]');
    return row && this.host.nativeElement.contains(row) ? row.dataset['row'] : undefined;
  }

  private addAnswer(answer: RemovalAnswer): void {
    this.removalAnswers.update((answers) => [...answers, answer]);
  }

  private focusAnswerAbout(worktreePath: string): void {
    this.handBackFocusTo(() => this.answerAbout(worktreePath) ?? this.firstLandingPoint());
  }

  /** Focuses the target after the next render, unless the user holds the focus outside this card by then. */
  private handBackFocusTo(findTarget: () => HTMLElement | undefined): void {
    afterNextRender(
      () => {
        const focused = document.activeElement;
        const isHeldOutsideCard = focused !== null && focused !== document.body && !this.host.nativeElement.contains(focused);
        if (!isHeldOutsideCard) findTarget()?.focus();
      },
      { injector: this.injector },
    );
  }

  private answerAbout(worktreePath: string): HTMLElement | undefined {
    const answers = this.host.nativeElement.querySelectorAll<HTMLElement>('[data-answer]');
    return [...answers].filter((answer) => answer.dataset['answer'] === worktreePath).at(-1);
  }

  private resetForNewProject(): void {
    this.confirming.set(undefined);
    this.awaitedRemoval.set(undefined);
    this.removalAnswers.set([]);
    this.mustRestoreFocus = false;
  }

  private removeButtonOf(path: string | undefined): HTMLElement | undefined {
    const buttons = this.host.nativeElement.querySelectorAll<HTMLElement>('[data-remove]');
    return [...buttons].find((button) => button.dataset['remove'] === path);
  }

  /**
   * Only the latest listing is applied, and it takes over what the listings it supersedes owe: reporting a failure, restoring the focus.
   * A quiet listing keeps the list while it runs.
   */
  private async loadWorktrees({ projectId, isQuiet, restoresFocus = false, reportsFailure = false }: { projectId: string; isQuiet: boolean; restoresFocus?: boolean; reportsFailure?: boolean }): Promise<void> {
    const sequence = ++this.loadSequence;
    this.mustReportLoadFailure ||= reportsFailure;
    this.mustRestoreFocus ||= restoresFocus;
    if (!isQuiet) this.load.set({ status: 'loading' });
    const listing = await this.api.listWorktrees(projectId).then(
      ({ items }) => ({ items }),
      (error: unknown) => ({ error }),
    );
    if (sequence !== this.loadSequence) return;
    if ('error' in listing) this.showListingFailure(listing.error);
    else this.showList(listing.items);
    if (this.mustRestoreFocus) this.focusFirstLandingPoint();
    this.mustReportLoadFailure = false;
    this.mustRestoreFocus = false;
  }

  /** A list already on screen stays, unless the failure must be reported. */
  private showListingFailure(error: unknown): void {
    const isListStillLoading = this.load().status === 'loading';
    if (!isListStillLoading && !this.mustReportLoadFailure) return;
    const takesTheFocusedElement = this.focusedRowPath() !== undefined || this.isPlaceholderFocused();
    this.load.set({ status: 'failed', text: copyFor(error, { action: 'load_worktrees' }).text });
    if (takesTheFocusedElement) this.focusFirstLandingPoint();
  }

  private focusFirstLandingPoint(): void {
    this.handBackFocusTo(() => this.firstLandingPoint());
  }

  /** Retry and the empty state stand where the list does. */
  private isPlaceholderFocused(): boolean {
    const placeholder = document.activeElement?.closest('[data-retry], [data-empty]');
    return !!placeholder && this.host.nativeElement.contains(placeholder);
  }

  private firstLandingPoint(): HTMLElement | undefined {
    return this.host.nativeElement.querySelector<HTMLElement>('[data-remove], [data-retry], [data-empty]') ?? undefined;
  }
}
