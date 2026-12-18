import { CHILD_RESTARTED_PREFIX, CHILD_RESTART_EXHAUSTED_PREFIX, HARNESS_EXITED_PREFIX, OPENFLEET_NOTICE_PREFIX, PULSE_PREFIX } from './daemonLines.js';

export const SESSION_NAME_MAX_CHARS = 80;
export const TOOL_NAME_MAX_CHARS = 64;

const WRITTEN_BY_THE_CHILD = ' (written by the child)';
const LINE_BREAKS_AND_CONTROLS = /[\s\p{Cc}\p{Cf}]+/gu;
const ELLIPSIS = '…';

export interface FieldOptions {
  maxChars: number;
  writtenByChild?: boolean;
}

const cutAtMaxChars = (text: string, maxChars: number): string => {
  const characters = Array.from(text);
  const isTooLong = characters.length > maxChars;
  return isTooLong ? `${characters.slice(0, maxChars).join('')}${ELLIPSIS}` : text;
};

declare const noticeBrand: unique symbol;
declare const noticeFieldBrand: unique symbol;

/** The text of a daemon notice, built by `notice` from fields only. */
export type Notice = string & { readonly [noticeBrand]: true };
/** A piece of a daemon notice that is safe to interpolate: a rendered free text, a session id, or a text written in the source. */
export type NoticeField = string & { readonly [noticeFieldBrand]: true };

export type NoticeKind = 'openfleet' | 'pulse' | 'child_restarted' | 'child_restart_exhausted' | 'harness_exited';

const OPENING_OF_NOTICE: Record<NoticeKind, string> = {
  openfleet: OPENFLEET_NOTICE_PREFIX,
  pulse: PULSE_PREFIX,
  child_restarted: CHILD_RESTARTED_PREFIX,
  child_restart_exhausted: CHILD_RESTART_EXHAUSTED_PREFIX,
  harness_exited: HARNESS_EXITED_PREFIX,
};

const SESSION_ID_SHAPE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID_MAX_CHARS = 64;

/** Renders a free text as one quoted field of a daemon notice: one line, no square brackets, at most maxChars characters, marked as written by the child when the child may have written it. */
export const field = (value: string, { maxChars, writtenByChild = false }: FieldOptions): NoticeField => {
  const oneLine = value.normalize('NFKC').replace(LINE_BREAKS_AND_CONTROLS, ' ').trim();
  const withoutBrackets = oneLine.replaceAll('[', '(').replaceAll(']', ')');
  const quoted = JSON.stringify(cutAtMaxChars(withoutBrackets, maxChars));
  return (writtenByChild ? `${quoted}${WRITTEN_BY_THE_CHILD}` : quoted) as NoticeField;
};

/** Renders a session name as a quoted, bounded field. A manager or a human writes it, or a child through the REST PATCH with the admin token, so it carries no claim of who wrote it. */
export const sessionNameField = (name: string): NoticeField => field(name, { maxChars: SESSION_NAME_MAX_CHARS });

/** A session id shows as it is when it has the shape the daemon generates, and as a quoted field otherwise. */
export const idField = (id: string): NoticeField => (SESSION_ID_SHAPE.test(id) ? id as NoticeField : field(id, { maxChars: ID_MAX_CHARS }));

/** A text written in the source code: the compiler refuses any string that is not a literal, so no data reaches a notice through it. */
export const fixedText = <Text extends string>(text: string extends Text ? never : Text): NoticeField => (text as string) as NoticeField;

/** Opens a daemon notice with the prefix of its kind; only fields, numbers and the words written around them can be interpolated. */
export const notice = (kind: NoticeKind) => (writtenWords: TemplateStringsArray, ...values: Array<NoticeField | number>): Notice => {
  const text = writtenWords.reduce((assembled, words, index) => `${assembled}${words}${values[index] ?? ''}`, '');
  return `${OPENING_OF_NOTICE[kind]} ${text}` as Notice;
};
