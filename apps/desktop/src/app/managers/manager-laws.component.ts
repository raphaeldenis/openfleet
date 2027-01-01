import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, input, output, signal, viewChild } from '@angular/core';
import { MAX_LAW_TEXT_CHARS, type LawSourceKind, type LawView } from '@openfleet/shared';
import { showBidiControlsAsEscapes } from '../core/bidi-escapes';
import { copyFor } from '../core/error-copy';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { compactElapsedLabel, elapsedSecondsSince } from '../design/elapsed-time';
import { ErrorLineComponent } from '../design/error-line.component';
import { passFocusOnWhenControlLeaves } from '../design/pass-focus-on';
import { tickingNow } from '../design/shared-clock';

const LAW_CHANGED_COPY = 'This law changed since you opened it, so it was not withdrawn. Read it again before you withdraw it.';
const EDITED_LAW_CHANGED_COPY = 'This law changed since you opened it. Change your draft to save over it.';
const UNSAVED_LAW_CHANGED_COPY = 'This law changed since you opened it. Your change was not saved.';
const LAW_REVISION_CONFLICT_CODE = 'law_revision_conflict';
const EXCERPT_CHARS = 60;
const PROVENANCE_LABELS: Record<LawSourceKind, string> = { proposal: 'Approved proposal', legacy: 'Earlier approval', import: 'Imported' };

const excerptOf = (text: string): string => (text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text);

interface Editing {
  /** Tells one opening of the editor from another, so a late answer reaches only the editor that sent the save. */
  readonly editorId: symbol;
  readonly lawId: string;
  readonly draft: string;
  /** The revision the human was reading when the edit began. */
  readonly openedRevision: number;
  /** The revision the save is checked against: the opened one, until a reload after a conflict shows the human the current text. */
  readonly basisRevision: number;
  /** The texts Save refuses after a conflict: the one sent and the draft on screen when the refusal arrived. */
  readonly refusedTexts?: readonly string[];
  readonly isAwaitingReload: boolean;
}

