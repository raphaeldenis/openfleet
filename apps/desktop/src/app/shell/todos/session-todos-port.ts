import type { Signal } from '@angular/core';
import type { SessionState } from '@openfleet/shared';
import type { SessionTodos, TodoCounts } from './todos.adapter';

export type TodosLoad =
  | { kind: 'loading' }
  | { kind: 'error'; text: string; retryable: boolean }
  | { kind: 'unsupported' }
  | { kind: 'ready'; todos: SessionTodos | null };

/** A direct child of a manager and how far its todo list is; `counts` is null when the child has no list. */
export interface ChildProgress {
  readonly id: string;
  readonly name: string;
  readonly emoji: string;
  readonly state: SessionState;
  readonly isManager: boolean;
  readonly counts: TodoCounts | null;
}

export type ChildrenLoad = { kind: 'unsupported' } | { kind: 'ready'; children: readonly ChildProgress[] };

/** Port: what the Todos tab reads. The REST + WebSocket adapter implements it. */
export interface SessionTodosSource {
  loadOf(sessionId: string): Signal<TodosLoad>;
  /** The direct children of a manager with their todo counts, from the summaries the daemon pushes. */
  childrenOf(managerId: string): Signal<ChildrenLoad>;
  /** Names the one session worth keeping fresh; `undefined` when none is shown. */
  watch(sessionId: string | undefined): void;
  retry(sessionId: string): void;
}
