import type { Note } from '@openfleet/shared';
import { hasContentOutsideSections, identifySections, type IdentifiedSection } from '../notes/noteSections.js';
import { NOTE_READ_SAFE_BYTES, serializedBytes } from './noteReadPaging.js';
import { truncateToByteBudget } from './toolResults.js';

const MAX_TITLE_CHARS = 200;
const MAX_PREVIEW_CHARS = 120;

const cutTo = (text: string, maxChars: number) => {
  const characters = [...text];
  return characters.length > maxChars ? `${characters.slice(0, maxChars - 1).join('')}…` : text;
};

const sectionSummary = ({ sectionId, title, text, content }: IdentifiedSection) => ({
  section_id: sectionId,
  kind: 'heading' as const,
  title: cutTo(title, MAX_TITLE_CHARS),
  preview: cutTo(content, MAX_PREVIEW_CHARS),
  size: [...text].length,
});

/** The sections of a note from `offset` (a section index), as many as fit the safe read size. */
export function noteSectionPage({ rev, bodyMd }: Note, { offset }: { offset: number }) {
  const header = { contentRev: rev, hasContentOutsideSections: hasContentOutsideSections(bodyMd) };
  const remaining = identifySections(bodyMd).slice(offset).map(sectionSummary);
  const envelopeBytes = serializedBytes({ ...header, sections: [], truncated: true, nextOffset: Number.MAX_SAFE_INTEGER });
  const { items, truncated } = truncateToByteBudget(remaining, NOTE_READ_SAFE_BYTES - envelopeBytes, { bytesBetweenItems: 1 });
  return { ...header, sections: items, ...(truncated ? { truncated, nextOffset: offset + items.length } : {}) };
}