/** The laws of one manager: the active ones a human edits or withdraws, and the withdrawn ones kept as history. */
@Component({
  selector: 'of-manager-laws',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent],
  template: `
    <div data-testid="manager-governance-laws">
      <h3 #lawsHeading class="subtitle" tabindex="-1">Laws</h3>
      @if (activeLaws().length === 0) {
        <p class="muted">No active law.</p>
      }
      <ul class="entries">
        @for (law of activeLaws(); track law.id) {
          <li class="entry" data-testid="manager-law" [attr.data-law-id]="law.id">
            @if (editing(); as edit) {
              @if (edit.lawId === law.id) {
                <div class="editor" role="group" [attr.aria-label]="'Edit law: ' + law.excerpt" [attr.data-editor-of]="law.id" (keydown.escape)="cancelEdit()">
                  <label class="field-label" [for]="'law-text-' + law.id">Law text</label>
                  <textarea
                    #draftField
                    class="draft"
                    rows="3"
                    [id]="'law-text-' + law.id"
                    [attr.maxlength]="maxLawChars"
                    [attr.aria-describedby]="'law-hint-' + law.id"
                    [value]="edit.draft"
                    (input)="updateDraft($any($event.target).value)"
                  ></textarea>
                  <p class="hint" [id]="'law-hint-' + law.id">1 to {{ maxLawChars }} characters.</p>
                  @if (law.revision !== edit.openedRevision) {
                    <p class="changed" data-testid="manager-law-current">
                      <span class="changed-label">Now reads (revision {{ law.revision }})</span>
                      <span class="summary">{{ law.text }}</span>
                    </p>
                  }
                  <div class="actions">
                    <button type="button" class="of-btn of-btn--primary" [disabled]="isDraftBlank()" [attr.aria-disabled]="isSaving() || isDraftRefused() ? 'true' : null" [attr.aria-describedby]="isDraftRefused() ? 'law-error-' + law.id : null" (click)="saveEdit(law)">Save law</button>
                    <button type="button" class="of-btn of-btn--secondary" (click)="cancelEdit()">Cancel</button>
                  </div>
                </div>
              } @else {
                <span class="summary">{{ law.text }}</span>
              }
            } @else {
              <span class="summary">{{ law.text }}</span>
            }
            <span class="meta">Revision {{ law.revision }} · {{ law.provenance }}{{ law.updatedNote }}</span>
            @if (withdrawingId() === law.id) {
              <div class="actions" role="group" [attr.aria-label]="'Withdraw law: ' + law.excerpt" [attr.data-confirms]="law.id" (keydown.escape)="cancelWithdrawal()">
                <span class="confirm-question">Withdraw this law? The manager stops following it.</span>
                <button type="button" class="of-btn of-btn--primary" [attr.aria-disabled]="isSaving() ? 'true' : null" (click)="confirmWithdrawal(law)">Confirm withdrawal</button>
                <button type="button" class="of-btn of-btn--secondary" [attr.data-cancels]="law.id" (click)="cancelWithdrawal()">Cancel</button>
              </div>
            } @else if (editing()?.lawId !== law.id) {
              <div class="actions">
                <button type="button" class="of-btn of-btn--secondary" [attr.aria-label]="'Edit law: ' + law.excerpt" [attr.data-edits]="law.id" (click)="startEdit(law)">Edit</button>
                <button type="button" class="of-btn of-btn--secondary" [attr.aria-label]="'Withdraw law: ' + law.excerpt" [attr.data-withdraws]="law.id" (click)="startWithdrawal(law.id)">Withdraw</button>
              </div>
            }
            @if (errorsById()[law.id]; as error) {
              <p role="alert" [id]="'law-error-' + law.id"><of-error-line data-testid="manager-law-error" [glyph]="false">{{ error }}</of-error-line></p>
            }
          </li>
        }
      </ul>
    </div>
    @if (withdrawnLaws().length > 0) {
      <div data-testid="manager-governance-withdrawn-laws">
        <h3 class="subtitle">Withdrawn laws</h3>
        <ul class="entries">
          @for (law of withdrawnLaws(); track law.id) {
            <li class="entry">
              <span class="summary">{{ law.text }}</span>
              <span class="meta">Revision {{ law.revision }} · {{ law.provenance }} · {{ law.withdrawnNote }}</span>
            </li>
          }
        </ul>
      </div>
    }
  `,
  styles: `
    :host { display: contents; }
    .subtitle { margin: 0 0 .25rem; font-size: .75rem; font-weight: 600; color: var(--mut); }
    .subtitle:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; }
    .muted { margin: 0; font-size: .75rem; color: var(--mut); }
    .entries { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .5rem; }
    .entry { display: flex; flex-direction: column; gap: .25rem; min-width: 0; }
    .summary { white-space: pre-wrap; overflow-wrap: anywhere; }
    .meta { font-size: .75rem; color: var(--mut); }
    .actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
    .confirm-question { font-size: .75rem; color: var(--mut); }
    .editor { display: flex; flex-direction: column; gap: .375rem; }
    .field-label { font-size: .75rem; font-weight: 500; }
    .draft { width: 100%; box-sizing: border-box; padding: .375rem .5rem; border: 1px solid var(--line); border-radius: .375rem; background: var(--sunk); color: var(--fg); font: inherit; resize: vertical; }
    .draft:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; }
    .hint { margin: 0; font-size: .75rem; color: var(--mut); }
    .changed { display: flex; flex-direction: column; gap: .125rem; margin: 0; padding: .5rem .75rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--sunk); }
    .changed-label { font-size: .75rem; font-weight: 600; color: var(--mut); }
  `,
})
export class ManagerLawsComponent {
  readonly laws = input.required<readonly LawView[]>();
  /** Emitted when the laws shown are out of date: the parent reads them again. */
  readonly reloadRequested = output<void>();
  private readonly api = inject(FleetApiService);
  private readonly now = tickingNow();
  private readonly draftField = viewChild<ElementRef<HTMLTextAreaElement>>('draftField');
  private readonly lawsHeading = viewChild.required<ElementRef<HTMLHeadingElement>>('lawsHeading');
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  protected readonly maxLawChars = MAX_LAW_TEXT_CHARS;
  protected readonly editing = signal<Editing | undefined>(undefined);
  protected readonly withdrawingId = signal<string | undefined>(undefined);
  protected readonly isSaving = signal(false);
  protected readonly errorsById = signal<Readonly<Record<string, string>>>({});

