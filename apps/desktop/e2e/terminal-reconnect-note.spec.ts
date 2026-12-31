import { expect, test, type Locator } from '@playwright/test';
import { fulfillWithJson, interceptDaemonPost, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

async function areApart(first: Locator, second: Locator): Promise<boolean> {
  const a = (await first.boundingBox())!;
  const b = (await second.boundingBox())!;
  return a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
}

test('the reconnecting note of a terminal is clear of the right panel toggle', async ({ page, request }) => {
  const daemonSocket = await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
  const session = await fakeSessions.create(request, { name: uniqueName('Offline') });
  await signInAsAdmin(page, { rightPanel: 'open' });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');

  // Without a ticket the page stays disconnected once its socket closes.
  await interceptDaemonPost(page, '/api/ws-ticket', (route) => fulfillWithJson(route, 503, {}));
  await daemonSocket.closePageSocket();

  const note = page.getByTestId('terminal-readonly');
  await expect(note).toContainText('Read-only — reconnecting…');
  expect(await areApart(note, page.getByTestId('right-panel-session-toggle'))).toBe(true);
});
