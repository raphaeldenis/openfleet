import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRepo } from '../git/testRepo.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { githubRepositoryOfOrigin, githubRepositoryOfUrl } from './githubRepositoryOfOrigin.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

describe('githubRepositoryOfUrl', () => {
  it.each([
    ['https://github.com/acme/widgets.git', 'acme/widgets'],
    ['https://github.com/acme/widgets', 'acme/widgets'],
    ['https://user@github.com/acme/widgets.git', 'acme/widgets'],
    ['git@github.com:acme/widgets.git', 'acme/widgets'],
    ['ssh://git@github.com/acme/widgets.git', 'acme/widgets'],
  ])('reads %s as %s', (url, repository) => {
    expect(githubRepositoryOfUrl(url)).toBe(repository);
  });

  it.each(['https://gitlab.com/acme/widgets.git', '/tmp/some/bare/repo', 'https://github.com/acme', 'https://github.com/-x/--evil'])('reads %s as no GitHub repository', (url) => {
    expect(githubRepositoryOfUrl(url)).toBeUndefined();
  });
});

describe('githubRepositoryOfOrigin', () => {
  it('reads the origin url as written in the configuration, not rewritten by insteadOf', async () => {
    const repoPath = makeRepo();
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: repoPath });
    execFileSync('git', ['config', `url.${tempDirs.make('of-origin-')}.insteadOf`, 'https://github.com/acme/widgets.git'], { cwd: repoPath });

    expect(await githubRepositoryOfOrigin(repoPath)).toBe('acme/widgets');
  });

  it('answers undefined for a repository without origin', async () => {
    expect(await githubRepositoryOfOrigin(makeRepo())).toBeUndefined();
  });
});
