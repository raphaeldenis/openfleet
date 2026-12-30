import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { OpenFleetError, type Note } from '@openfleet/shared';
import { z } from 'zod';
import { StaleRevisionError, VersionNotFoundError } from '../notes/noteService.js';
import { addSection, deleteSectionById, planStaleSectionWrite, replaceSection, replaceSectionById, type StaleSectionWritePlan } from '../notes/noteSections.js';
import { noteSectionPage } from './noteSectionPage.js';
import { createNoteToolSupport, type NoteToolDeps } from './noteToolSupport.js';
import { guardedFor, refuse } from './toolResults.js';

export type RegisterNoteVersionToolsDeps = NoteToolDeps;

/** The single switch: `true` refuses a restore without expected_rev as invalid_body. */
export const REQUIRE_EXPECTED_REV_ON_RESTORE = true;

const MISSING_EXPECTED_REV_MESSAGE = 'expected_rev is required to restore a note version: call get_note to read its rev, then pass it as expected_rev.';
// One first try plus three retries after losing the CAS to a concurrent writer, as for append.
const MAX_MERGE_ATTEMPTS = 4;

const STALE_SECTION_ID_HINT = 'Call list_note_sections again, then write with its section_id and contentRev.';

/** One section write, however the caller names the section. */
interface SectionEdit {
  apply: (current: Note) => string;
  /** Absent when a stale write is always refused. */
  planStale?: (bodies: { baseBodyMd: string; currentBodyMd: string }) => StaleSectionWritePlan;
}

// An id is valid only for the revision it was listed with.
const refusedStaleIdWrite = (currentRev: number) =>
  new OpenFleetError('stale_revision', `the note revision is stale, current rev: ${currentRev}.`, { hint: STALE_SECTION_ID_HINT });

const editByHeading = (heading: string, content: string): SectionEdit => ({
  apply: ({ bodyMd }) => replaceSection(bodyMd, heading, content),
  planStale: (bodies) => planStaleSectionWrite({ ...bodies, heading, content }),
});

const editById = (sectionId: string, content: string): SectionEdit => ({
  apply: (current) => replaceSectionById(current, sectionId, content),
});