  protected readonly isDraftBlank = computed(() => (this.editing()?.draft ?? '').trim().length === 0);
  protected readonly isDraftRefused = computed(() => {
    const edit = this.editing();
    return edit?.refusedTexts?.includes(edit.draft.trim()) ?? false;
  });

  private lawEntryOf(law: LawView) {
    const nowMs = this.now();
    const updatedAge = compactElapsedLabel(elapsedSecondsSince(law.updatedAt, nowMs));
    const withdrawnAge = compactElapsedLabel(elapsedSecondsSince(law.withdrawnAt ?? law.updatedAt, nowMs));
    return {
      ...law,
      text: showBidiControlsAsEscapes(law.text),
      excerpt: showBidiControlsAsEscapes(excerptOf(law.text)),
      provenance: PROVENANCE_LABELS[law.source],
      updatedNote: updatedAge === null ? '' : ` · updated ${updatedAge} ago`,
      withdrawnNote: withdrawnAge === null ? 'withdrawn' : `withdrawn ${withdrawnAge} ago`,
    };
  }

  protected readonly activeLaws = computed(() => this.laws().filter((law) => law.status === 'active').map((law) => this.lawEntryOf(law)));
  protected readonly withdrawnLaws = computed(() => this.laws().filter((law) => law.status === 'withdrawn').map((law) => this.lawEntryOf(law)).reverse());

  constructor() {
    effect(() => this.draftField()?.nativeElement.focus());
    effect(() => this.adoptReloadedRevision());
    passFocusOnWhenControlLeaves((control) => this.focusTargetAfter(control));
  }

  /**
   * A confirmation hands the focus back to the Withdraw it came from, a Withdraw hands it to the Cancel of its confirmation,
   * and an editor hands it back to the Edit of its law.
   * Once the law is gone, the Withdraw of the nearest law takes it, or else the Laws heading.
   */
  private focusTargetAfter(control: HTMLElement): (() => HTMLElement) | undefined {
    const confirmedLawId = control.closest<HTMLElement>('[data-confirms]')?.dataset['confirms'];
    const editedLawId = control.closest<HTMLElement>('[data-editor-of]')?.dataset['editorOf'];
    const withdrawnLawId = control.dataset['withdraws'];
    const lawId = confirmedLawId ?? editedLawId ?? withdrawnLawId;
    if (lawId === undefined) return undefined;
    const counterpartByOrigin = confirmedLawId !== undefined ? 'withdraws' : 'edits';
    const counterpart = withdrawnLawId === undefined ? counterpartByOrigin : 'cancels';
    const nearestLawIds = this.lawIdsNearestTo(lawId);
    const withdrawOfNearestLaw = () => nearestLawIds.map((id) => this.buttonOf('withdraws', id)).find(Boolean);
    return () => this.buttonOf(counterpart, lawId) ?? withdrawOfNearestLaw() ?? this.lawsHeading().nativeElement;
  }

  /** The other active laws: the ones listed after this one, then the ones before it, the closest first on each side. */
  private lawIdsNearestTo(lawId: string): string[] {
    const ids = this.activeLaws().map((law) => law.id);
    const position = ids.indexOf(lawId);
    return [...ids.slice(position + 1), ...ids.slice(0, position).reverse()];
  }

  private buttonOf(action: 'withdraws' | 'cancels' | 'edits', lawId: string): HTMLButtonElement | null {
    return this.host.querySelector<HTMLButtonElement>(`[data-${action}="${lawId}"]`);
  }

