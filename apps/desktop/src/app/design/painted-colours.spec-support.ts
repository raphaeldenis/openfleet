/** The colours a component paints: the words, and the glyph, ring or bar that carries the state. */
export const wordsColourOf = (element: Element) => getComputedStyle(element).color;

export const ringPaintOf = (element: Element) => ({ words: wordsColourOf(element), ring: getComputedStyle(element).boxShadow });

export const barPaintOf = (element: Element) => ({ words: wordsColourOf(element), bar: getComputedStyle(element).borderLeftColor });

/** The words in the foreground colour, ringed in a state colour. */
export const ringIn = (stateToken: string) => ({ words: 'var(--fg)', ring: `inset 0 0 0 1px var(--${stateToken})` });

export const ERROR_BAR_PAINT = { words: 'var(--fg)', bar: 'var(--state-error)' };

/** The paint of the error line inside a region: its sentence and its hidden glyph. */
export function errorLinePaintOf(region: Element) {
  const line = region.querySelector('of-error-line');
  const glyph = line?.querySelector('[aria-hidden="true"]');
  if (!line || !glyph) return undefined;
  return { words: wordsColourOf(line), glyph: wordsColourOf(glyph) };
}

export const ERROR_LINE_PAINT = { words: 'var(--fg)', glyph: 'var(--state-error)' };
