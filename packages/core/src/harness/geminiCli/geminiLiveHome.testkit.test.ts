import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createTestWorkspace } from './geminiCli.testkit.js';
import {
  AGENT_SESSION_MARKERS, CODEX_SESSION_MARKERS_UNKNOWN, REFUSAL_CI, REFUSAL_EXPLICIT_VARIABLE_MISSING, REFUSAL_FOLDER_NOT_INSPECTABLE, REFUSAL_NOT_A_TERMINAL,
  REFUSAL_LOGIN_ABSENT, REFUSAL_ROOT_NOT_PLAIN, createPrivateTemporaryDirectory, describeChangeBetween, filesHoldingTheText, outcomeOfTheTurn, refuseAnAbsentLoginRoot, refuseARootThatIsNotAPlainFolder,
  refuseUnlessItIsASafeInteractiveRun, snapshotOfTheRootEntries, snapshotOfTheRoots, verdictOfTheLoginLink,
} from './geminiLiveHome.testkit.js';
import { GEMINI_LIVE_VARIABLE } from '../../testSetup/liveTestExclusion.testkit.js';

const ENTRY_NAME_CANARY = 'entry-name-canary';
const LATER = new Date(Date.now() + 60_000);

describe('the snapshot of the root entries of a folder', () => {
  function folderWithEntries(): string {
    const { root } = createTestWorkspace();
    const folder = join(root, 'watched');
    mkdirSync(folder);
    writeFileSync(join(folder, `${ENTRY_NAME_CANARY}-kept.json`), 'kept');
    writeFileSync(join(folder, `${ENTRY_NAME_CANARY}-touched.json`), 'before');
    mkdirSync(join(folder, `${ENTRY_NAME_CANARY}-folder`));
    return folder;
  }

  it('says unchanged when nothing happened between the two snapshots', () => {
    const folder = folderWithEntries();
    const before = snapshotOfTheRootEntries(folder);

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRootEntries(folder) });

    expect(verdict).toBe('inchangé');
  });

  it('counts the added, removed and modified entries without naming any', () => {
    const folder = folderWithEntries();
    const before = snapshotOfTheRootEntries(folder);
    writeFileSync(join(folder, `${ENTRY_NAME_CANARY}-added-1.json`), 'x');
    writeFileSync(join(folder, `${ENTRY_NAME_CANARY}-added-2.json`), 'x');
    rmSync(join(folder, `${ENTRY_NAME_CANARY}-kept.json`));
    writeFileSync(join(folder, `${ENTRY_NAME_CANARY}-touched.json`), 'after, longer');

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRootEntries(folder) });

    expect(verdict).toBe('changé: 2 ajoutées, 1 retirées, 1 modifiées');
    expect(verdict).not.toContain(ENTRY_NAME_CANARY);
  });

  it('sees a changed modification time even when the size and the type are the same', () => {
    const folder = folderWithEntries();
    const before = snapshotOfTheRootEntries(folder);
    utimesSync(join(folder, `${ENTRY_NAME_CANARY}-touched.json`), LATER, LATER);

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRootEntries(folder) });

    expect(verdict).toBe('changé: 0 ajoutées, 0 retirées, 1 modifiées');
  });

  it('sees an entry that changes type', () => {
    const folder = folderWithEntries();
    const before = snapshotOfTheRootEntries(folder);
    rmSync(join(folder, `${ENTRY_NAME_CANARY}-folder`), { recursive: true });
    writeFileSync(join(folder, `${ENTRY_NAME_CANARY}-folder`), '');

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRootEntries(folder) });

    expect(verdict).toBe('changé: 0 ajoutées, 0 retirées, 1 modifiées');
  });

  it('never opens an entry: a file nobody can read and a dangling link are snapshotted all the same', () => {
    const folder = folderWithEntries();
    chmodSync(join(folder, `${ENTRY_NAME_CANARY}-kept.json`), 0o000);
    symlinkSync(join(folder, 'nowhere'), join(folder, `${ENTRY_NAME_CANARY}-dangling`));

    const snapshot = snapshotOfTheRootEntries(folder);

    expect(describeChangeBetween({ before: snapshot, after: snapshotOfTheRootEntries(folder) })).toBe('inchangé');
  });

  it('does not follow a link to a folder: the entries behind it are not counted', () => {
    const folder = folderWithEntries();
    const outside = join(dirname(folder), 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(folder, `${ENTRY_NAME_CANARY}-link`));
    const before = snapshotOfTheRootEntries(folder);
    writeFileSync(join(outside, 'new-file'), 'x');

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRootEntries(folder) });

    expect(verdict).toBe('inchangé');
  });

  it('treats an absent root as a root with no entry, so its creation counts as additions', () => {
    const { root } = createTestWorkspace();
    const absentRoot = join(root, 'absent');
    const before = snapshotOfTheRootEntries(absentRoot);
    mkdirSync(absentRoot);
    writeFileSync(join(absentRoot, 'one'), 'x');

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRootEntries(absentRoot) });

    expect(verdict).toBe('changé: 1 ajoutées, 0 retirées, 0 modifiées');
  });
});

