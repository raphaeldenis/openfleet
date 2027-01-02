import { expect, test, type Locator, type Page } from '@playwright/test';
import { signInAsAdmin } from './support/daemon';

const SECTIONS = ['General', 'Models', 'Command policy', 'Daemon', 'Diagnostics', 'About'];

interface UnavailableRow { testId: string; value: string; reason: string }

const DISABLED_ROWS: Record<string, UnavailableRow[]> = {
  General: [
    { testId: 'general-handoff-on-close', value: 'Set in config.json', reason: 'Set handoff.writeOnClose in config.json' },
    { testId: 'general-reply-language', value: '—', reason: 'Not available yet — no language setting in the daemon' },
  ],
  Diagnostics: [
    { testId: 'diagnostics-last-crash', value: '—', reason: 'Not available yet — crash logs are not collected' },
  ],
};

async function openSettings(page: Page): Promise<void> {
  await signInAsAdmin(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings' }).click();
}

const sectionList = (page: Page): Locator => page.getByRole('tablist', { name: 'Settings sections' });
const sectionTab = (page: Page, name: string): Locator => sectionList(page).getByRole('tab', { name, exact: true });

test('Settings has six sections and the gear shows it is pressed while Settings is open', async ({ page }) => {
  await signInAsAdmin(page);
  await page.goto('/');
  const gear = page.getByRole('button', { name: 'Settings' });
  await expect(gear).toHaveAttribute('aria-pressed', 'false');

  await gear.click();

  await expect(gear).toHaveAttribute('aria-pressed', 'true');
  await expect(sectionList(page).getByRole('tab')).toHaveText(SECTIONS);
  await expect(sectionTab(page, 'General')).toHaveAttribute('aria-selected', 'true');
  for (const section of SECTIONS) {
    await sectionTab(page, section).click();
    await expect(sectionTab(page, section)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel').getByRole('heading', { level: 1, name: section })).toBeVisible();
  }
});

for (const [section, rows] of Object.entries(DISABLED_ROWS)) {
  test(`${section} draws the settings without a backing setting as disabled rows that say why`, async ({ page }) => {
    await openSettings(page);
    await sectionTab(page, section).click();

    for (const row of rows) {
      const value = page.getByTestId(row.testId);
      await expect(value).toBeDisabled();
      await expect(value).toHaveAttribute('aria-disabled', 'true');
      await expect(value).toHaveText(row.value);
      await expect(value).toHaveAttribute('title', row.reason);
      await expect(value).toHaveAccessibleDescription(row.reason);
      await expect(page.getByRole('tabpanel').getByText(row.reason, { exact: true })).toBeVisible();
    }
  });
}

test('the Docs folder root row of General shows the root read from the daemon in an editable field with a Save button', async ({ page }) => {
  await openSettings(page);

  const docsRoot = page.getByTestId('general-docs-root');

  await expect(docsRoot).toBeEnabled();
  await expect(docsRoot).toHaveValue(/\/Documents\/OpenFleet$/);
  await expect(docsRoot).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('general-docs-root-save')).toHaveAttribute('aria-disabled', 'true');

  await docsRoot.fill('/tmp/openfleet-docs-root');

  await expect(page.getByTestId('general-docs-root-save')).not.toHaveAttribute('aria-disabled', 'true');
});

for (const viewport of [{ width: 1200, height: 800 }, { width: 1440, height: 900 }]) {
  test(`the Docs folder root field takes the room left by the Save button at ${viewport.width}×${viewport.height}`, async ({ page }) => {
    const MINIMUM_FIELD_WIDTH = 400;
    await page.setViewportSize(viewport);
    await openSettings(page);

    const docsRoot = page.getByTestId('general-docs-root');
    await expect(docsRoot).toBeEnabled();
    const fieldWidth = (await docsRoot.boundingBox())!.width;
    const saveButtonRight = (await page.getByTestId('general-docs-root-save').boundingBox())!;
    const rowRight = (await page.getByTestId('general-docs-root').locator('xpath=ancestor::of-settings-row').boundingBox())!;

    expect(fieldWidth).toBeGreaterThanOrEqual(MINIMUM_FIELD_WIDTH);
    expect(saveButtonRight.x + saveButtonRight.width).toBeLessThanOrEqual(rowRight.x + rowRight.width);
  });
}

test('the Daemon section shows the log and the hand-edited config file as read-only text', async ({ page }) => {
  await openSettings(page);

  await sectionTab(page, 'Daemon').click();

  await expect(page.getByTestId('daemon-log-path')).toHaveText('~/.openfleet/logs/desktop.log');
  await expect(page.getByTestId('daemon-config-path')).toHaveText('~/.openfleet/config.json');
  await expect(page.getByText('Edited by hand for now · restart the daemon after changes')).toBeVisible();
  await expect(page.getByTestId('admin-token-status')).toHaveText('found');
});

test('the Diagnostics export is unavailable outside the desktop app and says so', async ({ page }) => {
  await openSettings(page);

  await sectionTab(page, 'Diagnostics').click();

  const exportButton = page.getByTestId('diagnostics-export');
  await expect(exportButton).toBeDisabled();
  await expect(exportButton).toHaveAttribute('title', 'Available in the OpenFleet desktop app');
  await expect(page.getByTestId('diagnostics-copy-references')).toBeEnabled();
});

const diagnosticsPanel = (page: Page): Locator => page.getByTestId('settings-diagnostics');
const logTextField = (page: Page): Locator => page.getByRole('textbox', { name: 'Text to find' });
const computeTagButton = (page: Page): Locator => page.getByRole('button', { name: 'Compute tag' });

async function expectInsideDiagnosticsPanel(page: Page, parts: Locator[]): Promise<void> {
  const panel = (await diagnosticsPanel(page).boundingBox())!;
  for (const part of parts) {
    await expect(part).toBeVisible();
    const box = (await part.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(panel.x);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width + 0.5);
  }
}

/** A block whose content is wider than itself spills it, even when the block stays inside the panel. */
async function expectContentNotSpilling(blocks: Locator[]): Promise<void> {
  for (const block of blocks) {
    expect(await block.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  }
}

const logTextHelp = (page: Page): Locator => page.getByText('Type the text as the daemon wrote it');

const setRootFontSize =(page: Page, fontSize: string) => page.evaluate((size) => { document.documentElement.style.fontSize = size; }, fontSize);

// Set after the application started: under this marker at boot the stored admin token reads as empty.
const fakeDesktopShell = (page: Page) => page.evaluate(() => {
  const invoke = (_command: string, { records }: { records: string[] }) => records[0] === 'unreadable'
    ? Promise.reject(new Error('refused'))
    : Promise.resolve([{ ts: '', level: 'info', event: 'daemon_text', fields: { text: '[text:9:0a1b2c3d]' } }]);
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
});

test('the log tag tool is unavailable outside the desktop app and stays inside its panel', async ({ page }) => {
  await openSettings(page);

  await sectionTab(page, 'Diagnostics').click();

  await expect(logTextField(page)).toBeDisabled();
  await expect(computeTagButton(page)).toBeDisabled();
  await expectInsideDiagnosticsPanel(page, [logTextField(page), computeTagButton(page), logTextHelp(page)]);
  await expectContentNotSpilling([logTextHelp(page)]);
});

for (const rootFontSize of ['16px', '20px']) {
  test(`the log tag tool keeps its result and its error inside the panel at a ${rootFontSize} root`, async ({ page }) => {
    await openSettings(page);
    await fakeDesktopShell(page);
    await sectionTab(page, 'Diagnostics').click();
    await setRootFontSize(page, rootFontSize);

    await logTextField(page).fill('disk full');
    await computeTagButton(page).click();

    await expect(page.getByTestId('log-tag')).toHaveText('0a1b2c3d');
    const result = page.getByTestId('log-tag-result');
    const resultContent = await result.locator('span, code').all();
    await expectInsideDiagnosticsPanel(page, [logTextField(page), computeTagButton(page), logTextHelp(page), result, ...resultContent]);
    await expectContentNotSpilling([logTextHelp(page), result]);

    await logTextField(page).fill('unreadable');
    await computeTagButton(page).click();

    const error = page.getByTestId('log-tag-error');
    await expectInsideDiagnosticsPanel(page, [logTextField(page), computeTagButton(page), error, error.locator('of-error-line')]);
    await expectContentNotSpilling([error]);
  });
}

test('the disabled log tag field looks unlike an enabled one', async ({ page }) => {
  await openSettings(page);
  await sectionTab(page, 'Diagnostics').click();
  const lookOf = () => logTextField(page).evaluate((field) => `${getComputedStyle(field).opacity} ${getComputedStyle(field).borderStyle}`);
  const disabledLook = await lookOf();
  await logTextField(page).evaluate((field: HTMLInputElement) => { field.disabled = false; });
  expect(await lookOf()).not.toBe(disabledLook);
});

test('the log tag and what to search for are set in the mono font', async ({ page }) => {
  await openSettings(page);
  await fakeDesktopShell(page);
  await sectionTab(page, 'Diagnostics').click();
  await logTextField(page).fill('disk full');
  await computeTagButton(page).click();

  const monoFont = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--mono').split(',')[0]!.trim());
  const codes = page.getByTestId('log-tag-result').locator('code');
  await expect(codes).toHaveCount(2);
  for (const code of await codes.all()) expect(await code.evaluate((element) => getComputedStyle(element).fontFamily)).toContain(monoFont);
});

test('a text pasted with a line break loses the break, not gains a space',async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openSettings(page);
  await fakeDesktopShell(page);
  await sectionTab(page, 'Diagnostics').click();
  await page.evaluate(() => navigator.clipboard.writeText('a\r\nb'));

  await logTextField(page).focus();
  await page.keyboard.press('ControlOrMeta+V');

  await expect(logTextField(page)).toHaveValue('ab');
});

test('the computed log tag can be selected',async ({ page }) => {
  await openSettings(page);
  await fakeDesktopShell(page);
  await sectionTab(page, 'Diagnostics').click();
  await logTextField(page).fill('disk full');
  await computeTagButton(page).click();

  await page.getByTestId('log-tag').dblclick();

  expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe('0a1b2c3d');
});

test('the About section resolves both versions and keeps Reveal logs off outside the desktop app', async ({ page }) => {
  await openSettings(page);

  await sectionTab(page, 'About').click();

  await expect(page.getByTestId('about-app-version')).not.toHaveText('…');
  await expect(page.getByTestId('about-daemon-version')).not.toHaveText('…');
  await expect(page.getByTestId('about-reveal-logs')).toBeDisabled();
});

test('the Theme row of General switches the theme and the sidebar footer toggle follows', async ({ page }) => {
  await signInAsAdmin(page, { theme: 'light' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings' }).click();
  const themeRow = page.getByTestId('general-theme');
  await expect(themeRow).toHaveText('Light');

  await themeRow.click();

  await expect(themeRow).toHaveText('Dark');
  await expect(page.getByTestId('theme-toggle')).toHaveAttribute('aria-pressed', 'true');
});
