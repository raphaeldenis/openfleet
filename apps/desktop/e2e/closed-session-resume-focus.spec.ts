import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitFakeCli, sessionStateLabel, signInAsAdmin, useFakeSessions } from './support/daemon';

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

async function openClosedSession(page: Page, request: APIRequestContext, directory?: string): Promise<void> {
  const session = await fakeSessions.create(request, { name: 'Resume by keyboard', ...(directory && { directory }) });
  await signInAsAdmin(page, { rightPanel: 'open' });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
}

async function pressOn(button: Locator, key: 'Enter' | 'Space'): Promise<void> {
  await button.focus();
  await expect(button).toBeFocused();
  await button.press(key);
}

for (const [place, buttonOf] of Object.entries(RESUME_BUTTONS)) {
  for (const key of ['Enter', 'Space'] as const) {
    test(`${place}: ${key} on Resume leaves the focus in the terminal area once the card is gone`, async ({ page, request }) => {
      await openClosedSession(page, request);

      await pressOn(buttonOf(page), key);

      await expect(page.getByTestId('session-closed-footer')).toHaveCount(0);
      await expect.poll(() => focusedElement(page)).toBe('terminal-area');
    });
  }

  test(`${place}: a refused resume gives the focus back to the Resume button`, async ({ page, request }) => {
    const directory = mkdtempSync(join(tmpdir(), 'of-e2e-focus-'));
    try {
      await openClosedSession(page, request, directory);
      rmSync(directory, { recursive: true, force: true });

      await pressOn(buttonOf(page), 'Enter');

      await expect(page.getByTestId('lifecycle-title')).toContainText('Resume failed');
      await expect(buttonOf(page)).toBeFocused();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
