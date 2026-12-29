import type { DatabaseSync } from 'node:sqlite';
import { countOutcome, type ImportReport } from './importReport.js';
import { maskedLiteralCredentials, withoutLiteralCredentials } from './literalCredentials.js';
import { declaredSecretNamesOf } from './playbookConversion.js';
import type { ImportLedger } from './scapeLedger.js';
import { IMPORT_AUTHOR } from './scapeMappers.js';
import type { ScapePlaybook, ScapeProject } from './scapeSource.js';
import { isLeftAlone, upsertRecord, type RecordValues } from './scapeTarget.js';
import { scapeNotesDateToIso } from './scapeTime.js';

export const playbookArchiveIdOf = (projectId: string) => `${projectId}@scape-playbooks`;
export const playbookArchiveVersionIdOf = (archiveId: string) => `${archiveId}@rev1`;

export interface PlannedPlaybookArchive { id: string; record: RecordValues; extra: { playbookCount: number; nativeCount: number } }

const SHIM_PATHS: Readonly<Record<string, string>> = {
  verify: 'scripts/verify.sh',
  'open-pr': 'scripts/open-pr.sh',
  'dev-servers': '~/Documents/scape-team/openfleet/dev-servers.sh',
  'dev-servers-stop': '~/Documents/scape-team/openfleet/dev-servers-stop.sh',
  'github-issue': '~/Documents/scape-team/openfleet/github-issue.sh',
  'qa-browser': '~/Documents/scape-team/openfleet/qa-browser.sh',
};

const numericEntity = (character: string): string => `&#${character.codePointAt(0)};`;
const LINE_START_BLOCK_MARKER = /^[`#*+|-]/gm;
const LINE_START_ORDERED_ITEM_DOT = /^(\d{1,9})\./gm;

const escapeText = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('@', numericEntity('@'))
    .replace(LINE_START_BLOCK_MARKER, numericEntity)
    .replace(LINE_START_ORDERED_ITEM_DOT, (_, digits: string) => `${digits}${numericEntity('.')}`);
/** Every text of the archive passes here: no literal credential reaches the note. */
const textBlock = (text: string): string => `<pre>${escapeText(maskedLiteralCredentials(text))}</pre>`;

type LexicalNode = { type?: string; text?: string; kind?: string; label?: string; args?: unknown; children?: LexicalNode[] };

function authoringBlocks(node: LexicalNode): string[] {
  if (node.type === 'playbook-inputs') return [];
  if (node.type === 'playbook-step') {
    const stepBody = JSON.stringify({ kind: node.kind, label: node.label, args: withoutLiteralCredentials(node.args) }, null, 2);
    return [textBlock(stepBody)];
  }
  if (typeof node.text === 'string') return [textBlock(node.text)];
  return (node.children ?? []).flatMap(authoringBlocks);
}

function documentBlocks(playbook: ScapePlaybook): string[] {
  try {
    return authoringBlocks((JSON.parse(playbook.lexicalContent) as { root: LexicalNode }).root);
  } catch {
    return [textBlock('Unreadable document.')];
  }
}

function playbookSection(playbook: ScapePlaybook, project: ScapeProject, nativeIds: ReadonlySet<string>): string[] {
  const marker = nativeIds.has(playbook.id) ? 'Also imported as a native playbook, unapproved.' : '[non converti: playbook]';
  const shimPath = project.name.toLowerCase() === 'openfleet' ? SHIM_PATHS[playbook.name] : undefined;
  const replacement = shimPath === undefined ? 'Replacement: follow-up required (no shim configured).' : `Replacement: ${shimPath}`;
  return [textBlock(playbook.name), replacement, marker, ...documentBlocks(playbook), ''];
}

export function planPlaybookArchive(input: { project: ScapeProject; playbooks: ScapePlaybook[]; secretNames: string[]; nativeIds?: ReadonlySet<string> }): PlannedPlaybookArchive | undefined {
  const nativeIds = input.nativeIds ?? new Set<string>();
  if (input.playbooks.length === 0) return undefined;
  const secretNames = [...new Set([...input.secretNames, ...input.playbooks.flatMap((playbook) => declaredSecretNamesOf(playbook) ?? [])])].sort();
  const body = [
    '# Playbooks (ex-Scape)', '',
    'Archived authoring text only: this note is never executed. Run outputs, history and secret values are excluded.', '',
    '## Secrets — to set as environment variables',
    ...secretNames.map(textBlock), '',
    ...input.playbooks.flatMap((playbook) => playbookSection(playbook, input.project, nativeIds)),
  ].join('\n');
  const dates = input.playbooks.map((playbook) => ({ created: scapeNotesDateToIso(playbook.createdAt), updated: scapeNotesDateToIso(playbook.updatedAt) }));
  const createdAt = dates.map((date) => date.created).sort()[0]!;
  const updatedAt = dates.map((date) => date.updated).sort().at(-1)!;
  return {
    id: playbookArchiveIdOf(input.project.id),
    record: { project_id: input.project.id, title: 'Playbooks (ex-Scape)', body_md: body, folder: null, rev: 1, shared: 0, created_at: createdAt, updated_at: updatedAt },
    extra: { playbookCount: input.playbooks.length, nativeCount: nativeIds.size },
  };
}

/** Counts the playbooks of every project; writes their archive note only when the run asks for it, and otherwise leaves a stored one as it is. */
export function writePlaybookArchives(input: { db: DatabaseSync; ledger: ImportLedger; archives: PlannedPlaybookArchive[]; isArchiving: boolean; report: ImportReport }): void {
  const { db, ledger, report } = input;
  for (const archive of input.archives) {
    const counts = report.counts.playbooks;
    counts.expected += archive.extra.playbookCount;
    counts.notConverted += archive.extra.playbookCount - archive.extra.nativeCount;
    if (!input.isArchiving) continue;
    const outcome = upsertRecord(db, { table: 'notes', kind: 'playbook_archive', id: archive.id, record: archive.record, ledger });
    countOutcome(counts, outcome, archive.extra.playbookCount);
    if (isLeftAlone(outcome)) continue;
    const versionRecord = {
      note_id: archive.id, rev: 1, body_md: archive.record.body_md!, author: IMPORT_AUTHOR,
      change_summary: 'playbooks archive', created_at: archive.record.updated_at!,
    };
    const versionOutcome = upsertRecord(db, { table: 'note_versions', kind: 'note_version', id: playbookArchiveVersionIdOf(archive.id), record: versionRecord, ledger });
    report.counts.noteVersions.expected++;
    countOutcome(report.counts.noteVersions, versionOutcome);
    report.counts.noteVersions.notConverted++;
  }
}
