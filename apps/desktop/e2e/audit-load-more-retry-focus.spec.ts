import { expect, test, type Page } from '@playwright/test';
import { fulfillWithJson, interceptDaemonGet, signInAsAdmin } from './support/daemon';

const activityRow = (id: number) => ({ id, at: '2026-01-01T10:00:00.000Z', actorKind: 'human', actorLabel: 'Operator', source: 'rest', action: `action-${id}`, outcome: 'ok' });
const pageOfActivity = (id: number) => ({ items: [activityRow(id)], nextCursor: `after-${id}` });
const lastPageOfActivity = (id: number) => ({ items: [activityRow(id)] });

type ReadAnswer = 'page' | 'last page' | 'failure';

/** Serves a first page with more to read, then answers each later read as the test chooses. */
async function openAuditWithMoreToRead(page: Page) {
  let answerNextRead: (answer: ReadAnswer) => void = () => {};
  let isFirstRead = true;
  await interceptDaemonGet(page, '/api/activity', async (route) => {
    if (isFirstRead) {
      isFirstRead = false;
      return fulfillWithJson(route, 200, pageOfActivity(1));
    }
    const answer = await new Promise<ReadAnswer>((resolve) => { answerNextRead = resolve; });
    if (answer === 'failure') return fulfillWithJson(route, 500, { error: { code: 'internal', message: 'boom' } });
    return fulfillWithJson(route, 200, answer === 'page' ? pageOfActivity(2) : lastPageOfActivity(2));
  });
  await signInAsAdmin(page);
  await page.goto('/audit');
  return { answer: (kind: ReadAnswer) => answerNextRead(kind) };
}

for (const pressed of ['Load more', 'Retry']) {
  test(`when the last page arrives through ${pressed}, the keyboard focus moves to the first row it brought`, async ({ page }) => {
    const reads = await openAuditWithMoreToRead(page);
    const loadMore = page.getByRole('button', { name: 'Load more' });
    await loadMore.focus();
    await page.keyboard.press('Enter');
    await expect(loadMore).toHaveAttribute('aria-disabled', 'true');
    if (pressed === 'Retry') {
      reads.answer('failure');
      await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(loadMore).toHaveAttribute('aria-disabled', 'true');
    }

    reads.answer('last page');

    await expect(page.getByRole('button', { name: 'Details of action-2' })).toBeFocused();
    await expect(loadMore).toHaveCount(0);
  });
}

test('the last page leaves the keyboard focus where the user has moved it', async ({ page }) => {
  const reads = await openAuditWithMoreToRead(page);
  const loadMore = page.getByRole('button', { name: 'Load more' });
  const exportCsv = page.getByRole('button', { name: 'Export CSV' });
  await loadMore.focus();
  await page.keyboard.press('Enter');
  await expect(loadMore).toHaveAttribute('aria-disabled', 'true');
  await exportCsv.focus();

  reads.answer('last page');

  await expect(page.getByTestId('audit-row-2')).toBeVisible();
  await expect(exportCsv).toBeFocused();
});

test('the keyboard focus follows Load more to Retry when the read fails, and back when it is read again', async ({ page }) => {
  const reads = await openAuditWithMoreToRead(page);
  const loadMore = page.getByRole('button', { name: 'Load more' });
  const retry = page.getByRole('button', { name: 'Retry' });

  await loadMore.focus();
  await page.keyboard.press('Enter');
  await expect(loadMore).toHaveAttribute('aria-disabled', 'true');
  reads.answer('failure');
  await expect(retry).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(loadMore).toBeFocused();
  reads.answer('failure');
  await expect(retry).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(loadMore).toBeFocused();
  reads.answer('page');
  await expect(page.getByTestId('audit-row-2')).toBeVisible();
  await expect(loadMore).toBeFocused();
});

test('a failed read leaves the keyboard focus where the user has moved it', async ({ page }) => {
  const reads = await openAuditWithMoreToRead(page);
  const loadMore = page.getByRole('button', { name: 'Load more' });
  const exportCsv = page.getByRole('button', { name: 'Export CSV' });

  await loadMore.focus();
  await page.keyboard.press('Enter');
  await expect(loadMore).toHaveAttribute('aria-disabled', 'true');
  await exportCsv.focus();
  reads.answer('failure');

  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(exportCsv).toBeFocused();
});
