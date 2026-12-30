import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import type { DataStore } from '@openfleet/shared';

@Component({
  selector: 'of-table-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @for (store of stores(); track store.id) {
      <button
        type="button"
        class="pill"
        [class.active]="store.id === activeStoreId()"
        [attr.data-testid]="'table-pill-' + store.id"
        [attr.aria-pressed]="store.id === activeStoreId()"
        (click)="selected.emit(store.id)"
      >{{ store.displayName }}</button>
    }
    <button type="button" class="add" data-testid="table-add" aria-label="New table" [disabled]="isAddDisabled()" (click)="addRequested.emit()">+</button>
  `,
  styles: `
    :host { display: flex; gap: .25rem; min-width: 0; overflow-x: auto }
    .pill, .add {
      height: 1.625rem; display: flex; align-items: center; white-space: nowrap; padding: 0 .625rem;
      border: 0; border-radius: .375rem; background: transparent; color: var(--fg);
      font: inherit; font-size: .75rem; cursor: pointer;
    }
    .pill.active { background: var(--active) }
    .add { padding: 0 .5rem; color: var(--mut) }
    .add:disabled { opacity: .5; cursor: not-allowed }
    .pill:focus-visible, .add:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem }
  `,
})
export class TableListComponent {
  readonly stores = input.required<DataStore[]>();
  readonly activeStoreId = input<string | null>(null);
  readonly isAddDisabled = input(false);
  readonly selected = output<string>();
  readonly addRequested = output<void>();
}
