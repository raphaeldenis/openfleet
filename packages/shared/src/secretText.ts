// Masking written as ranges over a text: what a rule replaces, and where that sits in the text it first read.

/** A replacement of `text.slice(start, end)` by `mask`, in UTF-16 units; `start === end` inserts. */
export type MaskRange = { readonly start: number; readonly end: number; readonly mask: string };

/** Returns the ranges of the received text to replace, sorted by start and without overlap. */
export type RangeFinder = (text: string) => readonly MaskRange[];

/** A global pattern and what each of its matches becomes; a function reads its match only. */
export type CleaningStep = readonly [pattern: RegExp, replacement: string | ((match: string) => string)];

/** What a path removes or replaces around the masking. */
export type Cleaning = readonly CleaningStep[];

/** The composition a path applies to a text, as ranges of that text. */
export type HistoricalReading = { readonly ranges: readonly MaskRange[]; readonly cutAt?: number };

export function applyRanges(text: string, ranges: readonly MaskRange[]): string {
  let written = '';
  let copiedUpTo = 0;
  for (const { start, end, mask } of ranges) {
    written += text.slice(copiedUpTo, start) + mask;
    copiedUpTo = end;
  }
  return written + text.slice(copiedUpTo);
}

/** A range of the text as rewritten so far; `growth` is what an earlier range adds to the length, `later` the range itself otherwise. */
type PlacedRange = { start: number; end: number; growth: number; later?: MaskRange };

const placedEarlierRanges = (ranges: readonly MaskRange[]): PlacedRange[] => {
  let shift = 0;
  return ranges.map((range) => {
    const start = range.start + shift;
    const growth = range.mask.length - (range.end - range.start);
    shift += growth;
    return { start, end: start + range.mask.length, growth };
  });
};

const placedLaterRanges = (ranges: readonly MaskRange[]): PlacedRange[] => ranges.map((range) => ({ start: range.start, end: range.end, growth: 0, later: range }));

/**
 * Joins the ranges of a text with the ranges found on the text those produce, all expressed on the first text.
 * Ranges that overlap become one, whose mask is what the two write there; ranges that only touch stay apart.
 */
export function composedRanges({ text, earlier, later }: { text: string; earlier: readonly MaskRange[]; later: readonly MaskRange[] }): readonly MaskRange[] {
  if (later.length === 0) return earlier;
  if (earlier.length === 0) return later;
  const rewritten = applyRanges(text, earlier);
  const placed = [...placedEarlierRanges(earlier), ...placedLaterRanges(later)].sort((first, second) => first.start - second.start || first.end - second.end);
  const composed: MaskRange[] = [];
  let growthBefore = 0;
  let index = 0;
  while (index < placed.length) {
    const { start } = placed[index]!;
    let { end } = placed[index]!;
    let growthInside = 0;
    const laterInside: MaskRange[] = [];
    do {
      const range = placed[index]!;
      end = Math.max(end, range.end);
      growthInside += range.growth;
      if (range.later) laterInside.push({ start: range.start - start, end: range.end - start, mask: range.later.mask });
      index += 1;
    } while (index < placed.length && placed[index]!.start < end);
    const mask = applyRanges(rewritten.slice(start, end), laterInside);
    composed.push({ start: start - growthBefore, end: end - growthBefore - growthInside, mask });
    growthBefore += growthInside;
  }
  return composed;
}

/** Runs the rules one after the other, each reading what the previous ones wrote, and returns their ranges on the received text. */
export function rangesOfChain(text: string, rules: readonly RangeFinder[]): readonly MaskRange[] {
  let rewritten = text;
  let ranges: readonly MaskRange[] = [];
  for (const rule of rules) {
    const found = rule(rewritten);
    ranges = composedRanges({ text, earlier: ranges, later: found });
    rewritten = applyRanges(rewritten, found);
  }
  return ranges;
}

const rulesOfCleaningStep = ([pattern, replacement]: CleaningStep): RangeFinder => (text) =>
  Array.from(text.matchAll(new RegExp(pattern)), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
    mask: typeof replacement === 'string' ? replacement : replacement(match[0]),
  }));

/** The steps of a cleaning as rules of a chain; a string replacement is written as it is. */
export const cleaningRules = (cleaning: Cleaning): readonly RangeFinder[] => cleaning.map(rulesOfCleaningStep);

/** The text the rules leave when run one after the other, each reading what the previous ones wrote. */
export const rewrittenByChain = (text: string, rules: readonly RangeFinder[]): string => rules.reduce((rewritten, rule) => applyRanges(rewritten, rule(rewritten)), text);

export const cleanedBy = (text: string, cleaning: Cleaning): string => rewrittenByChain(text, cleaningRules(cleaning));
