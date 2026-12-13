import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import type { EscalationView } from '../../../packages/shared/src/escalation';
import { fulfillWithJson, interceptDaemonPost, signInAsAdmin } from './support/daemon';

/**
 * Where the focus goes when an escalation card leaves the Inbox, played in a real Chromium (jsdom does not
 * move the focus of a removed or disabled element the way Chromium does).
 *
 * Limit: the escalations are injected in the browser. The daemon's `/ws` is proxied and the spec adds
 * `escalation.raised` / `escalation.resolved` frames to it, and the answer route is stubbed. No escalation is
 * created by a manager through `submit_plan_questions`, so the real daemon flow is UNVERIFIED here.
 */

const ANSWER_TEXT = 'yes, go ahead';

const questionOf = (questionId: string): EscalationView['questions'][number] => ({
  questionId,
  text: `Question ${questionId}?`,
  declaredClass: 'contract',
  effectiveClasses: ['contract'],
  status: 'pending_human',
});

const escalationOf = (id: string, createdAt: string): EscalationView => ({
  id,
  managerId: 'manager-of-the-escalations',
  ticket: `TICKET-${id}`,
  status: 'pending',
  body: `Body of ${id}`,
  createdAt,
  questions: [questionOf(`${id}-q1`)],
});

const answeredCopyOf = (escalation: EscalationView): EscalationView => ({ ...escalation, status: 'answered', resolvedAt: new Date().toISOString() });

const OLDEST = escalationOf('esc-a', '2026-01-01T10:00:00.000Z');
const NEWEST = escalationOf('esc-b', '2026-01-01T11:00:00.000Z');

/** Lets the real daemon serve the socket and gives the spec a way to push frames into the page once the daemon's snapshot has been delivered. */
async function proxyDaemonSocket(page: Page): Promise<{ pushToPage: (frame: Record<string, unknown>) => Promise<void> }> {
  let pageSocket: WebSocketRoute | undefined;
  let markSnapshotDelivered: () => void = () => {};
  const snapshotDelivered = new Promise<void>((resolve) => { markSnapshotDelivered = resolve; });
  await page.routeWebSocket(/\/ws\?ticket=/, (route) => {
    const daemonSocket = route.connectToServer();
    pageSocket = route;
    daemonSocket.onMessage((message) => {
      route.send(message);
      const isSnapshot = typeof message === 'string' && (JSON.parse(message) as { type?: string }).type === 'snapshot';
      if (isSnapshot) markSnapshotDelivered();
    });
  });
  return {
    async pushToPage(frame) {
      await snapshotDelivered;
      pageSocket!.send(JSON.stringify(frame));
    },
  };
}

const cardOf = (page: Page, escalation: EscalationView) => page.locator(`[data-escalation-id="${escalation.id}"]`);
const answerFieldOf = (page: Page, escalation: EscalationView) => cardOf(page, escalation).getByRole('textbox');
const sendButtonOf = (page: Page, escalation: EscalationView) => cardOf(page, escalation).getByTestId('escalation-submit');
const idOfCardHoldingFocus = (page: Page) => page.evaluate(() => document.activeElement?.closest<HTMLElement>('[data-escalation-id]')?.dataset['escalationId'] ?? null);
const isFocusOnBody = (page: Page) => page.evaluate(() => document.activeElement === null || document.activeElement === document.body);

async function openInboxWithCards(page: Page, escalations: EscalationView[]) {
  const socket = await proxyDaemonSocket(page);
  await page.goto('/inbox');
  for (const escalation of escalations) await socket.pushToPage({ type: 'escalation.raised', escalation });
  for (const escalation of escalations) await expect(cardOf(page, escalation)).toBeVisible();
  return socket;
}

/** Writes the answer in the card, which leaves the focus in it. */
async function fillAnswerOf(page: Page, escalation: EscalationView): Promise<void> {
  await answerFieldOf(page, escalation).fill(ANSWER_TEXT);
  await expect(sendButtonOf(page, escalation)).toBeEnabled();
}

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

test('answering the last card moves the focus to the card above, never to the body', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST, NEWEST]);
  await interceptDaemonPost(page, `/api/escalations/${NEWEST.id}/answer`, async (route) => {
    await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(NEWEST) });
    await fulfillWithJson(route, 200, answeredCopyOf(NEWEST));
  });
  await fillAnswerOf(page, NEWEST);

  await sendButtonOf(page, NEWEST).click();

  await expect(cardOf(page, NEWEST)).toHaveCount(0);
  await expect(answerFieldOf(page, OLDEST)).toBeFocused();
  expect(await isFocusOnBody(page)).toBe(false);
});

test('a card resolved elsewhere while it holds the focus passes the focus to the card taking its place', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST, NEWEST]);
  await answerFieldOf(page, NEWEST).focus();
  await expect(answerFieldOf(page, NEWEST)).toBeFocused();

  await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(NEWEST) });

  await expect(cardOf(page, NEWEST)).toHaveCount(0);
  await expect(answerFieldOf(page, OLDEST)).toBeFocused();
  expect(await isFocusOnBody(page)).toBe(false);
});

test('the only card resolved elsewhere while it holds the focus leaves the focus on the Escalations filter', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST]);
  await answerFieldOf(page, OLDEST).focus();
  await expect(answerFieldOf(page, OLDEST)).toBeFocused();

  await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(OLDEST) });

  await expect(cardOf(page, OLDEST)).toHaveCount(0);
  await expect(page.getByTestId('inbox-filter-escalations')).toBeFocused();
  expect(await isFocusOnBody(page)).toBe(false);
});

test('a card whose answer is still being sent keeps the focus in the other card when it disappears', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST, NEWEST]);
  let releaseAnswer: () => void = () => {};
  const answerReleased = new Promise<void>((resolve) => { releaseAnswer = resolve; });
  await interceptDaemonPost(page, `/api/escalations/${OLDEST.id}/answer`, async (route) => {
    await answerReleased;
    await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(OLDEST) });
    await fulfillWithJson(route, 200, answeredCopyOf(OLDEST));
  });
  await fillAnswerOf(page, OLDEST);
  await sendButtonOf(page, OLDEST).click();
  await expect(sendButtonOf(page, OLDEST)).toBeDisabled();
  await fillAnswerOf(page, NEWEST);
  await sendButtonOf(page, NEWEST).focus();
  await expect(sendButtonOf(page, NEWEST)).toBeFocused();

  releaseAnswer();

  await expect(cardOf(page, OLDEST)).toHaveCount(0);
  await expect(sendButtonOf(page, NEWEST)).toBeFocused();
  expect(await idOfCardHoldingFocus(page)).toBe(NEWEST.id);
});
