import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, output, signal } from '@angular/core';
import { isBlankText, type EscalationQuestionView, type EscalationView } from '@openfleet/shared';
import { showBidiControlsAsEscapes, showInvisibleControlsAsEscapes } from '../core/bidi-escapes';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { compactElapsedLabel, elapsedSecondsSince } from '../design/elapsed-time';
import { ErrorLineComponent } from '../design/error-line.component';
import { KindBadgeComponent } from '../design/kind-badge.component';
import { passFocusOnWhenControlLeaves } from '../design/pass-focus-on';
import { tickingNow } from '../design/shared-clock';

const UNKNOWN_MANAGER_NAME = 'Unknown manager';
const CLOSED_MANAGER_NAME = 'Closed manager';

const draftKeyOf = (escalationId: string, questionId: string): string => `${escalationId}/${questionId}`;

const CARD_SELECTOR = '[data-escalation-id]';

const isAwaitingHuman = ({ status }: EscalationQuestionView): boolean => status === 'pending_human';

const isProvided = (text: string | undefined): text is string => text !== undefined && !isBlankText(text);

const readableIfProvided = (text: string | undefined): string | undefined => (isProvided(text) ? showBidiControlsAsEscapes(text) : undefined);

const MIN_OPTIONS_TO_CHOOSE_FROM = 2;

const isMissingADecisionField = ({ text, context, whyNow, options = [], recommendation, expectedAnswer }: EscalationQuestionView): boolean => {
  const distinctOptions = new Set(options.filter(isProvided).map((option) => option.trim()));
  const offersNoChoice = distinctOptions.size < MIN_OPTIONS_TO_CHOOSE_FROM;
  const hasABlankText = [text, context, whyNow, recommendation, expectedAnswer].some((value) => !isProvided(value));
  return hasABlankText || offersNoChoice;
};

const oldestFirstThenById = (first: EscalationView, second: EscalationView): number => {
  const byCreation = Date.parse(first.createdAt) - Date.parse(second.createdAt);
  if (byCreation !== 0) return byCreation;
  return first.id < second.id ? -1 : 1;
};

const identityLabelOf = ({ questionId, effectiveClasses, reason }: EscalationQuestionView): string => {
  const classesAndReason = [...effectiveClasses, ...(reason ? [reason] : [])].join(', ');
  return [questionId, classesAndReason].filter(Boolean).join(' · ');
};

