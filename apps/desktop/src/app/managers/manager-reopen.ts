import { computed, signal, type Signal } from '@angular/core';
import type { ReopenMode } from '@openfleet/shared';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import { SessionRequestsService } from '../core/session-requests';

interface ManagerReopenSources {
  api: FleetApiService;
  requests: SessionRequestsService;
  managerId: Signal<string>;
}

/**
 * Reopens a closed manager, fresh from its mission or resumed, and keeps the refusal to show. The request is the manager
 * session's resume request, so it is pending, and not sent twice, wherever else that session is resumed from.
 */
export class ManagerReopenAction {
  readonly pending = computed(() => this.sources.requests.isBusy(this.sources.managerId(), 'resume'));
  readonly errorText = signal<string | null>(null);

  private currentRequestToken = 0;

  constructor(private readonly sources: ManagerReopenSources) {}

  reset(): void {
    this.currentRequestToken++;
    this.errorText.set(null);
  }

  async run(input: { sessionId: string; mode: ReopenMode }): Promise<void> {
    const { api, requests } = this.sources;
    if (requests.isBusy(input.sessionId, 'resume')) return;
    const requestToken = ++this.currentRequestToken;
    const isStillCurrent = () => requestToken === this.currentRequestToken;
    const action = input.mode === 'fresh' ? 'reopen_manager' : 'resume_manager';
    const refusalTextOf = (error: unknown) => copyFor(error, { action }).text;
    const reopen = async () => {
      try {
        await api.reopenSession(input.sessionId, input.mode);
      } catch (error) {
        if (isStillCurrent()) this.errorText.set(refusalTextOf(error));
        throw error;
      }
    };
    this.errorText.set(null);
    await requests.run({ sessionId: input.sessionId, kind: 'resume', message: refusalTextOf, action: reopen, isFreshStart: input.mode === 'fresh' });
  }
}
