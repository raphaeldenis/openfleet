import { expect, test, type Page } from '@playwright/test';
import type { EscalationView } from '../../../packages/shared/src/escalation';
import { fulfillWithJson, interceptDaemonPost, proxyDaemonSocket, signInAsAdmin } from './support/daemon';
import { interceptFromTheFirstLoad } from './support/inFlightFocus';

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
const FOUR_CARDS = ['esc-a', 'esc-b', 'esc-c', 'esc-d'].map((id, index) => escalationOf(id, `2026-01-01T1${index}:00:00.000Z`));

const cardOf = (page: Page, escalation: EscalationView) => page.locator(`[data-escalation-id="${escalation.id}"]`);
const answerFieldOf = (page: Page, escalation: EscalationView) => cardOf(page, escalation).getByRole('textbox');
const sendButtonOf = (page: Page, escalation: EscalationView) => cardOf(page, escalation).getByTestId('escalation-submit');
const displayedCardIds = (page: Page) => page.locator('[data-escalation-id]').evaluateAll((cards) => cards.map((card) => (card as HTMLElement).dataset['escalationId']));

async function openInboxWithCards(page: Page, escalations: EscalationView[]) {
  const socket = await proxyDaemonSocket(page);
  await page.goto('/inbox');
  for (const escalation of escalations) await socket.pushToPage({ type: 'escalation.raised', escalation });
  for (const escalation of escalations) await expect(cardOf(page, escalation)).toBeVisible();
  return socket;
}

/** Keeps the answer to the escalation waiting until `release`. */
async function holdAnswerTo(page: Page, escalation: EscalationView) {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await interceptDaemonPost(page, `/api/escalations/${escalation.id}/answer`, async (route) => {
    await released;
    await fulfillWithJson(route, 200, answeredCopyOf(escalation));
  });
  return { release };
}

/** Writes the answer in the card, which leaves the focus in it. */
async function fillAnswerOf(page: Page, escalation: EscalationView): Promise<void> {
  await answerFieldOf(page, escalation).fill(ANSWER_TEXT);
  await expect(sendButtonOf(page, escalation)).toBeEnabled();
}

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
  await interceptFromTheFirstLoad(page);
});

test('after the last card is answered and gone, the focus is on the Inbox heading', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST, NEWEST]);
  expect(await displayedCardIds(page)).toEqual([OLDEST.id, NEWEST.id]);
  const heldAnswer = await holdAnswerTo(page, NEWEST);
  await fillAnswerOf(page, NEWEST);

  try {
    await sendButtonOf(page, NEWEST).click();
    await expect(sendButtonOf(page, NEWEST)).toBeDisabled();
    await expect(sendButtonOf(page, NEWEST)).toBeFocused();

    await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(NEWEST) });

    await expect(cardOf(page, NEWEST)).toHaveCount(0);
    await expect(page.getByTestId('inbox-title')).toBeFocused();
  } finally {
    heldAnswer.release();
  }
});

test('a middle card resolved elsewhere while it holds the focus passes the focus to the card taking its place', async ({ page }) => {
  const [first, middle, successor, last] = FOUR_CARDS;
  const socket = await openInboxWithCards(page, FOUR_CARDS);
  expect(await displayedCardIds(page)).toEqual([first!.id, middle!.id, successor!.id, last!.id]);
  await answerFieldOf(page, middle!).focus();
  await expect(answerFieldOf(page, middle!)).toBeFocused();

  await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(middle!) });

  await expect(cardOf(page, middle!)).toHaveCount(0);
  await expect(cardOf(page, successor!)).toBeFocused();
  await page.keyboard.type('typed on');
  await expect(answerFieldOf(page, successor!)).toHaveValue('');
});

test('the only card resolved elsewhere while it holds the focus leaves the focus on the Inbox heading', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST]);
  await answerFieldOf(page, OLDEST).focus();
  await expect(answerFieldOf(page, OLDEST)).toBeFocused();

  await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(OLDEST) });

  await expect(cardOf(page, OLDEST)).toHaveCount(0);
  await expect(page.getByTestId('inbox-title')).toBeFocused();
});

test('a new question that turns off the focused send button passes the focus to its card', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST]);
  await fillAnswerOf(page, OLDEST);
  await sendButtonOf(page, OLDEST).focus();
  await expect(sendButtonOf(page, OLDEST)).toBeFocused();

  await socket.pushToPage({ type: 'escalation.raised', escalation: { ...OLDEST, questions: [...OLDEST.questions, questionOf('esc-a-q2')] } });

  await expect(sendButtonOf(page, OLDEST)).toBeDisabled();
  await expect(cardOf(page, OLDEST)).toBeFocused();
  await expect(cardOf(page, OLDEST)).toHaveCSS('outline-style', 'solid');
});

test('a card whose answer is still being sent keeps the focus in the other card when it disappears', async ({ page }) => {
  const socket = await openInboxWithCards(page, [OLDEST, NEWEST]);
  const heldAnswer = await holdAnswerTo(page, OLDEST);
  await fillAnswerOf(page, OLDEST);
  await sendButtonOf(page, OLDEST).click();
  await expect(sendButtonOf(page, OLDEST)).toBeDisabled();
  await fillAnswerOf(page, NEWEST);
  await sendButtonOf(page, NEWEST).focus();
  await expect(sendButtonOf(page, NEWEST)).toBeFocused();

  try {
    await socket.pushToPage({ type: 'escalation.resolved', escalation: answeredCopyOf(OLDEST) });

    await expect(cardOf(page, OLDEST)).toHaveCount(0);
    await expect(sendButtonOf(page, NEWEST)).toBeFocused();
  } finally {
    heldAnswer.release();
  }
});
