import { MENTION_KINDS, type MentionKind } from '@openfleet/shared';
import { childrenOf, numberField, stringField, type ImportableKind, type LexicalNode, type MentionTarget, type NodeVisitor, type RenderContext } from './lexicalNode.js';
import { delimiterLongerThanAnyBacktickRunIn } from './markdownFences.js';

export const HARD_BREAK = '  \n';
const EMPTY_PART = '—';
const MENTION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const FORMAT_BOLD = 1;
const FORMAT_ITALIC = 2;
const FORMAT_STRIKETHROUGH = 4;
const FORMAT_CODE = 16;
const KNOWN_FORMAT_MASK = FORMAT_BOLD | FORMAT_ITALIC | FORMAT_STRIKETHROUGH | FORMAT_CODE;

export const wrapInlineCode = (code: string): string => {
  const delimiter = delimiterLongerThanAnyBacktickRunIn(code, { minimumLength: 1 });
  const touchesBacktick = code.startsWith('`') || code.endsWith('`');
  const padding = touchesBacktick ? ' ' : '';
  return `${delimiter}${padding}${code}${padding}${delimiter}`;
};

const wrapWith = (marker: string) => (value: string) => `${marker}${value}${marker}`;

const TEXT_FORMAT_WRAPPERS = [
  { bit: FORMAT_CODE, wrap: wrapInlineCode },
  { bit: FORMAT_BOLD, wrap: wrapWith('**') },
  { bit: FORMAT_ITALIC, wrap: wrapWith('*') },
  { bit: FORMAT_STRIKETHROUGH, wrap: wrapWith('~~') },
] as const;

const OPENFLEET_KIND_BY_SCAPE_KIND: Record<string, MentionKind> = {
  note: 'note',
  dataStore: 'table',
  playbook: 'playbook',
  repo: 'repo',
};

const wrapKeepingOuterWhitespace = (value: string, wrap: (core: string) => string): string => {
  const [, leading = '', core = '', trailing = ''] = /^(\s*)(.*?)(\s*)$/s.exec(value) ?? [];
  const hasNothingToWrap = core === '';
  if (hasNothingToWrap) return value;
  return `${leading}${wrap(core)}${trailing}`;
};

export const visitText: NodeVisitor = (node, context) => {
  const format = numberField(node, 'format', 0);
  const activeWrappers = TEXT_FORMAT_WRAPPERS.filter(({ bit }) => (format & bit) !== 0);
  const formattedText = activeWrappers.reduce(
    (wrapped, { wrap }) => wrapKeepingOuterWhitespace(wrapped, wrap),
    stringField(node, 'text'),
  );

  const hasStyle = stringField(node, 'style') !== '';
  if (hasStyle) context.reportLoss('text-style');

  const unknownFormatBits = format & ~KNOWN_FORMAT_MASK;
  const hasUnknownFormat = unknownFormatBits !== 0;
  if (!hasUnknownFormat) return formattedText;
  return formattedText + context.renderUnconverted(`text-format:${unknownFormatBits}`);
};

export const visitLinebreak: NodeVisitor = () => HARD_BREAK;

export const visitTab: NodeVisitor = () => '\t';

const MAX_LINK_URL_LENGTH = 2048;
const LINK_URL_THAT_RENDERS_SAFELY = /^(?:https?:\/\/|mailto:)[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+$/i;
const LINE_BREAK = /[\r\n]/;

/** Whether the brackets pair up once each backslash has escaped the character after it; a trailing backslash would escape the closing bracket of the link. */
function hasPairedBracketsAndNoTrailingBackslash(text: string): boolean {
  let openBrackets = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '\\') {
      const isLastCharacter = index === text.length - 1;
      if (isLastCharacter) return false;
      index += 1;
    } else if (character === '[') {
      openBrackets += 1;
    } else if (character === ']') {
      openBrackets -= 1;
      if (openBrackets < 0) return false;
    }
  }
  return openBrackets === 0;
}

