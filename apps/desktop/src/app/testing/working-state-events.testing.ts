import { signal } from '@angular/core';
import type { EscalationView, Session, WorkingState } from '@openfleet/shared';
import { sessionOf } from '../working-state/working-state-fixtures';
import { fakeFleetEvents } from './fleet-events.testing';

interface FakeEventsOptions {
  sessions?: Session[];
  states?: WorkingState[];
  escalations?: EscalationView[];
  reported?: boolean;
  maxAgeMinutes?: number | undefined;
  maxBytes?: number | undefined;
}

/** The shared fake, loaded with what the working-state views read. */
export function fakeWorkingStateEvents(options: FakeEventsOptions = {}) {
  const { sessions = [sessionOf()], states = [], escalations = [], reported = true } = options;
  return fakeFleetEvents({
    escalations: signal(escalations),
    knownEscalationIds: signal<ReadonlySet<string>>(new Set(escalations.map(({ id }) => id))),
    sessions: signal(sessions),
    workingStates: signal<ReadonlyMap<string, WorkingState>>(new Map(states.map((state) => [state.sessionId, state]))),
    workingStatesReported: signal(reported),
    workingStateMaxAgeMinutes: signal<number | undefined>('maxAgeMinutes' in options ? options.maxAgeMinutes : 30),
    workingStateMaxBytes: signal<number | undefined>('maxBytes' in options ? options.maxBytes : 6144),
  });
}
