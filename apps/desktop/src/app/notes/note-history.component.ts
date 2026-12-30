import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, output } from '@angular/core';
import { ErrorLineComponent } from '../design/error-line.component';
import { absoluteDateLabel, ageLabel } from '../design/age-label';
import type { NoteVersionSummary } from '@openfleet/shared';

@Component({
  selector: 'of-note-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent],
  host: { '(keydown.escape)': 'close.emit()' },
  template: `
    <div class="title">History</div>
    @if (error()) {
      <div class="error" role="alert" data-testid="note-history-error">
        <of-error-line [attr.title]="errorDetail() || null">Couldn’t load the history: {{ error() }}</of-error-line>
        <button type="button" class="of-btn of-btn--secondary" data-testid="note-history-retry" (click)="retry.emit()">Retry</button>
      </div>
    }
    <ul class="versions">
      @for (version of newestFirst(); track version.id) {
        <li>
          <button
            type="button"
            class="version"
            [attr.data-testid]="'note-history-version-' + version.rev"
            [attr.aria-pressed]="version.rev === selectedRev()"
            (click)="selectedRev.set(version.rev)"
          >
            <span class="head">
              <span class="author">{{ version.author }}</span>
              <time class="when" [attr.datetime]="version.createdAt" [attr.title]="absoluteDateOf(version)" [attr.data-testid]="'note-history-when-' + version.rev">{{ ageOf(version) }}</time>
            </span>
            <span class="rev">rev {{ version.rev }}</span>
          </button>
        </li>
      }
    </ul>
    <div class="actions">
      <button type="button" class="of-btn of-btn--secondary restore" data-testid="note-history-restore" [disabled]="!canRestoreSelection()" (click)="restoreSelected()">
        Restore selected version
      </button>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; width: 17rem; flex: none; border-left: 1px solid var(--line); background: var(--panel); min-height: 0; overflow: hidden }
    .title { padding: .625rem .875rem; border-bottom: 1px solid var(--line); font-weight: 600 }
    .versions { flex: 1; min-height: 0; overflow: auto; list-style: none; margin: 0; padding: 0 }
    .version {
      display: flex; flex-direction: column; gap: .125rem; width: 100%; padding: .5rem .875rem; border: 0; border-bottom: 1px solid var(--line);
      background: transparent; color: inherit; font: inherit; font-size: .75rem; text-align: left; cursor: pointer;
    }
    .version[aria-pressed='true'] { background: var(--active) }
    .version:hover:not([aria-pressed='true']) { background: var(--hover) }
    .version:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem }
    .head { display: flex; gap: .375rem }
    .author { font-weight: 500; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
    .when, .rev { font-family: var(--mono); font-size: .6875rem; color: var(--mut) }
    .error { display: flex; flex-direction: column; gap: .5rem; padding: .625rem .875rem; font-size: .75rem; color: var(--mut) }
    .actions { flex: none; padding: .625rem .875rem; border-top: 1px solid var(--line); background: var(--panel) }
    .restore { width: 100% }
  `,
})
export class NoteHistoryComponent {
  readonly versions = input.required<readonly NoteVersionSummary[]>();
  readonly currentRev = input<number | null>(null);
  readonly isRestoreBlocked = input(false);
  readonly error = input('');
  readonly errorDetail = input('');
  readonly restore = output<number>();
  readonly retry = output<void>();
  readonly close = output<void>();

  protected readonly selectedRev = linkedSignal<number | null, number | null>({ source: this.currentRev, computation: () => null });
  protected readonly newestFirst = computed(() => [...this.versions()].sort((a, b) => b.rev - a.rev));
  protected readonly canRestoreSelection = computed(() => {
    const rev = this.selectedRev();
    const isSelectionRestorable = rev !== null && rev !== this.currentRev();
    return isSelectionRestorable && !this.isRestoreBlocked();
  });

  protected ageOf(version: NoteVersionSummary): string {
    return ageLabel(version.createdAt);
  }

  protected absoluteDateOf(version: NoteVersionSummary): string | null {
    return absoluteDateLabel(version.createdAt);
  }

  protected restoreSelected(): void {
    const rev = this.selectedRev();
    if (rev === null || !this.canRestoreSelection()) return;
    this.restore.emit(rev);
  }
}
