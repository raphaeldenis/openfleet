import { InjectionToken, inject, signal, type Signal, type WritableSignal } from '@angular/core';
import { LiveSessionTodosSource } from './live-session-todos-source';
import type { ChildrenLoad, SessionTodosSource, TodosLoad } from './session-todos-port';

export type * from './session-todos-port';

/** In-memory source for tests; an unknown session reads as "no list yet". */
export class InMemorySessionTodosSource implements SessionTodosSource {
  readonly retried: string[] = [];
  readonly watched: (string | undefined)[] = [];
  private readonly loads = new Map<string, WritableSignal<TodosLoad>>();
  private readonly childrenLoads = new Map<string, WritableSignal<ChildrenLoad>>();

  loadOf(sessionId: string): Signal<TodosLoad> {
    return this.signalOf(sessionId);
  }

  childrenOf(managerId: string): Signal<ChildrenLoad> {
    return this.childrenSignalOf(managerId);
  }

  publishChildren(managerId: string, load: ChildrenLoad): void {
    this.childrenSignalOf(managerId).set(load);
  }

  private childrenSignalOf(managerId: string): WritableSignal<ChildrenLoad> {
    const existing = this.childrenLoads.get(managerId);
    if (existing) return existing;
    const created = signal<ChildrenLoad>({ kind: 'ready', children: [] });
    this.childrenLoads.set(managerId, created);
    return created;
  }

  watch(sessionId: string | undefined): void {
    this.watched.push(sessionId);
  }

  retry(sessionId: string): void {
    this.retried.push(sessionId);
  }

  publish(sessionId: string, load: TodosLoad): void {
    this.signalOf(sessionId).set(load);
  }

  private signalOf(sessionId: string): WritableSignal<TodosLoad> {
    const existing = this.loads.get(sessionId);
    if (existing) return existing;
    const created = signal<TodosLoad>({ kind: 'ready', todos: null });
    this.loads.set(sessionId, created);
    return created;
  }
}

/** Resolves to the live adapter; its module loads with the screens that read this token, not with the first paint. */
export const SESSION_TODOS_SOURCE = new InjectionToken<SessionTodosSource>('SESSION_TODOS_SOURCE', {
  providedIn: 'root',
  factory: () => inject(LiveSessionTodosSource),
});
