// What masking paths of the daemon do to a text, each in its own order, as rules `historicalReadingOf` replays.
// The patterns are copies of the ones the paths hold: the tests compare each composition with its path.
import { cleaningRules, type RangeFinder } from '@openfleet/shared';
import { maskedLiteralCredentials } from '../import/scape/literalCredentials.js';
import { cutCredentialRanges, MASK, maskedSecrets, secretRanges } from '../redact.js';

const ANSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const LINE_ENDING_WITH_CARRIAGE_RETURN = /\r\n?/g;
const CONTROL_EXCEPT_NEWLINE_AND_TAB = /(?![\n\t])\p{Cc}/gu;
const FORMAT_AND_SEPARATORS = /[\p{Cf}\p{Zl}\p{Zp}]/gu;
const BLANK_LOOKING_LETTERS = /[\u2800\u3164\u115f\u1160\uffa0]/g;
const UNRENDERABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const UNRENDERABLE_EXCEPT_NEWLINE = /(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const INVISIBLE_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const TERMINAL_COLOUR_SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARACTERS_BUT_LINE_BREAK_AND_TAB = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const INVISIBLE_CHARACTERS = /[\u{80}-\u{9f}\u{e0000}-\u{e007f}]|\p{Cf}/gu;
const LINE_OR_PARAGRAPH_BREAK = /\r\n?|[\p{Zl}\p{Zp}]/gu;
const TERMINAL_ESCAPE_SEQUENCES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const LINE_BREAKS_AND_CONTROLS = /[\s\p{Cc}\p{Cf}]+/gu;
const MARKDOWN_CREDENTIAL_VALUE = /\b((?:[\w-]*(?:password|passwd|pwd|secret|token|apikey|authorization|bearer|credential)[\w-]*|api[ _-]+key|private[ _-]+key)[`"'*]*\s*[:=]\s*|bearer\s+)(?:(?:Bearer|Basic)\s+)?(?:`(?:\\[\s\S]|[^`\\])*(?:`|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s;,`"']+)/gi;
const SECRET_REFERENCE = /\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g;
const WORD = /[^\s'"`<>]+/g;

const removing = (...patterns: RegExp[]): readonly RangeFinder[] => cleaningRules(patterns.map((pattern) => [pattern, '']));

/** `String.prototype.trim` as a rule: a pattern anchored at the end rescans every inner run of spaces. */
const trimmingRanges: RangeFinder = (text) => {
  const start = text.length - text.trimStart().length;
  if (start === text.length) return start === 0 ? [] : [{ start: 0, end: start, mask: '' }];
  const end = text.trimEnd().length;
  return [{ start: 0, end: start, mask: '' }, { start: end, end: text.length, mask: '' }].filter((range) => range.end > range.start);
};

const appendingAnEllipsis: RangeFinder = (text) => [{ start: text.length, end: text.length, mask: '…' }];

const markdownCredentialRanges: RangeFinder = (text) =>
  Array.from(text.matchAll(MARKDOWN_CREDENTIAL_VALUE), (match) => ({ start: match.index, end: match.index + match[0].length, mask: `${match[1]}${MASK}` }));

/** A URL the import finds a credential in is masked whole; the path's own verdict says which. */
const credentialUrlRanges: RangeFinder = (text) =>
  Array.from(text.matchAll(WORD))
    .filter(([word]) => (word.includes('?') || word.includes('://')) && maskedLiteralCredentials(word) === MASK)
    .map((match) => ({ start: match.index, end: match.index + match[0].length, mask: MASK }));

/** The import masks a text only when something but its secret references reads as a credential. */
const secretRangesBeyondReferences: RangeFinder = (text) => {
  const withoutSecretReferences = text.replace(SECRET_REFERENCE, '');
  return maskedSecrets(withoutSecretReferences) === withoutSecretReferences ? [] : secretRanges(text);
};

const oneLine: readonly RangeFinder[] = [...cleaningRules([[/\s+/g, ' ']]), trimmingRanges];
const onOneLine: readonly RangeFinder[] = [...cleaningRules([[/[\n\r\t]+/g, ' ']]), ...removing(UNRENDERABLE)];
const keepingLines: readonly RangeFinder[] = cleaningRules([[UNRENDERABLE, (character) => (character === '\n' || character === '\t' ? character : '')]]);
const cutHead: readonly RangeFinder[] = [cutCredentialRanges, appendingAnEllipsis];
const terminalAndInvisibleCharacters = removing(TERMINAL_COLOUR_SEQUENCE, CONTROL_CHARACTERS_BUT_LINE_BREAK_AND_TAB, INVISIBLE_CHARACTERS);

/**
 * A cut head is received already cut.
 * Not declared here: the paths that mask the values of a run (playbook steps), that read command words (command excerpts) or that
 * normalise Unicode (todo texts), and the shortening of home paths.
 */
export const MAIN_COMPOSITIONS = {
  /** Knowledge, handoff notes and routes, denied commands, integration labels, git failures. */
  asWritten: [secretRanges],
  loggedText: [...removing(UNRENDERABLE), secretRanges],
  loggedTextKeepingNewlines: [...removing(UNRENDERABLE_EXCEPT_NEWLINE), secretRanges],
  loggedTextCutByTheCap: [...cutHead, ...removing(UNRENDERABLE), secretRanges],
  loggedTextKeepingNewlinesCutByTheCap: [...cutHead, ...removing(UNRENDERABLE_EXCEPT_NEWLINE), secretRanges],
  /** Escalation texts, decision notifications and proposal texts. */
  visibleText: [...removing(ANSI_SEQUENCE), ...cleaningRules([[LINE_ENDING_WITH_CARRIAGE_RETURN, '\n']]), ...removing(CONTROL_EXCEPT_NEWLINE_AND_TAB, FORMAT_AND_SEPARATORS, BLANK_LOOKING_LETTERS), trimmingRanges, secretRanges],
  /** Handoff context and memory blocks. */
  handoffContext: [...removing(INVISIBLE_CONTROLS), secretRanges],
  /** The claim and the command of a reproduction. */
  reproClaimLine: [...terminalAndInvisibleCharacters, ...oneLine, secretRanges],
  reproOutput: [...cleaningRules([[LINE_OR_PARAGRAPH_BREAK, '\n']]), ...terminalAndInvisibleCharacters, trimmingRanges, secretRanges],
  lastAssistantMessage: [...cleaningRules([[/[\n\r\t]+/g, ' ']]), ...removing(/[\p{Cc}\p{Cf}]/gu), markdownCredentialRanges, secretRanges],
  pendingPermissionInput: [...cleaningRules([[LINE_BREAKS_AND_CONTROLS, ' ']]), trimmingRanges, secretRanges],
  sessionStartFailure: [...removing(TERMINAL_ESCAPE_SEQUENCES), secretRanges],
  degradedIssueMessage: [secretRanges, ...removing(UNRENDERABLE)],
  scriptOutputTail: [...keepingLines, secretRanges],
  /** `describeError`: a message on one line, a detail keeping its lines, each also from a cut head. */
  describedMessage: [...onOneLine, secretRanges],
  describedMessageCutHead: [...cutHead, ...onOneLine, secretRanges],
  describedDetail: [...keepingLines, secretRanges],
  describedDetailCutHead: [...cutHead, ...keepingLines, secretRanges],
  /** The error text `describeError` logs when it cuts it. */
  cutErrorText: [cutCredentialRanges, secretRanges],
  importedLiteralCredentials: [credentialUrlRanges, secretRangesBeyondReferences],
  managerCandidateName: [secretRanges, ...cleaningRules([[UNRENDERABLE, ' ']])],
  shipVerdictMessage: [...oneLine, secretRanges],
} satisfies Record<string, readonly RangeFinder[]>;