describe('a snapshot that cannot be taken', () => {
  const PATH_CANARY = '/canary-path/entry-name-canary';
  const failureNamingTheEntry = (code: string) => Object.assign(new Error(`${code}: permission denied, scandir '${PATH_CANARY}'`), { code });

  it('raises a fixed error, with no path, no entry name and no cause, when the folder cannot be listed', () => {
    const failure = () => snapshotOfTheRootEntries('/canary-path', { readdir: () => { throw failureNamingTheEntry('EACCES'); }, lstat: () => { throw new Error('unreachable'); } });

    expect(failure).toThrow(REFUSAL_FOLDER_NOT_INSPECTABLE);
    expect(failure).not.toThrow(/canary/);
    expect(captured(failure).cause).toBeUndefined();
  });

  it('raises the same fixed error when the status of an entry cannot be read', () => {
    const failure = () => snapshotOfTheRootEntries('/canary-path', { readdir: () => [`${ENTRY_NAME_CANARY}.json`], lstat: () => { throw failureNamingTheEntry('EACCES'); } });

    expect(failure).toThrow(REFUSAL_FOLDER_NOT_INSPECTABLE);
    expect(failure).not.toThrow(/canary/);
    expect(captured(failure).cause).toBeUndefined();
  });

  it('skips an entry removed between the listing and its status, which is not a failure', () => {
    const snapshot = snapshotOfTheRootEntries('/canary-path', { readdir: () => ['vanished', 'kept'], lstat: (path) => {
      if (path.endsWith('vanished')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return { isSymbolicLink: () => false, isDirectory: () => path === '/canary-path', isFile: () => path !== '/canary-path', size: 1, mtimeMs: 1 } as never;
    } });

    expect([...snapshot.keys()]).toEqual(['kept']);
  });

  function captured(action: () => unknown): Error {
    try { action(); } catch (error) { return error as Error; }
    throw new Error('the action did not throw');
  }
});

describe('a root that is not a plain folder', () => {
  function rootsOfEveryKind() {
    const { root } = createTestWorkspace();
    const realFolder = join(root, 'real-folder-canary');
    mkdirSync(realFolder);
    writeFileSync(join(realFolder, `${ENTRY_NAME_CANARY}.json`), 'x');
    const linkToAFolder = join(root, 'link-to-folder-canary');
    symlinkSync(realFolder, linkToAFolder);
    const regularFile = join(root, 'regular-file-canary');
    writeFileSync(regularFile, 'x');
    const danglingLink = join(root, 'dangling-link-canary');
    symlinkSync(join(root, 'nowhere'), danglingLink);
    return { realFolder, linkToAFolder, regularFile, danglingLink, absent: join(root, 'absent-canary') };
  }

  it.each(['linkToAFolder', 'regularFile', 'danglingLink'] as const)('is refused by its snapshot, with a fixed message that names no path (%s)', (kind) => {
    const root = rootsOfEveryKind()[kind];

    const failure = () => snapshotOfTheRootEntries(root);

    expect(failure).toThrow(REFUSAL_ROOT_NOT_PLAIN);
    expect(failure).not.toThrow(/canary/);
  });

  it.each(['linkToAFolder', 'regularFile', 'danglingLink'] as const)('is refused by the check made before anything starts (%s)', (kind) => {
    const root = rootsOfEveryKind()[kind];

    expect(() => refuseARootThatIsNotAPlainFolder(root)).toThrow(REFUSAL_ROOT_NOT_PLAIN);
  });

  it('accepts a real folder and an absent root, which only means that no login was made', () => {
    const { realFolder, absent } = rootsOfEveryKind();

    expect(() => refuseARootThatIsNotAPlainFolder(realFolder)).not.toThrow();
    expect(() => refuseARootThatIsNotAPlainFolder(absent)).not.toThrow();
  });
});

describe('the snapshot of several roots', () => {
  function loginFolders() {
    const { root } = createTestWorkspace();
    const repositoryGeminiFolder = join(root, 'login', 'repository', '.gemini');
    mkdirSync(repositoryGeminiFolder, { recursive: true });
    writeFileSync(join(repositoryGeminiFolder, 'gemini-credentials.json'), 'before');
    return { roots: [join(root, 'login'), join(root, 'login', 'repository'), repositoryGeminiFolder], repositoryGeminiFolder };
  }

  it('says unchanged when nothing moved in any of the roots', () => {
    const { roots } = loginFolders();

    expect(describeChangeBetween({ before: snapshotOfTheRoots(roots), after: snapshotOfTheRoots(roots) })).toBe('inchangé');
  });

  it('sees a login file rewritten in place, one level below the login root, without naming it', () => {
    const { roots, repositoryGeminiFolder } = loginFolders();
    const before = snapshotOfTheRoots(roots);
    writeFileSync(join(repositoryGeminiFolder, 'gemini-credentials.json'), 'rewritten in place, longer');

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRoots(roots) });

    expect(verdict).toBe('changé: 0 ajoutées, 0 retirées, 1 modifiées');
  });

  it('sees a login file renamed inside the nested folder', () => {
    const { roots, repositoryGeminiFolder } = loginFolders();
    const before = snapshotOfTheRoots(roots);
    renameSync(join(repositoryGeminiFolder, 'gemini-credentials.json'), join(repositoryGeminiFolder, 'renamed.json'));

    const verdict = describeChangeBetween({ before, after: snapshotOfTheRoots(roots) });

    expect(verdict).toBe('changé: 1 ajoutées, 1 retirées, 1 modifiées');
  });

  it('keeps entries of the same name in two roots apart', () => {
    const { roots, repositoryGeminiFolder } = loginFolders();
    writeFileSync(join(roots[1]!, 'same-name'), 'x');
    const before = snapshotOfTheRoots(roots);
    writeFileSync(join(repositoryGeminiFolder, 'same-name'), 'x');

    expect(describeChangeBetween({ before, after: snapshotOfTheRoots(roots) })).toBe('changé: 1 ajoutées, 0 retirées, 1 modifiées');
  });
});

