import { expect, test } from '@playwright/test';
import { signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

test('⌘W closes the session tab and ⌘T opens the new session form while the terminal has the focus', async ({ page, request }) => {
  await signInAsAdmin(page);
  const name = uniqueName('Tab keys');
  const session = await fakeSessions.create(request, { name });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  const tabs = page.getByRole('navigation', { name: 'Open sessions' });
  await expect(tabs.getByRole('button', { name, exact: true })).toBeVisible();
  await page.locator('[data-testid="terminal"] .xterm-screen').click();

  await page.keyboard.press('Meta+t');

  await expect(page).toHaveURL(/\/new$/);

  await page.goBack();
  await page.locator('[data-testid="terminal"] .xterm-screen').click();
  await page.keyboard.press('Meta+w');

  await expect(page).not.toHaveURL(new RegExp(session.id));
});
