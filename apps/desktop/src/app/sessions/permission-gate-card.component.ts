import { ChangeDetectionStrategy, Component, type ElementRef, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { passFocusOnWhenControlLeaves } from '../design/pass-focus-on';
import { tickingNow } from '../design/shared-clock';
import { waitingTimeLabel } from './waiting-time';
import type { Approval } from '@openfleet/shared';
import { decideApproval } from '../core/decide-approval';
import { FleetApiService } from '../core/fleet-api.service';
import { ErrorLineComponent } from '../design/error-line.component';

const ALWAYS_ALLOW_TOOLTIP = 'Always-allow lists for a session are a later phase feature.';
// Long enough to absorb a click or a key press already on its way, short enough to go unnoticed by someone reading the new request.
const DISARM_AFTER_REPLACEMENT_MS = 500;

@Component({
  selector: 'of-permission-gate-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ErrorLineComponent],
  // Keeps its natural height as a flex sibling of the terminal instead of being shrunk with it.
  host: { style: 'display: block; flex: none;' },
  template: `
    <div #card class="gate-card" data-testid="permission-gate-card" tabindex="-1" role="group" aria-label="Permission needed">
      <div class="gate-header">
        <span class="gate-warning" data-testid="gate-warning"><span class="gate-glyph" aria-hidden="true">!</span> Permission needed</span>
        <span class="gate-tool" data-testid="gate-tool-name">{{ approval().toolName }}</span>
        @if (waitingTime(); as time) {
          <span class="gate-waiting">waiting {{ time }}</span>
        }
      </div>
      <pre class="gate-input" data-testid="gate-tool-input">{{ formattedInput() }}</pre>
      @if (directory()) {
        <div class="gate-context">cwd {{ directory() }}</div>
      }
      <div class="gate-actions">
        <button type="button" class="of-btn of-btn--primary" data-testid="gate-approve" [disabled]="isUndecidable()" [attr.aria-disabled]="pending() ? 'true' : null" (click)="approve()">Approve</button>
        <button type="button" class="of-btn of-btn--secondary" data-testid="gate-deny" [disabled]="isUndecidable()" [attr.aria-disabled]="pending() ? 'true' : null" (click)="deny()">Deny</button>
        <button type="button" class="of-btn of-btn--secondary" data-testid="gate-always-allow" disabled [title]="alwaysAllowTooltip">
          Always allow for this session
        </button>
      </div>
      @if (error(); as error) {
        <of-error-line role="alert" data-testid="gate-decision-error">{{ error }}</of-error-line>
      }
    </div>
  `,
  styles: `
    .gate-card {
      display: flex; flex-direction: column; gap: .625rem; padding: .875rem 1rem;
      border: 1px solid color-mix(in oklch, var(--state-waiting-permission) 55%, transparent);
      border-radius: .5rem; background: color-mix(in oklch, var(--state-waiting-permission) 8%, var(--panel));
    }
    .gate-card:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; }
    .gate-header { display: flex; align-items: center; gap: .5rem; }
    .gate-warning { color: var(--fg); font-weight: 600; }
    .gate-glyph { color: var(--state-waiting-permission); }
    .gate-tool { font-family: var(--mono); font-size: .75rem; padding: 0 .375rem; border-radius: .25rem; background: var(--sunk); }
    .gate-input { font-family: var(--mono); font-size: .8125rem; padding: .5rem .625rem; border-radius: .375rem; background: var(--sunk); border: 1px solid var(--line); white-space: pre-wrap; margin: 0; }
    .gate-actions { display: flex; gap: .5rem; }
    .gate-waiting { margin-left: auto; color: var(--mut); font-size: .75rem; }
    .gate-context { color: var(--mut); font-size: .75rem; overflow-wrap: anywhere; }
  `,
})
export class PermissionGateCardComponent {
  readonly approval = input.required<Approval>();
  readonly directory = input('');
  /** While the connection is down the request cannot be decided, and Tab does not stop on Approve or Deny. */
  readonly isDisconnected = input(false);
  private readonly now = tickingNow();
  protected readonly waitingTime = computed(() => waitingTimeLabel({ since: this.approval().createdAt, nowMs: this.now() }));
  private readonly api = inject(FleetApiService);
  protected readonly alwaysAllowTooltip = ALWAYS_ALLOW_TOOLTIP;
  protected readonly formattedInput = computed(() => JSON.stringify(this.approval().toolInput, null, 2));
  protected readonly pending = signal(false);
  protected readonly error = signal<string | null>(null);
  private readonly isJustReplaced = signal(false);
  protected readonly isUndecidable = computed(() => this.isDisconnected() || this.isJustReplaced());
  private readonly approvalId = computed(() => this.approval().id);
  private hasShownARequest = false;

  private readonly card = viewChild<ElementRef<HTMLElement>>('card');

  constructor() {
    // Approve and Deny are disabled by a lost connection or a replaced request: the card takes their focus, and Enter does nothing on it.
    passFocusOnWhenControlLeaves(() => () => this.card()?.nativeElement);
    // The gate card can go straight from one pending approval to the next without ever being
    // destroyed (the session stays `waiting_permission` the whole time), so a decision still in
    // flight for the previous approval must not leave the new one disabled or errored.
    effect((onCleanup) => {
      this.approvalId();
      this.pending.set(false);
      this.error.set(null);
      const isFirstRequest = !this.hasShownARequest;
      this.hasShownARequest = true;
      if (isFirstRequest) return;
      this.isJustReplaced.set(true);
      const rearm = setTimeout(() => this.isJustReplaced.set(false), DISARM_AFTER_REPLACEMENT_MS);
      onCleanup(() => clearTimeout(rearm));
    });
  }

  approve(): void {
    void this.decide('allow');
  }

  deny(): void {
    void this.decide('deny');
  }

  private async decide(behavior: 'allow' | 'deny'): Promise<void> {
    if (this.pending()) return;
    const approvalIdAtDecision = this.approval().id;
    this.pending.set(true);
    this.error.set(null);
    const result = await decideApproval(this.api, approvalIdAtDecision, behavior);
    if (this.approval().id !== approvalIdAtDecision) return;
    if (result.outcome === 'failed') this.error.set(result.message);
    else if (result.outcome === 'already-resolved') this.error.set('Already resolved — no action taken.');
    this.pending.set(false);
  }
}
