import type { MentionRef } from '@openfleet/shared';

// The same token the daemon expands (core notes/mentionExpander).
const MENTION_TOKEN = /(?<![A-Za-z0-9_])@(note|repo|table|playbook):([A-Za-z0-9_-]+)/g;

/** The mentions written in a text, each one once, in the order of first appearance. */
export function mentionsIn(text: string): MentionRef[] {
  const mentionByToken = new Map([...text.matchAll(MENTION_TOKEN)].map(([token, kind, id]) => [token, { kind, id } as MentionRef]));
  return [...mentionByToken.values()];
}

const HEADING_OR_BLANK = /^\s*(#.*)?$/;

/** The first block of prose of a Markdown text: headings are skipped. */
export function firstParagraphOf(markdown: string): string {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => !HEADING_OR_BLANK.test(line));
  if (start === -1) return '';
  const end = lines.findIndex((line, index) => index > start && line.trim() === '');
  return lines.slice(start, end === -1 ? undefined : end).join(' ');
}
