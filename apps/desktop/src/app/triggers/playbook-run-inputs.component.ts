import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, inject, input, output, signal } from '@angular/core';
import { escapedControlsOf, type PlaybookInputDeclaration } from '@openfleet/shared';
import { ErrorLineComponent } from '../design/error-line.component';
import { runInputsOf } from './run-inputs';

/** Asks for the declared inputs of one run. The values live in the fields only: they are read at submit and kept nowhere. */
@Component({
  selector: 'of-playbook-run-inputs',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent],
  template: `
    <form aria-label="Run inputs" aria-describedby="run-inputs-in-clear" autocomplete="off" novalidate (submit)="submit($event)" (keydown.escape)="cancelled.emit()">
      <p id="run-inputs-in-clear" class="muted note">These values are kept in clear in the run history. Do not put secrets here.</p>
      @for (declared of inputs(); track declared.name) {
        <div class="field">
          <label [for]="'run-input-' + declared.name">{{ declared.name }} <span class="muted">{{ declared.type }}{{ isDemanded(declared) ? ', required' : '' }}</span></label>
          @switch (declared.type) {
            @case ('bool') {
              <select class="of-input" [id]="'run-input-' + declared.name" [name]="declared.name" [required]="isDemanded(declared)">
                <option value="">{{ declared.default === undefined ? 'Not set' : 'Default: ' + defaultText(declared) }}</option>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            }
            @case ('json') { <textarea class="of-input of-input--textarea" rows="3" [id]="'run-input-' + declared.name" [name]="declared.name" [required]="isDemanded(declared)" [placeholder]="defaultText(declared)"></textarea> }
            @default { <input class="of-input" type="text" [id]="'run-input-' + declared.name" [name]="declared.name" [required]="isDemanded(declared)" [placeholder]="defaultText(declared)" /> }
          }
          @if (declared.description; as description) { <span class="muted">{{ plainTextOf(description) }}</span> }
        </div>
      }
      @if (problem(); as message) { <p class="error" role="alert"><of-error-line>{{ message }}</of-error-line></p> }
      <div class="actions">
        <button type="submit" class="of-btn of-btn--primary of-btn--compact" [attr.aria-disabled]="isStarting() ? 'true' : null">Start run</button>
        <button type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="cancelled.emit()">Cancel</button>
      </div>
    </form>
  `,
  styles: `
    form { display: flex; flex-direction: column; gap: .5rem; max-width: 32rem; font-size: .8125rem; }
    .field { display: flex; flex-direction: column; gap: .125rem; }
    .muted { color: var(--mut); }
    .note, .error { margin: 0; }
    .actions { display: flex; gap: .5rem; }
  `,
})
export class PlaybookRunInputsComponent {
  readonly inputs = input.required<readonly PlaybookInputDeclaration[]>();
  readonly isStarting = input.required<boolean>();
  readonly submitted = output<Record<string, unknown>>();
  readonly cancelled = output<void>();

  protected readonly problem = signal<string | undefined>(undefined);
  protected readonly plainTextOf = escapedControlsOf;

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef);
    afterNextRender(() => host.nativeElement.querySelector<HTMLElement>('input, select, textarea')?.focus());
  }

  protected isDemanded(declared: PlaybookInputDeclaration): boolean {
    return declared.required && declared.default === undefined;
  }

  protected defaultText(declared: PlaybookInputDeclaration): string {
    return declared.default === undefined ? '' : escapedControlsOf(String(declared.default));
  }

  protected submit(event: Event): void {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const fields = new FormData(form);
    const read = runInputsOf({ declared: this.inputs(), textOf: (name) => String(fields.get(name) ?? '') });
    if ('inputs' in read) {
      this.problem.set(undefined);
      this.submitted.emit(read.inputs);
      return;
    }
    this.problem.set(read.problem);
    (form.elements.namedItem(read.inputName) as HTMLElement).focus();
  }
}
