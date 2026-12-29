import { Injectable, signal } from '@angular/core';
import { readGroupOpenPreference, writeGroupOpenPreference } from './sidebar-group-open-preference';

const SIDEBAR_PREFERENCE_KEY = 'sidebar';

/** Whether the sidebar is expanded or reduced to its icon rail; remembered, expanded by default. */
@Injectable({ providedIn: 'root' })
export class SidebarState {
  readonly expanded = signal(readGroupOpenPreference(SIDEBAR_PREFERENCE_KEY));

  toggle(): void {
    const isExpandedNow = !this.expanded();
    this.expanded.set(isExpandedNow);
    writeGroupOpenPreference(SIDEBAR_PREFERENCE_KEY, isExpandedNow);
  }
}
