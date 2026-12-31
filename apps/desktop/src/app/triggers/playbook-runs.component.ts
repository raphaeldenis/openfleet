import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import type { PlaybookRunView, PlaybookView } from '../core/playbook-trigger-views';
import { BannerComponent } from '../design/banner.component';
import { ErrorLineComponent } from '../design/error-line.component';
import { absoluteDateLabel } from '../design/age-label';
import { LOADING, failedLoadOf, loadedValueOf, type Load } from './load-state';
import { cellResultsOf } from './playbook-run-cells';
import { PlaybookRunInputsComponent } from './playbook-run-inputs.component';

/** The runs of one playbook: start one, read the history newest first, and the result of each cell of the chosen run. */
@Component({
  selector: 'of-playbook-runs',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BannerComponent, ErrorLineComponent, PlaybookRunInputsComponent],
  template: `
    <h3>Runs</h3>
    <div class="actions">
      <button #runButton type="button" class="of-btn of-btn--secondary of-btn--compact" [attr.aria-disabled]="isStarting() ? 'true' : null" (click)="run()">Run</button>
      <button type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="refresh()">Refresh</button>
    </div>
    @if (isAskingInputs()) {
      <of-playbook-run-inputs [inputs]="playbook().inputs" [isStarting]="isStarting()" (submitted)="start($event)" (cancelled)="closeInputs()" />
    }
    @if (refusal(); as message) { <p class="error" role="alert" data-testid="run-refused"><of-error-line>{{ message }}</of-error-line></p> }

    @switch (history().status) {
      @case ('loading') { <p class="muted" role="status">Loading runs…</p> }
      @case ('failed') {
        <of-banner data-testid="runs-error" variant="error" glyph="✕" title="Runs unavailable" [description]="historyFailure()">
          <button type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="refresh()">Retry runs</button>
        </of-banner>
      }
    }
    @if (newestFirst(); as runs) {
      @if (runs.length === 0) {
        <p class="muted" data-testid="runs-empty">This playbook has not run yet.</p>
      } @else {
        <ul class="runs" aria-label="Runs of the playbook">
          @for (run of runs; track run.id) {
            <li>
              <button type="button" class="run of-focus-ring" [attr.data-testid]="'run-' + run.id" [attr.aria-current]="run.id === openedId() ? 'true' : null" (click)="open(run.id)">
                <span [attr.data-status]="run.status">{{ run.status }}</span>
                <time [attr.datetime]="run.startedAt">{{ startedText(run.startedAt) }}</time>
                <span class="muted">rev. {{ run.playbookRev }}</span>
              </button>
            </li>
          }
        </ul>
      }
    }

    @switch (opened()?.status) {
      @case ('loading') { <p class="muted" role="status">Reading the run…</p> }
      @case ('failed') { <p class="error" role="alert" data-testid="run-error"><of-error-line>{{ openedFailure() }}</of-error-line></p> }
    }
    @if (openedRun(); as run) {
      <p>Run of revision {{ run.playbookRev }}: <span [attr.data-status]="run.status">{{ run.status }}</span> {{ run.errorCode }}</p>
      <ol class="cells" aria-label="Cell results">
        @for (cell of cellResults(); track cell.key) {
          <li>
            <span>{{ cell.label }}</span> · <span [attr.data-status]="cell.status">{{ cell.status }}</span>
            @if (cell.errorCode !== null) { <of-error-line>{{ cell.errorCode }}</of-error-line> }
            @if (cell.output !== undefined) { <details><summary>Output</summary><pre>{{ cell.output }}</pre></details> }
          </li>
        }
      </ol>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: .5rem; }
    h3 { margin: .75rem 0 0; font-size: .875rem; }
    p { margin: 0; }
    .actions { display: flex; gap: .5rem; }
    .runs { list-style: none; margin: 0; padding: 0; }
    .run { display: flex; gap: .75rem; width: 100%; padding: .25rem .5rem; border: 0; border-radius: .375rem; background: transparent; color: var(--fg); font: inherit; font-size: .8125rem; text-align: left; cursor: pointer; }
    .run[aria-current='true'] { background: var(--sunk); }
    .muted { color: var(--mut); font-size: .8125rem; }
    [data-status='failed'], [data-status='needs_review'] { padding: 0 .3125rem; border-radius: .1875rem; color: var(--fg); box-shadow: inset 0 0 0 1px var(--state-error); }
    .cells { margin: 0; padding-left: 1.25rem; }
    .cells of-error-line { margin-left: .5rem; }
    pre { margin: .25rem 0; max-height: 16rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: .75rem; }
  `,
})
export class PlaybookRunsComponent {
  readonly playbook = input.required<PlaybookView>();

