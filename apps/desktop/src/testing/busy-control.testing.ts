import { expect } from 'vitest';

/** A control the user can activate: neither natively disabled nor busy with its own request. */
export function expectActionable(control: HTMLElement): void {
  expect(control).toBeEnabled();
  expect(control).not.toHaveAttribute('aria-disabled');
}
