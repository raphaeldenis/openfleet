import { expect, test, type Page } from '@playwright/test';
import { adminHeaders, api, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { recordAgentInput, terminalScreen, waitForTwoFrames } from './support/terminal';

const fakeSessions = useFakeSessions();

/** Holds the page's attach back from the daemon until `releaseAttach`, and records the terminal frames the daemon sends. */
async function holdTheAttach(page: Page) {
  const received: string[] = [];
  let sendHeldAttach: (() => void) | undefined;
  await page.routeWebSocket(/\/ws\?ticket=/, (route) => {
    const daemon = route.connectToServer();
    route.onMessage((message) => {
      const isAttach = String(message).includes('"type":"attach"');
      if (isAttach) sendHeldAttach = () => daemon.send(message);
      else daemon.send(message);
    });
    daemon.onMessage((message) => {
      received.push(String(message));
      route.send(message);
    });
  });
  return {
    async releaseAttach(): Promise<void> {
      await expect.poll(() => sendHeldAttach, { message: 'the page asked to attach' }).toBeDefined();
      sendHeldAttach!();
    },
    async hasReceived(type: 'session.output' | 'session.replay', text: string): Promise<void> {
      await expect.poll(() => received.some((frame) => frame.startsWith(`{"type":"${type}"`) && frame.includes(text))).toBe(true);
    },
    async isAttachHeld(): Promise<void> {
      await expect.poll(() => sendHeldAttach, { message: 'the page asked to attach' }).toBeDefined();
    },
  };
}

test('output written while a terminal attaches shows exactly once', async ({ page, request }) => {
  const attach = await holdTheAttach(page);
  const session = await fakeSessions.create(request, { name: uniqueName('Replay') });
  const write = (line: string) => request.post(`${api}/api/sessions/${session.id}/fake-output`, { headers: adminHeaders, data: { data: `${line}\r\n` } });
  await signInAsAdmin(page);
  await page.goto(`/session/${session.id}`);
  await attach.isAttachHeld();

  await write('written before the attach');
  await attach.hasReceived('session.output', 'written before the attach');
  await attach.releaseAttach();
  await attach.hasReceived('session.replay', 'written before the attach');
  await write('written after the replay');

  await expect(terminalScreen(page)).toContainText('written after the replay');
  await waitForTwoFrames(page);
  const shown = await terminalScreen(page).innerText();
  expect(shown.match(/written before the attach/g)).toHaveLength(1);
  expect(shown.match(/written after the replay/g)).toHaveLength(1);
});

test('a terminal answers the requests a session writes live, never those of its replay', async ({ page, request }) => {
  const inputs = recordAgentInput(page);
  const session = await fakeSessions.create(request, { name: uniqueName('Requests') });
  const write = (data: string) => request.post(`${api}/api/sessions/${session.id}/fake-output`, { headers: adminHeaders, data: { data } });
  // A background colour request, then a cursor position one.
  const requests = '\x1b]11;?\x07\x1b[6n';
  await write(`history${requests}\r\n`);
  await signInAsAdmin(page);
  await page.goto(`/session/${session.id}`);
  await expect(terminalScreen(page)).toContainText('history');
  await waitForTwoFrames(page);
  expect(inputs).toEqual([]);

  await write(requests);

  await expect.poll(() => inputs.length).toBe(2);
});
