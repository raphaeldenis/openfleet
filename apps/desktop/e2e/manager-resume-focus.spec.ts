import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openClosedSession } from './support/closedSession';
import { sessionStateLabel, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

const CONTROLS = {
  'details Resume': 'session-details-resume',
  'dashboard Resume': 'manager-dashboard-resume',
  'dashboard Reopen': 'manager-dashboard-reopen',
};

const focusedElement = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    return element?.getAttribute('data-testid') ?? element?.tagName ?? 'none';
  });

const openClosedManager = (page: Page, request: APIRequestContext, directory: string) =>
  openClosedSession(page, request, { fakeSessions, namePrefix: 'Lead', route: 'manager', directory, manager: { pulseSeconds: 3600, childrenCap: 2, mission: 'Ship' } });

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'of-e2e-manager-focus-'));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [control, testId] of Object.entries(CONTROLS)) {
  for (const key of ['Enter', 'Space']) {
    test(`${control}: ${key} leaves the focus on the resumed manager's identity`, async ({ page, request }) => {
      await withDirectory(async (directory) => {
        const name = await openClosedManager(page, request, directory);
        const button = page.getByTestId(testId);
        await button.focus();

        await button.press(key);

        await expect(sessionStateLabel(page)).not.toContainText('closed');
        await expect.poll(() => focusedElement(page)).toBe('manager-dashboard-identity');
        await expect(page.getByRole('group', { name: `Manager ${name}` })).toBeFocused();
      });
    });
  }

  test(`${control}: a refusal leaves the focus on the pressed button`, async ({ page, request }) => {
    await withDirectory(async (directory) => {
      await openClosedManager(page, request, directory);
      rmSync(directory, { recursive: true, force: true });
      const button = page.getByTestId(testId);
      await button.focus();

      const refusal = page.waitForResponse((response) => response.url().endsWith('/reopen'));
      await button.press('Enter');
      await refusal;

      await expect(button).toBeEnabled();
      await expect(button).toBeFocused();
    });
  });

  test(`${control}: a mouse click moves no focus to the manager`, async ({ page, request }) => {
    await withDirectory(async (directory) => {
      await openClosedManager(page, request, directory);

      await page.getByTestId(testId).click();

      await expect(sessionStateLabel(page)).not.toContainText('closed');
      await expect.poll(() => focusedElement(page)).toBe('BODY');
    });
  });
}
