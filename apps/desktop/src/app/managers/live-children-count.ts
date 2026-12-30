import { countsAgainstChildrenCap, type Session } from '@openfleet/shared';

/** Counts from the live sessions, as the view's childrenCount stays unchanged when a child closes. */
export function liveChildrenCountOf(sessions: readonly Session[], managerId: string): number {
  return sessions.filter((session) => session.parentId === managerId && countsAgainstChildrenCap(session)).length;
}
