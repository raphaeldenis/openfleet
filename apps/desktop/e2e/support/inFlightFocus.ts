import { expect, type Locator, type Page } from '@playwright/test';
import { api, refuseLateFirstRoute } from './daemon';

export interface HeldRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: RegExp;
}

const pagesInterceptedFromTheFirstLoad = new WeakSet<Page>();

/**
 * Intercepts the daemon requests of the page before it loads, which `holdRequests` requires: a request that follows
 * the first route of a loaded page can leave without reaching it. Playwright then answers the CORS preflight itself.
 */
export async function interceptFromTheFirstLoad(page: Page): Promise<void> {
  const isPageAlreadyLoaded = page.url() !== 'about:blank';
  if (isPageAlreadyLoaded) throw new Error('interceptFromTheFirstLoad: call it before the page loads, for example in beforeEach');
  refuseLateFirstRoute(page);
  await page.route((url) => url.origin === api, (route) => route.fallback());
  pagesInterceptedFromTheFirstLoad.add(page);
}

/** Holds every `method` request whose path matches until `release`, then lets the daemon answer it. */
export async function holdRequests(page: Page, { method, path }: HeldRequest) {
  if (!pagesInterceptedFromTheFirstLoad.has(page)) throw new Error('holdRequests: call interceptFromTheFirstLoad(page) before the page loads, or a held request can leave unseen');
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
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
    expect(held.count()).toBe(1);
  } finally {
    held.release();
  }
  return held;
}
