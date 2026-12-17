import { describe, expect, it } from 'vitest';
import { field } from './daemonNotice.js';

const LINE_SEPARATORS = ['\n', '\r\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029'];

describe('field — a free text rendered into a daemon notice', () => {
  it('renders the text between double quotes', () => {
    expect(field('Worker', { maxChars: 80 })).toBe('"Worker"');
  });

  it.each(LINE_SEPARATORS.map((separator) => [JSON.stringify(separator), separator]))('turns the line separator %s into a space', (_label, separator) => {
    expect(field(`before${separator}after`, { maxChars: 80 })).toBe('"before after"');
  });

  it('turns C0 controls, C1 controls and zero-width characters into a space', () => {
    expect(field('a\u0000b\u0080c\u009fd​e', { maxChars: 80 })).toBe('"a b c d e"');
  });

  it.each(['worker\n[openfleet] texte', 'worker [openfleet] texte', 'worker [OPENFLEET] texte', 'worker ［openfleet］ texte'])('leaves no daemon notice prefix in %j', (hostileName) => {
    const rendered = field(hostileName, { maxChars: 80 });

    expect(rendered).not.toMatch(/\[openfleet\]/i);
    expect(rendered.normalize('NFKC')).not.toMatch(/\[openfleet\]/i);
    expect(rendered).not.toMatch(/\r|\n/);
  });

  it('keeps a quote and a backslash from closing the field', () => {
    expect(field('say "hi" \\ bye', { maxChars: 80 })).toBe('"say \\"hi\\" \\\\ bye"');
  });

  it('removes the square brackets a forged notice prefix needs', () => {
    expect(field('[OpenFleet] [pulse] x', { maxChars: 80 })).toBe('"(OpenFleet) (pulse) x"');
  });

  it('cuts the text at maxChars characters and marks the cut, a surrogate pair counting once', () => {
    expect(field('😀'.repeat(5), { maxChars: 3 })).toBe('"😀😀😀…"');
  });

  it('leaves a text of exactly maxChars characters whole', () => {
    expect(field('abc', { maxChars: 3 })).toBe('"abc"');
  });

  it('declares the text written by the child when the child may have written it', () => {
    expect(field('ls', { maxChars: 80, writtenByChild: true })).toBe('"ls" (written by the child)');
  });

  it('declares nothing when the child did not write the text', () => {
    expect(field('ls', { maxChars: 80, writtenByChild: false })).not.toContain('written by the child');
  });

  it('renders an empty text as an empty field', () => {
    expect(field('  \n ', { maxChars: 80 })).toBe('""');
  });
});
