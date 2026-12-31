import type { Locator, Page } from '@playwright/test';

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

/** The WCAG relative luminance of an sRGB colour given as 0-255 channels. */
function relativeLuminance([red, green, blue]: number[]): number {
  const [linearRed, linearGreen, linearBlue] = [red, green, blue].map((channel) => {
    const share = channel / 255;
    return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linearRed + 0.7152 * linearGreen + 0.0722 * linearBlue;
}

const contrastOfLuminances = (lighter: number, darker: number) => (lighter + 0.05) / (darker + 0.05);

/** How far the tick of a box stands out from its fill, as painted: the contrast between the lightest and darkest pixel inside its border. */
export async function measurePaintedTickContrast(page: Page, box: Locator): Promise<number> {
  const picture = (await box.screenshot()).toString('base64');
  const pixels = await page.evaluate(async (encodedPicture) => {
    const image = new Image();
    image.src = `data:image/png;base64,${encodedPicture}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const borderWidth = Math.ceil(image.width / 5);
    return Array.from(context.getImageData(borderWidth, borderWidth, image.width - 2 * borderWidth, image.height - 2 * borderWidth).data);
  }, picture);
  const luminances = Array.from({ length: pixels.length / 4 }, (_, pixel) => relativeLuminance(pixels.slice(pixel * 4, pixel * 4 + 3)));
  return contrastOfLuminances(Math.max(...luminances), Math.min(...luminances));
}

/** Contrast of the element's text, or of `textColor` in its place, against the first opaque background behind it. */
export async function measureContrastRatio(page: Page, selector: string, { textColor }: { textColor?: string } = {}): Promise<number> {
  const [measuredColor, backgroundColor] = await page.evaluate(([elementSelector, replacementColor]) => {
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
    let backgroundColor: number[] = [255, 255, 255];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const [r, g, b, a] = toRgba(getComputedStyle(node).backgroundColor);
      if (a === 1) {
        backgroundColor = [r, g, b];
        break;
      }
    }
    const measuredColor = toRgba(replacementColor || getComputedStyle(element).color).slice(0, 3);
    return [measuredColor, backgroundColor];
  }, [selector, textColor ?? ''] as const);
  const [lighter, darker] = [relativeLuminance(measuredColor), relativeLuminance(backgroundColor)].sort((a, b) => b - a);
  return contrastOfLuminances(lighter, darker);
}
