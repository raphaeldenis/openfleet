import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempDirTracker } from '../../tempDirTracker.js';
import { readOriginUrl } from './gitOriginReader.js';

const GIT_TIMEOUT_MS = 10_000;
const ORIGIN = 'git@example.test:acme/reserved-app.git';
const MEBIBYTE = 1024 * 1024;
const LATE_WRITER_DELAY_SECONDS = 2;
const MAXIMUM_WAIT_FOR_A_PIPE_MS = 1_000;

/** A process that opens the pipe for writing after a delay, so a blocking open in the test ends late (and the test fails) instead of hanging. */
function openTheFifoForWritingAfter({ fifo, seconds }: { fifo: string; seconds: number }): ChildProcess {
  return spawn('/bin/sh', ['-c', `sleep ${seconds}; exec 3> "$0"; sleep ${seconds}`, fifo], { stdio: 'ignore' });
}

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

function git(directory: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd: directory, timeout: GIT_TIMEOUT_MS, stdio: 'ignore' });
}

function repositoryWithOrigin(origin: string | null = ORIGIN): string {
  const directory = tempDirs.make('of-origin-reader-');
  git(directory, 'init', '--quiet', '-b', 'main');
  if (origin !== null) git(directory, 'remote', 'add', 'origin', origin);
  git(directory, 'commit', '--allow-empty', '-m', 'init', '--quiet');
  return directory;
}

const configOf = (repository: string) => join(repository, '.git', 'config');

