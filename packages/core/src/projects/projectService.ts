import { OpenFleetError, projectNoteTitle, renderProjectNote, type CreateProjectRequest, type NoteFolder, type ProjectProfile, type UpdateProjectRequest } from '@openfleet/shared';
import { unrunnableReasonOf } from '../git/postCreateHook.js';
import { log } from '../logger.js';
import type { DocsFolderService, NoteRepoint } from '../notes/docsFolderService.js';
import type { DocsRootSettings } from '../notes/docsRootSettings.js';
import type { NoteRepository } from '../notes/noteRepository.js';
import { withoutRedundantSlashes } from '../notes/redundantSlashes.js';
import { nodeDocsFolderIdentity, type DocsFolderIdentity } from './docsFolderIdentity.js';
import { ProjectNotFoundError } from './projectErrors.js';
import type { ProjectPatch, ProjectRecord, ProjectRepository } from './projectRepository.js';

const UNRUNNABLE_SCRIPT_MESSAGE = {
  not_found: 'the post-create script must be an absolute path to an existing file.',
  not_executable: 'the post-create script is not executable.',
  unsafe_permissions: 'the post-create script must be owned by the daemon user and must not be writable by group or others. Its directory must not be writable by others.',
} as const;

// The docs folder import scans only the four docs subfolders; `specs` is the closest to a project card.
const PROJECT_NOTE_FOLDER: NoteFolder = 'specs';
const PROJECT_NOTE_AUTHOR = 'onboarding';

interface NoteChange {
  repoints: NoteRepoint[];
  /** File-backed notes that do not reach the file they aim at. */
  leftCount: number;
}
const NO_NOTE_CHANGE: NoteChange = { repoints: [], leftCount: 0 };

export interface ProjectServiceDeps {
  projects: ProjectRepository;
  docs: Pick<DocsFolderService, 'prepareFolder' | 'checkFolder' | 'ensureLayout' | 'planNoteRepoint' | 'repointNotes' | 'runAtomically' | 'attachFolder' | 'createFileBackedNote'>;
  noteRepo: Pick<NoteRepository, 'list' | 'delete'>;
  /** Creates the folder of a new project under the docs root; without it a new project needs an existing folder. */
  docsRoot?: Pick<DocsRootSettings, 'ensureProjectFolder' | 'refuseDotSegments'>;
  /** Tells whether two paths reach the same directory; defaults to comparing the device and inode. */
  folderIdentity?: DocsFolderIdentity;
  clock: () => string;
  newId: () => string;
  /** Called after a project gets a docs folder (on create or on change), so the daemon can reconcile and watch it. */
  onDocsFolderSet?: (projectId: string) => void;
  /** Called with the project id after a refused creation has deleted the project; the daemon stops watching the folder of that project. */
  onProjectForgotten?: (projectId: string) => void;
}

/** A project note matches by title, or by a first line that spells the title in any letter case and with any line end. */
function isProjectNote(note: { title: string; bodyMd: string }, title: string): boolean {
  const normalisedTitle = title.toLowerCase();
  const firstLine = note.bodyMd.split(/\r?\n/, 1)[0]!.toLowerCase();
  return note.title.toLowerCase() === normalisedTitle || firstLine === `# ${normalisedTitle}`;
}

/**
 * Creates projects and sets their docs folder. A folder is accepted only when it is an absolute, writable directory
 * whose docs subfolders stay inside it; the notes already in it are imported. A refused request changes nothing.
 */
export class ProjectService {
  private readonly folderIdentity: DocsFolderIdentity;

  constructor(private readonly deps: ProjectServiceDeps) {
    this.folderIdentity = deps.folderIdentity ?? nodeDocsFolderIdentity;
  }

  create(request: CreateProjectRequest): ProjectRecord {
    const { profile } = request;
    const docsFolderPath = request.docsFolderPath === undefined ? undefined : withoutRedundantSlashes(request.docsFolderPath);
    if (docsFolderPath !== undefined) {
      this.refuseFolderOfAnotherProject({ docsFolderPath });
      this.prepareNewProjectFolder(docsFolderPath);
    }
    const record: ProjectRecord = { id: this.deps.newId(), name: request.name, docsFolderPath: docsFolderPath ?? null, createdAt: this.deps.clock() };
    this.deps.projects.insert(record);
    if (docsFolderPath !== undefined) this.importNotesOrForget(record, docsFolderPath);
    if (profile !== undefined) this.writeProjectNoteOrForget(record, profile);
    return record;
  }

