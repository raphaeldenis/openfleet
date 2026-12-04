import { OpenFleetError, type ServerEvent } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events/eventBus.js';
import { ChildAutoRestarter, CHILD_RESTART_DELAYS_MS } from './childAutoRestarter.js';

const CHILD_ID = 'child-1';
const MANAGER_ID = 'manager-1';

function bootRestarter({ reopenChecked }: { reopenChecked: () => Promise<unknown> }) {
  const bus = new EventBus();
  const sent: { sessionId: string; body: string }[] = [];
  const scheduled: (() => void)[] = [];
  const sessions = {
    get: (id: string) => ({ id, parentId: id === CHILD_ID ? MANAGER_ID : undefined, state: id === CHILD_ID ? 'closed' : 'idle', name: 'child', emoji: '🤖' }),
    reopenChecked: vi.fn(reopenChecked),
    sendMessage: (message: { sessionId: string; body: string }) => { sent.push(message); },
    lastProcessExitOf: () => ({ lifetimeMs: 600_000, outputBytes: 100 }),
    setRestartPending: () => undefined,
    onCloseRequested: () => () => undefined,
  };
  const restarter = new ChildAutoRestarter({
    bus, sessions: sessions as never,
    managers: { get: () => ({ sessionId: MANAGER_ID, childAutoRestart: true }) as never },
    ledger: { record: () => undefined, countSince: () => 0 },
    clock: () => 10_000_001,
    schedule: (callback) => { scheduled.push(callback); return () => undefined; },
  });
  const crash = () => bus.emit({ type: 'session.closed', sessionId: CHILD_ID, reason: 'harness_exit' } as ServerEvent);
  return { restarter, sessions, sent, scheduled, crash };
}

describe('the automatic restart of a crashed child', () => {
  it('reopens the child through the reservation check', async () => {
    const { sessions, scheduled, crash } = bootRestarter({ reopenChecked: async () => ({}) });

    crash();
    scheduled.forEach((callback) => callback());
    await vi.waitFor(() => expect(sessions.reopenChecked).toHaveBeenCalledWith(CHILD_ID, { mode: 'resume' }));

    expect(CHILD_RESTART_DELAYS_MS.length).toBeGreaterThan(0);
  });

  it('tells the manager the child stays closed when the reservation check refuses, and rejects nothing unhandled', async () => {
    const refusal = new OpenFleetError('invalid_body', 'this directory is not allowed for this harness.');
    const { sent, scheduled, crash } = bootRestarter({ reopenChecked: async () => { throw refusal; } });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    crash();
    scheduled.forEach((callback) => callback());
    await vi.waitFor(() => expect(sent.some(({ body }) => body.includes('could not be restarted'))).toBe(true));
    process.off('unhandledRejection', unhandled);

    expect(unhandled).not.toHaveBeenCalled();
    expect(sent.every(({ sessionId }) => sessionId === MANAGER_ID)).toBe(true);
  });
});
