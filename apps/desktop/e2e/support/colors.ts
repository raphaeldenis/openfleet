import type { Page } from '@playwright/test';

/** The colour a design token resolves to in the current theme, as computed styles spell it. */
export async function resolveTokenColor(page: Page, tokenName: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = `var(${name})`;
    document.body.appendChild(probe);
    const resolved = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return resolved;
  }, tokenName);
}

/** Contrast of the element's text, or of `textColor` in its place, against the first opaque background behind it. */
export async function measureContrastRatio(page: Page, selector: string, { textColor }: { textColor?: string } = {}): Promise<number> {
  return page.evaluate(([elementSelector, replacementColor]) => {
    const element = document.querySelector(elementSelector);
    if (!element) throw new Error(`no element matches ${elementSelector}`);

    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    const toRgba = (cssColor: string): [number, number, number, number] => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = '#000';
      context.fillStyle = cssColor;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const luminance = ([r, g, b]: number[]) => {
      const [lr, lg, lb] = [r, g, b].map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    };

    let backgroundColor: number[] = [255, 255, 255];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const [r, g, b, a] = toRgba(getComputedStyle(node).backgroundColor);
      if (a === 1) {
        backgroundColor = [r, g, b];
        break;
      }
    }
    const measuredColor = toRgba(replacementColor || getComputedStyle(element).color).slice(0, 3);
    const [lighter, darker] = [luminance(measuredColor), luminance(backgroundColor)].sort((a, b) => b - a);
    return (lighter + 0.05) / (darker + 0.05);
  }, [selector, textColor ?? ''] as const);
}