describe('the origin read from the Git config file, without a process', () => {
  it('reads the origin of a repository from its root and from a folder inside it', () => {
    const repository = repositoryWithOrigin();
    const inside = join(repository, 'src', 'deep');
    mkdirSync(inside, { recursive: true });

    expect([readOriginUrl(repository), readOriginUrl(inside)]).toEqual([ORIGIN, ORIGIN]);
  });

  it('reads the origin of a linked worktree made by git worktree add', () => {
    const repository = repositoryWithOrigin();
    const linked = join(tempDirs.make('of-origin-linked-'), 'wt');
    git(repository, 'worktree', 'add', '--quiet', '-b', 'task/linked', linked);

    expect(readOriginUrl(linked)).toBe(ORIGIN);
  });

  it('reads the origin of a submodule made by git submodule add, not the one of its parent', () => {
    const submoduleSource = repositoryWithOrigin('git@example.test:acme/sub-source.git');
    const parent = repositoryWithOrigin('git@example.test:acme/parent.git');
    git(parent, 'submodule', 'add', '--quiet', submoduleSource, 'vendor/sub');
    const submodule = join(parent, 'vendor', 'sub');

    expect(readOriginUrl(submodule)).toBe(submoduleSource);
    expect(readOriginUrl(parent)).toBe('git@example.test:acme/parent.git');
  });

  it('reads through a symbolic link to the repository', () => {
    const repository = repositoryWithOrigin();
    const link = join(tempDirs.make('of-origin-link-'), 'alias');
    symlinkSync(repository, link);

    expect(readOriginUrl(link)).toBe(ORIGIN);
  });

  it('reads the first url of origin, and the origin of another remote is not it', () => {
    const repository = repositoryWithOrigin();
    git(repository, 'remote', 'add', 'upstream', 'git@example.test:acme/upstream.git');
    git(repository, 'remote', 'set-url', '--add', 'origin', 'git@example.test:acme/second.git');

    expect(readOriginUrl(repository)).toBe(ORIGIN);
  });

  it('judges the origin as declared: an insteadOf rewrite is not applied', () => {
    const repository = repositoryWithOrigin();
    appendFileSync(configOf(repository), '[url "git@example.test:acme/rewritten/"]\n\tinsteadOf = git@example.test:acme/\n');

    expect(readOriginUrl(repository)).toBe(ORIGIN);
  });

  it.each([
    { description: 'a folder that is not in a repository', directory: () => tempDirs.make('of-origin-none-') },
    { description: 'a folder that does not exist', directory: () => join(tempDirs.make('of-origin-gone-'), 'missing') },
    { description: 'a repository without origin', directory: () => repositoryWithOrigin(null) },
  ])('refuses to read $description', ({ directory }) => {
    expect(readOriginUrl(directory())).toBeUndefined();
  });

  it.each([
    { description: 'an include section', extra: '[include]\n\tpath = /etc/elsewhere\n', url: ORIGIN },
    { description: 'an includeIf section', extra: '[includeIf "gitdir:/x/"]\n\tpath = /etc/elsewhere\n', url: ORIGIN },
    { description: 'a backslash in the url', extra: '', url: 'git@example.test:acme\\reserved-app.git' },
    { description: 'a quote in the url', extra: '', url: '"git@example.test:acme/reserved-app.git"' },
    { description: 'a continued line', extra: '', url: 'git@example.test:acme/\\\nreserved-app.git' },
    { description: 'a control character', extra: '', url: 'git@example.test:acme/\u0001reserved-app.git' },
  ])('refuses a config with $description', ({ extra, url }) => {
    const repository = repositoryWithOrigin(null);
    writeFileSync(configOf(repository), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n${extra}`);

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it('refuses a linked worktree whose git directory holds a config.worktree', () => {
    const repository = repositoryWithOrigin();
    const linked = join(tempDirs.make('of-origin-linked-'), 'wt');
    git(repository, 'worktree', 'add', '--quiet', '-b', 'task/override', linked);
    writeFileSync(join(repository, '.git', 'worktrees', 'wt', 'config.worktree'), '[remote "origin"]\n\turl = git@example.test:acme/other.git\n');

    expect(readOriginUrl(linked)).toBeUndefined();
  });

  it('refuses a config file above 1 MiB', () => {
    const repository = repositoryWithOrigin();
    appendFileSync(configOf(repository), `# ${'x'.repeat(MEBIBYTE)}\n`);

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it('ignores the blanks at the edge of the value, as git does', () => {
    const repository = repositoryWithOrigin(null);
    writeFileSync(configOf(repository), `[remote "origin"]\n\turl = ${ORIGIN}\t\n`);

    expect(readOriginUrl(repository)).toBe(`${ORIGIN}`);
  });
});

describe('the origin read refuses what it cannot read like Git', () => {
  it('refuses a folder whose .git is a symbolic link instead of reading the repository above it', () => {
    const outer = repositoryWithOrigin();
    const other = repositoryWithOrigin('git@example.test:acme/other.git');
    const nested = join(outer, 'nested');
    mkdirSync(nested);
    symlinkSync(join(other, '.git'), join(nested, '.git'));

    expect(readOriginUrl(nested)).toBeUndefined();
  });

  it('refuses a .git that is neither a folder nor a regular file', () => {
    const outer = repositoryWithOrigin();
    const nested = join(outer, 'nested');
    mkdirSync(nested);
    execFileSync('mkfifo', [join(nested, '.git')], { timeout: GIT_TIMEOUT_MS });

    expect(readOriginUrl(nested)).toBeUndefined();
  });

  it('refuses a config whose section header it does not read exactly, instead of attributing the lines below to origin', () => {
    const repository = repositoryWithOrigin(null);
    writeFileSync(configOf(repository), `[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[remote "x\\"y"]\n\turl = ${ORIGIN}\n`);

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it.each([
    { description: 'a boolean without a value', line: '\tworktreeConfig' },
    { description: 'the value false', line: '\tworktreeConfig = false' },
    { description: 'the value true', line: '\tworktreeConfig = true' },
  ])('refuses a config that mentions extensions.worktreeConfig as $description', ({ line }) => {
    const repository = repositoryWithOrigin();
    appendFileSync(configOf(repository), `[extensions]\n${line}\n`);

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it.each([
    { description: 'a hash comment', comment: ' # the main one' },
    { description: 'a semicolon comment', comment: ' ; the main one' },
  ])('refuses an origin url followed by $description', ({ comment }) => {
    const repository = repositoryWithOrigin(null);
    writeFileSync(configOf(repository), `[remote "origin"]\n\turl = ${ORIGIN}${comment}\n`);

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it.each([
    { description: 'a no-break space', blank: '\u00a0' },
    { description: 'an ideographic space', blank: '\u3000' },
    { description: 'a zero-width space', blank: '\u200b' },
  ])('refuses an origin url with $description at its edge, which Git does not trim', ({ blank }) => {
    const repository = repositoryWithOrigin(null);
    writeFileSync(configOf(repository), `[remote "origin"]\n\turl = ${ORIGIN}${blank}\n`);

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it('refuses a config file that is exactly at the cap, because a file that grew could have been cut', () => {
    const repository = repositoryWithOrigin(null);
    const head = `[remote "origin"]\n\turl = ${ORIGIN}\n# `;
    writeFileSync(configOf(repository), head + 'x'.repeat(MEBIBYTE - head.length));

    expect(readOriginUrl(repository)).toBeUndefined();
  });

  it('does not wait for a writer on a config that is a named pipe, and refuses it', () => {
    const repository = repositoryWithOrigin(null);
    rmSync(configOf(repository), { force: true });
    execFileSync('mkfifo', [configOf(repository)], { timeout: GIT_TIMEOUT_MS });
    const writerThatOpensTheFifoLate = openTheFifoForWritingAfter({ fifo: configOf(repository), seconds: LATE_WRITER_DELAY_SECONDS });
    const startedAt = Date.now();

    const origin = readOriginUrl(repository);
    const waitedMs = Date.now() - startedAt;
    writerThatOpensTheFifoLate.kill();

    expect(origin).toBeUndefined();
    expect(waitedMs).toBeLessThan(MAXIMUM_WAIT_FOR_A_PIPE_MS);
  });
});