describe('the verdict on the login link of a session home', () => {
  function linkSetup() {
    const { root } = createTestWorkspace();
    const target = join(root, 'repository-home', 'gemini-credentials.json');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'target-content-canary');
    return { linkPath: join(root, 'session-home-link'), target };
  }

  it('says the link is present when it is a link to the expected target', () => {
    const { linkPath, target } = linkSetup();
    symlinkSync(target, linkPath);

    expect(verdictOfTheLoginLink({ linkPath, expectedTarget: target })).toBe('lien présent');
  });

  it('says the link is absent when nothing is there', () => {
    const { linkPath, target } = linkSetup();

    expect(verdictOfTheLoginLink({ linkPath, expectedTarget: target })).toBe('lien absent');
  });

  it('says the link points elsewhere when it is a link to another target', () => {
    const { linkPath, target } = linkSetup();
    symlinkSync(`${target}-other`, linkPath);

    expect(verdictOfTheLoginLink({ linkPath, expectedTarget: target })).toBe('lien vers une autre cible');
  });

  it('says the link was replaced by a file, without opening that file', () => {
    const { linkPath, target } = linkSetup();
    writeFileSync(linkPath, 'refreshed-token-canary');
    chmodSync(linkPath, 0o000);

    expect(verdictOfTheLoginLink({ linkPath, expectedTarget: target })).toBe('lien remplacé par un fichier');
  });
});

