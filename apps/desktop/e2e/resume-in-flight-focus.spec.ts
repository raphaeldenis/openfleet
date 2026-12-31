import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitFakeCli, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { holdRequests } from './support/inFlightFocus';

const fakeSessions = useFakeSessions();
const REOPEN_REQUEST = { method: 'POST', path: /^\/api\/sessions\/[^/]+\/reopen$/ } as const;

const MANAGER = { pulseSeconds: 3600, childrenCap: 1, mission: 'Ship' };

const PLACES = {
  'details Resume on the session screen': { route: 'session', manager: undefined, testId: 'session-details-resume' },
  'details Resume on the manager screen': { route: 'manager', manager: MANAGER, testId: 'session-details-resume' },
  'closed card Resume': { route: 'session', manager: undefined, testId: 'resume-session' },
};

async function openClosed(page: Page, request: APIRequestContext, { place, directory }: { place: keyof typeof PLACES; directory: string }) {
  const { route, manager } = PLACES[place];
  const session = await fakeSessions.create(request, { name: uniqueName('Resume'), directory, ...(manager && { manager }) });
  await signInAsAdmin(page, { rightPanel: 'open' });
  await session.hooks.announceIdle();
  await page.goto(`/${route}/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
}

for (const place of Object.keys(PLACES) as (keyof typeof PLACES)[]) {
  test(`${place}: keeps the focus while it runs, sends one request and works again after a refusal`, async ({ page, request }) => {
    const directory = mkdtempSync(join(tmpdir(), 'of-e2e-resume-in-flight-'));
    try {
      await openClosed(page, request, { place, directory });
      const resume = page.getByTestId(PLACES[place].testId);
      await resume.focus();
      const held = await holdRequests(page, REOPEN_REQUEST);

      await page.keyboard.press('Enter');
      await expect.poll(held.count).toBe(1);
      await expect(resume).toBeDisabled();
      await expect(resume).toBeFocused();
      await page.keyboard.press('Enter');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
      expect(held.count()).toBe(1);

      rmSync(directory, { recursive: true, force: true });
      held.release();
      await expect(resume).toBeEnabled();
      await expect(resume).toBeFocused();

      mkdirSync(directory);
      await page.keyboard.press('Enter');
      await expect(sessionStateLabel(page)).not.toContainText('closed');
      expect(held.count()).toBe(2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
