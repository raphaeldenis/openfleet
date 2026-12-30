import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const STYLESHEET = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'apps/desktop/src/styles.scss'), 'utf8');
const MINIMUM_TEXT_CONTRAST = 4.5;
const THEME_SELECTORS = { light: ':root {', dark: ":root[data-theme='dark'] {" };

function tokenOf({ theme, name }: { theme: keyof typeof THEME_SELECTORS; name: string }): string {
  const block = STYLESHEET.split(THEME_SELECTORS[theme])[1]?.split('}')[0] ?? '';
  const value = new RegExp(String.raw`--${name}:\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1];
  if (!value) throw new Error(`--${name} is not a hex colour of the ${theme} theme`);
  return value;
}

function luminanceOf(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastOf(first: string, second: string): number {
  const [lighter, darker] = [luminanceOf(first), luminanceOf(second)].sort((a, b) => b - a) as [number, number];
  return (lighter + 0.05) / (darker + 0.05);
}

describe('the placeholder of a text field', () => {
  it('takes the muted token at full opacity', () => {
    expect(STYLESHEET).toMatch(/\.of-input::placeholder\s*\{\s*color:\s*var\(--mut\);\s*opacity:\s*1;?\s*\}/);
  });

  it.each(['light', 'dark'] as const)('reads against the field background in the %s theme', (theme) => {
    const contrast = contrastOf(tokenOf({ theme, name: 'mut' }), tokenOf({ theme, name: 'sunk' }));

    expect(contrast).toBeGreaterThanOrEqual(MINIMUM_TEXT_CONTRAST);
  });
});