  /** After a conflict, the reloaded law is the one the draft is saved against: the human sees what it now reads. */
  private adoptReloadedRevision(): void {
    const edit = this.editing();
    if (!edit?.isAwaitingReload) return;
    const reloaded = this.laws().find((law) => law.id === edit.lawId);
    const hasReloadedRevision = reloaded !== undefined && reloaded.revision !== edit.basisRevision;
    if (!hasReloadedRevision) return;
    this.editing.set({ ...edit, basisRevision: reloaded.revision, isAwaitingReload: false });
  }

  protected startEdit(law: LawView): void {
    this.cancelWithdrawal();
    this.cancelEdit();
    this.forgetErrorOf(law.id);
    const original = this.laws().find((candidate) => candidate.id === law.id)!;
    this.editing.set({ editorId: Symbol(), lawId: original.id, draft: original.text, openedRevision: original.revision, basisRevision: original.revision, isAwaitingReload: false });
  }

  protected updateDraft(draft: string): void {
    const edit = this.editing();
    if (edit) this.editing.set({ ...edit, draft });
  }

  protected cancelEdit(): void {
    const cancelled = this.editing();
    if (cancelled) this.forgetErrorOf(cancelled.lawId);
    this.editing.set(undefined);
  }

  private isStillOpen({ editorId }: Editing): boolean {
    return this.editing()?.editorId === editorId;
  }

  private closeEditorThatSent(sent: Editing): void {
    if (this.isStillOpen(sent)) this.editing.set(undefined);
  }

  private markSaveRefused(sent: Editing): void {
    if (!this.isStillOpen(sent)) return;
    this.editing.update((edit) => ({ ...edit!, refusedTexts: [sent.draft.trim(), edit!.draft.trim()], isAwaitingReload: true }));
  }

  protected startWithdrawal(lawId: string): void {
    this.forgetErrorOf(lawId);
    this.withdrawingId.set(lawId);
  }

  protected cancelWithdrawal(): void {
    this.withdrawingId.set(undefined);
  }

  protected async saveEdit(law: LawView): Promise<void> {
    const edit = this.editing();
    if (!edit || this.isSaving() || this.isDraftRefused()) return;
    await this.change({
      lawId: law.id,
      send: () => this.api.editLaw({ lawId: law.id, text: edit.draft.trim(), expectedRevision: edit.basisRevision }),
      onSuccess: () => this.closeEditorThatSent(edit),
      conflictCopy: () => (this.isStillOpen(edit) ? EDITED_LAW_CHANGED_COPY : UNSAVED_LAW_CHANGED_COPY),
      onConflict: () => this.markSaveRefused(edit),
    });
  }

  protected async confirmWithdrawal(law: LawView): Promise<void> {
    if (this.isSaving()) return;
    // A late answer leaves the confirmation of another law open.
    const closeConfirmationOfThisLaw = () => {
      if (this.withdrawingId() === law.id) this.cancelWithdrawal();
    };
    await this.change({
      lawId: law.id,
      send: () => this.api.withdrawLaw({ lawId: law.id, expectedRevision: law.revision }),
      onSuccess: closeConfirmationOfThisLaw,
      conflictCopy: () => LAW_CHANGED_COPY,
      onConflict: closeConfirmationOfThisLaw,
    });
  }

  private async change({ lawId, send, onSuccess, conflictCopy, onConflict }: { lawId: string; send: () => Promise<unknown>; onSuccess: () => void; conflictCopy: () => string; onConflict: () => void }): Promise<void> {
    this.isSaving.set(true);
    this.forgetErrorOf(lawId);
    try {
      await send();
      onSuccess();
      this.reloadRequested.emit();
    } catch (error) {
      const isStale = error instanceof ApiError && error.code === LAW_REVISION_CONFLICT_CODE;
      this.errorsById.update((errors) => ({ ...errors, [lawId]: isStale ? conflictCopy() : copyFor(error, { action: 'generic' }).text }));
      if (isStale) {
        onConflict();
        this.reloadRequested.emit();
      }
    } finally {
      this.isSaving.set(false);
    }
  }

  private forgetErrorOf(lawId: string): void {
    this.errorsById.update((errors) => Object.fromEntries(Object.entries(errors).filter(([id]) => id !== lawId)));
  }
}
