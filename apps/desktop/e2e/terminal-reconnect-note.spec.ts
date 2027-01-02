import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { fulfillWithJson, interceptDaemonPost, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { interceptFromTheFirstLoad } from './support/inFlightFocus';
import { terminalInput, waitForTwoFrames } from './support/terminal';

const fakeSessions = useFakeSessions();

test.beforeEach(async ({ page }) => {
  await interceptFromTheFirstLoad(page);
});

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

async function showPendingPermission(page: Page, request: APIRequestContext) {
  const daemonSocket = await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
  const session = await fakeSessions.create(request, { name: uniqueName('Offline gate') });
  await signInAsAdmin(page, { rightPanel: 'closed' });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(terminalInput(page)).toBeAttached();
  await session.hooks.startTurn();
  let isDaemonReachable = true;
  await interceptDaemonPost(page, '/api/ws-ticket', (route) => (isDaemonReachable ? route.fallback() : fulfillWithJson(route, 503, {})));
  const decision = session.hooks.requestPermission({ command: 'rm -rf build' });
  const approve = page.getByRole('button', { name: 'Approve' });
  await expect(approve).toBeVisible();
  const loseConnection = async () => {
    isDaemonReachable = false;
    await daemonSocket.closePageSocket();
    await expect(page.getByTestId('terminal-readonly')).toBeVisible();
  };
  const restoreConnection = () => { isDaemonReachable = true; };
  return { approve, decision, loseConnection, restoreConnection };
}

test('Tab from a reconnecting terminal then Enter decides no pending permission', async ({ page, request }) => {
  const { approve, decision, loseConnection, restoreConnection } = await showPendingPermission(page, request);
  const decisionRequests: string[] = [];
  page.on('request', (sent) => { if (sent.method() === 'POST' && sent.url().includes('/decide')) decisionRequests.push(sent.url()); });
  await loseConnection();

  await terminalInput(page).focus();
  await page.keyboard.press('Tab');
  await expect.soft(page.getByRole('button', { name: 'Toggle sidebar' })).toBeFocused();
  await page.keyboard.press('Enter');
  await waitForTwoFrames(page);

  expect(decisionRequests).toEqual([]);
  restoreConnection();
  await approve.click();
  expect(await decision).toBe('allow');
});

test('the focus Approve holds moves to the permission card when the connection drops', async ({ page, request }) => {
  const { approve, decision, loseConnection, restoreConnection } = await showPendingPermission(page, request);
  await approve.focus();

  await loseConnection();

  await expect(page.getByRole('group', { name: 'Permission needed' })).toBeFocused();
  restoreConnection();
  await approve.click();
  expect(await decision).toBe('allow');
});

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
