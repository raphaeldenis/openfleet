import { expect, test, type Locator } from '@playwright/test';

/** No text of the pane runs past its edge or under the open right panel, and the pane does not scroll sideways. */
export async function expectPaneWhole(pane: Locator, { screenshotName }: { screenshotName: string }): Promise<void> {
  const clippedTexts = await pane.evaluate((element) => {
    const panelLeft = element.ownerDocument.querySelector('[data-testid="right-panel"]')!.getBoundingClientRect().left;
    const visibleRight = Math.min(element.getBoundingClientRect().right, panelLeft);
    return Array.from(element.querySelectorAll('h2, h3, h4, p, span, dt, dd, button, code, li'))
      .filter((child) => child.getBoundingClientRect().right > visibleRight + 0.5)
      .map((child) => child.textContent!.trim().slice(0, 40));
  });
  await pane.page().screenshot({ path: test.info().outputPath(screenshotName) });
  expect(clippedTexts).toEqual([]);
  expect(await pane.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
}
