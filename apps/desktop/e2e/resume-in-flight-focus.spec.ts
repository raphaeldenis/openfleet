import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openClosedSession } from './support/closedSession';
import { sessionStateLabel, useFakeSessions } from './support/daemon';
import { expectFocusKeptWhileInFlight, interceptFromTheFirstLoad } from './support/inFlightFocus';

const fakeSessions = useFakeSessions();
const REOPEN_REQUEST = { method: 'POST', path: /^\/api\/sessions\/[^/]+\/reopen$/ } as const;

const MANAGER = { pulseSeconds: 3600, childrenCap: 1, mission: 'Ship' };

test.beforeEach(async ({ page }) => {
  await interceptFromTheFirstLoad(page);
});

const PLACES = {
  'details Resume on the session screen': { route: 'session', manager: undefined, testId: 'session-details-resume' },
  'details Resume on the manager screen': { route: 'manager', manager: MANAGER, testId: 'session-details-resume' },
  'closed card Resume': { route: 'session', manager: undefined, testId: 'resume-session' },
} as const;

for (const [place, { route, manager, testId }] of Object.entries(PLACES)) {
  test(`${place}: keeps the focus while it runs, sends one request and works again after a refusal`, async ({ page, request }) => {
    const directory = mkdtempSync(join(tmpdir(), 'of-e2e-resume-in-flight-'));
    try {
      await openClosedSession(page, request, { fakeSessions, namePrefix: 'Resume', route, manager, directory });
      const resume = page.getByTestId(testId);
      // The daemon reads the folder once the held request reaches it, so it refuses the resume.
      rmSync(directory, { recursive: true, force: true });

      const reopen = await expectFocusKeptWhileInFlight(page, resume, REOPEN_REQUEST);

      await expect(resume).toBeEnabled();
      await expect(resume).toBeFocused();

      mkdirSync(directory);
      await page.keyboard.press('Enter');
      await expect(sessionStateLabel(page)).not.toContainText('closed');
      expect(reopen.count()).toBe(2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
