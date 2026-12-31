import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, signal, untracked, viewChild, type Signal } from '@angular/core';
import { escapedControlsOf, type TriggerFireView } from '@openfleet/shared';
import { withConditionAdded, withConditionChanged, withConditionRemoved, type ConditionChange } from './conditions-draft';
import { latestNamesOf } from './latest-names';
import { playbookChoicesOf, type PlaybookChoice } from './playbook-choices';
import { acceptedOwnerOf, projectTargetsOf, type OwnerChoice, type ProjectTargets } from './owner-choices';
import { TriggerEditorComponent } from './trigger-editor.component';
import { TriggerPolicyGroupsComponent, type PolicyChoice } from './trigger-policy-groups.component';
import type { RunDraft } from './run-draft';
import type { WhenDraft } from './when-draft';
import { copyFor, retryOfError } from '../core/error-copy';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { OperatorNonceMinter } from '../core/operator-nonce-minter';
import type { TriggerView } from '../core/playbook-trigger-views';
import { BannerComponent } from '../design/banner.component';
import { ErrorLineComponent } from '../design/error-line.component';
import { approvalReviewOf, previewOf } from './approval-review';
import { LOADING, failedLoadOf, loadedValueOf, mapLoad, type Load } from './load-state';
import { FIRE_REASON_LABELS, LEDGER_STATE_LABELS, conditionText, runText, whenText } from './rule-text';
import { changesOf, draftOf, newTriggerDraft, problemOfDraft,type TriggerEditDraft } from './trigger-edit-draft';
import { STATE_FILTERS, listStateOf, type StateFilter, type TriggerListState } from './trigger-list-state';

type ArmingState = 'disarmed' | 'armed' | 'lapsed';
type PillState = ArmingState | 'unknown';

interface WriteFailure {
  message: string;
}

/** A write the daemon accepted whose effect on the trigger could not be read back: nothing on screen says what the daemon holds. */
interface UnconfirmedState {
  triggerId: string;
  mayBeArmed: boolean;
}

interface WriteTarget {
  triggerId: string;
  mayBeArmedAfterwards: boolean;
  focusOnSuccess?: () => void;
}

type ListRefresh = { confirmed: true } | { confirmed: false; error: unknown };

const HISTORY_READS_AT_ONCE = 4;

const PILL_LABELS: Record<PillState, string> = { disarmed: 'Disarmed', armed: 'Armed', lapsed: 'Arming lapsed', unknown: 'State unknown — reload' };

/** An armed trigger whose digest to review is no longer the approved one is armed on paper only: the engine does not fire it. */
function armingStateOf(trigger: TriggerView): ArmingState {
  const isArmed = trigger.armedAt !== null;
  if (!isArmed) return 'disarmed';
  const hasLapsed = trigger.reviewDigest !== undefined && trigger.reviewDigest !== trigger.approvedGraphDigest;
  return hasLapsed ? 'lapsed' : 'armed';
}

/** What the human reviewed is the revision and the digest on their screen; the trigger read again must still be that. */
const hasMovedSinceReview = ({ reviewed, current }: { reviewed: TriggerView; current: TriggerView }) =>
  current.contentRev !== reviewed.contentRev || current.reviewDigest !== reviewed.reviewDigest;

/** Spoken as the daemon would refuse a stale revision, so the copy and the advice to reload come from the error registry. */
const reviewedRuleHasMoved = () => new ApiError(409, 'the reviewed rule changed before arming', 'stale_revision');

/** Only the desktop shell mints the proof of a human gesture, so a proof that cannot be minted is spoken as the daemon refuses a missing one. */
const humanProofIsUnavailable = () => new ApiError(403, 'the desktop app gave no proof of a human gesture', 'human_proof_required');

