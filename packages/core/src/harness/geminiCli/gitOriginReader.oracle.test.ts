import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempDirTracker } from '../../tempDirTracker.js';
import { readOriginUrl } from './gitOriginReader.js';

const GIT_TIMEOUT_MS = 10_000;
const ORIGIN = 'git@example.test:acme/reserved-app.git';
const FETCH_SPEC = '+refs/heads/*:refs/remotes/origin/*';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

/** The environment of a Git run that sees no user, system or inherited configuration, so only the repository config speaks. */
function isolatedGitEnvironment(): NodeJS.ProcessEnv {
  return { PATH: process.env['PATH'], HOME: tempDirs.make('of-oracle-home-'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd: directory, timeout: GIT_TIMEOUT_MS, env: isolatedGitEnvironment(), encoding: 'utf8' });
}

/** What Git itself answers to `git remote get-url origin`, or undefined when it fails. */
function originAccordingToGit(directory: string): string | undefined {
  try {
    return git(directory, 'remote', 'get-url', 'origin').replace(/\n$/, '');
  } catch {
    return undefined;
  }
}

function aRepositoryWithOrigin(origin: string = ORIGIN): string {
  const directory = tempDirs.make('of-oracle-repo-');
  git(directory, 'init', '--quiet', '-b', 'main');
  git(directory, 'remote', 'add', 'origin', origin);
  git(directory, 'commit', '--allow-empty', '-m', 'init', '--quiet');
  return directory;
}

const configOf = (repository: string) => join(repository, '.git', 'config');

type Scenario = { name: string; build: () => string };

const buildWithGit = (name: string, prepare: (repository: string) => void): Scenario => ({
  name,
  build: () => { const repository = aRepositoryWithOrigin(); prepare(repository); return repository; },
});

/** A repository whose config file is replaced by the text `edit` makes from the config Git wrote. */
const buildEdited = (name: string, edit: (gitConfig: string) => string): Scenario => ({
  name,
  build: () => {
    const repository = aRepositoryWithOrigin();
    writeFileSync(configOf(repository), edit(readFileSync(configOf(repository), 'utf8')));
    return repository;
  },
});

const handWritten = (name: string, config: string): Scenario => ({
  name,
  build: () => {
    const repository = aRepositoryWithOrigin();
    writeFileSync(configOf(repository), `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n${config}`);
    return repository;
  },
});

const originBlock = (extra = '') => `[remote "origin"]\n\turl = ${ORIGIN}\n\tfetch = ${FETCH_SPEC}\n${extra}`;

const SCENARIOS_WRITTEN_BY_GIT: Scenario[] = [
  buildWithGit('a fresh init and remote add', () => undefined),
  buildWithGit('remote set-url', (repository) => git(repository, 'remote', 'set-url', 'origin', 'https://example.test/acme/other.git')),
  buildWithGit('a second url added with set-url --add', (repository) => git(repository, 'remote', 'set-url', '--add', 'origin', 'git@example.test:acme/second.git')),
  buildWithGit('config --add of a second url, then unset of the first', (repository) => {
    git(repository, 'config', '--add', 'remote.origin.url', 'git@example.test:acme/added.git');
    git(repository, 'config', '--unset', 'remote.origin.url', ORIGIN.replace(/[.]/g, '[.]'));
  }),
  buildWithGit('a pushurl next to the url', (repository) => git(repository, 'config', '--add', 'remote.origin.pushurl', 'git@example.test:acme/push.git')),
  buildWithGit('a branch with an upstream', (repository) => {
    git(repository, 'branch', 'feature');
    git(repository, 'config', 'branch.feature.remote', 'origin');
    git(repository, 'config', 'branch.feature.merge', 'refs/heads/feature');
  }),
  buildWithGit('a credential section and another remote', (repository) => {
    git(repository, 'config', 'credential.https://h.helper', 'store');
    git(repository, 'remote', 'add', 'upstream', 'git@example.test:acme/upstream.git');
  }),
  buildWithGit('an https url with a user and a port', (repository) => git(repository, 'remote', 'set-url', 'origin', 'https://user@example.test:8443/acme/reserved-app.git')),
];

