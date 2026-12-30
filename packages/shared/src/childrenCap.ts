import { ARBITER_ROLE } from './escalation.js';
import type { Session } from './session.js';

/** A child counts against the children cap of its manager while it is live or waiting for the daemon to restart it; the arbiter the daemon spawns never counts. */
export const countsAgainstChildrenCap = (child: Pick<Session, 'role' | 'state' | 'restartPending'>): boolean => {
  const isArbiter = child.role === ARBITER_ROLE;
  const isActive = child.state !== 'closed' || child.restartPending === true;
  return isActive && !isArbiter;
};
