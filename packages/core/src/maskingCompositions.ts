// What each masking path of the daemon does to a text, in its own order, as rules `historicalReadingOf` replays.
import { cleaningRules, type RangeFinder } from '@openfleet/shared';
import { ANSI_SEQUENCE, BLANK_LOOKING_LETTERS, CONTROL_EXCEPT_NEWLINE_AND_TAB, FORMAT_AND_SEPARATORS, LINE_ENDING_WITH_CARRIAGE_RETURN } from './governance/visibleText.js';
import { UNRENDERABLE, UNRENDERABLE_EXCEPT_NEWLINE } from './logger.js';
import { MARKDOWN_CREDENTIAL_VALUE } from './mcp/sessionLastMessage.js';
import { INVISIBLE_CONTROLS } from './notes/handoffSeed.js';
import { cutCredentialRanges, MASK, rewriting, secretRanges } from './redact.js';
import { CONTROL_CHARACTERS_BUT_LINE_BREAK_AND_TAB, INVISIBLE_CHARACTERS, LINE_OR_PARAGRAPH_BREAK, TERMINAL_COLOUR_SEQUENCE } from './review/sanitizedReproClaim.js';

const removing = (...patterns: RegExp[]): readonly RangeFinder[] => cleaningRules(patterns.map((pattern) => [pattern, '']));

/** `String.prototype.trim` as a rule: a pattern anchored at the end rescans every inner run of spaces. */
const trimmingRanges: RangeFinder = (text) => {
  const start = text.length - text.trimStart().length;
  if (start === text.length) return start === 0 ? [] : [{ start: 0, end: start, mask: '' }];
  const end = text.trimEnd().length;
  return [{ start: 0, end: start, mask: '' }, { start: end, end: text.length, mask: '' }].filter((range) => range.end > range.start);
};

const appendingAnEllipsis: RangeFinder = (text) => [{ start: text.length, end: text.length, mask: '…' }];

const oneLine: readonly RangeFinder[] = [...cleaningRules([[/\s+/g, ' ']]), trimmingRanges];

const keepingNewlineAndTab = (character: string) => (character === '\n' || character === '\t' ? character : '');

const terminalAndInvisibleCharacters = removing(TERMINAL_COLOUR_SEQUENCE, CONTROL_CHARACTERS_BUT_LINE_BREAK_AND_TAB, INVISIBLE_CHARACTERS);

/**
 * One entry per way a path of main composes its cleanings and maskings. A cut head is received already cut.
 * Not declared here: the paths that mask the values of a run (playbook steps), that read command words (command excerpts) or that
 * normalise Unicode (todo texts).
 */
export const MAIN_COMPOSITIONS = {
  /** Knowledge, handoff notes and routes, proposals, denied commands, integration labels, git failures, session start failures, pending permissions. */
  asWritten: [secretRanges],
  loggedText: [...removing(UNRENDERABLE), secretRanges],
  loggedTextKeepingNewlines: [...removing(UNRENDERABLE_EXCEPT_NEWLINE), secretRanges],
  loggedTextCutByTheCap: [cutCredentialRanges, appendingAnEllipsis, ...removing(UNRENDERABLE), secretRanges],
  /** Escalation texts and decision notifications. */
  escalationText: [...removing(ANSI_SEQUENCE), ...cleaningRules([[LINE_ENDING_WITH_CARRIAGE_RETURN, '\n']]), ...removing(CONTROL_EXCEPT_NEWLINE_AND_TAB, FORMAT_AND_SEPARATORS, BLANK_LOOKING_LETTERS), trimmingRanges, secretRanges],
  /** Handoff context and memory blocks. */
  handoffContext: [...removing(INVISIBLE_CONTROLS), secretRanges],
  /** The claim and the command of a reproduction. */
  reproClaimLine: [...terminalAndInvisibleCharacters, ...oneLine, secretRanges],
  reproOutput: [...cleaningRules([[LINE_OR_PARAGRAPH_BREAK, '\n']]), ...terminalAndInvisibleCharacters, trimmingRanges, secretRanges],
  lastAssistantMessage: [
    ...cleaningRules([[/[\n\r\t]+/g, ' ']]),
    ...removing(/[\p{Cc}\p{Cf}]/gu),
    rewriting(MARKDOWN_CREDENTIAL_VALUE, ([, label = '']) => `${label}${MASK}`),
    secretRanges,
  ],
  degradedIssueMessage: [secretRanges, ...removing(UNRENDERABLE)],
  scriptOutputTail: [...cleaningRules([[UNRENDERABLE, keepingNewlineAndTab]]), secretRanges],
  /** Error texts cut before they are masked. */
  cutErrorText: [cutCredentialRanges, secretRanges],
  managerCandidateName: [secretRanges, ...cleaningRules([[UNRENDERABLE, ' ']])],
  shipVerdictMessage: [...oneLine, secretRanges],
} satisfies Record<string, readonly RangeFinder[]>;
