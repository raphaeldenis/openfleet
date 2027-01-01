import { DestroyRef, ElementRef, afterEveryRender, inject, untracked } from '@angular/core';

type FocusTarget = () => HTMLElement | null | undefined;

/**
 * Passes the focus on when the control holding it leaves the page or becomes natively disabled, unless the user moved elsewhere.
 * `targetAfter` reads the control while it is in place and returns what takes the focus once it is gone, or nothing for a control it leaves alone.
 * It reads again after each render, so the target follows the screen as it is when the control leaves.
 * Call it in the constructor of the component whose controls it follows.
 */
export function passFocusOnWhenControlLeaves(targetAfter: (control: HTMLElement) => FocusTarget | undefined): void {
  const host: HTMLElement = inject(ElementRef).nativeElement;
  const document = host.ownerDocument;
  let held: { control: HTMLElement; target: FocusTarget } | undefined;

  const holdFocusedControl = (event: Event): void => {
    const control = event.target as HTMLElement;
    // `focusin` fires inside whatever calls `focus()`, an effect included: the reads stay out of that effect's dependencies.
    const target = host.contains(control) ? untracked(() => targetAfter(control)) : undefined;
    held = target && { control, target };
  };
  /** A press moves the focus after its event: a scrollbar leaves it in place, blank space drops it. */
  const releaseOnPressElsewhere = (event: Event): void => {
    const pressed = held;
    if (!pressed || pressed.control.contains(event.target as Node)) return;
    setTimeout(() => {
      const hasFocusLeft = document.activeElement !== pressed.control;
      if (held === pressed && hasFocusLeft) held = undefined;
    });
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