/** The cards of the escalations waiting for a human answer: one answer per pending question, sent together. Every daemon text is drawn as inert plain text. */
@Component({
  selector: 'of-escalation-cards',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent, KindBadgeComponent],
  template: `
    <div role="status" aria-label="Escalations">
      <span class="sr-only">{{ announcement() }}</span>
    </div>
    @for (card of cards(); track card.id) {
      <article class="card of-card-focus-ring" data-testid="escalation-card" tabindex="-1" [attr.data-escalation-id]="card.id" [attr.aria-labelledby]="'escalation-manager-' + card.id + ' escalation-ticket-' + card.id">
        <span class="avatar" aria-hidden="true">{{ card.managerEmoji }}</span>
        <div class="body">
          <div class="meta">
            <of-kind-badge kind="escalation" />
            <span class="manager" data-testid="escalation-manager" [id]="'escalation-manager-' + card.id">{{ card.managerName }}</span>
            <span class="ticket" data-testid="escalation-ticket" [id]="'escalation-ticket-' + card.id">{{ card.ticket }}</span>
            @if (card.isIncomplete) {
              <span class="of-badge incomplete">Incomplete</span>
            }
            <span class="age" data-testid="escalation-age">{{ card.ageLabel }}</span>
          </div>
          <div class="questions" role="group" [attr.aria-label]="'Answer the escalation on ' + card.ticket">
            @for (field of card.fields; track field.questionId) {
              <div class="question" data-testid="escalation-question">
                <div class="section" data-testid="escalation-section">
                  <h2 class="section-title" data-testid="escalation-section-title">Decision</h2>
                  <label class="question-text" [for]="field.fieldId">{{ field.text ?? notProvided }}</label>
                  <span class="classes" data-testid="escalation-classes">{{ field.identity }}</span>
                </div>
                <div class="section" data-testid="escalation-section">
                  <h2 class="section-title" data-testid="escalation-section-title">Context</h2>
                  <p class="section-text">{{ field.context ?? notProvided }}</p>
                </div>
                <div class="section" data-testid="escalation-section">
                  <h2 class="section-title" data-testid="escalation-section-title">Why now</h2>
                  <p class="section-text">{{ field.whyNow ?? notProvided }}</p>
                </div>
                <div class="section" data-testid="escalation-section">
                  <h2 class="section-title" data-testid="escalation-section-title">Options</h2>
                  @if (field.options.length > 0) {
                    <ul class="options" aria-label="Options">
                      @for (option of field.options; track $index) {
                        <li>{{ option }}</li>
                      }
                    </ul>
                  } @else {
                    <p class="section-text">{{ notProvided }}</p>
                  }
                </div>
                <div class="section" data-testid="escalation-section">
                  <h2 class="section-title" data-testid="escalation-section-title">Recommendation</h2>
                  <p class="section-text" data-testid="escalation-recommendation">{{ field.recommendation ?? notProvided }}</p>
                </div>
                <div class="section" data-testid="escalation-section">
                  <h2 class="section-title" data-testid="escalation-section-title">Expected answer</h2>
                  <p class="section-text">{{ field.expectedAnswer ?? notProvided }}</p>
                </div>
                <textarea
                  class="answer"
                  rows="2"
                  [id]="field.fieldId"
                  [value]="field.answer"
                  [readOnly]="card.isPending"
                  (input)="setAnswer(card.id, field.questionId, $any($event.target).value)"
                ></textarea>
              </div>
            }
          </div>
          @if (card.handoverRefusal; as refusal) {
            <p class="refusal" data-testid="escalation-handover-refusal">Not listed in the manager's questions ({{ refusal.reason }}): {{ refusal.refusal }}</p>
            <div class="actions">
              <button type="button" class="of-btn" [attr.aria-label]="'Retry hand-over for ' + card.ticket" [disabled]="!isConnected()" [attr.aria-disabled]="card.isRetrying ? 'true' : null" (click)="retryHandover(card.id, $event.currentTarget!)">Retry hand-over</button>
            </div>
          }
          <p class="hint" [id]="'escalation-hint-' + card.id">Answer every question to send.</p>
          <div class="actions">
            <button type="button" class="of-btn of-btn--primary" data-testid="escalation-submit" [attr.aria-label]="'Send answers for ' + card.ticket" [attr.aria-describedby]="'escalation-hint-' + card.id" [disabled]="!card.canSubmit || !isConnected()" [attr.aria-disabled]="card.isPending ? 'true' : null" (click)="submit(card.id)">Send answers</button>
          </div>
          @if (card.error; as error) {
            <p><of-error-line data-testid="escalation-error" [glyph]="false">{{ error }}</of-error-line></p>
          }
        </div>
      </article>
    }
  `,
  styles: `
    :host { display: contents; }
    .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
    .card { display: flex; gap: .75rem; min-width: 0; padding: .875rem 1rem; border: 1px solid var(--line); border-radius: .625rem; background: var(--panel); }
    .avatar { display: flex; align-items: center; justify-content: center; flex: none; width: 2rem; height: 2rem; border-radius: .5rem; border: 1px solid var(--line); background: var(--sunk); }
    .body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: .5rem; }
    .meta { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
    .manager { font-weight: 500; overflow-wrap: anywhere; }
    .ticket { font-family: var(--mono); font-size: .75rem; color: var(--mut); overflow-wrap: anywhere; }
    .age { margin-left: auto; font-size: .6875rem; color: var(--mut); }
    .incomplete { border: 1px solid var(--line); font-family: var(--mono); }
    .section { display: flex; flex-direction: column; gap: .25rem; min-width: 0; }
    .section-title { margin: 0; font-size: .6875rem; font-weight: 600; color: var(--mut); }
    .section-text { margin: 0; font-size: .75rem; white-space: pre-wrap; overflow-wrap: anywhere; }
    .questions { display: flex; flex-direction: column; gap: .75rem; }
    .question { display: flex; flex-direction: column; gap: .25rem; min-width: 0; }
    .question-text { font-weight: 500; white-space: pre-wrap; overflow-wrap: anywhere; }
    .classes { font-family: var(--mono); font-size: .6875rem; color: var(--mut); }
    .options { margin: 0; padding: 0 0 0 1rem; font-size: .75rem; overflow-wrap: anywhere; }
    .answer { width: 100%; box-sizing: border-box; padding: .375rem .5rem; border: 1px solid var(--line); border-radius: .375rem; background: var(--sunk); color: var(--fg); font: inherit; resize: vertical; }
    .answer:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; }
    .hint { margin: 0; font-size: .75rem; color: var(--mut); }
    .refusal { margin: 0; font-size: .75rem; color: var(--mut); white-space: pre-wrap; overflow-wrap: anywhere; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
  `,
})
export class EscalationCardsComponent {
  /** Emitted when the card that had the focus leaves and no other card can take it. */
  readonly noCardLeft = output<void>();
  private readonly events = inject(FleetEventsService);
  private readonly api = inject(FleetApiService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly now = tickingNow();
  protected readonly isConnected = this.events.connected;
  protected readonly notProvided = 'Not provided';
  private readonly drafts = signal<Readonly<Record<string, string>>>({});
  private readonly pendingIds = signal<ReadonlySet<string>>(new Set());
  private readonly retryingIds = signal<ReadonlySet<string>>(new Set());
  /** The buttons themselves: a later refusal draws a new one, which nobody has pressed. */
  private readonly pressedRetryButtons = new WeakSet<EventTarget>();
  private readonly errorsById = signal<Readonly<Record<string, string>>>({});

  constructor() {
    passFocusOnWhenControlLeaves((control) => this.focusTargetAfter(control));
  }

  /**
   * A card that stays takes the focus itself and one that left hands it to a following card.
   * An answer field takes it only from a Retry hand-over the person pressed: otherwise they did not aim at that card's fields.
   */
  private focusTargetAfter(control: HTMLElement): (() => HTMLElement | null | undefined) | undefined {
    const card = control.closest<HTMLElement>(CARD_SELECTOR);
    if (!card) return undefined;
    const cards = [...this.host.nativeElement.querySelectorAll<HTMLElement>(CARD_SELECTOR)];
    const followingCards = cards.slice(cards.indexOf(card) + 1);
    return () => {
      const hasRetryHandedOver = this.pressedRetryButtons.has(control) && !control.isConnected;
      if (card.isConnected) return hasRetryHandedOver ? card.querySelector('textarea') : card;
      const nextCard = followingCards.find((following) => following.isConnected);
      if (!nextCard) this.noCardLeft.emit();
      return nextCard;
    };
  }

  private readonly sessionsById = computed(() => new Map(this.events.sessions().map((session) => [session.id, session])));
  private readonly managersById = computed(() => new Map(this.events.managers().map((manager) => [manager.sessionId, manager])));

  private managerNameOf(managerId: string): string {
    const session = this.sessionsById().get(managerId);
    if (session) return showInvisibleControlsAsEscapes(session.name);
    const isStillListedAsManager = this.managersById().has(managerId);
    return isStillListedAsManager ? CLOSED_MANAGER_NAME : UNKNOWN_MANAGER_NAME;
  }

  private readonly sortedEscalations = computed(() => [...this.events.escalations()].sort(oldestFirstThenById));

  protected readonly announcement = computed(() => {
    const count = this.events.escalations().length;
    if (count === 0) return '';
    return count === 1 ? '1 escalation needs you' : `${count} escalations need you`;
  });

  protected readonly cards = computed(() => {
    const nowMs = this.now();
    const drafts = this.drafts();
    return this.sortedEscalations().map((escalation) => {
      const fields = escalation.questions.filter(isAwaitingHuman).map((question) => ({
        questionId: question.questionId,
        fieldId: `escalation-answer-${escalation.id}-${question.questionId}`,
        text: readableIfProvided(question.text),
        identity: showBidiControlsAsEscapes(identityLabelOf(question)),
        context: readableIfProvided(question.context),
        whyNow: readableIfProvided(question.whyNow),
        options: (question.options ?? []).filter(isProvided).map(showBidiControlsAsEscapes),
        recommendation: readableIfProvided(question.recommendation),
        expectedAnswer: readableIfProvided(question.expectedAnswer),
        answer: drafts[draftKeyOf(escalation.id, question.questionId)] ?? '',
      }));
      const areAllQuestionsAnswered = fields.length > 0 && fields.every(({ answer }) => answer.trim() !== '');
      return {
        id: escalation.id,
        ticket: showBidiControlsAsEscapes(escalation.ticket),
        managerName: this.managerNameOf(escalation.managerId),
        managerEmoji: this.sessionsById().get(escalation.managerId)?.emoji ?? '',
        ageLabel: compactElapsedLabel(elapsedSecondsSince(escalation.createdAt, nowMs)),
        isIncomplete: escalation.questions.filter(isAwaitingHuman).some(isMissingADecisionField),
        fields,
        canSubmit: areAllQuestionsAnswered,
        isPending: this.pendingIds().has(escalation.id),
        handoverRefusal: escalation.handoverRefusal && { reason: showBidiControlsAsEscapes(escalation.handoverRefusal.reason), refusal: showBidiControlsAsEscapes(escalation.handoverRefusal.refusal) },
        isRetrying: this.retryingIds().has(escalation.id),
        error: this.errorsById()[escalation.id],
      };
    });
  });

  protected setAnswer(escalationId: string, questionId: string, answer: string): void {
    this.drafts.update((drafts) => ({ ...drafts, [draftKeyOf(escalationId, questionId)]: answer }));
  }

  protected async submit(escalationId: string): Promise<void> {
    if (this.pendingIds().has(escalationId)) return;
    const card = this.cards().find((candidate) => candidate.id === escalationId);
    if (!card?.canSubmit) return;
    this.setPending(escalationId, true);
    this.errorsById.update((errors) => Object.fromEntries(Object.entries(errors).filter(([id]) => id !== escalationId)));
    try {
      await this.api.answerEscalation(escalationId, { answers: card.fields.map(({ questionId, answer }) => ({ question_id: questionId, answer: answer.trim() })) });
    } catch (error) {
      this.errorsById.update((errors) => ({ ...errors, [escalationId]: copyFor(error, { action: 'generic' }).text }));
    } finally {
      this.setPending(escalationId, false);
    }
  }

  protected async retryHandover(escalationId: string, button: EventTarget): Promise<void> {
    if (this.retryingIds().has(escalationId)) return;
    this.retryingIds.update((ids) => new Set(ids).add(escalationId));
    this.pressedRetryButtons.add(button);
    this.errorsById.update((errors) => Object.fromEntries(Object.entries(errors).filter(([id]) => id !== escalationId)));
    try {
      await this.api.retryEscalationHandover(escalationId);
    } catch (error) {
      this.pressedRetryButtons.delete(button);
      this.errorsById.update((errors) => ({ ...errors, [escalationId]: copyFor(error, { action: 'retry_escalation_handover' }).text }));
    } finally {
      this.retryingIds.update((ids) => new Set([...ids].filter((id) => id !== escalationId)));
    }
  }

  private setPending(escalationId: string, isPending: boolean): void {
    this.pendingIds.update((ids) => {
      const next = new Set(ids);
      if (isPending) next.add(escalationId);
      else next.delete(escalationId);
      return next;
    });
  }
}
