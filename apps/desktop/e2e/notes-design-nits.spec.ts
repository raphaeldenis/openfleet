import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { api, adminHeaders, signInAsAdmin, uniqueName, useFakeSessions, waitForManagerProfile } from './support/daemon';

const fakeSessions = useFakeSessions();

/** The mockup's dark quote bar (#474642 on #1a1a19) reads at 1.85:1 against the page. */
const MOCKUP_DARK_QUOTE_BAR_CONTRAST = 1.8;

async function createProject(request: APIRequestContext): Promise<string> {
  const created = await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: `Notes nits ${randomUUID().slice(0, 8)}` } });
  return (await created.json()).id;
}

async function createNote(request: APIRequestContext, projectId: string, data: { title: string; bodyMd: string }): Promise<{ id: string }> {
  const created = await request.post(`${api}/api/notes`, { headers: adminHeaders, data: { projectId, ...data } });
  return created.json();
}

/** What is painted on the quote's left edge, and its contrast against what is painted just outside it, read from a screenshot. */
async function paintedQuoteBar(page: Page, quote: Locator): Promise<{ colour: number[]; contrast: number }> {
  const box = (await quote.boundingBox())!;
  const pixelsOutside = 4;
  const png = await page.screenshot({ clip: { x: box.x - pixelsOutside, y: box.y + box.height / 2, width: pixelsOutside * 2, height: 1 }, scale: 'css' });
  return page.evaluate(async ({ source, outsideX, barX }) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const colourAt = (x: number) => [...context.getImageData(x, 0, 1, 1).data].slice(0, 3);
    const luminanceAt = (x: number) => {
      const [r, g, b] = colourAt(x).map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const [lighter, darker] = [luminanceAt(barX), luminanceAt(outsideX)].sort((a, b) => b - a);
    return { colour: colourAt(barX), contrast: (lighter! + 0.05) / (darker! + 0.05) };
  },{ source: `data:image/png;base64,${png.toString('base64')}`, outsideX: 1, barX: pixelsOutside + 1 });
}

test('dark theme: the bar of a quoted passage stands out from the page as much as in the mockup', async ({ page, request }) => {
  await signInAsAdmin(page, { theme: 'dark' });
  const projectId = await createProject(request);
  const note = await createNote(request, projectId, { title: 'Quoted note', bodyMd: 'Before\n\n> Quotes render as a bar.\n\nAfter' });

  await page.goto(`/notes?projectId=${projectId}&noteId=${note.id}`);

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const { contrast } = await paintedQuoteBar(page, page.getByTestId('note-editor-quote'));
  expect(contrast).toBeGreaterThanOrEqual(MOCKUP_DARK_QUOTE_BAR_CONTRAST);
});

test('dark theme: a quoted passage of a manager mission has the same bar as in the note editor', async ({ page, request }) => {
  await signInAsAdmin(page, { theme: 'dark' });
  const bodyMd = 'Before\n\n> Quotes render as a bar.\n\nAfter';
  const projectId = await createProject(request);
  const note = await createNote(request, projectId, { title: 'Quoted note', bodyMd });
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 2, mission: bodyMd } });

  await page.goto(`/notes?projectId=${projectId}&noteId=${note.id}`);
  const inEditor = await paintedQuoteBar(page, page.getByTestId('note-editor-quote'));
  await page.goto(`/manager/${manager.id}`);
  await waitForManagerProfile(page);
  const inMission = await paintedQuoteBar(page, page.getByRole('region', { name: 'Mission' }).getByRole('blockquote'));

  expect(inMission.colour).toEqual(inEditor.colour);
});
