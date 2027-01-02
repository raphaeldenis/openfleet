import { expect, test, type Page } from '@playwright/test';
import type { EscalationView } from '../../../packages/shared/src/escalation';
import { fulfillWithJson, interceptDaemonGet, interceptDaemonPost, proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { holdRequests, interceptFromTheFirstLoad } from './support/inFlightFocus';

/**
 * The focus stays on screen when the control holding it leaves the page. Played in a real Chromium: jsdom lets
 * focus() land inside an inert subtree and does not move the focus off a removed or disabled element the same way.
 */

const fakeSessions = useFakeSessions();

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page, { rightPanel: 'open' });
  await interceptFromTheFirstLoad(page);
});

test('Interrupt leaves when the turn ends and the shown tab takes the focus', async ({ page, request }) => {
  const name = uniqueName('Interrupted');
  const session = await fakeSessions.create(request, { name });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await session.hooks.startTurn();
  const interrupt = page.getByTestId('terminal-tab-bar').getByTestId('session-interrupt');
  await interrupt.focus();

  await session.hooks.endTurn();

  await expect(interrupt).toHaveCount(0);
  await expect(page.getByTestId('terminal-tab-bar').getByRole('button', { name, exact: true })).toBeFocused();
});

test('confirming Close session keeps the focus on the session details, during and after the close', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: uniqueName('Closing') });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  const panel = page.getByTestId('right-panel');
  const close = panel.getByTestId('session-close');
  const heldClose = await holdRequests(page, { method: 'POST', path: /^\/api\/sessions\/[^/]+\/close$/ });

  await close.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Close session' }).click();

  await expect(close).toBeFocused();
  await expect(close).toHaveAttribute('aria-disabled', 'true');
  heldClose.release();
  await expect(close).toHaveCount(0);
  await expect(panel.getByTestId('session-write-handoff')).toBeFocused();
});

test('after Approve the focus is on the next gate or the heading, where a second Enter decides nothing', async ({ page, request }) => {
  const name = uniqueName('Gate leaving');
  const session = await fakeSessions.create(request, { name });
  await session.hooks.announceIdle();
  await page.goto('/inbox');
  void session.hooks.requestPermission({ command: `echo ${name}` }).catch(() => undefined);
  const card = page.getByTestId('inbox-gate-card').filter({ hasText: name });
  const decisions: string[] = [];
  page.on('request', (sent) => { if (sent.method() === 'POST' && sent.url().endsWith('/decide')) decisions.push(sent.url()); });

  await card.getByRole('button', { name: 'Approve' }).focus();
  await page.keyboard.press('Enter');

  await expect(card).toHaveCount(0);
  await expect(page.locator('[data-testid="inbox-gate-card"]:focus, [data-testid="inbox-title"]:focus')).toHaveCount(1);
  await page.keyboard.press('Enter');
  expect(decisions).toHaveLength(1);
});

const REFUSED_ESCALATION: EscalationView = {
  id: 'esc-retry-leaves',
  managerId: 'manager-of-the-escalations',
  ticket: 'TICKET-retry-leaves',
  status: 'pending',
  body: 'Body',
  createdAt: '2026-01-01T10:00:00.000Z',
  questions: [{ questionId: 'q1', text: 'Question?', declaredClass: 'contract', effectiveClasses: ['contract'], status: 'pending_human' }],
  handoverRefusal: { reason: 'arbiter_unavailable', refusal: 'not listed', at: '2026-01-01T10:00:00.000Z' },
};

test('a successful Retry hand-over leaves the focus in the answer field of its card', async ({ page }) => {
  const socket = await proxyDaemonSocket(page);
  await interceptDaemonPost(page, `/api/escalations/${REFUSED_ESCALATION.id}/retry-handover`, (route) => fulfillWithJson(route, 200, {}));
  await page.goto('/inbox');
  await socket.pushToPage({ type: 'escalation.raised', escalation: REFUSED_ESCALATION });
  const card = page.locator(`[data-escalation-id="${REFUSED_ESCALATION.id}"]`);
  const retry = card.getByRole('button', { name: /^Retry hand-over/ });
  await retry.click();

  await socket.pushToPage({ type: 'escalation.raised', escalation: { ...REFUSED_ESCALATION, handoverRefusal: undefined } });

  await expect(retry).toHaveCount(0);
  await expect(card.getByRole('textbox')).toBeFocused();
});

