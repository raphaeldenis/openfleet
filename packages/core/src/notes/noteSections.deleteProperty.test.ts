import { describe, expect, it } from 'vitest';
import { deleteSectionById, identifySections, listSections, SectionError } from './noteSections.js';

const SEED = 20261230;
const BODY_COUNT = 5000;
const BYTE_ORDER_MARK = '\uFEFF';

const LINE_VOCABULARY = [
  '## Alpha', '## Alpha', '## Beta', '  ## Gamma ##', '##', '# Title', '### Deeper',
  '', '', '   ', 'text', `${BYTE_ORDER_MARK}## Marked`,
  '```', '```', '```js', '````', '~~~', '~~~', '~~~~', '``` not `a fence',
];

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

function generateBodies(): string[] {
  const random = seededRandom(SEED);
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!;

  return Array.from({ length: BODY_COUNT }, () => {
    const lineCount = 1 + Math.floor(random() * 24);
    const lineBreak = pick(['\n', '\r\n']);
    const byteOrderMark = pick(['', '', BYTE_ORDER_MARK]);
    const finalLineBreak = pick(['', lineBreak]);
    const lines = Array.from({ length: lineCount }, () => pick(LINE_VOCABULARY));
    return byteOrderMark + lines.join(lineBreak) + finalLineBreak;
  });
}

const linesOf = (bodyMd: string) => bodyMd.split(/(?<=\n)/).filter((line) => line !== '');

describe('deleteSectionById on generated bodies', () => {
  it('removes the lines of the deleted section and nothing else, or refuses', () => {
    let deletionCount = 0;
    let refusalCount = 0;

    for (const bodyMd of generateBodies()) {
      const note = { id: 'note', rev: 1, bodyMd };
      const lines = linesOf(bodyMd);
      const sections = listSections(bodyMd);
      const identified = identifySections(note);

      for (const [index, { startLine, endLine }] of sections.entries()) {
        let remaining: string;
        try {
          remaining = deleteSectionById(note, identified[index]!.sectionId);
        } catch (error) {
          expect(error).toBeInstanceOf(SectionError);
          refusalCount++;
          continue;
        }
        deletionCount++;

        const keptByteOrderMark = startLine === 0 && bodyMd.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
        const removedLineCount = endLine - startLine + 1;
        const expectedBody = lines.slice(0, startLine).join('') + keptByteOrderMark + lines.slice(endLine + 1).join('');
        const survivors = sections.filter((_section, other) => other !== index);
        const expectedStartLines = survivors.map((section) => (section.startLine > startLine ? section.startLine - removedLineCount : section.startLine));
        const textsOfSurvivors = identified.filter((_section, other) => other !== index).map((section) => section.text);

        const context = JSON.stringify({ bodyMd, index });
        expect(remaining, context).toBe(expectedBody);
        expect(listSections(remaining).map((section) => section.startLine), context).toEqual(expectedStartLines);
        expect(identifySections({ ...note, bodyMd: remaining }).map((section) => section.text), context).toEqual(textsOfSurvivors);
      }
    }

    expect(deletionCount).toBeGreaterThan(BODY_COUNT);
    expect(refusalCount).toBe(0);
  });
});