/** The triggers of a project: the list, then for the chosen one its rule as stored, its arming and the history of its fires. */
@Component({
  selector: 'of-triggers-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BannerComponent, ErrorLineComponent, NgTemplateOutlet, TriggerEditorComponent, TriggerPolicyGroupsComponent],
  template: `
    <div class="split">
      <nav class="list" aria-label="Triggers">
        <button #createButton type="button" class="of-btn of-btn--compact create"(click)="startCreating()">New trigger</button>
        @switch (triggers().status) {
          @case ('loading') { <div class="skeleton" data-testid="triggers-loading" role="status" aria-label="Loading triggers"></div> }
          @case ('failed') {
            <of-banner data-testid="triggers-error" variant="error" glyph="✕" title="Triggers unavailable" [description]="failureMessage()">
              <button type="button" class="of-btn of-btn--compact" (click)="reload()">Retry</button>
            </of-banner>
          }
        }
        @if (loadedTriggers(); as items) {
          @if (items.length === 0) {
            <p class="empty" data-testid="triggers-empty"><span class="empty-title">No triggers yet.</span>This project has none.</p>
          } @else {
            <div class="filters" role="group" aria-label="Filter by state">
              @for (chip of filterChips(); track chip.filter) {
                <button type="button" class="chip of-focus-ring" [attr.aria-pressed]="chip.filter === stateFilter()" (click)="stateFilter.set(chip.filter)">{{ chip.filter }} {{ chip.count }}</button>
              }
            </div>
            @if (listedTriggers().length === 0) {
              <p class="empty" data-testid="triggers-none-in-state">No {{ stateFilter() }} trigger.</p>
            }
            <ul>
              @for (trigger of listedTriggers(); track trigger.id) {
                <li>
                  <button type="button" class="row of-focus-ring" [attr.aria-current]="trigger.id === selectedId() ? 'true' : null" (click)="select(trigger.id)">
                    <span class="row-head">
                      <span class="row-title">{{ trigger.title || 'Untitled' }}</span>
                      <span class="row-state" [attr.data-state]="rowStateOf(trigger)">{{ rowStateOf(trigger) }}</span>
                    </span>
                    <span class="row-meta">rev. {{ trigger.contentRev }}</span>
                  </button>
                </li>
              }
            </ul>
          }
        }
      </nav>

      <section class="detail" aria-live="polite" data-testid="trigger-detail">
        @if (isCreating()) {
          <h2>New trigger</h2>
          <ng-container [ngTemplateOutlet]="writeAlertLine" />
          <ng-container [ngTemplateOutlet]="editorForm" />
        } @else if (selected(); as trigger) {
          <header>
            <h2 #triggerHeading tabindex="-1">{{ trigger.title || 'Untitled' }}</h2>
            <p class="meta">
              <span class="pill" data-testid="trigger-arming-pill" [attr.data-state]="pillStateOf(trigger)">{{ pillLabelOf(trigger) }}</span>
              <span data-testid="trigger-arming">{{ armingText(trigger) }}</span>
            </p>
          </header>

          @if (needsArmingByOwner(trigger)) {
            <div class="needs-arming" role="note" aria-labelledby="needs-arming-title">
              <strong id="needs-arming-title">Needs arming</strong>
              <span>{{ bannerOwnerText(trigger) }} owns this trigger. Triggers stay disarmed until you review what they’ll run.</span>
            </div>
          }

          @if (unconfirmedState(); as unconfirmed) {
            <p data-testid="state-unknown">The daemon accepted the write, but reading it back failed: the state of this trigger is unknown. Reload before acting.</p>
            <div class="actions">
              <button type="button" class="of-btn of-btn--compact" (click)="recheck()">Reload</button>
              @if (unconfirmed.mayBeArmed) {
                <button type="button" class="of-btn of-btn--compact" [attr.aria-disabled]="isWriting() ? 'true' : null" (click)="disarm(trigger)">Disarm</button>
              }
            </div>
          } @else {
            <h3>Rule</h3>
            <dl class="rule">
              <dt>When</dt><dd>{{ whenText(trigger.when) }}</dd>
              <dt>Conditions</dt>
              <dd>
                @if (trigger.conditions.length === 0) { None } @else {
                  <ol class="conditions">
                    @for (condition of trigger.conditions; track condition.id; let first = $first) { <li>{{ conditionText(condition, { isFirst: first }) }}</li> }
                  </ol>
                }
              </dd>
              <dt>Runs</dt><dd>{{ runTextOf(trigger) }}</dd>
              <dt>Owned by</dt><dd>{{ ownedByText(trigger) }}</dd>
              <dt>Policy</dt><dd>{{ policyText(trigger) }}</dd>
            </dl>
            <of-trigger-policy-groups [trigger]="trigger" [isArmed]="armingStateOf(trigger) === 'armed'" [isLocked]="draft() !== undefined" [isWriting]="isWriting()" (chosen)="savePolicyChoice(trigger, $event)" />
          }

          <ng-container [ngTemplateOutlet]="writeAlertLine" />

          @if (draft()) {
            <ng-container [ngTemplateOutlet]="editorForm" />
          } @else if (unconfirmedState() === undefined) {
            @if (isSavedNoticeShown()) {
              <p class="notice" data-testid="edit-saved-notice">Edit saved: the trigger is disarmed; read it again before arming it.</p>
            }
            <h3>Review before arming</h3>
            <p class="muted">Everything the digest covers, as plain text: what is written in the trigger is never interpreted.</p>
            <dl class="review" data-testid="review-fields">
              @for (row of reviewRows(); track row.key) {
                <dt>{{ row.label }}</dt>
                <dd>
                  <span class="review-text">{{ row.shownText }}</span>
                  @if (row.hiddenChars > 0) {
                    <span class="muted"> … {{ row.hiddenChars }} characters hidden</span>
                    <button type="button" class="of-btn of-btn--compact" [attr.aria-label]="'Read all: ' + row.label" (click)="readAll(row.key)">Read all</button>
                  }
                </dd>
              }
            </dl>
            <p data-testid="review-digest">Digest to approve, read-only: <code>{{ trigger.reviewDigest ?? 'unavailable' }}</code></p>
            @if (armBlockedReason(); as reason) { <p class="error" data-testid="arm-blocked"><of-error-line>{{ reason }}</of-error-line></p> }
            <div class="actions">
              @if (armingStateOf(trigger) !== 'armed') {
                <button type="button" class="of-btn of-btn--compact" [attr.aria-label]="'Arm revision ' + trigger.contentRev" [disabled]="armBlockedReason() !== undefined" [attr.aria-disabled]="isWriting() ? 'true' : null" (click)="arm(trigger)">Arm</button>
              }
              @if (trigger.armedAt !== null) {
                <button type="button" class="of-btn of-btn--compact" [attr.aria-disabled]="isWriting() ? 'true' : null" (click)="disarm(trigger)">Disarm</button>
              }
              <button #editButton type="button" class="of-btn of-btn--compact" [disabled]="isWriting()" (click)="startEditing(trigger)">Edit</button>
            </div>
          }

          <h3>Recent runs</h3>
          @switch (fires().status) {
            @case ('loading') { <div class="skeleton" data-testid="fires-loading" role="status" aria-label="Loading runs"></div> }
            @case ('failed') {
              <of-banner data-testid="fires-error" variant="error" glyph="✕" title="History unavailable" [description]="firesFailureMessage()">
                <button type="button" class="of-btn of-btn--compact" (click)="select(trigger.id)">Retry</button>
              </of-banner>
            }
          }
          @if (loadedFires(); as firesOfTrigger) {
            @if (firesOfTrigger.length === 0) {
              <p class="muted" data-testid="fires-empty">This trigger has not fired yet.</p>
            } @else {
              <ul class="fires" aria-label="Recent runs of the trigger">
                @for (fire of firesOfTrigger; track fire.id) {
                  <li [attr.data-testid]="'fire-' + fire.id">
                    <span class="state" [attr.data-state]="fire.ledgerState">{{ ledgerLabel(fire) }}</span>
                    <time [attr.datetime]="fire.firedAt">{{ fire.firedAt }}</time>
                    @if (fire.reason !== null) { <span class="muted">{{ reasonLabel(fire) }}</span> }
                  </li>
                }
              </ul>
            }
          }
        } @else {
          <p class="muted" data-testid="trigger-none-selected">Choose a trigger to read its rule and its recent runs.</p>
        }
      </section>
    </div>

    <ng-template #writeAlertLine>
      @if (writeFailure(); as failure) {
        <p #writeAlert tabindex="-1" class="error" role="alert" data-testid="write-error"><of-error-line>{{ failure.message }}</of-error-line></p>
      }
    </ng-template>

    <ng-template #editorForm>
      @if (draft(); as editing) {
        <of-trigger-editor
          [draft]="editing" [problem]="draftProblem()" [managers]="managers()" [sessions]="sessionChoices()" [playbooks]="playbooks()" [isWriting]="isWriting()" [isNew]="isCreating()"
          (draftChange)="editDraft($event)" (whenChange)="editWhen($event)" (runChange)="editRun($event)"
          (conditionAdded)="addCondition()" (conditionRemoved)="removeCondition($event)" (conditionChange)="changeCondition($event)" (ownerChosen)="chooseOwner($event)" (managersRetried)="loadManagers()" (playbooksRetried)="loadPlaybooks()"
          (submitted)="submitDraft($event)" (cancelled)="cancelEdit()"
        />
      }
    </ng-template>
  `,
  styles: `
    :host { display: flex; flex: 1 1 0%; min-height: 0; min-width: 0; }
    .split { flex: 1; display: flex; min-height: 0; min-width: 0; }
    .list { width: 18rem; flex: none; overflow: auto; border-right: 1px solid var(--line); padding: .5rem; }
    ul { list-style: none; margin: 0; padding: 0; }
    .row { width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: .125rem; padding: .5rem .625rem; border: 0; border-radius: .5rem; background: transparent; color: var(--fg); font: inherit; text-align: left; cursor: pointer; }
    .row[aria-current='true'] { background: var(--sunk); }
    .row-head { align-self: stretch; display: flex; align-items: center; gap: .375rem; }
    .row-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
    .row-state { flex: none; padding: 0 .3125rem; border-radius: .1875rem; background: var(--sunk); font-family: var(--mono); font-size: .6875rem; white-space: nowrap; }
    .row-state[data-state='needs arming'] { color: var(--fg); box-shadow: inset 0 0 0 1px var(--state-waiting-permission); }
    .row-state[data-state='armed'] { color: var(--fg); box-shadow: inset 0 0 0 1px var(--state-idle); }
    .row-state[data-state='error'] { color: var(--fg); box-shadow: inset 0 0 0 1px var(--state-error); }
    .create { margin-bottom: .5rem; }
    .filters { display: flex; flex-wrap: wrap; gap: .25rem; padding-bottom: .5rem; }
    .chip { height: 1.375rem; padding: 0 .4375rem; border: 1px solid var(--line); border-radius: .6875rem; background: var(--panel); color: var(--fg); font: inherit; font-size: .6875rem; cursor: pointer; }
    .chip[aria-pressed='true'] { background: var(--sunk); }
    .row-meta, .muted, .meta { color: var(--mut); font-size: .8125rem; }
    .detail { flex: 1; min-width: 0; overflow: auto; overflow-wrap: anywhere; padding: 1rem; display: flex; flex-direction: column; gap: .5rem; }
    h2 { margin: 0; font-size: 1rem; } h3 { margin: .75rem 0 0; font-size: .875rem; }
    .rule { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; margin: 0; }
    .rule dt { color: var(--mut); } .rule dd { margin: 0; }
    .review { display: grid; grid-template-columns: max-content 1fr;gap: .25rem 1rem; margin: 0; }
    .review dt { color: var(--mut); } .review dd { margin: 0; }
    .review-text { white-space: pre-wrap; }
    .conditions { margin: 0; padding-left: 1.25rem; }
    .fires li { display: flex; flex-wrap: wrap; gap: .5rem; padding: .25rem 0; }
    .state[data-state='needs_review'] { padding: 0 .3125rem; border-radius: .1875rem; color: var(--fg); box-shadow: inset 0 0 0 1px var(--state-error); }
    .pill {display: inline-block; margin-right: .5rem; padding: 0 .5rem; border-radius: 999px; background: var(--sunk); color: var(--fg); font-weight: 500; }
    .pill[data-state='lapsed'] { color: var(--fg); box-shadow: inset 0 0 0 1px var(--state-error); }
    .error { margin: 0; }
    .needs-arming { display: flex; flex-direction: column; gap: .375rem; padding: .75rem .875rem; border: 1px solid var(--state-waiting-permission); border-radius: .5rem; background: var(--panel); }
    .notice { margin: 0; padding-left: .5rem; color: var(--fg); border-left: 2px solid transparent; border-left-color: var(--state-error); font-weight: 500; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    .skeleton { height: 8rem; margin: .5rem; border-radius: .625rem; background: var(--sunk); }
    .empty { display: flex; flex-direction: column; gap: .25rem; padding: 2rem 1rem; text-align: center; color: var(--mut); }
    .empty-title { color: var(--fg); font-weight: 500; }
  `,
})
export class TriggersPanelComponent {
  readonly projectId = input.required<string>();