  /** A missing folder under the docs root is created first; whatever then stands at the path must pass the docs folder checks. */
  private prepareNewProjectFolder(docsFolderPath: string): void {
    this.deps.docsRoot?.ensureProjectFolder(docsFolderPath);
    this.deps.docs.prepareFolder(docsFolderPath);
  }

  update(projectId: string, patch: UpdateProjectRequest): ProjectRecord {
    const current = this.requireProject(projectId);
    const docsFolderPath = patch.docsFolderPath === undefined ? undefined : withoutRedundantSlashes(patch.docsFolderPath);
    const hookSetting = this.acceptedHookSetting(current, patch);
    if (docsFolderPath !== undefined) this.deps.docsRoot?.refuseDotSegments(docsFolderPath);
    const { repoints, leftCount } = docsFolderPath === undefined ? NO_NOTE_CHANGE : this.acceptFolderChange(current, docsFolderPath);
    const normalisedPatch = docsFolderPath === undefined ? patch : { ...patch, docsFolderPath };
    this.deps.docs.runAtomically(() => {
      this.deps.docs.repointNotes(repoints);
      if (docsFolderPath !== undefined) this.deps.docs.attachFolder(projectId, docsFolderPath);
      this.deps.projects.update(projectId, { ...normalisedPatch, ...hookSetting });
    });
    if (leftCount > 0) log('warn', `docs folder change: file-backed notes left where they were: ${leftCount}.`);
    if (docsFolderPath !== undefined) this.deps.onDocsFolderSet?.(projectId);
    return this.requireProject(projectId);
  }

  /** The hook script and timeout the patch leaves behind: a script that cannot run is refused, a cleared script takes its timeout with it. */
  private acceptedHookSetting(current: ProjectRecord, patch: UpdateProjectRequest): Pick<ProjectPatch, 'postCreateHookScript' | 'postCreateHookTimeoutSeconds'> {
    const { postCreateHookScript, postCreateHookTimeoutSeconds } = patch;
    const touchesHook = postCreateHookScript !== undefined || postCreateHookTimeoutSeconds !== undefined;
    if (!touchesHook) return {};
    const script = postCreateHookScript === undefined ? current.postCreateHookScript ?? null : postCreateHookScript;
    const currentTimeout = current.postCreateHookTimeoutSeconds ?? null;
    if (script !== null && postCreateHookScript !== undefined) this.requireRunnableScript(script);
    const isScriptCleared = script === null;
    const timeout = isScriptCleared ? null : postCreateHookTimeoutSeconds === undefined ? currentTimeout : postCreateHookTimeoutSeconds;
    const isTimeoutWithoutScript = isScriptCleared && postCreateHookTimeoutSeconds !== undefined && postCreateHookTimeoutSeconds !== null;
    if (isTimeoutWithoutScript) throw new OpenFleetError('invalid_body', 'a post-create timeout needs a post-create script.');
    return { postCreateHookScript: script, postCreateHookTimeoutSeconds: timeout };
  }

  private requireRunnableScript(script: string): void {
    const reason = unrunnableReasonOf(script);
    if (reason) throw new OpenFleetError('invalid_body', UNRUNNABLE_SCRIPT_MESSAGE[reason]);
  }

  private isSameFolder(docsFolderPath: string, otherDocsFolderPath: string | null): boolean {
    if (otherDocsFolderPath === null) return false;
    const identity = this.folderIdentity(docsFolderPath);
    return identity !== null && identity === this.folderIdentity(otherDocsFolderPath);
  }

