import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openClosedSession } from './support/closedSession';
import { useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

const RESUME_BUTTONS = {
  'closed card': (page: Page) => page.getByTestId('resume-session'),
  'details panel': (page: Page) => page.getByTestId('session-details-resume'),
};

const focusedElement = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    return element?.getAttribute('data-testid') ?? element?.tagName ?? 'none';
  });

const CLOSED_SESSION = { fakeSessions, namePrefix: 'Resume by keyboard' };

async function pressOn(button: Locator, key: 'Enter' | 'Space'): Promise<void> {
  await button.focus();
  await expect(button).toBeFocused();
  await button.press(key);
}

for (const [place, buttonOf] of Object.entries(RESUME_BUTTONS)) {
  for (const key of ['Enter', 'Space'] as const) {
    test(`${place}: ${key} on Resume leaves the focus in the terminal area once the card is gone`, async ({ page, request }) => {
      await openClosedSession(page, request, CLOSED_SESSION);

      await pressOn(buttonOf(page), key);

      await expect(page.getByTestId('session-closed-footer')).toHaveCount(0);
      await expect.poll(() => focusedElement(page)).toBe('terminal-area');
    });
  }

  test(`${place}: a refused resume gives the focus back to the Resume button`, async ({ page, request }) => {
    const directory = mkdtempSync(join(tmpdir(), 'of-e2e-focus-'));
    try {
      await openClosedSession(page, request, { ...CLOSED_SESSION, directory });
      rmSync(directory, { recursive: true, force: true });

      await pressOn(buttonOf(page), 'Enter');

      await expect(page.getByTestId('lifecycle-title')).toContainText('Resume failed');
      await expect(buttonOf(page)).toBeFocused();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
