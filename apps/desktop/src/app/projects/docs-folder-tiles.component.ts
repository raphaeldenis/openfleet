import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NOTE_FOLDERS } from '@openfleet/shared';
import { ErrorLineComponent } from '../design/error-line.component';

/** One number of the project home while it is read from the daemon. */
export type CountState = { status: 'loading' } | { status: 'ready'; total: number } | { status: 'failed' };

/** One tile per docs folder with the number of files it holds, each opening the notes of the project. */
@Component({
  selector: 'of-docs-folder-tiles',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent, RouterLink],
  template: `
    <div class="folders" role="group" aria-label="Documents by folder">
      @for (folder of noteFolders; track folder; let index = $index) {
        <a class="folder" routerLink="/notes" [queryParams]="{ projectId: projectId() }" title="Open in Notes">
          <span class="folder-icon" aria-hidden="true">▤</span>
          <span class="folder-name">{{ folder }}/</span>
          @switch (counts()[index].status) {
            @case ('ready') { <span class="folder-total">{{ fileCountLabelOf(index) }}</span> }
            @case ('failed') { <of-error-line>Couldn't load</of-error-line> }
            @default { <span class="pending">…</span> }
          }
        </a>
      }
    </div>
  `,
  styles: `
    .folders { display: flex; flex-wrap: wrap; gap: .5rem; padding: .625rem .875rem; border-top: 1px solid var(--line); }
    .folder { flex: 1 1 8rem; display: flex; align-items: center; gap: .5rem; min-width: 0; padding: .5rem .625rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--sunk); color: var(--fg); text-decoration: none; }
    .folder:hover { border-color: var(--line-2); }
    .folder:focus-visible { outline: .125rem solid var(--accent); outline-offset: 0; }
    .folder-icon, .pending { color: var(--mut); }
    .folder-name { flex: 1; font-family: var(--mono); font-size: .75rem; }
    .folder-total { font-size: .6875rem; color: var(--mut); }
  `,
})
export class DocsFolderTilesComponent {
  readonly projectId = input.required<string>();
  /** In the order of `NOTE_FOLDERS`. */
  readonly counts = input.required<readonly CountState[]>();

  protected readonly noteFolders = NOTE_FOLDERS;

  protected fileCountLabelOf(index: number): string {
    const count = this.counts()[index];
    const total = count?.status === 'ready' ? count.total : 0;
    return total === 1 ? '1 file' : `${total} files`;
  }
}
