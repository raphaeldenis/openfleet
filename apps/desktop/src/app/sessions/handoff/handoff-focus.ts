import { DestroyRef, afterNextRender, type Injector } from '@angular/core';

/** Gives focus back to the control that opened a panel, but only when nothing else took it meanwhile: a user who moved on is never yanked back. */
export function restoreFocusWhenFree({ target, injector }: { target: () => HTMLElement | undefined; injector: Injector }): void {
  if (injector.get(DestroyRef).destroyed) return;
  afterNextRender(
    () => {
      const holder = document.activeElement;
      const isHeldByDisabledControl = holder?.matches(':disabled') ?? false;
      const isFocusFree = holder === null || holder === document.body || isHeldByDisabledControl;
      if (isFocusFree) target()?.focus();
    },
    { injector },
  );
}
