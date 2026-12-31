import { expect, type Locator, type Page } from '@playwright/test';
import { api } from './daemon';

export interface HeldRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: RegExp;
}

/** Holds every `method` request whose path matches until `release`, then lets the daemon answer it. */
export async function holdRequests(page: Page, { method, path }: HeldRequest) {
  let held = 0;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.origin === api && path.test(url.pathname), async (route) => {
    if (route.request().method() !== method) return route.fallback();
    held += 1;
    await released;
    await route.fallback().catch(() => undefined);
  });
  return { count: () => held, release };
}

/** Waits for the page to render what a key press has just changed. */
export const settleRendering = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));

/** Activates the control from the keyboard twice while its request is held: it keeps the focus and sends one request. Returns the released hold, which goes on counting. */
export async function expectFocusKeptWhileInFlight(page: Page, control: Locator, request: HeldRequest, key: 'Enter' | 'Space' = 'Enter') {
  await control.focus();
  await expect(control).toBeFocused();
  const held = await holdRequests(page, request);
  try {
    await page.keyboard.press(key);
    await expect.poll(held.count).toBe(1);
    await expect(control).toBeDisabled();
    await expect(control).toBeFocused();
    await page.keyboard.press(key);
    await settleRendering(page);
    expect(held.count()).toBe(1);
  } finally {
    held.release();
  }
  return held;
}
