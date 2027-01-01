import { describe, expect, it } from 'vitest';
import { agentLabelOf, DEFAULT_AGENT_MARK, DEFAULT_AGENT_NAME } from './agentLabel.js';
import { carriesAgentMark } from './agentLabel.testkit.js';

const fromCodePoints = (...codePoints: number[]) => String.fromCodePoint(...codePoints);

const ZERO_WIDTH_SPACE = fromCodePoints(0x200b);
const NO_BREAK_SPACE = fromCodePoints(0x00a0);
const BRAILLE_BLANK = fromCodePoints(0x2800);
const HANGUL_FILLER = fromCodePoints(0x3164);
const RIGHT_TO_LEFT_OVERRIDE = fromCodePoints(0x202e);
const VARIATION_SELECTOR = fromCodePoints(0xfe0f);
const OBJECT_REPLACEMENT = fromCodePoints(0xfffc);
const PRIVATE_USE = fromCodePoints(0xe000);
const LONE_SURROGATE = String.fromCharCode(0xd800);

const ROBOT = fromCodePoints(0x1f916);
const PICK = fromCodePoints(0x26cf, 0xfe0f);
const ASTRONAUT = fromCodePoints(0x1f469, 0x200d, 0x1f680);
const FLAG = fromCodePoints(0x1f1eb, 0x1f1f7);
const KEYCAP_ONE = fromCodePoints(0x31, 0xfe0f, 0x20e3);
const PICK_AS_TEXT = fromCodePoints(0x26cf);
const BYTE_ORDER_MARK = fromCodePoints(0xfeff);

const invisibles = ['', ' ', '\n\t', ZERO_WIDTH_SPACE, NO_BREAK_SPACE, BRAILLE_BLANK, HANGUL_FILLER, RIGHT_TO_LEFT_OVERRIDE, VARIATION_SELECTOR, OBJECT_REPLACEMENT];
const names = invisibles.flatMap((invisible) => [invisible, `${invisible}Scout${invisible}`]);
const notOnePictograph = [...invisibles, PRIVATE_USE, LONE_SURROGATE, 'x', 'ok', '.', '1', `x${ROBOT}`, `${ROBOT} x`, `${ROBOT}${ROBOT}`, PICK_AS_TEXT];

describe("an author label built from an agent's name always carries a visible agent mark", () => {
  it('for every name and emoji of the matrix', () => {
    const unmarked = names.flatMap((name) => notOnePictograph.map((emoji) => agentLabelOf({ name, emoji })))
      .filter((label) => !carriesAgentMark(label));

    expect(unmarked).toEqual([]);
  });

  it.each(notOnePictograph)('takes the default mark for the emoji %j', (emoji) => {
    expect(agentLabelOf({ name: 'Scout', emoji })).toBe(`${DEFAULT_AGENT_MARK} Scout`);
  });

  it.each([ROBOT, PICK, ASTRONAUT, FLAG, KEYCAP_ONE])('keeps the pictograph %s', (emoji) => {
    expect(agentLabelOf({ name: 'Scout', emoji })).toBe(`${emoji} Scout`);
  });

  it.each(['Scout', 'Scout · T6', `${ASTRONAUT} crew`, `Warden ${PICK}`])('keeps the name %j as written', (name) => {
    expect(agentLabelOf({ name, emoji: ROBOT })).toBe(`${ROBOT} ${name}`);
  });

  it.each([
    ['a line break', 'Sco\nut'],
    ['a blank line with a carriage return', 'Sco\r\n\r\nut'],
    ['a long run of spaces', `Sco${' '.repeat(200)}ut`],
    ['mixed spaces', `Sco \t${NO_BREAK_SPACE}\n ut`],
  ])('writes %s inside a name as one space', (_case, name) => {
    expect(agentLabelOf({ name, emoji: ROBOT })).toBe(`${ROBOT} Sco ut`);
  });

  it.each([BYTE_ORDER_MARK, ZERO_WIDTH_SPACE])('removes an invisible character inside a name without leaving a space: %j', (invisible) => {
    expect(agentLabelOf({ name: `Sco${invisible}ut`, emoji: ROBOT })).toBe(`${ROBOT} Scout`);
  });

  it('trims the edges of a name and drops what shows nothing inside it', () => {
    expect(agentLabelOf({ name: `${NO_BREAK_SPACE}${BRAILLE_BLANK}Sco${ZERO_WIDTH_SPACE}ut ${HANGUL_FILLER}`, emoji: ROBOT })).toBe(`${ROBOT} Scout`);
  });

  it('takes the default name for each value of the second matrix, whatever the emoji', () => {
    const word = ['y', 'o', 'u'];
    const lower = word.join('');
    const upper = lower.toUpperCase();
    const capitalised = `${upper.charAt(0)}${lower.slice(1)}`;
    const mixed = `${lower.charAt(0)}${upper.slice(1)}`;
    const spellings = [lower, upper, capitalised, mixed, ` ${capitalised}\n`, word.join(ZERO_WIDTH_SPACE), `${BYTE_ORDER_MARK}${capitalised}`];

    const labels = spellings.flatMap((name) => [ROBOT, PICK, ''].map((emoji) => agentLabelOf({ name, emoji })));

    expect(labels.filter((label) => !label.endsWith(` ${DEFAULT_AGENT_NAME}`))).toEqual([]);
  });

  it('takes the default name for each value of the third matrix', () => {
    const [first, second, third] = ['y', 'o', 'u'] as const;
    const fillers = [0x200c, 0x200d, 0xfe00, 0xfe0f, 0x034f, 0x180b, 0xe0061, 0xe007f, 0xe0100].map((codePoint) => fromCodePoints(codePoint));
    const spellings = fillers.flatMap((filler) => [
      `${first}${filler}${second}${third}`,
      `${first.toUpperCase()}${second}${filler}${third}`,
      `${first}${second}${third.toUpperCase()}${filler}`,
    ]);

    const kept = spellings.filter((name) => agentLabelOf({ name, emoji: '' }) !== `${DEFAULT_AGENT_MARK} ${DEFAULT_AGENT_NAME}`);

    expect(kept.map((name) => Array.from(name, (character) => character.codePointAt(0)))).toEqual([]);
  });

  it('keeps a joiner between two letters of a name', () => {
    const name = `Sco${fromCodePoints(0x200c)}ut`;

    expect(agentLabelOf({ name, emoji: ROBOT })).toBe(`${ROBOT} ${name}`);
  });

  it.each(['Youri', 'Bayou', 'Scout of the south'])('keeps the longer name %j', (name) => {
    expect(agentLabelOf({ name, emoji: ROBOT })).toBe(`${ROBOT} ${name}`);
  });

  it('gives a name to a session whose name shows nothing', () => {
    expect(agentLabelOf({ name: ZERO_WIDTH_SPACE, emoji: ROBOT })).toBe(`${ROBOT} ${DEFAULT_AGENT_NAME}`);
  });
});
