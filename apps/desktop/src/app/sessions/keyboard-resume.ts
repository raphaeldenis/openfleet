import { DOCUMENT, DestroyRef, Injectable, inject, type Injector } from '@angular/core';
import { restoreFocusWhenFree } from './handoff/handoff-focus';

const POINTER_GESTURES = ['pointerdown', 'wheel'];

/** The session the user asks to resume from the keyboard: the only request after which a screen moves focus. */
@Injectable({ providedIn: 'root' })
export class KeyboardResume {
  private awaitedSessionId: string | undefined;

  constructor() {
    const document = inject(DOCUMENT);
    const forgetOnGesture = () => this.forget();
    const listening = { capture: true, passive: true };
    for (const gesture of POINTER_GESTURES) document.addEventListener(gesture, forgetOnGesture, listening);
    inject(DestroyRef).onDestroy(() => {
      for (const gesture of POINTER_GESTURES) document.removeEventListener(gesture, forgetOnGesture, listening);
    });
  }

  recordResumeClick({ sessionId, clickEvent }: { sessionId: string; clickEvent: MouseEvent }): void {
    const isFromKeyboard = clickEvent.detail === 0;
    this.awaitedSessionId = isFromKeyboard ? sessionId : undefined;
  }

  /** Focuses the target once, for a user who resumed this session from the keyboard and has not taken the pointer since. */
  restoreFocusIfAwaited({ sessionId, target, injector }: { sessionId: string; target: () => HTMLElement | undefined; injector: Injector }): void {
    if (this.awaitedSessionId !== sessionId) return;
    this.forget();
    restoreFocusWhenFree({ target, injector });
  }

  forget(): void {
    this.awaitedSessionId = undefined;
  }
}