  private readonly api = inject(FleetApiService);
  private readonly nonceMinter = inject(OperatorNonceMinter);
  private readonly injector = inject(Injector);
  private readonly triggerHeading = viewChild<ElementRef<HTMLElement>>('triggerHeading');
  private readonly writeAlert = viewChild<ElementRef<HTMLElement>>('writeAlert');
  private readonly createButton = viewChild<ElementRef<HTMLElement>>('createButton');
  private readonly editButton = viewChild<ElementRef<HTMLElement>>('editButton');
  protected readonly triggers = signal<Load<TriggerView[]>>(LOADING);
  protected readonly selectedId = signal<string | undefined>(undefined);
  protected readonly fires = signal<Load<TriggerFireView[]>>(LOADING);
  protected readonly stateFilter = signal<StateFilter>('all');
  private readonly lastFireById = signal<ReadonlyMap<string, TriggerFireView>>(new Map());
  protected readonly draft = signal<TriggerEditDraft | undefined>(undefined);
  private readonly projectTargets = signal<Load<ProjectTargets>>(LOADING);
  protected readonly managers = computed<Load<OwnerChoice[]>>(() => mapLoad(this.projectTargets(), (targets) => targets.managers));
  protected readonly sessionChoices = computed<Load<OwnerChoice[]>>(() => mapLoad(this.projectTargets(), (targets) => targets.sessions));
  protected readonly playbooks = signal<Load<PlaybookChoice[]>>(LOADING);
  /** Kept apart from the choices of the editor, so closing a form loses no name. */
  private readonly sessionNames = latestNamesOf(() => this.projectId());
  private readonly playbookNames = latestNamesOf(() => this.projectId());
  private readonly targetNameById = computed(() => new Map([...this.sessionNames.nameById(), ...this.playbookNames.nameById()]));
  protected readonly isCreating = signal(false);
  private readonly isCreationInFlight = signal(false);
  private readonly savedTriggerId =signal<string | undefined>(undefined);
  protected readonly writeFailure = signal<WriteFailure | undefined>(undefined);
  private readonly triggerIdsBeingWritten = signal<readonly string[]>([]);
  private readonly unconfirmedStates = signal<readonly UnconfirmedState[]>([]);
  private readonly readInFullFieldIds = signal<ReadonlySet<string>>(new Set());

