import type { ServerEvent, Session } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { SessionStateSource, type SessionStateSourceDeps } from './sessionStateSource.js';

const idleChild = { id: 'child', parentId: 'lead', name: 'Child', state: 'idle', stateSince: '2026-01-01T10:00:00.000Z' } as Session;

/** A source on a single idle child with no armed trigger; `emit` sends it an event of the bus. */
const startSourceOnIdleChild = () => {
  let emit: (event: ServerEvent) => void = () => {};
  const deepestChainCausing = vi.fn(() => 1);
  const source = new SessionStateSource({
    bus: { subscribe: (listener: (event: ServerEvent) => void) =>{ emit = listener; return () => {}; } },
    sessions: { get: () => idleChild, list: () => [] },
    managers: { get: () => undefined },
    triggers: { listArmed: () => [] },
    cursors: { save: () => {}, takeAll: () => [] },
    engine: { submit: () => {}, submitBacklog: () => {} },
    ledger: { deepestChainCausing },
    clock: () => Date.parse(idleChild.stateSince),
    schedule: () => () => {},
  } as unknown as SessionStateSourceDeps);
  source.start();
  return { emit: (type: 'session.state' | 'session.closed') => emit({ type, sessionId: idleChild.id } as ServerEvent), deepestChainCausing };
};

describe('the chain cause kept for an episode', () => {
  it('is read once while the session stays in it', () => {
    const { emit, deepestChainCausing } = startSourceOnIdleChild();

    emit('session.state');
    emit('session.state');

    expect(deepestChainCausing).toHaveBeenCalledTimes(1);
  });

  it('is dropped when the session closes', () => {
    const { emit, deepestChainCausing } = startSourceOnIdleChild();
    emit('session.state');

    emit('session.closed');
    emit('session.state');

    expect(deepestChainCausing).toHaveBeenCalledTimes(2);
  });
});
