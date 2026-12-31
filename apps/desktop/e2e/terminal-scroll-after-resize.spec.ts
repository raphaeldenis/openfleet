import { expect, test, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { terminalRows, waitForShrunkTerminal } from './support/terminal';

const fakeSessions = useFakeSessions();

// The strip another worker's daemon issue shows would resize the terminal at a moment this spec does not control.
test.beforeEach(async ({ page }) => {
  await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
});

const LINES = 200;
const numberedLines = Array.from({ length: LINES }, (_, index) => `line ${String(index + 1).padStart(3, '0')}\r\n`).join('');
const terminalScreen = (page: Page) => page.getByTestId('terminal');

test('PageDown reaches the last line of a terminal that was scrolled with the wheel before its session closed', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: uniqueName('Stale scroll') });
  await signInAsAdmin(page, { rightPanel: 'open' });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
  await request.post(`${api}/api/sessions/${session.id}/fake-output`, { headers: adminHeaders, data: { data: numberedLines } });
  await expect(terminalScreen(page)).toContainText(`line ${LINES}`);
  await terminalScreen(page).hover();
  await page.mouse.wheel(0, -600);
  await expect(terminalScreen(page)).not.toContainText(`line ${LINES}`);
  await page.mouse.wheel(0, 600);
  await expect(terminalScreen(page)).toContainText(`line ${LINES}`);
  const liveRowCount = await terminalRows(page).count();

  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
  await waitForShrunkTerminal(page, liveRowCount);
  await expect(terminalScreen(page)).toContainText(`line ${LINES}`);
  await page.getByTestId('right-panel-session-toggle').focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeFocused();

  await page.keyboard.press('PageUp');
  await expect(terminalScreen(page)).not.toContainText(`line ${LINES}`);
  await page.keyboard.press('PageDown');

  await expect(terminalScreen(page)).toContainText(`line ${LINES}`);
});