  protected readonly armingStateOf = armingStateOf;

  protected readonly loadedTriggers = computed(() => loadedValueOf(this.triggers()));
  protected readonly loadedFires = computed(() => loadedValueOf(this.fires()));
  protected readonly selected = computed(() => this.loadedTriggers()?.find((trigger) => trigger.id === this.selectedId()));
  protected readonly failureMessage = computed(() => { const load = this.triggers(); return load.status === 'failed' ? load.message : ''; });
  protected readonly firesFailureMessage = computed(() => { const load = this.fires(); return load.status === 'failed' ? load.message : ''; });

  protected readonly filterChips = computed(() => {
    const states = (this.loadedTriggers() ?? []).map((trigger) => this.rowStateOf(trigger));
    return STATE_FILTERS.map((filter) => ({ filter, count: filter === 'all' ? states.length : states.filter((state) => state === filter).length }));
  });
  protected readonly listedTriggers = computed(() => {
    const filter = this.stateFilter();
    const triggers = this.loadedTriggers() ?? [];
    return filter === 'all' ? triggers : triggers.filter((trigger) => this.rowStateOf(trigger) === filter);
  });

  protected readonly isWriting = computed(() => (this.isCreating() ? this.isCreationInFlight() : this.triggerIdsBeingWritten().includes(this.selectedId() ?? '')));
  protected readonly draftProblem = computed(() => { const draft = this.draft(); return draft === undefined ? undefined : problemOfDraft(draft); });

