import { DestroyRef, ElementRef, afterEveryRender, inject } from '@angular/core';

type FocusTarget = () => HTMLElement | null | undefined;

/**
 * Passes the focus on when the control holding it leaves the page or becomes natively disabled, unless the user moved elsewhere.
 * `targetAfter` reads the control while it is in place and returns what takes the focus once it is gone, or nothing for a control it leaves alone.
 * It reads again after each render, so the target follows the screen as it is when the control leaves.
 * A press outside the control counts as moving elsewhere; `keepsHoldOnPressWithin` widens that to an element around it.
 * Call it in the constructor of the component whose controls it follows.
 */
export function passFocusOnWhenControlLeaves(
  targetAfter: (control: HTMLElement) => FocusTarget | undefined,
  { keepsHoldOnPressWithin = (control: HTMLElement): Element => control } = {},
): void {
  const host: HTMLElement = inject(ElementRef).nativeElement;
  const document = host.ownerDocument;
  let held: { control: HTMLElement; pressArea: Element; target: FocusTarget } | undefined;

  const holdFocusedControl = (event: Event): void => {
    const control = event.target as HTMLElement;
    const target = host.contains(control) ? targetAfter(control) : undefined;
    held = target && { control, pressArea: keepsHoldOnPressWithin(control), target };
  };
  const releaseOnPressElsewhere = (event: Event): void => {
    if (!held?.pressArea.contains(event.target as Node)) held = undefined;
  };

  document.addEventListener('focusin', holdFocusedControl);
  document.addEventListener('pointerdown', releaseOnPressElsewhere, true);
  inject(DestroyRef).onDestroy(() => {
    document.removeEventListener('focusin', holdFocusedControl);
    document.removeEventListener('pointerdown', releaseOnPressElsewhere, true);
  });

  afterEveryRender(() => {
    if (!held) return;
    const { control, target } = held;
    const canStillHoldFocus = control.isConnected && !control.matches(':disabled');
    if (canStillHoldFocus) {
      held.target = targetAfter(control) ?? target;
      return;
    }
    held = undefined;
    const { activeElement, body } = document;
    const isFocusFree = activeElement === null || activeElement === body || activeElement === control;
    if (isFocusFree) target()?.focus();
  });
}