const SCENARIOS_EDITED_BY_HAND: Scenario[] = [
  buildEdited('a config in CRLF', (gitConfig) => gitConfig.replace(/\n/g, '\r\n')),
  buildEdited('a comment after a section header', (gitConfig) => `[user] # local identity\n\tname = t\n${gitConfig}`),
  buildEdited('a semicolon comment after a section header', (gitConfig) => `[user] ; local identity\n\tname = t\n${gitConfig}`),
  buildEdited('comment lines and blank lines everywhere', (gitConfig) => `# first\n\n; second\n${gitConfig}\n# last\n`),
  buildEdited('a section header with trailing blanks', (gitConfig) => gitConfig.replace('[core]', '[core]   ')),
  handWritten('two spaces before the subsection', originBlock().replace('[remote "origin"]', '[remote  "origin"]')),
  handWritten('a tab before the subsection', originBlock().replace('[remote "origin"]', '[remote\t"origin"]')),
  handWritten('an upper-case section name and key', `[REMOTE "origin"]\n\tURL = ${ORIGIN}\n`),
  handWritten('blanks around the equal sign and the value', `[remote "origin"]\n\turl   =   ${ORIGIN}   \n`),
  handWritten('tabs around the equal sign', `[remote "origin"]\n\turl\t=\t${ORIGIN}\t\n`),
  handWritten('user, credential and branch sections around the origin', `[user]\n\tname = t\n[credential "https://h"]\n\thelper = store\n${originBlock('\tpushurl = git@example.test:acme/push.git\n')}[branch "x"]\n\tremote = origin\n\tmerge = refs/heads/x\n`),
  handWritten('a fetch spec and a mirror flag', `${originBlock()}\tmirror = false\n`),
  handWritten('a section name with a dash and a digit', `[http "https://example.test/"]\n\tsslVerify = true\n[core2-x]\n\tkey = value\n${originBlock()}`),
];

const SCENARIOS_WITH_ANOTHER_REPOSITORY: Scenario[] = [
  {
    name: 'a clone of a local repository',
    build: () => { const source = aRepositoryWithOrigin(); const target = tempDirs.make('of-oracle-clone-'); git(target, 'clone', '--quiet', source, '.'); return target; },
  },
  {
    name: 'a linked worktree',
    build: () => { const repository = aRepositoryWithOrigin(); const linked = join(tempDirs.make('of-oracle-linked-'), 'wt'); git(repository, 'worktree', 'add', '--quiet', '-b', 'task/oracle', linked); return linked; },
  },
  {
    name: 'a submodule',
    build: () => { const parent = aRepositoryWithOrigin('git@example.test:acme/parent.git'); const source = aRepositoryWithOrigin(); git(parent, 'submodule', 'add', '--quiet', source, 'vendor/sub'); return join(parent, 'vendor', 'sub'); },
  },
];

describe('the origin read agrees with `git remote get-url origin`', () => {
  it.each([...SCENARIOS_WRITTEN_BY_GIT, ...SCENARIOS_EDITED_BY_HAND, ...SCENARIOS_WITH_ANOTHER_REPOSITORY])('gives the same url as Git for $name', ({ build }) => {
    const directory = build();

    const expected = originAccordingToGit(directory);

    expect(expected).toBeDefined();
    expect(readOriginUrl(directory)).toBe(expected);
  });
});

describe('the origin read refuses a config that Git itself rejects', () => {
  it('refuses a boolean key without a value followed by a comment, which Git reports as a bad config line', () => {
    const directory = buildEdited('a comment after a boolean key without a value', (gitConfig) => `${gitConfig}[core]\n\tsymlinks # local setting\n`).build();

    expect(originAccordingToGit(directory)).toBeUndefined();
    expect(readOriginUrl(directory)).toBeUndefined();
  });
});

describe('the origin read refuses exactly what it is meant to refuse', () => {
  it.each([
    handWritten('an include section', `[include]\n\tpath = /etc/elsewhere\n${originBlock()}`),
    handWritten('an includeIf section', `[includeIf "gitdir:/x/"]\n\tpath = /etc/elsewhere\n${originBlock()}`),
    handWritten('worktreeConfig set to true', `[extensions]\n\tworktreeConfig = true\n${originBlock()}`),
    handWritten('worktreeConfig without a value', `[extensions]\n\tworktreeConfig\n${originBlock()}`),
    handWritten('a quoted url', `[remote "origin"]\n\turl = "${ORIGIN}"\n`),
    handWritten('a backslash in the url', `[remote "origin"]\n\turl = git@example.test:acme\\reserved-app.git\n`),
    handWritten('a continued url line', `[remote "origin"]\n\turl = git@example.test:acme/\\\nreserved-app.git\n`),
    handWritten('a hash comment after the url', `[remote "origin"]\n\turl = ${ORIGIN} # main\n`),
    handWritten('a semicolon comment after the url', `[remote "origin"]\n\turl = ${ORIGIN} ; main\n`),
    handWritten('a header with an escaped quote in its subsection', `[remote "origin"]\n\tfetch = ${FETCH_SPEC}\n[remote "x\\"y"]\n\turl = ${ORIGIN}\n`),
    handWritten('a line that is not a key, a header or a comment', `!!! not a line\n${originBlock()}`),
    handWritten('a carriage return in the middle of the url line', `[remote "origin"]\n\turl = git@example.test:acme/\rreserved-app.git\n`),
  ])('refuses a config with $name', ({ build }) => {
    expect(readOriginUrl(build())).toBeUndefined();
  });
});
