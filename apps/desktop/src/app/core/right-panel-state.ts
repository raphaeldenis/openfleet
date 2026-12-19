import { Injectable, signal } from '@angular/core';

export const RIGHT_PANEL_SHOW_TITLE = 'Show the right panel (⌥⌘B)';
export const RIGHT_PANEL_HIDE_TITLE = 'Hide the right panel (⌥⌘B)';

const OPEN_STORAGE_KEY = 'openfleet.rightPanel.open';

/** Reads the remembered choice: the panel is closed unless the user opened it. */
function readRememberedOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function rememberOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_STORAGE_KEY, String(open));
  } catch {
    // Storage is unavailable: the panel still works, it just is not remembered.
  }
}

@Injectable({ providedIn: 'root' })
export class RightPanelState {
  readonly open = signal(readRememberedOpen());
  /** The tab the user picked; it lasts for the app session and is not stored. */
  readonly chosenTabKey = signal<string | undefined>(undefined);

  toggle(): void {
    this.setOpen(!this.open());
  }

  close(): void {
    this.setOpen(false);
  }

  private setOpen(open: boolean): void {
    this.open.set(open);
    rememberOpen(open);
  }
}
