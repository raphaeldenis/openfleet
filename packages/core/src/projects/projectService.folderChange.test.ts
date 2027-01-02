import { chmodSync, existsSync,mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Note, NoteFolder } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { refusalOf } from './refusalOf.testkit.js';

const CLOCK = '2027-01-01T10:00:00.000Z';
const tempDirs = createTempDirTracker();
const isRoot = process.getuid?.() === 0;

const isFilesystemCaseInsensitive = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'of-case-probe-'));
  const isInsensitive = existsSync(probe.toUpperCase());
  rmSync(probe, { recursive: true });
  return isInsensitive;
})();

const isFilesystemNormalizationInsensitive = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'of-form-probe-\u00e9-'));
  const isInsensitive = existsSync(probe.normalize('NFD'));
  rmSync(probe, { recursive: true });
  return isInsensitive;
})();

let projects: ProjectRepository;
let noteRepo: NoteRepository;
let docs: DocsFolderService;
let projectService: ProjectService;
let parentFolder: string;
let oldFolder: string;
let newFolder: string;

const aProject = () => projectService.create({ name: 'Zorbulax', docsFolderPath: oldFolder });

const aNote = (projectId: string, { title = 'Quenthira plan', folder = 'specs' as NoteFolder } = {}) =>
  docs.createFileBackedNote({ projectId, folder, title, bodyMd: 'first draft', author: 'user' });

const aProjectWithOneNote = () => {
  const project = aProject();
  return { project, note: aNote(project.id) };
};

const pathUnder = (root: string, note: Note) => join(root, note.folder!, basename(note.filePath!));

const copyIntoNewFolder = (note: Note, body = 'first draft') => {
  mkdirSync(join(newFolder, note.folder!), { recursive: true });
  writeFileSync(pathUnder(newFolder, note), body);
};

const storedPathOf = (note: Note) => noteRepo.get(note.id)?.filePath;

const moveToNewFolder = (projectId: string) => projectService.update(projectId, { docsFolderPath: newFolder });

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

afterEach(() => {
  vi.restoreAllMocks();
  tempDirs.removeAll();
});

