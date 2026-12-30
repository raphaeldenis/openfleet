import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

/** Stands where rendering stops in a long document: says how much is on screen and offers the rest. */
@Component({
  selector: 'of-render-budget-card',
  imports: [DecimalPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'group', 'aria-label': 'Long note' },
  template: `
    <span><b>Long note</b> · showing the first {{ shownElements() | number }} elements of {{ totalElements() | number }}. Rendering stops here so the app stays responsive.</span>
    <button type="button" class="of-btn of-btn--secondary" [attr.data-testid]="buttonTestId()" (click)="showRest.emit()">Show the rest</button>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: .5rem; padding: .75rem; border: 1px dashed var(--line-2); border-radius: .5rem; font-size: .75rem; color: var(--mut) }
    b { font-weight: 600; color: var(--fg) }
    button { align-self: flex-start }
  `,
})
export class RenderBudgetCardComponent {
  readonly shownElements = input.required<number>();
  readonly totalElements = input.required<number>();
  readonly buttonTestId = input<string | null>(null);
  readonly showRest = output<void>();
}