  private readonly api = inject(FleetApiService);
  private readonly injector = inject(Injector);
  private readonly runButton = viewChild<ElementRef<HTMLElement>>('runButton');
  protected readonly isAskingInputs = signal(false);
  private readonly playbookId = computed(() => this.playbook().id);
  protected readonly history = signal<Load<PlaybookRunView[]>>(LOADING);
  protected readonly opened = signal<Load<PlaybookRunView> | undefined>(undefined);
  protected readonly openedId = signal<string | undefined>(undefined);
  protected readonly isStarting = signal(false);
  protected readonly refusal = signal<string | undefined>(undefined);

  protected readonly newestFirst = computed(() => loadedValueOf(this.history())?.slice().reverse());
  protected readonly historyFailure = computed(() => { const load = this.history(); return load.status === 'failed' ? load.message : ''; });
  protected readonly openedRun = computed(() => { const load = this.opened(); return load === undefined ? undefined : loadedValueOf(load); });
  protected readonly openedFailure = computed(() => { const load = this.opened(); return load?.status === 'failed' ? load.message : ''; });
  protected readonly cellResults = computed(() => {
    const run = this.openedRun();
    return run === undefined ? [] : cellResultsOf({ run, playbook: this.playbook() });
  });

  private latestHistoryRequest = 0;
  private latestOpenRequest = 0;

  constructor() {
    effect(() => {
      this.playbookId();
      untracked(() => {
        this.latestOpenRequest += 1;
        this.openedId.set(undefined);
        this.opened.set(undefined);
        this.refusal.set(undefined);
        this.isAskingInputs.set(false);
        this.history.set(LOADING);
        void this.loadHistory();
      });
    });
  }

  protected startedText(startedAt: string): string {
    return absoluteDateLabel(startedAt) ?? startedAt;
  }

  /** A playbook that declares inputs asks for them first. */
  protected run(): void {
    if (this.isStarting()) return;
    if (this.playbook().inputs.length === 0) void this.start();
    else this.isAskingInputs.set(true);
  }

  protected closeInputs(): void {
    this.isAskingInputs.set(false);
    afterNextRender(() => this.runButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected async start(inputs?: Record<string, unknown>): Promise<void> {
    if (this.isStarting()) return;
    const playbookId = this.playbookId();
    this.isStarting.set(true);
    this.refusal.set(undefined);
    const openRequestAtStart = this.latestOpenRequest;
    try {
      const run = await (inputs === undefined ? this.api.runPlaybook(playbookId) : this.api.runPlaybook(playbookId, inputs));
      if (playbookId !== this.playbookId()) return;
      if (this.isAskingInputs()) this.closeInputs();
      const isNoRunOpenedSince = openRequestAtStart === this.latestOpenRequest;
      if (isNoRunOpenedSince) {
        this.latestOpenRequest += 1;
        this.openedId.set(run.id);
        this.opened.set({ status: 'loaded', value: run });
      }
      await this.loadHistory();
    } catch (error) {
      if (playbookId === this.playbookId()) this.refusal.set(copyFor(error, { action: 'generic' }).text);
    } finally {
      this.isStarting.set(false);
    }
  }

  /** Reads the history again, and the chosen run with it: a run goes on after the daemon has accepted it. */
  protected async refresh(): Promise<void> {
    const openedId = this.openedId();
    await Promise.all([this.loadHistory(), openedId === undefined ? undefined : this.open(openedId)]);
  }

  protected async open(runId: string): Promise<void> {
    const request = ++this.latestOpenRequest;
    this.openedId.set(runId);
    this.opened.set(LOADING);
    try {
      const run = await this.api.getPlaybookRun(runId);
      if (request === this.latestOpenRequest) this.opened.set({ status: 'loaded', value: run });
    } catch (error) {
      if (request === this.latestOpenRequest) this.opened.set(failedLoadOf(error));
    }
  }

  /** A history already on screen stays while it is read again. */
  private async loadHistory(): Promise<void> {
    const request = ++this.latestHistoryRequest;
    try {
      const runs = await this.api.listPlaybookRuns(this.playbookId());
      if (request === this.latestHistoryRequest) this.history.set({ status: 'loaded', value: runs });
    } catch (error) {
      if (request === this.latestHistoryRequest) this.history.set(failedLoadOf(error));
    }
  }
}