  protected readonly unconfirmedState = computed(() => this.unconfirmedStates().find((state) => state.triggerId === this.selectedId()));
  protected readonly isSavedNoticeShown = computed(() => this.savedTriggerId() !== undefined && this.savedTriggerId() === this.selectedId());

  /** A field read in full stays read for this exact content only: another trigger or another revision starts unread. */
  private readonly reviewScope = computed(() => {
    const trigger = this.selected();
    return trigger === undefined ? '' : `${trigger.id}@${trigger.contentRev}@${trigger.reviewDigest}`;
  });
  private readonly review = computed(() => {
    const trigger = this.selected();
    return trigger === undefined ? { fields: [], unreadable: [] } : approvalReviewOf(trigger, this.targetNameById());
  });
  protected readonly reviewRows = computed(() => {
    const readInFull = this.readInFullFieldIds();
    return this.review().fields.map((field) => {
      const isReadInFull = readInFull.has(this.fieldId(field.key));
      const { shownText, hiddenChars } = isReadInFull ? { shownText: field.text, hiddenChars: 0 } : previewOf(field.text);
      const isCutAndUnread = hiddenChars > 0;
      return { key: field.key, label: field.label, shownText, hiddenChars, isCutAndUnread };
    });
  });
  protected readonly armBlockedReason = computed(() => {
    const unreadable = this.review().unreadable;
    const cutLabels = this.reviewRows().filter((row) => row.isCutAndUnread).map((row) => row.label);
    const reasons = [
      unreadable.length > 0 ? `Cannot arm: this screen cannot show ${unreadable.join(', ')}.` : undefined,
      cutLabels.length > 0 ? `Arming needs everything read: ${cutLabels.join(', ')}.` : undefined,
    ].filter((reason) => reason !== undefined);
    return reasons.length === 0 ? undefined : reasons.join(' ');
  });

  protected readonly whenText = whenText;
  protected runTextOf(trigger: TriggerView): string {
    return runText(trigger.run, { nameById: this.targetNameById() });
  }
  protected readonly conditionText = conditionText;

  private latestListRequest = 0;
  private latestFiresRequest = 0;
  private latestManagersRequest = 0;
  private latestPlaybooksRequest = 0;
  private latestFiresBatch = 0;
  private startedHistoryReads = 0;
  private readonly publishedReadByTriggerId = new Map<string, number>();
  private addedConditionCount = 0;

  constructor() {
    effect(() => {
      this.projectId();
      untracked(() => {
        this.latestFiresRequest += 1;
        this.selectedId.set(undefined);
        this.stateFilter.set('all');
        this.unconfirmedStates.set([]);
        this.sessionNames.clear();
        this.playbookNames.clear();
        this.forgetWriteState();
        void this.reload();
      });
    });
  }

  protected async reload(): Promise<void> {
    const request = ++this.latestListRequest;
    this.latestFiresBatch += 1;
    this.triggers.set(LOADING);
    try {
      const items = await this.api.listTriggers(this.projectId());
      if (request === this.latestListRequest) this.showList(items);
    } catch (error) {
      if (request === this.latestListRequest) this.triggers.set(failedLoadOf(error));
    }
  }

  /** A list just read is the truth about every trigger in it, so no state stays unconfirmed. */
  private showList(items: TriggerView[]): void {
    this.triggers.set({ status: 'loaded', value: items });
    this.unconfirmedStates.set([]);
    this.nameThePlaybookOfTheSelectedTrigger();
    void this.loadLastFires(items);
  }

  /**
   * Reads the history of each listed trigger, a few at a time, until a newer list takes over.
   * A history that cannot be read keeps the last fire known for its trigger.
   */
  private async loadLastFires(items: TriggerView[]): Promise<void> {
    const batch = ++this.latestFiresBatch;
    const unreadTriggers = items.values();
    const readInTurn = async () => {
      for (const trigger of unreadTriggers) {
        await this.readHistory(trigger.id).catch(() => undefined);
        if (batch !== this.latestFiresBatch) return;
      }
    };
    await Promise.all(Array.from({ length: HISTORY_READS_AT_ONCE }, readInTurn));
  }

  private async readHistory(triggerId: string): Promise<TriggerFireView[]> {
    const read = ++this.startedHistoryReads;
    const fires = await this.api.listTriggerFires(triggerId);
    this.publishNewestFire({ triggerId, read, newestFire: fires[0] });
    return fires;
  }

  /** The newest fire says whether a trigger is in error; a read that started before the published one is out of date. */
  private publishNewestFire({ triggerId, read, newestFire }: { triggerId: string; read: number; newestFire: TriggerFireView | undefined }): void {
    const isOutOfDate = read < (this.publishedReadByTriggerId.get(triggerId) ?? 0);
    if (isOutOfDate) return;
    this.publishedReadByTriggerId.set(triggerId, read);
    this.lastFireById.update((fireById) => {
      const next = new Map(fireById);
      if (newestFire === undefined) next.delete(triggerId);
      else next.set(triggerId, newestFire);
      return next;
    });
  }

