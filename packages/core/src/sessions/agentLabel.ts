import { isBlankText, type Session } from '@openfleet/shared';

export const DEFAULT_AGENT_MARK = '🤖';
export const DEFAULT_AGENT_NAME = 'agent';

/** One emoji of the set Unicode recommends for general interchange: a single pictograph, flag, keycap or joined sequence. */
const ONE_PICTOGRAPH = new RegExp('^\\p{RGI_Emoji}$', 'v');
/** White space and line breaks, without the byte order mark that `\s` also matches. */
const SPACE_RUN = /[^\S\u{feff}]+/gu;
const RESERVED_NAME = 'you';
const graphemes = new Intl.Segmenter();

const isShownOrSpace = (grapheme: string): boolean => grapheme.replace(SPACE_RUN, '') === '' || !isBlankText(grapheme);

const shownNameOf = (name: string): string =>
  Array.from(graphemes.segment(name), ({ segment }) => segment).filter(isShownOrSpace).join('').replace(SPACE_RUN, ' ').trim();

const comparedNameOf = (shownName: string): string =>
  Array.from(shownName).filter((character) => character === ' ' || !isBlankText(character)).join('').toLowerCase();

const labelNameOf = (name: string): string => {
  const shownName = shownNameOf(name);
  const isUnusable = shownName === '' || comparedNameOf(shownName) === RESERVED_NAME;
  return isUnusable ? DEFAULT_AGENT_NAME : shownName;
};

const agentMarkOf = (emoji: string): string => (ONE_PICTOGRAPH.test(emoji) ? emoji : DEFAULT_AGENT_MARK);

/** The label under which the daemon records what an agent writes: a visible mark, then the name. */
export const agentLabelOf = ({ emoji, name }: Pick<Session, 'emoji' | 'name'>): string =>
  `${agentMarkOf(emoji)} ${labelNameOf(name)}`;