describe('the outcome of a live turn', () => {
  it.each([
    ['lien absent', false, 'lien absent'],
    ['lien vers une autre cible', true, 'lien absent'],
    ['lien présent', false, 'lien présent et tour refusé'],
    ['lien remplacé par un fichier', false, 'lien présent et tour refusé'],
    ['lien présent', true, 'tour réussi'],
    ['lien remplacé par un fichier', true, 'tour réussi'],
  ])('with the verdict %j and a turn that succeeded=%j is %j', (loginLinkVerdict, turnSucceeded, expected) => {
    expect(outcomeOfTheTurn({ loginLinkVerdict: loginLinkVerdict as never, turnSucceeded })).toBe(expected);
  });
});

describe('the search for a text left in the files of a session home', () => {
  it('finds the files holding the text and skips the files named as login files, which it never opens', () => {
    const { root } = createTestWorkspace();
    const home = join(root, 'home');
    mkdirSync(join(home, '.gemini', 'tmp'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'settings.json'), 'the-canary');
    writeFileSync(join(home, '.gemini', 'tmp', 'conversation.json'), 'nothing');
    writeFileSync(join(home, '.gemini', 'gemini-credentials.json'), 'the-canary');
    chmodSync(join(home, '.gemini', 'gemini-credentials.json'), 0o000);

    const found = filesHoldingTheText({ root: home, text: 'the-canary' });

    expect(found).toEqual([join(home, '.gemini', 'settings.json')]);
  });

  it('does not follow a link to a file outside the folder', () => {
    const { root } = createTestWorkspace();
    const home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(root, 'outside.json'), 'the-canary');
    symlinkSync(join(root, 'outside.json'), join(home, 'link.json'));

    expect(filesHoldingTheText({ root: home, text: 'the-canary' })).toEqual([]);
  });
});

describe('the files a search may open at the root of the .gemini folder of a session home', () => {
  it('never opens a file that is not an allowed entry, such as a residue left by a rename, and never names it', () => {
    const { root } = createTestWorkspace();
    const geminiFolder = join(root, 'home', '.gemini');
    mkdirSync(geminiFolder, { recursive: true });
    writeFileSync(join(geminiFolder, 'settings.json'), 'the-canary');
    writeFileSync(join(geminiFolder, 'written.tmp'), 'the-canary');
    renameSync(join(geminiFolder, 'written.tmp'), join(geminiFolder, `${ENTRY_NAME_CANARY}.residue`));
    chmodSync(join(geminiFolder, `${ENTRY_NAME_CANARY}.residue`), 0o000);

    const found = filesHoldingTheText({ root: join(root, 'home'), text: 'the-canary' });

    expect(found).toEqual([join(geminiFolder, 'settings.json')]);
  });

  it('still opens the files of the conversations folder below it', () => {
    const { root } = createTestWorkspace();
    const conversations = join(root, 'home', '.gemini', 'tmp');
    mkdirSync(conversations, { recursive: true });
    writeFileSync(join(conversations, 'conversation.json'), 'the-canary');

    expect(filesHoldingTheText({ root: join(root, 'home'), text: 'the-canary' })).toEqual([join(conversations, 'conversation.json')]);
  });
});

describe('a login root that is absent', () => {
  it('is refused with a fixed message that names no path, and a present folder is accepted', () => {
    const { root } = createTestWorkspace();
    const present = join(root, 'present');
    mkdirSync(present);

    expect(() => refuseAnAbsentLoginRoot(present)).not.toThrow();
    expect(() => refuseAnAbsentLoginRoot(join(root, 'absent-canary'))).toThrow(REFUSAL_LOGIN_ABSENT);
    expect(() => refuseAnAbsentLoginRoot(join(root, 'absent-canary'))).not.toThrow(/canary/);
  });
});

describe('the private temporary folder', () => {
  it('is created readable by its owner only', () => {
    const folder = createPrivateTemporaryDirectory('gemini-live-test-');

    const mode = statSync(folder).mode & 0o777;
    rmSync(folder, { recursive: true });

    expect(mode).toBe(0o700);
    expect(folder.startsWith(tmpdir()) || folder.startsWith('/private')).toBe(true);
  });
});

