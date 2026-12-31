import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, sessionStateLabel, proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

// The workers share one daemon: a page another worker closes can degrade it, and the strip that says so takes rows from
// the terminal and moves it under the mouse.
test.beforeEach(async ({ page }) => {
  await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
});

const numberedLines = (count: number) => Array.from({ length: count }, (_, index) => `line ${String(index + 1).padStart(3, '0')}\r\n`).join('');
// Long enough for the scrollbar slider to be at its shortest.
const LONG_SCROLLBACK_LINES = 2000;

const terminalArea = (page: Page) => page.getByRole('group', { name: 'Terminal' });
const terminalInput = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' });
const terminalScreen = (page: Page) => page.getByTestId('terminal');
const panelToggle = (page: Page) => page.getByTestId('right-panel-session-toggle');

/** Records every input frame the page sends to the agent. */
function recordAgentInput(page: Page): string[] {
  const inputs: string[] = [];
  page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
    const frame = JSON.parse(String(payload)) as { type: string; data?: string };
    if (frame.type === 'input') inputs.push(frame.data!);
  }));
  return inputs;
}

async function openLiveSession(page: Page, request: APIRequestContext, { theme, lines = 200 }: { theme?: 'light' | 'dark'; lines?: number } = {}) {
  const session = await fakeSessions.create(request, { name: uniqueName('Read only') });
  await signInAsAdmin(page, { rightPanel: 'open', ...(theme && { theme }) });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
  await request.post(`${api}/api/sessions/${session.id}/fake-output`, { headers: adminHeaders, data: { data: numberedLines(lines) } });
  await expect(terminalScreen(page)).toContainText(`line ${lines}`);
  return session;
}

async function openClosedSession(page: Page, request: APIRequestContext, options: { theme?: 'light' | 'dark'; lines?: number } = {}): Promise<void> {
  const session = await openLiveSession(page, request, options);
  const liveScreen = await terminalScreen(page).innerText();
  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
  // The closed card takes rows from the terminal; keys pressed before it has shrunk scroll by the old page.
  await expect.poll(() => terminalScreen(page).innerText()).not.toBe(liveScreen);
}

/** The top edge of the terminal area as it is painted: where a focus ring shows, and no text or cursor does. */
async function topEdgeOf(area: Locator): Promise<Buffer> {
  await area.page().mouse.move(0, 0);
  const box = (await area.boundingBox())!;
  return area.page().screenshot({ clip: { x: box.x, y: box.y, width: box.width / 2, height: 2 } });
}

async function tabIntoTheTerminal(page: Page): Promise<void> {
  await panelToggle(page).focus();
  await page.keyboard.press('Tab');
  await expect(terminalInput(page)).toBeFocused();
}

async function scrollUpWithTheWheel(page: Page): Promise<void> {
  await terminalScreen(page).hover();
  await page.mouse.wheel(0, -600);
  await expect(terminalScreen(page)).not.toContainText('line 200');
}

/** A point of the panel where it paints no text: in a side margin, or in the strip under the last row. */
async function marginPoint(page: Page, side: 'left' | 'right' | 'bottom'): Promise<{ x: number; y: number }> {
  const box = (await terminalArea(page).boundingBox())!;
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (side === 'bottom') {
    const rows = (await page.locator('[data-testid="terminal"] .xterm-screen').boundingBox())!;
    const point = { x: middle.x, y: box.y + box.height - 1 };
    expect(point.y).toBeGreaterThan(rows.y + rows.height);
    return point;
  }
  return { x: side === 'left' ? box.x + 8 : box.x + box.width - 8, y: middle.y };
}

async function clickTheMargin(page: Page, side: 'left' | 'bottom'): Promise<void> {
  const { x, y } = await marginPoint(page, side);
  await page.mouse.click(x, y);
}

