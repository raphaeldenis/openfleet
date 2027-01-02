import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { DiagnosticsExport } from '../core/diagnostics-export';
import { ErrorLineComponent } from '../design/error-line.component';
import { SETTINGS_VALUE_STYLES } from './settings-value-styles';

type TagState =
  | { kind: 'idle' }
  | { kind: 'computing' }
  | { kind: 'tagged'; tag: string }
  | { kind: 'no_tag' }
  | { kind: 'failed'; cause: TagFailure };

type TagFailure = 'too_long' | 'unreadable';

/** The desktop shell tags at most this much of a text. */
const MAX_TEXT_BYTES = 65_536;

/** What the log removes from the end of a line before it tags it. */
const LINE_END_CHARACTERS = /[\r\n]/g;

const FAILURE_TEXT: Record<TagFailure, string> = {
  too_long: 'The tag was not computed — the text is over 65,536 bytes – shorten it.',
  unreadable: 'The tag was not computed — the desktop app could not read the text – try again.',
};

@Component({
  selector: 'of-log-hash-tool',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent],
  template: `
    <h2 class="of-section-title">Find a text in the logs</h2>
    <div class="rows card">
      <p class="detail" id="log-text-help">Type the text as the daemon wrote it, without quotes or JSON escapes. For a daemon_text line, type the whole line without its final line break. For msg and err_msg, the log holds the text after paths become ~ or $OPENFLEET_HOME, secrets are masked and long texts are cut (after 5,120 characters at most), so the original text may find nothing. The msg and err_msg lines drop control and invisible characters (tab included) before the tag; a pasted text that contains any will not find those lines. A catalogued message shows as its id, without a tag.</p>
      <form class="entry" (submit)="computeTag($event)">
        <label class="name" for="log-text">Text to find</label>
        <input
          #field
          id="log-text"
          class="of-input"
          type="text"
          spellcheck="false"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="off"
          aria-describedby="log-text-help"
          [disabled]="!exporter.isAvailable"
          (input)="editText(field.value)"
          (paste)="insertWithoutLineEnds($event, $event.clipboardData)"
          (drop)="insertWithoutLineEnds($event, $event.dataTransfer)"
        />
        <button
          type="submit"
          class="of-btn of-btn--secondary"
          [disabled]="!exporter.isAvailable"
          [attr.aria-disabled]="cannotCompute() ? 'true' : null"
          [attr.aria-busy]="isComputing() ? 'true' : null"
        >Compute tag</button>
      </form>
      @if (!exporter.isAvailable) {
        <p class="detail">Available in the OpenFleet desktop app</p>
      }
      <p class="line" role="status" aria-live="polite" data-testid="log-tag-result">
        @if (tag(); as tag) {
          <span>Tag <code class="tag" data-testid="log-tag">{{ tag }}</code> · search the logs for <code>:{{ tag }}]</code></span>
        }
        @if (hasNoTag()) {
          <span>no tag</span>
        }
      </p>
      @if (failureText(); as failure) {
        <p class="line" role="alert" data-testid="log-tag-error"><of-error-line>{{ failure }}</of-error-line></p>
      }
    </div>
  `,
  styles: `
    ${SETTINGS_VALUE_STYLES}
    :host { display: flex; flex-direction: column; gap: .5rem; }
    h2 { margin: 0; }
    .card { display: flex; flex-direction: column; gap: .5rem; padding: .75rem 1rem; }
    .detail { margin: 0; font-size: .75rem; color: var(--mut); overflow-wrap: anywhere; }
    .entry { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
    .name { flex-basis: 100%; font-weight: 500; }
    .of-input { flex: 1 1 min(12rem, 100%); min-width: 0; }
    .of-input:disabled { border-style: dashed; opacity: .5; cursor: not-allowed; }
    .line { margin: 0; font-size: .75rem; color: var(--fg); overflow-wrap: anywhere; }
    .line:empty { position: absolute; }
    .line code { font-family: var(--mono); }
    .tag { user-select: all; }
  `,
})
export class LogHashToolComponent {
  protected readonly exporter = inject(DiagnosticsExport);

  private readonly text = signal('');
  private readonly state = signal<TagState>({ kind: 'idle' });
  private textRevision = 0;

  protected readonly isComputing = computed(() => this.state().kind === 'computing');
  protected readonly cannotCompute = computed(() => this.isComputing() || this.text() === '');
  protected readonly hasNoTag = computed(() => this.state().kind === 'no_tag');
  protected readonly tag = computed(() => {
    const state = this.state();
    return state.kind === 'tagged' ? state.tag : null;
  });
  protected readonly failureText = computed(() => {
    const state = this.state();
    return state.kind === 'failed' ? FAILURE_TEXT[state.cause] : null;
  });

  protected editText(text: string): void {
    this.textRevision += 1;
    this.text.set(text);
    this.state.set({ kind: 'idle' });
  }

  /** Inserts the pasted or dropped text over the selection itself: a browser may turn its line ends into spaces. */
  protected insertWithoutLineEnds(insertion: Event, carried: DataTransfer | null): void {
    const text = carried?.getData('text/plain');
    if (!text) return;
    insertion.preventDefault();
    const field = insertion.target as HTMLInputElement;
    const selectionStart = field.selectionStart ?? field.value.length;
    const selectionEnd = field.selectionEnd ?? selectionStart;
    field.setRangeText(text.replace(LINE_END_CHARACTERS, ''), selectionStart, selectionEnd, 'end');
    this.editText(field.value);
  }

  protected computeTag(submission: Event): void {
    submission.preventDefault();
    if (this.cannotCompute()) return;
    const isOverLimit = new TextEncoder().encode(this.text()).length > MAX_TEXT_BYTES;
    if (isOverLimit) return this.state.set({ kind: 'failed', cause: 'too_long' });
    void this.askForTag();
  }

  private async askForTag(): Promise<void> {
    const askedRevision = this.textRevision;
    this.state.set({ kind: 'computing' });
    const outcome = await this.outcomeOf(this.text());
    const isTextUnchanged = askedRevision === this.textRevision;
    if (isTextUnchanged) this.state.set(outcome);
  }

  private async outcomeOf(text: string): Promise<TagState> {
    try {
      const tag = await this.exporter.logTagOf(text);
      return tag === null ? { kind: 'no_tag' } : { kind: 'tagged', tag };
    } catch {
      return { kind: 'failed', cause: 'unreadable' };
    }
  }
}