const hasEvenBacktickCount = (text: string) => (text.match(/`/g)?.length ?? 0) % 2 === 0;

export const visitLink: NodeVisitor = (node, context) => {
  const url = stringField(node, 'url');
  const linkText = context.renderInline(childrenOf(node));
  const hasSafeUrl = url.length <= MAX_LINK_URL_LENGTH && LINK_URL_THAT_RENDERS_SAFELY.test(url);
  const hasSafeText = linkText.trim() !== '' && !LINE_BREAK.test(linkText) && hasPairedBracketsAndNoTrailingBackslash(linkText) && hasEvenBacktickCount(linkText);
  if (!hasSafeUrl || !hasSafeText) return context.renderUnconverted(node.type) + linkText;
  return `[${linkText}](${url})`;
};

const mentionedIdOf = (node: LexicalNode, scapeKind: string): string => {
  const genericId = stringField(node, 'mentionId');
  if (scapeKind !== 'note') return genericId;
  return stringField(node, 'mentionNoteID') || genericId;
};

/** The mention kind OpenFleet gives a Scape item kind (`dataStore` is a `table`), or undefined when OpenFleet has no mention for it. */
export function openFleetMentionKindOf(scapeKind: string): MentionKind | undefined {
  const openFleetKind = Object.hasOwn(OPENFLEET_KIND_BY_SCAPE_KIND, scapeKind) ? OPENFLEET_KIND_BY_SCAPE_KIND[scapeKind] : undefined;
  const isSupportedKind = openFleetKind !== undefined && MENTION_KINDS.includes(openFleetKind);
  return isSupportedKind ? openFleetKind : undefined;
}

export const fitsMentionSyntax = (id: string): boolean => MENTION_ID_PATTERN.test(id);

const isImportableKind = (kind: MentionKind | undefined): kind is ImportableKind => kind === 'note' || kind === 'table' || kind === 'playbook';

/** The target of a well-formed mention of an item the importer brings over, or undefined for any other mention. */
const importableTargetOf = (node: LexicalNode): MentionTarget | undefined => {
  const scapeKind = stringField(node, 'mentionKind');
  const kind = openFleetMentionKindOf(scapeKind);
  if (!isImportableKind(kind)) return undefined;
  const id = mentionedIdOf(node, scapeKind);
  return fitsMentionSyntax(id) ? { kind, id } : undefined;
};

export const unimportedTargetOf = (node: LexicalNode, context: RenderContext): MentionTarget | undefined => {
  const target = importableTargetOf(node);
  const isUnimported = target !== undefined && !context.isImportedTarget(target);
  return isUnimported ? target : undefined;
};

const renderMentionLabel = (node: LexicalNode, context: RenderContext, target: MentionTarget): string => {
  const loss = `mention:${target.kind}-not-imported`;
  const label = stringField(node, 'text');
  const hasNoLabel = label.trim() === '';
  if (hasNoLabel) return context.renderUnconverted(loss);
  context.reportLoss(loss);
  return label;
};

export const visitMention: NodeVisitor = (node, context) => {
  const unimportedTarget = unimportedTargetOf(node, context);
  if (unimportedTarget !== undefined) return renderMentionLabel(node, context, unimportedTarget);

  const scapeKind = stringField(node, 'mentionKind');
  const openFleetKind = openFleetMentionKindOf(scapeKind);
  if (openFleetKind === undefined) return context.renderUnconverted(`mention:${scapeKind}`);

  const mentionedId = mentionedIdOf(node, scapeKind);
  if (!fitsMentionSyntax(mentionedId)) return context.renderUnconverted(`mention:${scapeKind}`);

  return `@${openFleetKind}:${mentionedId}`;
};

/** Reads "Permission: scope / condition / exclusions", or undefined when the bound says nothing. */
export function describePermissionBound(bound: { scope: string; condition: string; exclusions: string }): string | undefined {
  const parts = [bound.scope, bound.condition, bound.exclusions];
  const isEmptyBound = parts.every((part) => part === '');
  if (isEmptyBound) return undefined;

  const readableParts = parts.map((part) => part || EMPTY_PART);
  return `Permission: ${readableParts.join(' / ')}`;
}

export const visitMissionLawBound: NodeVisitor = (node) => {
  const description = describePermissionBound({ scope: stringField(node, 'scope'), condition: stringField(node, 'condition'), exclusions: stringField(node, 'exclusions') });
  return description === undefined ? '' : `${HARD_BREAK}${description}`;
};