for (const side of ['left', 'bottom'] as const) {
  test(`what a user types after a click in the ${side} margin of a live terminal reaches the agent`, async ({ page, request }) => {
    const agentInput = recordAgentInput(page);
    const session = await fakeSessions.create(request, { name: uniqueName('Margin') });
    await signInAsAdmin(page, { rightPanel: 'open' });
    await session.hooks.announceIdle();
    await page.goto(`/session/${session.id}`);
    await expect(sessionStateLabel(page)).toHaveText('idle');
    await expect(terminalInput(page)).toBeAttached();

    await clickTheMargin(page, side);
    await page.keyboard.type('hello');

    await expect.poll(() => agentInput.join('')).toContain('hello');
  });
}

test('PageUp scrolls a closed terminal clicked in its margin, and draws no focus ring', async ({ page, request }) => {
  await openClosedSession(page, request);
  const unfocused = await topEdgeOf(terminalArea(page));

  await clickTheMargin(page, 'left');
  await page.keyboard.press('PageUp');

  await expect(terminalScreen(page)).not.toContainText('line 200');
  expect((await topEdgeOf(terminalArea(page))).equals(unfocused)).toBe(true);
});

for (const side of ['left', 'right', 'bottom'] as const) {
  test(`the wheel over the ${side} margin of a closed terminal scrolls its scrollback`, async ({ page, request }) => {
    await openClosedSession(page, request);
    const { x, y } = await marginPoint(page, side);

    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -600);

    await expect(terminalScreen(page)).not.toContainText('line 200');
  });
}

test('a selection dragged from the left margin starts at the beginning of the row', async ({ page, request }) => {
  await openClosedSession(page, request);
  const { x, y } = await marginPoint(page, 'left');
  const box = (await terminalArea(page).boundingBox())!;

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.up();
  const copied = await terminalInput(page).evaluate((textarea) => {
    const clipboardData = new DataTransfer();
    textarea.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
    return clipboardData.getData('text/plain');
  });

  expect(copied).toMatch(/^line \d{3}/);
});

