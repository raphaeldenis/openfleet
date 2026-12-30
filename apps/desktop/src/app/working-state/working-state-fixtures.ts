import type { Session, WorkingState } from '@openfleet/shared';

export const NOW_ISO = '2026-09-30T10:00:00.000Z';
const MINUTE_MS = 60_000;

export const minutesBeforeNow = (minutes: number): string => new Date(Date.parse(NOW_ISO) - minutes * MINUTE_MS).toISOString();

export function sessionOf(patch: Partial<Session> = {}): Session {
  return {
    id: 's1',
    name: 'Gimli',
    emoji: '⚔️',
    directory: '/tmp/wt',
    harness: 'claude-cli',
    state: 'idle',
    stateSince: NOW_ISO,
    createdAt: NOW_ISO,
    ...patch,
  };
}

export function stateOf(patch: Partial<WorkingState> = {}): WorkingState {
  return {
    sessionId: 's1',
    plan: [],
    todo: [],
    remaining: [],
    questionsForHuman: [],
    internalQuestions: [],
    blockers: [],
    updatedAt: minutesBeforeNow(1),
    ...patch,
  };
}
