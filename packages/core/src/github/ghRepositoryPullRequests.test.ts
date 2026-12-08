import { describe, expect, it } from 'vitest';
import { createGhRepositoryPullRequestsPort, MAX_LISTED_PULL_REQUESTS } from './ghPullRequestPort.js';
import { createFakeGh, listedPullRequest } from './fakeGh.testkit.js';

const repo = 'acme/widgets';

const portAnswering = (behaviour: Parameters<typeof createFakeGh>[0]) => {
  const fakeGh = createFakeGh(behaviour);
  return { fakeGh, port: createGhRepositoryPullRequestsPort({ ghExecutable: fakeGh.executable }) };
};

describe('the gh repository pull requests port', () => {
  it('lists every pull request of the repository in ONE bounded gh call', async () => {
    const { fakeGh, port } = portAnswering({ stdout: JSON.stringify([listedPullRequest({ number: 1 }), listedPullRequest({ number: 2, state: 'OPEN', headRefName: 'feat-y' })]) });

    const pullRequests = await port.listRepoPullRequests(repo);

    expect(pullRequests.map(({ number, state, headBranch }) => ({ number, state, headBranch }))).toEqual([
      { number: 1, state: 'MERGED', headBranch: 'feat-x' }, { number: 2, state: 'OPEN', headBranch: 'feat-y' },
    ]);
    expect(fakeGh.invocations()).toHaveLength(1);
    expect(fakeGh.invocations()[0]).toEqual([
      'pr', 'list', '--repo', repo, '--state', 'all', '--json', 'number,url,state,headRefName,headRefOid,mergedAt,createdAt,isCrossRepository,headRepositoryOwner', '--limit', String(MAX_LISTED_PULL_REQUESTS),
    ]);
  });

  it('keeps the head sha, the url and the creation date of each pull request', async () => {
    const { port } = portAnswering({ stdout: JSON.stringify([listedPullRequest({ number: 5, headRefOid: 'b'.repeat(40), createdAt: '2026-11-01T00:00:00Z' })]) });

    const [pullRequest] = await port.listRepoPullRequests(repo);

    expect(pullRequest).toMatchObject({ number: 5, url: 'https://github.com/acme/widgets/pull/5', headSha: 'b'.repeat(40), createdAt: '2026-11-01T00:00:00Z' });
  });

  it('says a pull request comes from the repository only when gh proves it: not cross-repository and the head owner is the repository owner', async () => {
    const { port } = portAnswering({ stdout: JSON.stringify([
      listedPullRequest({ number: 1 }),
      listedPullRequest({ number: 2, isCrossRepository: true, headOwner: 'mallory' }),
      listedPullRequest({ number: 3, isCrossRepository: null }),
      listedPullRequest({ number: 4, headOwner: 'mallory' }),
      listedPullRequest({ number: 5, headOwner: null }),
    ]) });

    const pullRequests = await port.listRepoPullRequests(repo);

    expect(pullRequests.map(({ number, isFromRepository }) => ({ number, isFromRepository }))).toEqual([
      { number: 1, isFromRepository: true }, { number: 2, isFromRepository: false }, { number: 3, isFromRepository: false },
      { number: 4, isFromRepository: false }, { number: 5, isFromRepository: true },
    ]);
  });

  it('answers an empty list when the repository has no pull request', async () => {
    const { port } = portAnswering({ stdout: '[]' });

    expect(await port.listRepoPullRequests(repo)).toEqual([]);
  });

  it('refuses a repository that is not an owner/name before running gh', async () => {
    const { fakeGh, port } = portAnswering({ stdout: '[]' });

    await expect(port.listRepoPullRequests('--hostile')).rejects.toMatchObject({ code: 'invalid_body' });
    expect(fakeGh.invocations()).toEqual([]);
  });

  it('fails with a typed gh error when gh exits with an error', async () => {
    const { port } = portAnswering({ exitCode: 1 });

    await expect(port.listRepoPullRequests(repo)).rejects.toMatchObject({ code: 'gh_bad_output' });
  });

  it('fails with gh_bad_output on an answer of an unexpected shape', async () => {
    const { port } = portAnswering({ stdout: JSON.stringify([{ number: 'seven' }]) });

    await expect(port.listRepoPullRequests(repo)).rejects.toMatchObject({ code: 'gh_bad_output' });
  });
});
