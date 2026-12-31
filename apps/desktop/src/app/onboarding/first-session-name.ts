import { ARBITER_ROLE, type Session } from '@openfleet/shared';

const FIRST_SESSION_NAME = 'First session';

/** Compares names as the daemon does when it refuses a taken one. */
const comparableName = (name: string): string => name.trim().toLowerCase();

/** "First session", or else the first of "First session 2", "3"… that no open session of the project holds; the arbiter holds no name. */
export function freeFirstSessionName({ sessions, projectId }: { sessions: readonly Session[]; projectId: string }): string {
  const holdsItsName = (session: Session) => session.projectId === projectId && session.state !== 'closed' && session.role !== ARBITER_ROLE;
  const takenNames = new Set(sessions.filter(holdsItsName).map((session) => comparableName(session.name)));
  let candidate = FIRST_SESSION_NAME;
  for (let suffix = 2; takenNames.has(comparableName(candidate)); suffix++) candidate = `${FIRST_SESSION_NAME} ${suffix}`;
  return candidate;
}