  protected async select(triggerId: string): Promise<void> {
    const request = ++this.latestFiresRequest;
    this.selectedId.set(triggerId);
    this.forgetWriteState();
    this.fires.set(LOADING);
    void this.loadManagers();
    if (this.selected()?.run.kind === 'run_playbook') void this.loadPlaybooks();
    try {
      const fires = await this.readHistory(triggerId);
      if (request === this.latestFiresRequest) this.fires.set({ status: 'loaded', value: fires });
    } catch (error) {
      if (request === this.latestFiresRequest) this.fires.set(failedLoadOf(error));
    }
  }

  /** The refusal and the open form belong to the trigger chosen when they appeared. */
  private forgetWriteState(): void {
    this.writeFailure.set(undefined);
    this.savedTriggerId.set(undefined);
    this.closeDraft();
  }

  /** A list of managers asked for by a form that is closed belongs to no form: its answer is ignored. */
  private closeDraft(): void {
    this.latestManagersRequest += 1;
    this.latestPlaybooksRequest += 1;
    this.draft.set(undefined);
    this.isCreating.set(false);
  }

  protected async loadManagers(): Promise<void> {
    const request = ++this.latestManagersRequest;
    this.projectTargets.set(LOADING);
    const publishNames = this.sessionNames.startRead();
    try {
      const sessions = await this.api.listSessions();
      const targets = projectTargetsOf({ sessions, projectId: this.projectId() });
      publishNames(targets.nameById);
      if (request === this.latestManagersRequest) this.projectTargets.set({ status: 'loaded', value: targets });
    } catch (error) {
      if (request === this.latestManagersRequest) this.projectTargets.set(failedLoadOf(error));
    }
  }

  /** The playbooks of this project, for a RUN that runs one; the answer of a form that is closed or of an older ask is ignored. */
  protected async loadPlaybooks(): Promise<void> {
    const request = ++this.latestPlaybooksRequest;
    this.playbooks.set(LOADING);
    try {
      const choices = await this.readPlaybookChoices();
      if (request === this.latestPlaybooksRequest) this.playbooks.set({ status: 'loaded', value: choices });
    } catch (error) {
      if (request === this.latestPlaybooksRequest) this.playbooks.set(failedLoadOf(error));
    }
  }

  private async readPlaybookChoices(): Promise<PlaybookChoice[]> {
    const publishNames = this.playbookNames.startRead();
    const projectId = this.projectId();
    const choices = playbookChoicesOf({ playbooks: await this.api.listPlaybooks(projectId), projectId });
    publishNames(choices.map((choice) => [choice.id, choice.label] as const));
    return choices;
  }

  /** A list just read may turn the trigger on screen into a run of a playbook that has no name yet; its id stands in if the read fails. */
  private nameThePlaybookOfTheSelectedTrigger(): void {
    const run = this.selected()?.run;
    const isUnnamedPlaybookRun = run?.kind === 'run_playbook' && !this.playbookNames.nameById().has(run.playbookId);
    if (isUnnamedPlaybookRun) void this.readPlaybookChoices().catch(() => undefined);
  }

  protected arm(reviewed: TriggerView): Promise<void> {
    return this.performWrite({ triggerId: reviewed.id, mayBeArmedAfterwards: true }, async () => {
      const current = await this.api.getTrigger(reviewed.id);
      if (hasMovedSinceReview({ reviewed, current })) throw reviewedRuleHasMoved();
      const humanProof = await this.nonceMinter.mintTriggerArmingNonce(reviewed.id).catch(() => { throw humanProofIsUnavailable(); });
      await this.api.armTrigger({ triggerId: reviewed.id, approvedRev: reviewed.contentRev, humanProof });
    });
  }

  protected disarm(trigger: TriggerView): Promise<void> {
    return this.performWrite({ triggerId: trigger.id, mayBeArmedAfterwards: true }, async () => { await this.api.disarmTrigger(trigger.id); });
  }

  /** Reads the list again for a trigger whose state is unknown; a list that cannot be read keeps it unknown and says so. */
  protected async recheck(): Promise<void> {
    const selectionAtStart = this.latestFiresRequest;
    const refresh = await this.refreshTriggers();
    const isStillOnSelectionAtStart = selectionAtStart === this.latestFiresRequest;
    if (refresh.confirmed || !isStillOnSelectionAtStart) return;
    this.writeFailure.set({ message: copyFor(refresh.error, { action: 'generic' }).text });
    this.focusAfterRender(this.writeAlert);
  }

  protected readAll(fieldKey: string): void {
    this.readInFullFieldIds.update((ids) => new Set(ids).add(this.fieldId(fieldKey)));
  }

  private fieldId(fieldKey: string): string {
    return `${this.reviewScope()}|${fieldKey}`;
  }

  protected startEditing(trigger: TriggerView): void {
    this.writeFailure.set(undefined);
    this.savedTriggerId.set(undefined);
    const editing = draftOf(trigger);
    this.draft.set(editing);
    void this.loadManagers();
    if (editing.run?.kind === 'run_playbook') void this.loadPlaybooks();
  }

  protected startCreating(): void {
    this.latestFiresRequest += 1;
    this.selectedId.set(undefined);
    this.forgetWriteState();
    this.isCreating.set(true);
    this.draft.set(newTriggerDraft());
    void this.loadManagers();
  }