const lawProposalOf = (id: string, createdAt: string) => ({
  id,
  managerId: 'manager-of-the-proposals',
  kind: 'law',
  status: 'pending',
  incident: `Incident of ${id}`,
  payload: { text: `Law ${id}` },
  createdAt,
});
const FIRST_PROPOSAL = lawProposalOf('proposal-first', '2026-01-01T10:00:00.000Z');
const SECOND_PROPOSAL = lawProposalOf('proposal-second', '2026-01-01T11:00:00.000Z');

for (const { holder, status } of [{ holder: 'governance-approve', status: 'withdrawn' }, { holder: 'governance-approve', status: 'approved' }, { holder: 'denial reason', status: 'withdrawn' }]) {
  test(`a proposal ${status} elsewhere while its ${holder} has the focus passes the focus to the next card`, async ({ page }) => {
    const socket = await proxyDaemonSocket(page);
    await page.goto('/inbox');
    for (const proposal of [FIRST_PROPOSAL, SECOND_PROPOSAL]) await socket.pushToPage({ type: 'governance.proposed', proposal });
    const card = page.locator(`[data-proposal-id="${FIRST_PROPOSAL.id}"]`);
    if (holder === 'denial reason') {
      await card.getByTestId('governance-deny').click();
      await expect(card.getByRole('textbox')).toBeFocused();
    } else {
      await card.getByTestId(holder).focus();
      await expect(card.getByTestId(holder)).toBeFocused();
    }

    await socket.pushToPage({ type: 'governance.resolved', proposal: { ...FIRST_PROPOSAL, status, decidedAt: new Date().toISOString() } });

    await expect(card).toHaveCount(0);
    await expect(page.locator(`[data-proposal-id="${SECOND_PROPOSAL.id}"]`)).toBeFocused();
  });
}

async function openCellEditor(page: Page) {
  const project = { id: 'focus-project', name: 'Focus', directory: '/tmp', createdAt: '2026-10-06T08:00:00Z' };
  const store = { id: 'focus-store', projectId: project.id, displayName: 'Focus', createdAt: project.createdAt, updatedAt: project.createdAt };
  const columns = [{ id: 'details', storeId: store.id, displayName: 'Details', columnType: 'text', format: 'longText', sortOrder: 0, options: null }];
  const row = { id: 'focus-row', storeId: store.id, createdAt: store.createdAt, updatedAt: store.updatedAt, data: { details: 'Original' } };
  const paged = (items: unknown[]) => ({ items, total: items.length, limit: 1000, offset: 0 });
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, paged([project])));
  await interceptDaemonGet(page, '/api/data-stores', (route) => fulfillWithJson(route, 200, paged([store])));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}`, (route) => fulfillWithJson(route, 200, { ...store, columns }));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/rows`, (route) => fulfillWithJson(route, 200, paged([row])));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/views`, (route) => fulfillWithJson(route, 200, { items: [] }));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/rows/${row.id}/changes`, (route) => fulfillWithJson(route, 200, paged([])));
  await page.goto(`/tables?projectId=${project.id}`);
  await page.getByTestId(`grid-row-${row.id}`).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('region', { name: 'Row details' }).getByRole('button', { name: 'Edit Details' }).click();
  return page.getByRole('dialog', { name: /Edit Details/ });
}

test('the cell editor keeps the focus on Save while the cell saves', async ({ page }) => {
  const dialog = await openCellEditor(page);
  await dialog.getByLabel('Details', { exact: true }).fill('Changed');
  const heldSave = await holdRequests(page, { method: 'PATCH', path: /^\/api\/data-stores\/focus-store\/rows$/ });
  const save = dialog.locator('button[type="submit"]');

  await save.click();

  await expect(save).toHaveAttribute('aria-disabled', 'true');
  await expect(save).toBeFocused();
  heldSave.release();
});