  /** Two projects never get the same folder: the refusal names the project that holds it. Folders already shared are left alone. */
  private refuseFolderOfAnotherProject({ docsFolderPath, exceptProjectId }: { docsFolderPath: string; exceptProjectId?: string }): void {
    const holder = this.deps.projects.list().find((project) => project.id !== exceptProjectId && project.docsFolderPath !== null && this.isSameFolder(docsFolderPath, project.docsFolderPath));
    if (holder === undefined) return;
    throw new OpenFleetError('docs_folder_already_used', `the docs folder is already the folder of the project "${holder.name}".`, {
      hint: 'pick another folder, or move the notes of that project first.',
    });
  }

  /**
   * A project keeps the folder it has, even a shared one; only a different folder must be free. A different folder must
   * also hold the file of every file-backed note, and a refusal writes nothing into it. The stored path sent again
   * re-points no note.
   */
  private acceptFolderChange(current: ProjectRecord, docsFolderPath: string): NoteChange {
    const isFolderKept = this.isSameFolder(docsFolderPath, current.docsFolderPath);
    if (!isFolderKept) this.refuseFolderOfAnotherProject({ docsFolderPath, exceptProjectId: current.id });
    const realDocsFolderPath = this.deps.docs.checkFolder(docsFolderPath);
    const isPathUnchanged = current.docsFolderPath !== null && withoutRedundantSlashes(current.docsFolderPath) === docsFolderPath;
    const noteChange = isPathUnchanged ? NO_NOTE_CHANGE : this.planNoteChange(current, { realDocsFolderPath, isFolderKept });
    this.deps.docs.ensureLayout(realDocsFolderPath);
    return noteChange;
  }

  private planNoteChange(current: ProjectRecord, { realDocsFolderPath, isFolderKept }: { realDocsFolderPath: string; isFolderKept: boolean }): NoteChange {
    const { repoints, unmatchedCount, heldCount } = this.deps.docs.planNoteRepoint(current.id, { realDocsFolderPath, currentDocsFolderPath: current.docsFolderPath });
    const isLosingNotes = !isFolderKept && unmatchedCount > 0;
    if (isLosingNotes) this.refuseUnmatchedNotes(unmatchedCount);
    return { repoints, leftCount: unmatchedCount + heldCount };
  }

  private refuseUnmatchedNotes(unmatchedCount: number): never {
    throw new OpenFleetError('docs_folder_notes_unmatched', `file-backed notes without a file in the new docs folder: ${unmatchedCount}.`, {
      hint: 'copy the content of the old docs folder into the new one, subfolders included, then try again.',
    });
  }

  /** The row must exist for the notes to point at it, so a refused import removes the row it just made. */
  private importNotesOrForget(record: ProjectRecord, docsFolderPath: string): void {
    try {
      this.deps.docs.attachFolder(record.id, docsFolderPath);
    } catch (error) {
      this.forgetProject(record.id);
      throw error;
    }
    this.deps.onDocsFolderSet?.(record.id);
  }

  /** A project note already in the folder (imported from it) is kept as written; a refused write removes the project, so no half-set-up project stays. */
  private writeProjectNoteOrForget(record: ProjectRecord, profile: ProjectProfile): void {
    const { name, id: projectId } = record;
    const title = projectNoteTitle(name);
    const isAlreadyWritten = this.deps.noteRepo.list(projectId).some((note) => isProjectNote(note, title));
    if (isAlreadyWritten) return;
    try {
      this.deps.docs.createFileBackedNote({ projectId, folder: PROJECT_NOTE_FOLDER, title, bodyMd: renderProjectNote({ name, ...profile }), author: PROJECT_NOTE_AUTHOR });
    } catch (error) {
      this.forgetProject(projectId);
      throw error;
    }
  }

  /** Deletes every note of the project (they point at its row), then the row, then reports the project to `onProjectForgotten`. */
  private forgetProject(projectId: string): void {
    for (const note of this.deps.noteRepo.list(projectId)) this.deps.noteRepo.delete(note.id);
    this.deps.projects.delete(projectId);
    this.deps.onProjectForgotten?.(projectId);
  }

  private requireProject(projectId: string): ProjectRecord {
    const project = this.deps.projects.get(projectId);
    if (!project) throw new ProjectNotFoundError(projectId);
    return project;
  }
}
