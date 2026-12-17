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

/** Renders a free text as one quoted field of a daemon notice: one line, no square brackets, at most maxChars characters, marked as written by the child when the child may have written it. */
export const field = (value: string, { maxChars, writtenByChild = false }: FieldOptions): string => {
  const oneLine = value.normalize('NFKC').replace(LINE_BREAKS_AND_CONTROLS, ' ').trim();
  const withoutBrackets = oneLine.replaceAll('[', '(').replaceAll(']', ')');
  const quoted = JSON.stringify(cutAtMaxChars(withoutBrackets, maxChars));
  return writtenByChild ? `${quoted}${WRITTEN_BY_THE_CHILD}` : quoted;
};

/** Renders a session name as a quoted, bounded field. A manager or a human writes it, or a child through the REST PATCH with the admin token, so it carries no claim of who wrote it. */
export const sessionNameField = (name: string): string => field(name, { maxChars: SESSION_NAME_MAX_CHARS });
