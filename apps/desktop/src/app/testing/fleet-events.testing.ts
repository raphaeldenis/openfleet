import { vi } from 'vitest';
import { FleetEventsService } from '../core/fleet-events.service';

export type FleetEventsOverrides = Partial<Record<keyof FleetEventsService, unknown>>;

/**
 * The one fake FleetEventsService of the desktop specs: the real service, never connected.
 * Every signal and stream starts as the service declares it, so a new one needs no change in any spec.
 * The calls that reach the daemon are spies; a spec replaces the members it drives.
 */
export function fakeFleetEvents<Overrides extends FleetEventsOverrides = Record<never, never>>(overrides?: Overrides) {
  const daemonCalls = {
    connect: vi.fn().mockResolvedValue(undefined),
    sendInput: vi.fn(),
    sendResize: vi.fn(),
    sendAttach: vi.fn(),
    dropQueuedSendsFor: vi.fn(),
  };
  const events = Object.assign(new FleetEventsService(), daemonCalls, overrides);
  return events as unknown as Omit<FleetEventsService, keyof Overrides | keyof typeof daemonCalls> & typeof daemonCalls & Overrides;
}
