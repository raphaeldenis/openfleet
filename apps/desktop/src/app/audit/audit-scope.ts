import type { ManagerView, Session } from '@openfleet/shared';
import { inertText } from './audit-row-text';

/** A session, or the lineage a manager roots, that the log can be narrowed to. */
export interface AuditScope {
  readonly key: AuditScopeKey;
  readonly label: string;
}

export type AuditScopeKey = `session:${string}` | `manager:${string}`;

/** The GET /api/activity parameter of a scope; no scope asks for nothing. */
export function scopeQueryOf(key: AuditScopeKey | ''): { session?: string; manager?: string } {
  if (key === '') return {};
  const id = key.slice(key.indexOf(':') + 1);
  return key.startsWith('manager:') ? { manager: id } : { session: id };
}

/** Every session in the order given; a manager is offered alone and with its lineage. */
export function auditScopesOf({ sessions, managers }: { sessions: readonly Session[]; managers: readonly ManagerView[] }): AuditScope[] {
  const managerIds = new Set(managers.map(({ sessionId }) => sessionId));
  return sessions.flatMap((session) => {
    const label = inertText(`${session.emoji} ${session.name}`);
    const alone: AuditScope = { key: `session:${session.id}`, label };
    if (!managerIds.has(session.id)) return [alone];
    return [alone, { key: `manager:${session.id}`, label: `${label} and its lineage` }];
  });
}
