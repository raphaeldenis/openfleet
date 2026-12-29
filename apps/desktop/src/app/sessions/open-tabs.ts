import { Injectable, signal } from '@angular/core';

/** The sessions with a tab under the terminal, in the order they were first shown; lasts for the app session. */
@Injectable({ providedIn: 'root' })
export class OpenTabs {
  private readonly ids = signal<readonly string[]>([]);
  readonly sessionIds = this.ids.asReadonly();

  open(sessionId: string): void {
    if (this.ids().includes(sessionId)) return;
    this.ids.update((ids) => [...ids, sessionId]);
  }

  close(sessionId: string): void {
    this.ids.update((ids) => ids.filter((id) => id !== sessionId));
  }
}