test('a click in the middle of the right panel toggle, coming from a scrolled terminal, toggles the panel', async ({ page, request }) => {
  await openClosedSession(page, request);
  await scrollUpWithTheWheel(page);
  const box = (await panelToggle(page).boundingBox())!;

  // The mouse itself, not a locator click: that one waits until nothing covers the button.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.down();
  await page.mouse.up();

  await expect(panelToggle(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(terminalScreen(page)).not.toContainText('line 200');
});

const scrollbarSlider = (page: Page) => page.locator('[data-testid="terminal"] .scrollbar.vertical > .slider');

/** Drags the slider of the terminal scrollbar, held by its middle, `distance` pixels down (up when negative). */
async function dragTheSlider(page: Page, distance: number): Promise<void> {
  await terminalScreen(page).hover();
  const box = (await scrollbarSlider(page).boundingBox())!;
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.down();
  await page.mouse.move(middle.x, middle.y + distance, { steps: 5 });
  await page.mouse.up();
}

for (const state of ['live', 'closed'] as const) {
  test(`at the top of a long scrollback, the slider of a ${state} terminal is clear of the right panel toggle and drags`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const open = state === 'live' ? openLiveSession : openClosedSession;
    await open(page, request, { lines: LONG_SCROLLBACK_LINES });
    await dragTheSlider(page, -page.viewportSize()!.height);
    await expect(terminalScreen(page)).toContainText('line 001');

    const toggle = (await panelToggle(page).boundingBox())!;
    const slider = (await scrollbarSlider(page).boundingBox())!;
    const isApart = toggle.x + toggle.width <= slider.x || slider.x + slider.width <= toggle.x || toggle.y + toggle.height <= slider.y || slider.y + slider.height <= toggle.y;
    await dragTheSlider(page, 200);

    await expect(terminalScreen(page)).not.toContainText('line 001');
    await expect(panelToggle(page)).toHaveAttribute('aria-pressed', 'true');
    expect(isApart).toBe(true);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`${theme}: a keyboard user sees the focus on a closed terminal, at the bottom and scrolled up`, async ({ page, request }) => {
    await openClosedSession(page, request, { theme });
    const unfocused = await topEdgeOf(terminalArea(page));

    await tabIntoTheTerminal(page);
    expect((await topEdgeOf(terminalArea(page))).equals(unfocused)).toBe(false);

    await page.keyboard.press('Shift+PageUp');
    await expect(terminalScreen(page)).not.toContainText('line 200');
    expect((await topEdgeOf(terminalArea(page))).equals(unfocused)).toBe(false);
  });

  test(`${theme}: a click in a closed terminal draws no focus ring`, async ({ page, request }) => {
    await openClosedSession(page, request, { theme });
    await scrollUpWithTheWheel(page);
    const unfocused = await topEdgeOf(terminalArea(page));

    await terminalScreen(page).click();

    await expect(terminalInput(page)).toBeFocused();
    expect((await topEdgeOf(terminalArea(page))).equals(unfocused)).toBe(true);
  });

  test(`${theme}: copying a mouse selection in a closed terminal draws no focus ring`, async ({ page, request }) => {
    await openClosedSession(page, request, { theme });
    await scrollUpWithTheWheel(page);
    const unfocused = await topEdgeOf(terminalArea(page));

    await terminalScreen(page).dblclick();
    await page.keyboard.press('Meta+c');
    expect((await topEdgeOf(terminalArea(page))).equals(unfocused)).toBe(true);
  });

  test(`${theme}: a keyboard user who comes back to a clicked closed terminal sees the focus`, async ({ page, request }) => {
    await openClosedSession(page, request, { theme });
    const unfocused = await topEdgeOf(terminalArea(page));
    await terminalScreen(page).click();

    await page.keyboard.press('Tab');
    await expect(terminalInput(page)).not.toBeFocused();
    await page.keyboard.press('Shift+Tab');

    await expect(terminalInput(page)).toBeFocused();
    expect((await topEdgeOf(terminalArea(page))).equals(unfocused)).toBe(false);
  });
}

test('the terminal area shows the focus it receives after a resume by keyboard', async ({ page, request }) => {
  await openClosedSession(page, request);
  await page.getByTestId('resume-session').press('Enter');
  await expect(page.getByTestId('session-closed-footer')).toHaveCount(0);
  await expect(terminalArea(page)).toBeFocused();
  const focused = await topEdgeOf(terminalArea(page));

  await terminalArea(page).blur();

  expect((await topEdgeOf(terminalArea(page))).equals(focused)).toBe(false);
});

test('keys and paste in a closed terminal send nothing and only scroll the scrollback', async ({ page, request }) => {
  const agentInput = recordAgentInput(page);
  await openClosedSession(page, request);
  await tabIntoTheTerminal(page);
  agentInput.length = 0;

  await page.keyboard.press('PageUp');
  await expect(terminalScreen(page)).not.toContainText('line 200');
  const scrolledUp = await terminalScreen(page).innerText();
  for (const key of ['Escape', 'Enter', 'a', 'Space', 'Control+c']) await page.keyboard.press(key);
  await terminalInput(page).evaluate((textarea) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'pasted');
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  expect(await terminalScreen(page).innerText()).toBe(scrolledUp);

  await page.keyboard.press('ArrowUp');
  await expect.poll(() => terminalScreen(page).innerText()).not.toBe(scrolledUp);
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => terminalScreen(page).innerText()).toBe(scrolledUp);
  await page.keyboard.press('PageDown');
  await expect(terminalScreen(page)).toContainText('line 200');
  expect(agentInput).toEqual([]);
});

test('the group named Terminal holds the terminal alone', async ({ page, request }) => {
  await openClosedSession(page, request);

  await expect(terminalArea(page).getByRole('textbox', { name: 'Terminal input' })).toHaveCount(1);
  await expect(terminalArea(page).getByRole('button')).toHaveCount(0);
});