  protected cancelEdit(): void {
    const openerButton = this.isCreating() ? this.createButton : this.editButton;
    this.closeDraft();
    this.focusAfterRender(openerButton);
  }

  protected editDraft(change: Partial<TriggerEditDraft>): void {
    this.draft.update((draft) => (draft === undefined ? draft : { ...draft, ...change }));
  }

  /** The change is merged into the WHEN the draft holds now, never into the one a child saw when it last rendered. */
  protected editWhen(change: Partial<WhenDraft>): void {
    this.draft.update((draft) => (draft?.when === undefined ? draft : { ...draft, when: { ...draft.when, ...change } }));
  }

  /** The change is merged into the RUN the draft holds now, never into the one a child saw when it last rendered. */
  protected editRun(change: Partial<RunDraft>): void {
    if (change.kind === 'run_playbook') void this.loadPlaybooks();
    this.draft.update((draft) => (draft?.run === undefined ? draft : { ...draft, run: { ...draft.run, ...change } }));
  }

  protected addCondition(): void {
    const key = `new-${++this.addedConditionCount}`;
    this.draft.update((draft) => (draft === undefined ? draft : { ...draft, conditions: withConditionAdded({ conditions: draft.conditions, key }) }));
  }

  protected removeCondition(key: string): void {
    this.draft.update((draft) => (draft === undefined ? draft : { ...draft, conditions: withConditionRemoved({ conditions: draft.conditions, key }) }));
  }

  /** The change is merged into the condition the draft holds now, never into the one a child saw when it last rendered. */
  protected changeCondition({ key, change }: { key: string; change: ConditionChange }): void {
    this.draft.update((draft) => (draft === undefined ? draft : { ...draft, conditions: withConditionChanged({ conditions: draft.conditions, key, change }) }));
  }

  protected chooseOwner(chosenValue: string): void {
    const choices = loadedValueOf(this.managers()) ?? [];
    this.draft.update((draft) => {
      const accepted = draft === undefined ? undefined : acceptedOwnerOf({ chosenValue, choices, openedWith: draft.openedWithOwnerManagerId });
      return draft === undefined || accepted === undefined ? draft : { ...draft, ownerManagerId: accepted.owner };
    });
  }

  protected submitDraft(event: Event): Promise<void> {
    event.preventDefault();
    const draft = this.draft();
    const hasNothingToSave = draft === undefined || problemOfDraft(draft) !== undefined;
    if (hasNothingToSave) return Promise.resolve();
    if (this.isCreating()) return this.createFrom(draft);
    const trigger = this.selected();
    return trigger === undefined ? Promise.resolve() : this.saveEdit({ trigger, draft });
  }

  /** Creates the trigger, then reads the list so the new one is shown as the daemon holds it, with its digest to review. */
  private async createFrom(draft: TriggerEditDraft): Promise<void> {
    if (this.isCreationInFlight()) return;
    const selectionAtStart = this.latestFiresRequest;
    const isStillOnCreationForm = () => selectionAtStart === this.latestFiresRequest;
    this.isCreationInFlight.set(true);
    this.writeFailure.set(undefined);
    try {
      const { id } = await this.api.createTrigger({ projectId: this.projectId(), ownerManagerId: draft.ownerManagerId, ...changesOf(draft) });
      const refresh = await this.refreshTriggers();
      if (!isStillOnCreationForm()) return;
      if (!refresh.confirmed) {
        this.closeDraft();
        this.triggers.set(failedLoadOf(refresh.error));
        return;
      }
      this.stateFilter.set('all');
      void this.select(id);
      this.focusAfterRender(this.triggerHeading);
    } catch (error) {
      if (!isStillOnCreationForm()) return;
      this.writeFailure.set({ message: copyFor(error, { action: 'generic' }).text });
      this.focusAfterRender(this.writeAlert);
    } finally {
      this.isCreationInFlight.set(false);
    }
  }

  /** Saves as the editor does, then gives the focus back to the option, or to the heading when the option is gone. */
  protected savePolicyChoice(trigger: TriggerView, { draft, chosenButton }: PolicyChoice): Promise<void> {
    const focusChosenOption = () => afterNextRender(() => (chosenButton.isConnected ? chosenButton : this.triggerHeading()?.nativeElement)?.focus(), { injector: this.injector });
    return this.saveEdit({ trigger, draft, focusOnSuccess: focusChosenOption });
  }

  private saveEdit({ trigger, draft, focusOnSuccess }: { trigger: TriggerView; draft: TriggerEditDraft; focusOnSuccess?: () => void }): Promise<void> {
    const target = { triggerId: trigger.id, mayBeArmedAfterwards: trigger.armedAt !== null, focusOnSuccess };
    return this.performWrite(target, async () => {
      await this.api.updateTrigger({ triggerId: trigger.id, expectedRev: draft.openedAtRev, changes: changesOf(draft) });
      this.savedTriggerId.set(trigger.id);
    });
  }

