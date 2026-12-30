import { Injectable } from '@angular/core';

/** The session the user asks to resume from the keyboard, so its screen moves focus for that user only. */
@Injectable({ providedIn: 'root' })
export class KeyboardResume {
  private sessionId: string | undefined;

  press({ sessionId, press }: { sessionId: string; press: MouseEvent }): void {
    const isFromKeyboard = press.detail === 0;
    this.sessionId = isFromKeyboard ? sessionId : undefined;
  }

  isAwaitedBy(sessionId: string): boolean {
    return this.sessionId === sessionId;
  }

  forget(): void {
    this.sessionId = undefined;
  }
}
