import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, linkedSignal, output, viewChild } from '@angular/core';
import type { TriggerView } from '../core/playbook-trigger-views';
import { policyGroupsOf, type PolicyOption } from './policy-groups';
import { draftOf, problemOfDraft, type TriggerEditDraft } from './trigger-edit-draft';

export interface PolicyChoice {
  draft: TriggerEditDraft;
  chosenButton: HTMLElement;
}

type PendingChoice = PolicyChoice & { label: string };

/** The choices of a trigger's policy, one group each. A choice on an armed trigger waits for a confirmation, because saving disarms it. */
@Component({
  selector: 'of-trigger-policy-groups',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @for (group of groups(); track group.name) {
      <div class="group" role="group" [attr.aria-label]="group.name" [attr.aria-describedby]="isArmed() ? 'policy-disarm-hint' : null">
        <span class="group-name" aria-hidden="true">{{ group.name }}</span>
        <span class="options">
          @for (option of group.options; track option.value) {
            <button type="button" class="option of-focus-ring" [title]="option.tip" [attr.aria-pressed]="option.isStored" [attr.aria-describedby]="'policy-tip-' + option.value" [disabled]="isLocked() || saveProblem() !== undefined || option.chosenIn === undefined" [attr.aria-disabled]="isWriting() ? 'true' : null" (click)="choose(option, $event)">{{ option.label }}</button>
            <span class="tip" [id]="'policy-tip-' + option.value">{{ option.tip }}</span>
          }
        </span>
      </div>
    }
    @if (saveProblem(); as problem) { <p class="hint">Cannot save from here: {{ problem }}</p> }
    @if (isArmed()) { <p class="hint" id="policy-disarm-hint">Choosing another option saves the trigger and disarms it.</p> }
    @if (pending(); as choice) {
      <div class="confirm" role="group" aria-label="Confirm the policy change" (keydown.escape)="cancelOnEscape($event)">
        <span class="confirm-text">Saving “{{ choice.label }}” disarms the trigger: it stops firing until you review and arm it again.</span>
        <button #cancelButton type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="cancel()">Cancel</button>
        <button type="button" class="of-btn of-btn--danger of-btn--compact" [disabled]="isLocked() || isWriting()" (click)="confirm(choice)">Save and disarm</button>
      </div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: .375rem; }
    .group { display: flex; align-items: flex-start; gap: 1rem; }
    .group-name { flex: 0 0 6rem; color: var(--mut); }
    .options { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: .25rem; }
    .option { height: 1.5rem; padding: 0 .5rem; border: 1px solid var(--line); border-radius: .375rem; background: transparent; color: var(--fg); font: inherit; font-size: .75rem; white-space: nowrap; cursor: pointer; }
    .option[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-bg); font-weight: 500; }
    .option:disabled, .option[aria-disabled='true'] { cursor: default; }
    .tip { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .hint { margin: 0; color: var(--mut); font-size: .6875rem; }
    .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: .5rem .75rem; border-radius: .5rem; background: color-mix(in oklch, var(--state-error) 8%, var(--panel)); font-size: .75rem; }
    .confirm-text { flex: 1 1 14rem; min-width: 0; }
  `,
})
export class TriggerPolicyGroupsComponent {
  readonly trigger = input.required<TriggerView>();
  readonly isArmed = input.required<boolean>();
  readonly isLocked = input.required<boolean>();
  /** A write of this trigger is in flight: the options stay focusable and ignore activation. */
  readonly isWriting = input(false);
  readonly chosen = output<PolicyChoice>();

  private readonly injector = inject(Injector);
  private readonly cancelButton = viewChild<ElementRef<HTMLButtonElement>>('cancelButton');
  private readonly opened = computed(() => draftOf(this.trigger()));
  protected readonly groups = computed(() => policyGroupsOf(this.trigger(), this.opened()));

  /** What the editor would refuse to save in the stored trigger; a choice among these options does not change it. */
  protected readonly saveProblem = computed(() => problemOfDraft(this.opened()));

  /** A confirmation belongs to the trigger, revision and arming it was asked on. */
  private readonly confirmationScope = computed(() => `${this.trigger().id}@${this.trigger().contentRev}@${this.isArmed()}`);
  protected readonly pending = linkedSignal<string, PendingChoice | undefined>({ source: this.confirmationScope, computation: () => undefined });

  protected choose(option: PolicyOption, event: Event): void {
    if (this.isWriting()) return;
    if (option.isStored || option.chosenIn === undefined) return this.pending.set(undefined);
    const draft = option.chosenIn(this.opened());
    const chosenButton = event.currentTarget as HTMLElement;
    if (!this.isArmed()) return this.chosen.emit({ draft, chosenButton });
    this.pending.set({ label: option.label, draft, chosenButton });
    afterNextRender(() => this.cancelButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected confirm({ draft, chosenButton }: PendingChoice): void {
    this.pending.set(undefined);
    this.chosen.emit({ draft, chosenButton });
  }

  protected cancelOnEscape(event: Event): void {
    event.stopPropagation();
    this.cancel();
  }

  protected cancel(): void {
    const chosenButton = this.pending()?.chosenButton;
    this.pending.set(undefined);
    chosenButton?.focus();
  }
}