describe('the guard that runs before any process is started', () => {
  const safeEnvironment = { [GEMINI_LIVE_VARIABLE]: '1', PATH: '/usr/bin' };

  it('accepts an explicit run, from a terminal, with no agent session marker', () => {
    expect(() => refuseUnlessItIsASafeInteractiveRun({ environment: safeEnvironment, stdinIsTerminal: true })).not.toThrow();
  });

  it.each([undefined, '', '0', 'true'])('refuses when the explicit variable is %j', (value) => {
    const environment = { ...safeEnvironment, [GEMINI_LIVE_VARIABLE]: value };

    expect(() => refuseUnlessItIsASafeInteractiveRun({ environment, stdinIsTerminal: true })).toThrow(REFUSAL_EXPLICIT_VARIABLE_MISSING);
  });

  it('refuses when the standard input is not a terminal', () => {
    expect(() => refuseUnlessItIsASafeInteractiveRun({ environment: safeEnvironment, stdinIsTerminal: false })).toThrow(REFUSAL_NOT_A_TERMINAL);
  });

  it.each(AGENT_SESSION_MARKERS)('refuses when the agent session marker %s is in the environment, without echoing its value', (marker) => {
    const environment = { ...safeEnvironment, [marker]: 'value-canary' };

    const refusal = () => refuseUnlessItIsASafeInteractiveRun({ environment, stdinIsTerminal: true });

    expect(refusal).toThrow(marker);
    expect(refusal).not.toThrow('value-canary');
  });

  it('declares the Codex markers as unknown and documents that gap as a limit, instead of claiming a protection the code does not have', () => {
    const documentation = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'docs', 'gemini-live-test.md'), 'utf8');

    expect(CODEX_SESSION_MARKERS_UNKNOWN).toEqual([]);
    expect(documentation).toContain('marqueur Codex non identifié');
  });

  it('refuses a run without a terminal whatever the environment holds, the only barrier against a session whose marker is unknown', () => {
    const environmentOfAnUnknownAgent = { ...safeEnvironment, SOME_UNKNOWN_AGENT_MARKER: '1' };

    expect(() => refuseUnlessItIsASafeInteractiveRun({ environment: environmentOfAnUnknownAgent, stdinIsTerminal: false })).toThrow(REFUSAL_NOT_A_TERMINAL);
  });

  it.each(['1', 'true'])('refuses a run when CI is %j, even with the explicit variable and a terminal', (value) => {
    const environment = { ...safeEnvironment, CI: value };

    expect(() => refuseUnlessItIsASafeInteractiveRun({ environment, stdinIsTerminal: true })).toThrow(REFUSAL_CI);
  });

  it('treats a marker with an empty value as present, since the name alone says an agent session launched the process', () => {
    const environment = { ...safeEnvironment, CLAUDECODE: '' };

    expect(() => refuseUnlessItIsASafeInteractiveRun({ environment, stdinIsTerminal: true })).toThrow('CLAUDECODE');
  });
});

describe('the list of agent session markers', () => {
  const CHILD_ENVIRONMENT_SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'process', 'childEnvironment.ts');

  function quotedNamesOfTheSessionMarkersSet(): string[] {
    const source = readFileSync(CHILD_ENVIRONMENT_SOURCE, 'utf8');
    const setBody = /const SESSION_MARKERS = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? '';
    return [...setBody.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((match) => match[1]!);
  }

  it('holds every name the launched CLI environment strips as a session marker, read as text from childEnvironment.ts', () => {
    const quotedNames = quotedNamesOfTheSessionMarkersSet();

    expect(quotedNames.length).toBeGreaterThan(10);
    expect(AGENT_SESSION_MARKERS).toEqual(expect.arrayContaining(quotedNames));
  });

  // The desktop sidecar switch (OPENFLEET_EXIT_ON_STDIN_EOF) is not copied: it says the daemon was launched by the desktop app, not that an agent session is running.
  it('leaves out, by explicit name, the only constant of that set that is not a quoted name: the sidecar switch', () => {
    const source = readFileSync(CHILD_ENVIRONMENT_SOURCE, 'utf8');
    const setBody = /const SESSION_MARKERS = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? '';
    const codeLines = setBody.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'));
    const constantNames = codeLines.filter((line) => !line.startsWith("'")).map((line) => line.replace(/,$/, ''));

    expect(constantNames).toEqual(['EXIT_ON_STDIN_EOF_VARIABLE']);
    expect(AGENT_SESSION_MARKERS).not.toContain('OPENFLEET_EXIT_ON_STDIN_EOF');
  });
});
