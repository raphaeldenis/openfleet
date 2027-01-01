import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { newId } from '../ids.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { ProjectRepository } from './projectRepository.js';
import { ProjectService } from './projectService.js';

const CLOCK = '2027-01-01T10:00:00.000Z';
const tempDirs = createTempDirTracker();

let projects: ProjectRepository;
let noteRepo: NoteRepository;
let docs: DocsFolderService;
let projectService: ProjectService;
let parentFolder: string;
let oldFolder: string;
let newFolder: string;

const refusalOf = (run: () => unknown): OpenFleetError => {
  try {
    run();
  } catch (error) {
    return error as OpenFleetError;
  }
  throw new Error('expected a refusal');
};

const aProjectWithOneNote = () => {
  const project = projectService.create({ name: 'Zorbulax', docsFolderPath: oldFolder });
  const note = docs.createFileBackedNote({ projectId: project.id, folder: 'specs', title: 'Quenthira plan', bodyMd: 'first draft', author: 'user' });
  return { project, note };
};

beforeEach(() => {
  const db = openDatabase(':memory:');
  projects = new ProjectRepository(db);
  noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => CLOCK, newId });
  docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => CLOCK });
  projectService = new ProjectService({ projects, docs, noteRepo, clock: () => CLOCK, newId });
  parentFolder = realpathSync(tempDirs.make('of-folder-change-'));
  oldFolder = join(parentFolder, 'Zorbulax');
  newFolder = join(parentFolder, 'Quenthira');
  mkdirSync(oldFolder);
});

afterEach(() => tempDirs.removeAll());

describe('ProjectService docs folder change with file-backed notes', () => {
  it('refuses a folder that lacks the note files, then re-points the notes once the files are there', () => {
    const { project, note } = aProjectWithOneNote();
    mkdirSync(newFolder);

    const refusal = refusalOf(() => projectService.update(project.id, { docsFolderPath: newFolder }));

    expect(refusal).toMatchObject({ code: 'docs_folder_notes_unmatched' });
    expect(refusal.message).toContain(': 1.');
    expect(refusal.message).not.toContain(parentFolder);
    expect(readdirSync(newFolder)).toEqual([]);
    expect(projects.get(project.id)?.docsFolderPath).toBe(oldFolder);

    renameSync(oldFolder, newFolder);
    projectService.update(project.id, { docsFolderPath: newFolder });

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note.id]);
    expect(docs.reconcileOnBoot(project.id).escaped).toEqual([]);
    const rewritten = docs.writeThrough(note.id, { bodyMd: 'second draft', expectedRev: note.rev, author: 'user' });
    expect(rewritten.bodyMd).toBe('second draft');
  });

  it('refuses a folder where the note file is a link that leads outside it', () => {
    const { project, note } = aProjectWithOneNote();
    mkdirSync(join(newFolder, 'specs'), { recursive: true });
    const outsideFile = join(parentFolder, 'outside.md');
    writeFileSync(outsideFile, 'elsewhere');
    symlinkSync(outsideFile, join(newFolder, 'specs', basename(note.filePath!)));

    const refusal = refusalOf(() => projectService.update(project.id, { docsFolderPath: newFolder }));

    expect(refusal).toMatchObject({ code: 'docs_folder_notes_unmatched' });
    expect(noteRepo.get(note.id)?.filePath).toBe(note.filePath);
  });

  it('keeps the notes where they are when the import of the new folder fails', () => {
    const { project, note } = aProjectWithOneNote();
    mkdirSync(join(newFolder, 'specs'), { recursive: true });
    mkdirSync(join(newFolder, 'plans'));
    writeFileSync(join(newFolder, 'specs', basename(note.filePath!)), 'first draft');
    const outsideFile = join(parentFolder, 'outside.md');
    writeFileSync(outsideFile, 'elsewhere');
    symlinkSync(outsideFile, join(newFolder, 'plans', 'leak.md'));

    expect(() => projectService.update(project.id, { docsFolderPath: newFolder })).toThrow(/escapes/);

    expect(noteRepo.get(note.id)?.filePath).toBe(note.filePath);
    expect(projects.get(project.id)?.docsFolderPath).toBe(oldFolder);
  });

  it('re-points without a second copy when the same folder is spelled in another letter case', () => {
    const { project, note } = aProjectWithOneNote();
    const lowerCaseFolder = join(parentFolder, 'zorbulax');
    const isFilesystemCaseInsensitive = existsSync(lowerCaseFolder);
    if (!isFilesystemCaseInsensitive) return;

    projectService.update(project.id, { docsFolderPath: lowerCaseFolder });

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note.id]);
    expect(docs.reconcileOnBoot(project.id).escaped).toEqual([]);
  });
});