describe('ProjectService docs folder change with file-backed notes', () => {
  it('refuses a folder that lacks the note files, then re-points the notes once the files are there', () => {
    const { project, note } = aProjectWithOneNote();
    mkdirSync(newFolder);

    const refusal = refusalOf(() => moveToNewFolder(project.id));

    expect(refusal).toMatchObject({ code: 'docs_folder_notes_unmatched' });
    expect(refusal.message).toContain(': 1.');
    expect(refusal.message).not.toContain(parentFolder);
    expect(refusal.options.hint).toBe('copy the content of the old docs folder into the new one, subfolders included, then try again.');
    expect(readdirSync(newFolder)).toEqual([]);
    expect(projects.get(project.id)?.docsFolderPath).toBe(oldFolder);

    rmSync(newFolder, { recursive: true });
    renameSync(oldFolder, newFolder);
    moveToNewFolder(project.id);

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note.id]);
    expect(docs.reconcileOnBoot(project.id).escaped).toEqual([]);
    const rewritten = docs.writeThrough(note.id, { bodyMd: 'second draft', expectedRev: note.rev, author: 'user' });
    expect(rewritten.bodyMd).toBe('second draft');
  });

  it('refuses the change when only one of two notes has its file in the new folder', () => {
    const { project, note } = aProjectWithOneNote();
    const other = aNote(project.id, { title: 'Other plan' });
    copyIntoNewFolder(note);

    const refusal = refusalOf(() => moveToNewFolder(project.id));

    expect(refusal.message).toContain(': 1.');
    expect([storedPathOf(note), storedPathOf(other)]).toEqual([note.filePath, other.filePath]);
  });

  it('counts every note without a file', () => {
    const { project } = aProjectWithOneNote();
    aNote(project.id, { title: 'Other plan' });
    mkdirSync(newFolder);

    const refusal = refusalOf(() => moveToNewFolder(project.id));

    expect(refusal.message).toContain(': 2.');
  });

  it('re-points every note, in each docs subfolder', () => {
    const { project, note } = aProjectWithOneNote();
    const other = aNote(project.id, { title: 'Other plan', folder: 'plans' });
    copyIntoNewFolder(note);
    copyIntoNewFolder(other);

    moveToNewFolder(project.id);

    expect([storedPathOf(note), storedPathOf(other)]).toEqual([pathUnder(newFolder, note), pathUnder(newFolder, other)]);
  });

  it('leaves a note whose target a duplicate already holds, re-points the others and logs how many stayed', () => {
    const { project, note } = aProjectWithOneNote();
    const other = aNote(project.id, { title: 'Other plan' });
    copyIntoNewFolder(note);
    docs.attachFolder(project.id, newFolder);
    copyIntoNewFolder(other);
    const idsBefore = noteRepo.list(project.id).map((listed) => listed.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    moveToNewFolder(project.id);

    expect(storedPathOf(other)).toBe(pathUnder(newFolder, other));
    expect(storedPathOf(note)).toBe(note.filePath);
    expect(() => docs.writeThrough(note.id, { bodyMd: 'x', expectedRev: note.rev, author: 'user' })).toThrow(/escapes/);
    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual(idsBefore);
    const logged = warn.mock.calls.flat().join('\n');
    expect(logged).toContain('notes left where they were: 1');
    expect(logged).not.toContain(parentFolder);
  });

  describe('when several notes aim at one free file', () => {
    const aStaleTwinOf = (note: Note, storedFolder: string) => {
      const twin = aNote(note.projectId, { title: `Twin in ${basename(storedFolder)}` });
      const twinPath = pathUnder(storedFolder, note);
      rmSync(twin.filePath!);
      noteRepo.setFilePath(twin.id, twinPath);
      return { id: twin.id, filePath: twinPath };
    };
    const idsOf = (projectId: string) => noteRepo.list(projectId).map((listed) => listed.id);

    it('re-points the only one under the project folder, once the folder has moved', () => {
      const { project, note } = aProjectWithOneNote();
      const stale = aStaleTwinOf(note, join(parentFolder, 'Earlier'));
      const idsBefore = idsOf(project.id);
      renameSync(oldFolder, newFolder);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect([storedPathOf(note), noteRepo.get(stale.id)?.filePath]).toEqual([pathUnder(newFolder, note), stale.filePath]);
      expect(docs.writeThrough(note.id, { bodyMd: 'second draft', expectedRev: note.rev, author: 'user' }).bodyMd).toBe('second draft');
      expect(idsOf(project.id)).toEqual(idsBefore);
      expect(warn.mock.calls.flat().join('\n')).toContain('notes left where they were: 1');
    });

    it('re-points the only one whose file is under the project folder when the folder is copied', () => {
      const { project, note } = aProjectWithOneNote();
      aStaleTwinOf(note, join(parentFolder, 'Earlier'));
      copyIntoNewFolder(note);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it.each([
      { link: 'a link leading outside', isTargetThere: true },
      { link: 'a dead link', isTargetThere: false },
    ])('does not count as under the folder a note that is there only through $link', ({ isTargetThere }) => {
      const { project, note } = aProjectWithOneNote();
      const outsideFile = join(parentFolder, 'outside.md');
      if (isTargetThere) writeFileSync(outsideFile, 'elsewhere');
      const linked = aStaleTwinOf(note, join(oldFolder, 'linked'));
      mkdirSync(join(oldFolder, 'linked', 'specs'), { recursive: true });
      symlinkSync(outsideFile, linked.filePath);
      copyIntoNewFolder(note);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it.skipIf(isRoot).each([
      { locked: 'the folder of the file', lockedFolder: join('locked', 'specs') },
      { locked: 'a folder above it', lockedFolder: 'locked' },
    ])('counts a note as not under the project folder when $locked is unreadable', ({ lockedFolder }) => {
      const { project, note } = aProjectWithOneNote();
      const unreadable = aStaleTwinOf(note, join(oldFolder, 'locked'));
      mkdirSync(join(oldFolder, 'locked', 'specs'), { recursive: true });
      writeFileSync(unreadable.filePath, 'first draft');
      copyIntoNewFolder(note);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      chmodSync(join(oldFolder, lockedFolder), 0o000);

      try {
        moveToNewFolder(project.id);
      } finally {
        chmodSync(join(oldFolder, lockedFolder), 0o755);
      }

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it.skipIf(isRoot)('counts a missing note as not under the project folder when its folder cannot be listed', () => {
      const { project, note } = aProjectWithOneNote();
      aStaleTwinOf(note, join(oldFolder, 'unlisted'));
      const unlistedFolder = join(oldFolder, 'unlisted', 'specs');
      mkdirSync(unlistedFolder, { recursive: true });
      copyIntoNewFolder(note);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      chmodSync(unlistedFolder, 0o100);

      try {
        moveToNewFolder(project.id);
      } finally {
        chmodSync(unlistedFolder, 0o755);
      }

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it('compares the stored paths when only the note files have moved out of the listed folder', () => {
      const { project, note } = aProjectWithOneNote();
      aStaleTwinOf(note, join(parentFolder, 'Earlier'));
      mkdirSync(join(newFolder, 'specs'), { recursive: true });
      renameSync(note.filePath!, pathUnder(newFolder, note));
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it('probes no folder when another note already holds the file', () => {
      const { project, note } = aProjectWithOneNote();
      const stale = aStaleTwinOf(note, join(parentFolder, 'Earlier'));
      copyIntoNewFolder(note);
      docs.attachFolder(project.id, newFolder);
      const existsSpy = vi.spyOn(nodeDocsFolderFs, 'existsSync');
      const realpathSpy = vi.spyOn(nodeDocsFolderFs, 'realpathSync');
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      const probed = [...existsSpy.mock.calls, ...realpathSpy.mock.calls].map(([path]) => path);
      expect(probed).not.toContain(note.filePath);
      expect(probed).not.toContain(stale.filePath);
    });

    it('reads a project folder stored through a link', () => {
      const linkToFolder = join(parentFolder, 'Link');
      symlinkSync(oldFolder, linkToFolder);
      const project = projectService.create({ name: 'Zorbulax', docsFolderPath: linkToFolder });
      const note = aNote(project.id);
      aStaleTwinOf(note, join(parentFolder, 'Earlier'));
      copyIntoNewFolder(note);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it.each([
      { situation: 'a neighbour folder shares the prefix', twinFolder: 'Zorbulax-bis', storedFolder: 'Zorbulax' },
      { situation: 'the stored folder has redundant slashes', twinFolder: 'Earlier', storedFolder: '/Zorbulax' },
    ])('compares the stored paths of a moved folder when $situation', ({ twinFolder, storedFolder }) => {
      const { project, note } = aProjectWithOneNote();
      aStaleTwinOf(note, join(parentFolder, twinFolder));
      projects.update(project.id, { docsFolderPath: `${parentFolder}/${storedFolder}` });
      renameSync(oldFolder, newFolder);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    });

    it.each([
      { situation: 'none is under the project folder', folders: ['Earlier', 'Older'] },
      { situation: 'two are under the project folder', folders: ['Zorbulax/first', 'Zorbulax/second'] },
    ])('re-points none and says how many stayed when $situation', ({ folders }) => {
      const { project, note } = aProjectWithOneNote();
      const twins = folders.map((folder) => aStaleTwinOf(note, join(parentFolder, folder)));
      noteRepo.delete(note.id);
      copyIntoNewFolder(note);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      moveToNewFolder(project.id);

      expect(twins.map((twin) => noteRepo.get(twin.id)?.filePath)).toEqual(twins.map((twin) => twin.filePath));
      // The file no note holds is imported as one more note.
      expect(idsOf(project.id)).toHaveLength(3);
      expect(warn.mock.calls.flat().join('\n')).toContain('notes left where they were: 2');
    });
  });

  it('leaves a note whose target a note of another project holds', () => {
    const { project, note } = aProjectWithOneNote();
    const holderFolder = join(parentFolder, 'Holder');
    mkdirSync(holderFolder);
    const holder = projectService.create({ name: 'Holder', docsFolderPath: holderFolder });
    const held = aNote(holder.id, { title: 'Held' });
    copyIntoNewFolder(note);
    noteRepo.setFilePath(held.id, pathUnder(newFolder, note));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    moveToNewFolder(project.id);

    expect(storedPathOf(note)).toBe(note.filePath);
    expect(storedPathOf(held)).toBe(pathUnder(newFolder, note));
  });

  it('refuses the parent of the old folder while it holds no file at the place of the note', () => {
    const { project, note } = aProjectWithOneNote();

    const refusal = refusalOf(() => projectService.update(project.id, { docsFolderPath: parentFolder }));

    expect(refusal).toMatchObject({ code: 'docs_folder_notes_unmatched' });
    expect(storedPathOf(note)).toBe(note.filePath);
  });

  it('refuses a folder inside the old one until the note file is there, then re-points to it', () => {
    const { project, note } = aProjectWithOneNote();
    const innerFolder = join(oldFolder, 'nested');
    mkdirSync(join(innerFolder, 'specs'), { recursive: true });

    const refusal = refusalOf(() => projectService.update(project.id, { docsFolderPath: innerFolder }));
    writeFileSync(pathUnder(innerFolder, note), 'first draft');
    projectService.update(project.id, { docsFolderPath: innerFolder });

    expect(refusal).toMatchObject({ code: 'docs_folder_notes_unmatched' });
    expect(storedPathOf(note)).toBe(pathUnder(innerFolder, note));
    expect(noteRepo.list(project.id)).toHaveLength(1);
  });

  it('counts a note left over from an earlier docs folder', () => {
    const { project, note } = aProjectWithOneNote();
    const leftover = aNote(project.id, { title: 'Leftover' });
    noteRepo.setFilePath(leftover.id, join(parentFolder, 'Earlier', 'specs', 'leftover.md'));
    copyIntoNewFolder(note);

    const refusal = refusalOf(() => moveToNewFolder(project.id));

    expect(refusal.message).toContain(': 1.');
  });

  it('never refuses the folder the project keeps, reached under another spelling', () => {
    const { project, note } = aProjectWithOneNote();
    noteRepo.setFilePath(note.id, join(parentFolder, 'Earlier', 'specs', 'gone.md'));
    const linkToFolder = join(parentFolder, 'Link');
    symlinkSync(oldFolder, linkToFolder);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    projectService.update(project.id, { docsFolderPath: linkToFolder });

    expect(projects.get(project.id)?.docsFolderPath).toBe(linkToFolder);
    expect(warn.mock.calls.flat().join('\n')).toContain('notes left where they were: 1');
  });

  it('re-points to a parent folder that holds the note file', () => {
    const { project, note } = aProjectWithOneNote();
    mkdirSync(join(parentFolder, 'specs'));
    writeFileSync(pathUnder(parentFolder, note), 'first draft');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    projectService.update(project.id, { docsFolderPath: parentFolder });

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note.id]);
    expect(storedPathOf(note)).toBe(pathUnder(parentFolder, note));
    expect(warn).not.toHaveBeenCalled();
  });

  it.skipIf(!isFilesystemNormalizationInsensitive)('finds an accented file name that the new folder writes decomposed', () => {
    const composedName = 'r\u00e9sum\u00e9.md';
    const decomposedName = composedName.normalize('NFD');
    mkdirSync(join(oldFolder, 'specs'));
    writeFileSync(join(oldFolder, 'specs', composedName), 'first draft');
    const project = aProject();
    const [note] = noteRepo.list(project.id);
    mkdirSync(join(newFolder, 'specs'), { recursive: true });
    writeFileSync(join(newFolder, 'specs', decomposedName), 'first draft');

    moveToNewFolder(project.id);

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note!.id]);
    expect(storedPathOf(note!)).toBe(join(newFolder, 'specs', decomposedName));
  });

  it('touches no note when the stored path differs from the sent one by redundant slashes only', () => {
    const { project, note } = aProjectWithOneNote();
    const earlierPath = join(parentFolder, 'Earlier', 'specs', basename(note.filePath!));
    noteRepo.setFilePath(note.id, earlierPath);
    projects.update(project.id, { docsFolderPath: `${parentFolder}//Zorbulax` });

    projectService.update(project.id, { docsFolderPath: oldFolder });

    expect(storedPathOf(note)).toBe(earlierPath);
  });

  it('touches no note when the folder sent is the stored one', () => {
    const { project, note } = aProjectWithOneNote();
    const earlierPath = join(parentFolder, 'Earlier', 'specs', basename(note.filePath!));
    noteRepo.setFilePath(note.id, earlierPath);

    projectService.update(project.id, { name: 'Renamed', docsFolderPath: oldFolder });

    expect(storedPathOf(note)).toBe(earlierPath);
    // The file left in the folder is held by no note, so the import still takes it.
    expect(noteRepo.list(project.id)).toHaveLength(2);
  });

  it('keeps the earlier versions of a re-pointed note', () => {
    const { project, note } = aProjectWithOneNote();
    docs.writeThrough(note.id, { bodyMd: 'second draft', expectedRev: note.rev, author: 'user' });
    const versionsBefore = noteRepo.listVersions(note.id);
    copyIntoNewFolder(note, 'second draft');

    moveToNewFolder(project.id);

    expect(storedPathOf(note)).toBe(pathUnder(newFolder, note));
    expect(noteRepo.listVersions(note.id)).toEqual(versionsBefore);
  });

  it('applies the content of a different file as a disk revision', () => {
    const { project, note } = aProjectWithOneNote();
    copyIntoNewFolder(note, 'replaced content');

    moveToNewFolder(project.id);
    const report = docs.reconcileOnBoot(project.id);

    expect(report.applied).toEqual([note.id]);
    expect(noteRepo.get(note.id)?.bodyMd).toBe('replaced content');
    expect(noteRepo.listVersions(note.id).map((version) => version.author)).toContain('disk');
  });

  it('refuses a folder where the note file is a link that leads outside it', () => {
    const { project, note } = aProjectWithOneNote();
    mkdirSync(join(newFolder, 'specs'), { recursive: true });
    const outsideFile = join(parentFolder, 'outside.md');
    writeFileSync(outsideFile, 'elsewhere');
    symlinkSync(outsideFile, pathUnder(newFolder, note));

    const refusal = refusalOf(() => moveToNewFolder(project.id));

    expect(refusal).toMatchObject({ code: 'docs_folder_notes_unmatched' });
    expect(storedPathOf(note)).toBe(note.filePath);
  });

  it('keeps the notes where they are when the import of the new folder fails', () => {
    const { project, note } = aProjectWithOneNote();
    copyIntoNewFolder(note);
    mkdirSync(join(newFolder, 'plans'));
    const outsideFile = join(parentFolder, 'outside.md');
    writeFileSync(outsideFile, 'elsewhere');
    symlinkSync(outsideFile, join(newFolder, 'plans', 'leak.md'));

    expect(() => moveToNewFolder(project.id)).toThrow(/escapes/);

    expect(storedPathOf(note)).toBe(note.filePath);
    expect(projects.get(project.id)?.docsFolderPath).toBe(oldFolder);
  });

  it.skipIf(!isFilesystemCaseInsensitive)('re-points without a second copy when the same folder is spelled in another letter case', () => {
    const { project, note } = aProjectWithOneNote();

    projectService.update(project.id, { docsFolderPath: join(parentFolder, 'zorbulax') });

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note.id]);
    expect(docs.reconcileOnBoot(project.id).escaped).toEqual([]);
  });

  it.skipIf(!isFilesystemCaseInsensitive)('makes no second copy of a note whose file changes letter case in the new folder', () => {
    const { project, note } = aProjectWithOneNote();
    const renamedFile = join(newFolder, 'specs', basename(note.filePath!).toUpperCase().replace(/MD$/, 'md'));
    mkdirSync(join(newFolder, 'specs'), { recursive: true });
    writeFileSync(renamedFile, 'first draft');

    moveToNewFolder(project.id);

    expect(noteRepo.list(project.id).map((listed) => listed.id)).toEqual([note.id]);
    expect(storedPathOf(note)).toBe(renamedFile);
  });
});