export function registerNoteVersionTools(server: McpServer, deps: RegisterNoteVersionToolsDeps): void {
  const { notes, noteRepo } = deps;
  const guarded = guardedFor(deps.caller);
  const { author, requireProject, requireOwnNote, requireWritableNote, writeBody, noteSummary } = createNoteToolSupport(deps);

  function requireVersion(noteId: string, rev: number) {
    const version = noteRepo.getVersion(noteId, rev);
    if (!version) throw new VersionNotFoundError(rev);
    return version;
  }

  interface SectionWrite { note: string; edit: SectionEdit; expectedRev: number }

  /** Writes on the expected revision. When the note moved on, a write by heading merges if the target section is untouched and else refuses naming the conflicting sections; a write by id refuses. */
  function writeSectionAgainstExpectedRev(projectId: string, { note, edit, expectedRev }: SectionWrite) {
    let lastRefusal: StaleRevisionError | undefined;
    for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
      const current = requireWritableNote(projectId, note);
      const isOnExpectedRev = current.rev === expectedRev;
      if (isOnExpectedRev) return noteSummary(writeBody(current, { bodyMd: edit.apply(current), expectedRev }));

      if (!edit.planStale) throw refusedStaleIdWrite(current.rev);
      const base = noteRepo.getVersion(note, expectedRev);
      if (!base) throw new StaleRevisionError(current.rev);
      const plan = edit.planStale({ baseBodyMd: base.bodyMd, currentBodyMd: current.bodyMd });
      if (plan.outcome === 'conflict') throw new StaleRevisionError(current.rev, plan.conflictingSections);
      try {
        return { ...noteSummary(writeBody(current, { bodyMd: plan.bodyMd, expectedRev: current.rev })), merged: true };
      } catch (error) {
        if (!(error instanceof StaleRevisionError)) throw error;
        lastRefusal = error;
      }
    }
    throw lastRefusal!;
  }

  server.registerTool('append_to_note', {
    description: 'Append content to the end of a note\'s body; additive and rev-free, always succeeds unless the note is file-backed; returns the new rev (id, title, folder, rev, shared, fileBacked), not the body',
    inputSchema: { note: z.string().min(1), content: z.string() },
  }, async ({ note, content }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      requireWritableNote(scope.projectId, note);
      return noteSummary(notes.append(note, { content, author: author() }));
    });
  });

  server.registerTool('list_note_sections', {
    description: 'The `##` sections of a note in order: {contentRev, hasContentOutsideSections, sections:[{section_id, kind, title, preview, size}]}. '
      + 'A section runs from a `##` heading to the next `#` or `##`; deeper headings stay inside it. size counts its characters, heading line included; title and preview are cut. '
      + 'hasContentOutsideSections is true when the note has content before the first section or under a `#` heading: that content is not editable by section. '
      + 'A section_id is valid only for the contentRev it was listed with: every write to the note changes the ids, so list again before writing. Pass contentRev as expected_rev of update_note_section. '
      + 'A long list is paged: when truncated is true, call again with offset=nextOffset',
    inputSchema: { note: z.string().min(1), offset: z.number().int().min(0).optional() },
  }, async ({ note, offset }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => noteSectionPage(requireOwnNote(scope.projectId, note), { offset: offset ?? 0 }));
  });

  server.registerTool('update_note_section', {
    description: 'Replace the content of a `##` section (send content without the heading line), named by exactly one of heading (the first section with that title) or section_id (from list_note_sections). '
      + 'A section runs from a `##` heading to the next `#` or `##`; replacing it replaces all of that, deeper headings included. '
      + 'A write by section_id never merges: any expected_rev other than the current rev is rejected with stale_revision, so call list_note_sections again. A section_id is valid only for the contentRev it was listed with (every write changes the ids): an id from another revision is refused with nothing written. '
      + 'A write by heading with a stale expected_rev is merged onto the current revision when this section is unchanged since that rev (reply has merged: true); otherwise rejected with stale_revision, the current rev and the conflicting section titles. Returns the new rev (id, title, folder, rev, shared, fileBacked), not the body',
    inputSchema: { note: z.string().min(1), heading: z.string().min(1).optional(), section_id: z.string().min(1).optional(), content: z.string(), expected_rev: z.number().int() },
  }, async ({ note, heading, section_id, content, expected_rev }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    const namesExactlyOneTarget = (heading === undefined) !== (section_id === undefined);
    if (!namesExactlyOneTarget) return refuse('invalid_body', 'pass exactly one of heading or section_id');
    const edit = section_id === undefined ? editByHeading(heading!, content) : editById(section_id, content);
    return guarded(() => writeSectionAgainstExpectedRev(scope.projectId, { note, edit, expectedRev: expected_rev }));
  });

  server.registerTool('add_note_section', {
    description: 'Add a new `##` section at the end of a note (send content without the heading line), even when a section already has that title; use append_to_note or update_note_section to write into an existing one. '
      + 'Needs no rev; content that would change the section structure is refused. Returns the new rev (id, title, folder, rev, shared, fileBacked), not the body',
    inputSchema: { note: z.string().min(1), heading: z.string().min(1), content: z.string() },
  }, async ({ note, heading, content }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const current = requireWritableNote(scope.projectId, note);
      return noteSummary(writeBody(current, { bodyMd: addSection(current.bodyMd, heading, content), expectedRev: current.rev }));
    });
  });

  server.registerTool('delete_note_section', {
    description: 'Delete one `##` section of a note, named by section_id (from list_note_sections): its heading line and everything up to the next `#` or `##`, deeper headings included. Every other byte stays. '
      + 'Never merges: any expected_content_rev other than the current rev is rejected with stale_revision, and an id of another revision is refused, both with nothing written; call list_note_sections again. '
      + 'The deleted text stays in the note\'s version history. Returns the new rev (id, title, folder, rev, shared, fileBacked), not the body',
    inputSchema: { note: z.string().min(1), section_id: z.string().min(1), expected_content_rev: z.number().int() },
  }, async ({ note, section_id, expected_content_rev }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const current = requireWritableNote(scope.projectId, note);
      if (current.rev !== expected_content_rev) throw refusedStaleIdWrite(current.rev);
      return noteSummary(writeBody(current, { bodyMd: deleteSectionById(current, section_id), expectedRev: expected_content_rev }));
    });
  });

  server.registerTool('get_note_version', {
    description: 'The full body of one past revision of a note',
    inputSchema: { note: z.string().min(1), rev: z.number().int() },
  }, async ({ note, rev }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      requireOwnNote(scope.projectId, note);
      return requireVersion(note, rev);
    });
  });

  server.registerTool('list_note_versions', {
    description: 'A note\'s revision history (id, rev, author, createdAt) — no bodies, use get_note_version for one',
    inputSchema: { note: z.string().min(1) },
  }, async ({ note }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      requireOwnNote(scope.projectId, note);
      return { versions: noteRepo.listVersionSummaries(note) };
    });
  });

  server.registerTool('restore_note_version', {
    description: 'Restore a note to a past revision\'s body — a new, forward revision, never a rewrite of history; rejected with stale_revision and the current rev if expected_rev is stale; expected_rev is required (call get_note, pass its rev), omitting it is refused with invalid_body; returns the new rev (id, title, folder, rev, shared, fileBacked), not the body',
    inputSchema: { note: z.string().min(1), rev: z.number().int(), expected_rev: z.number().int().optional() },
  }, async ({ note, rev, expected_rev }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const current = requireWritableNote(scope.projectId, note);
      const target = requireVersion(note, rev);
      const isMissingExpectedRev = expected_rev === undefined;
      if (isMissingExpectedRev && REQUIRE_EXPECTED_REV_ON_RESTORE) throw new OpenFleetError('invalid_body', MISSING_EXPECTED_REV_MESSAGE);
      return noteSummary(writeBody(current, { bodyMd: target.bodyMd, expectedRev: expected_rev ?? current.rev, source: 'restore' }));
    });
  });
}
