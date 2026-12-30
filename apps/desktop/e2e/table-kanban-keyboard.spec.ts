import { expect, test, type Page } from '@playwright/test';
import { fulfillWithJson, interceptDaemonGet, signInAsAdmin } from './support/daemon';
import { tabTo } from './support/keyboard';

/** 12rem, the height a card at rest never exceeds. */
const RESTING_CARD_MAX_HEIGHT_PX = 192;
const LONG_DETAILS = 'detail '.repeat(300).trim();

/** Each long-text field takes three lines of its card, so these alone make a card taller than its resting height. */
const FIELDS_OVERFLOWING_A_CARD = 8;

async function openKanbanWithALongCard(page: Page, { longTextFields = 0 }: { longTextFields?: number } = {}) {
  await signInAsAdmin(page);
  const project = { id: 'kanban-project', name: 'Kanban', directory: '/tmp', createdAt: '2026-10-06T08:00:00Z' };
  const store = { id: 'kanban-store', projectId: project.id, displayName: 'Kanban', createdAt: project.createdAt, updatedAt: project.createdAt };
  const columns = [
    { id: 'title', storeId: store.id, displayName: 'Title', columnType: 'text', sortOrder: 0, options: null },
    { id: 'notes', storeId: store.id, displayName: 'Notes', columnType: 'text', sortOrder: 1, options: null },
    { id: 'status', storeId: store.id, displayName: 'Status', columnType: 'select', sortOrder: 2,options: [{ id: 'todo', label: 'todo' }, { id: 'done', label: 'done' }] },
  ];
  const longTextIds = Array.from({ length: longTextFields }, (_, index) => `long-text-${index}`);
  columns.push(...longTextIds.map((id, index) => ({ id, storeId: store.id, displayName: id, columnType: 'text', format: 'longText', sortOrder: 3 + index, options: null })));
  const longTexts = Object.fromEntries(longTextIds.map((id) => [id, LONG_DETAILS]));
  const row = { id: 'long-row', storeId: store.id, createdAt: store.createdAt, updatedAt: store.updatedAt, data: { title: 'Long card', notes: LONG_DETAILS, status: 'todo', ...longTexts } };
  const view = { id: 'kanban-view', storeId: store.id, name: 'Board', viewType: 'kanban', config: { groupByColumnId: 'status' }, sortOrder: 0 };
  const paged = (items: unknown[]) => ({ items, total: items.length, limit: 1000, offset: 0 });
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, paged([project])));
  await interceptDaemonGet(page, '/api/data-stores', (route) => fulfillWithJson(route, 200, paged([store])));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}`, (route) => fulfillWithJson(route, 200, { ...store, columns }));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/rows`, (route) => fulfillWithJson(route, 200, paged([row])));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/views`, (route) => fulfillWithJson(route, 200, { items: [view] }));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/rows/${row.id}/changes`, (route) => fulfillWithJson(route, 200, paged([])));

  await page.goto(`/tables?projectId=${project.id}`);
  await page.getByTestId('tables-toggle-kanban').click();
  const card = page.getByTestId(`kanban-card-${row.id}`);
  await expect(card).toBeVisible();
  return { card, details: page.getByTestId(`kanban-details-${row.id}`) };
}

const heightOf = async (locator: ReturnType<Page['getByTestId']>) => (await locator.boundingBox())!.height;
const hiddenTextHeightOf = (locator: ReturnType<Page['getByTestId']>) => locator.evaluate((element) => element.scrollHeight - element.clientHeight);

test('the card a user tabs to grows past its resting height and shows all its details', async ({ page }) => {
  const { card, details } = await openKanbanWithALongCard(page);
  expect(await hiddenTextHeightOf(details)).toBeGreaterThan(0);

  await tabTo(page, card);

  await expect.poll(() => hiddenTextHeightOf(details)).toBe(0);
  expect(await hiddenTextHeightOf(card)).toBe(0);
  expect(await heightOf(card)).toBeGreaterThan(RESTING_CARD_MAX_HEIGHT_PX);
});

/** The button stays down: releasing it opens the row details, which takes the focus off the card. */
test('a card the user presses with the mouse keeps its details clamped', async ({ page }) => {
  const { card, details } = await openKanbanWithALongCard(page);
  const restingDetailsHeight = await heightOf(details);

  await card.hover();
  await page.mouse.down();

  await expect(card).toBeFocused();
  expect(await heightOf(details)).toBe(restingDetailsHeight);
});

test('a tall card the user presses with the mouse stays bounded', async ({ page }) => {
  const { card } = await openKanbanWithALongCard(page, { longTextFields: FIELDS_OVERFLOWING_A_CARD });
  expect(await heightOf(card)).toBe(RESTING_CARD_MAX_HEIGHT_PX);

  await card.hover();
  await page.mouse.down();

  await expect(card).toBeFocused();
  expect(await heightOf(card)).toBe(RESTING_CARD_MAX_HEIGHT_PX);
});