  /**
   * Runs one write on a trigger, then reads the list again so the screen shows what the daemon holds.
   * Only the trigger still chosen when the answer comes back gets the focus, the refusal or the closed form.
   * A write the daemon accepted whose list cannot be read leaves the trigger in an unconfirmed state, whatever is chosen by then.
   */
  private async performWrite({ triggerId, mayBeArmedAfterwards, focusOnSuccess = () => this.focusAfterRender(this.triggerHeading) }: WriteTarget,write: () => Promise<void>): Promise<void> {
    if (this.triggerIdsBeingWritten().includes(triggerId)) return;
    const selectionAtStart = this.latestFiresRequest;
    const isStillOnSelectionAtStart = () => selectionAtStart === this.latestFiresRequest;
    this.triggerIdsBeingWritten.update((ids) => [...ids, triggerId]);
    this.writeFailure.set(undefined);
    try {
      await write();
      const refresh = await this.refreshTriggers();
      if (!refresh.confirmed) this.unconfirmedStates.update((states) => [...states.filter((state) => state.triggerId !== triggerId), { triggerId, mayBeArmed: mayBeArmedAfterwards }]);
      if (!isStillOnSelectionAtStart()) return;
      this.closeDraft();
      focusOnSuccess();
    } catch (error) {
      const isReloadAdvised = retryOfError(error) === 'after_refresh';
      if (isReloadAdvised) await this.refreshTriggers();
      if (!isStillOnSelectionAtStart()) return;
      if (isReloadAdvised) this.closeDraft();
      this.writeFailure.set({ message: copyFor(error, { action: 'generic' }).text });
      this.focusAfterRender(this.writeAlert);
    } finally {
      this.triggerIdsBeingWritten.update((ids) => ids.filter((id) => id !== triggerId));
    }
  }

  /** Replaces the list without the loading state, so the trigger on screen stays; a project chosen since owns its own list. */
  private async refreshTriggers(): Promise<ListRefresh> {
    const request = ++this.latestListRequest;
    try {
      const items = await this.api.listTriggers(this.projectId());
      if (request === this.latestListRequest) this.showList(items);
      return { confirmed: true };
    } catch (error) {
      return { confirmed: false, error };
    }
  }

  private focusAfterRender(target: Signal<ElementRef<HTMLElement> | undefined>): void {
    afterNextRender(() => target()?.nativeElement.focus(), { injector: this.injector });
  }

  protected pillStateOf(trigger: TriggerView): PillState { return this.isStateUnconfirmed(trigger) ? 'unknown' : armingStateOf(trigger); }
  protected pillLabelOf(trigger: TriggerView): string { return PILL_LABELS[this.pillStateOf(trigger)]; }
  protected rowStateOf(trigger: TriggerView): TriggerListState | 'State unknown' {
    if (this.isStateUnconfirmed(trigger)) return 'State unknown';
    return listStateOf({ isArmed: armingStateOf(trigger) === 'armed', lastFire: this.lastFireById().get(trigger.id) });
  }

  private isStateUnconfirmed(trigger: TriggerView): boolean { return this.unconfirmedStates().some((state) => state.triggerId === trigger.id); }

  protected ledgerLabel(fire: TriggerFireView): string { return LEDGER_STATE_LABELS[fire.ledgerState]; }
  protected reasonLabel(fire: TriggerFireView): string { return fire.reason === null ? '' : FIRE_REASON_LABELS[fire.reason]; }

  protected armingText(trigger: TriggerView): string {
    if (this.isStateUnconfirmed(trigger)) return '';
    const isArmed = trigger.armedAt !== null;
    if (!isArmed) return `Disarmed · revision ${trigger.contentRev}`;
    return `Armed on ${trigger.armedAt} on revision ${trigger.approvedRev} · approved digest ${trigger.approvedGraphDigest}`;
  }

  protected needsArmingByOwner(trigger: TriggerView): boolean {
    const isOwned = trigger.ownerManagerId !== null;
    return isOwned && this.pillStateOf(trigger) === 'disarmed';
  }

  /** The name of the owner, or its id while the daemon lists no session for it. */
  protected ownerNameOf(trigger: TriggerView): string {
    const ownerId = trigger.ownerManagerId ?? '';
    return loadedValueOf(this.projectTargets())?.nameById.get(ownerId) ?? escapedControlsOf(ownerId);
  }

  protected ownedByText(trigger: TriggerView): string {
    if (trigger.ownerManagerId === null) return 'You';
    const role = this.isFormerManager(trigger.ownerManagerId) ? 'no longer a manager' : 'manager';
    return `${this.ownerNameOf(trigger)} (${role})`;
  }

  /** The banner names the role only when the owner has lost it. */
  protected bannerOwnerText(trigger: TriggerView): string {
    const isFormer = this.isFormerManager(trigger.ownerManagerId ?? '');
    return isFormer ? this.ownedByText(trigger) : this.ownerNameOf(trigger);
  }

  /** A session the daemon lists for the project without the manager role. */
  private isFormerManager(ownerId: string): boolean {
    const targets = loadedValueOf(this.projectTargets());
    if (!targets?.nameById.has(ownerId)) return false;
    return !targets.managers.some((manager) => manager.id === ownerId);
  }

  protected policyText(trigger: TriggerView): string {
    const { cooldownSeconds, maxFiresPerDay } = trigger.policy;
    const dailyCap = maxFiresPerDay === undefined ? 'no daily cap' : `at most ${maxFiresPerDay} fires a day`;
    return `cooldown ${cooldownSeconds} s · ${dailyCap}`;
  }
}
