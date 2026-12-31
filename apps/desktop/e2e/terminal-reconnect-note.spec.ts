import { expect, test, type Locator } from '@playwright/test';
import { fulfillWithJson, interceptDaemonPost, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { terminalInput } from './support/terminal';

const fakeSessions = useFakeSessions();

async function areApart(first: Locator, second: Locator): Promise<boolean> {
  const a = (await first.boundingBox())!;
  const b = (await second.boundingBox())!;
  return a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
}

for (const keys of ['Tab', 'Shift+Tab']) {
  test(`${keys} moves the focus out of a terminal that is reconnecting`, async ({ page, request }) => {
    const daemonSocket = await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
    const session = await fakeSessions.create(request, { name: uniqueName('Offline keys') });
    await signInAsAdmin(page, { rightPanel: 'closed' });
    await session.hooks.announceIdle();
    await page.goto(`/session/${session.id}`);
    await expect(terminalInput(page)).toBeAttached();
    await interceptDaemonPost(page, '/api/ws-ticket', (route) => fulfillWithJson(route, 503, {}));
    await daemonSocket.closePageSocket();
    await expect(page.getByTestId('terminal-readonly')).toBeVisible();

    await terminalInput(page).focus();
    await expect(terminalInput(page)).toBeFocused();
    await page.keyboard.press(keys);

    await expect(terminalInput(page)).not.toBeFocused();
  });
}

for (const rightPanel of ['open', 'closed'] as const) {
  test(`with the right panel ${rightPanel}, the reconnecting note of a terminal is clear of the right panel toggle`, async ({ page, request }) => {
    const daemonSocket = await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
    const session = await fakeSessions.create(request, { name: uniqueName('Offline') });
    await signInAsAdmin(page, { rightPanel });
    await session.hooks.announceIdle();
    await page.goto(`/session/${session.id}`);
    if (rightPanel === 'open') await expect(sessionStateLabel(page)).toHaveText('idle');
    await expect(terminalInput(page)).toBeAttached();

    // Without a ticket the page stays disconnected once its socket closes.
    await interceptDaemonPost(page, '/api/ws-ticket', (route) => fulfillWithJson(route, 503, {}));
    await daemonSocket.closePageSocket();

    const note = page.getByTestId('terminal-readonly');
    await expect(note).toContainText('Read-only — reconnecting…');
    expect(await areApart(note, page.getByTestId('right-panel-session-toggle'))).toBe(true);
  });
}
