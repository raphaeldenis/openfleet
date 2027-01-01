import { computed, type Signal } from '@angular/core';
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
 * Reopens a closed manager, fresh from its mission or resumed. The request is the manager session's resume request, so
 * it is pending, not sent twice, and shows its refusal here wherever that session is resumed from.
 */
export class ManagerReopenAction {
  readonly pending = computed(() => this.sources.requests.isBusy(this.sources.managerId(), 'resume'));
  readonly errorText = computed(() => this.sources.requests.errorOf(this.sources.managerId(), 'resume'));

  constructor(private readonly sources: ManagerReopenSources) {}

  async run({ sessionId, mode }: { sessionId: string; mode: ReopenMode }): Promise<void> {
    const { api, requests } = this.sources;
    const action = mode === 'fresh' ? 'reopen_manager' : 'resume_manager';
    const refusalTextOf = (error: unknown) => copyFor(error, { action }).text;
    const reopen = () => api.reopenSession(sessionId, mode);
    await requests.run({ sessionId, kind: 'resume', message: refusalTextOf, action: reopen, isFreshStart: mode === 'fresh' });
  }
}
