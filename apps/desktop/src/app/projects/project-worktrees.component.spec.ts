import { inputBinding, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { render, screen, waitFor, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { ERROR_CODES, HTTP_STATUS_BY_KIND, WORKTREE_REFUSAL_REASONS, type ErrorCode, type RemovedWorktree, type WorktreeEntry, type WorktreeRefusalReason } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { refusalSentence } from '../core/worktree-refusal';
import { ProjectWorktreesComponent } from './project-worktrees.component';

const FLEET_ID = 'p-fleet';
const ARMADA_ID = 'p-armada';

const worktree = (overrides: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
  repoPath: '/src/fleet', path: '/home/me/.openfleet/worktrees/t1-api', branch: 't1/api', head: 'abc1234', isMain: false, isDetached: false, isLocked: false,
  isPrunable: false, isDirty: false, isInUse: false, isUnderWorktreesRoot: true, removable: true, ...overrides,
});
const mainWorktree = () => worktree({ path: '/src/fleet', branch: 'main', isMain: true, removable: false, notRemovableReason: 'main' });
const refused = (reason: WorktreeRefusalReason, overrides: Partial<WorktreeEntry> = {}) => worktree({ removable: false, notRemovableReason: reason, ...overrides });
const listOf = (items: WorktreeEntry[]) => ({ items, total: items.length });

function refusalError(code: 'constraint_violation' | 'directory_in_use', reason: string, words: { message: string; hint?: string } = { message: 'raw daemon words' }): ApiError {
  const kind = ERROR_CODES[code].kind;
  const envelope = { error: code as ErrorCode, kind, retry: 'never' as const, ...words, detail: { reason } };
  return new ApiError(HTTP_STATUS_BY_KIND[kind], 'DELETE /x', code, envelope);
}

function fakeApi(lists: Record<string, WorktreeEntry[] | Promise<never>> = { [FLEET_ID]: [mainWorktree(), worktree()] }) {
  return {
    listWorktrees: vi.fn((projectId: string) => {
      const list = lists[projectId] ?? [];
      return Array.isArray(list) ? Promise.resolve(listOf(list)) : list;
    }),
    removeWorktree: vi.fn((projectId: string, path: string): Promise<RemovedWorktree> => {
      const list = lists[projectId];
      if (Array.isArray(list)) lists[projectId] = list.filter((entry) => entry.path !== path);
      return Promise.resolve({ removed: path, branch: 't1/api', ignoredFileCount: 4 });
    }),
  };
}

async function renderWorktrees({ api = fakeApi(), sessions = [] as unknown[], projectId = signal(FLEET_ID) } = {}) {
  const { fixture } = await render(ProjectWorktreesComponent, {
    bindings: [inputBinding('projectId', projectId)],
    providers: [
      provideRouter([{ path: 'session/:sessionId', children: [] }]),
      { provide: FleetApiService, useValue: api },
      { provide: FleetEventsService, useValue: fakeFleetEvents({ sessions: signal(sessions) }) },
    ],
  });
  return { api, fixture, projectId };
}

const removeButtonOf = (name: string) => screen.getByRole('button', { name: `Remove worktree ${name}` });
const confirmation = () => screen.getByRole('group', { name: /^Confirm removing/ });
const confirmButton = () => within(confirmation()).getByRole('button', { name: 'Remove worktree' });

describe('the worktrees of a project', () => {
  describe('loading', () => {
    it('user sees a loading message until the worktrees arrive', async () => {
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: new Promise<never>(() => undefined) }) });

      expect(screen.getByRole('status', { name: 'Loading worktrees' })).toBeInTheDocument();
    });

    it('user is told the worktrees could not be listed, in words, and retries', async () => {
      const api = fakeApi();
      api.listWorktrees.mockRejectedValueOnce(new ApiError(500, 'GET /x'));
      await renderWorktrees({ api });

      expect(await screen.findByRole('alert')).toHaveTextContent('The worktrees could not be listed — try again.');
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(await screen.findByText('t1/api')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('puts the focus on the first worktree action once Retry brings the list', async () => {
      const api = fakeApi();
      api.listWorktrees.mockRejectedValueOnce(new ApiError(500, 'GET /x'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));

      await waitFor(() => expect(removeButtonOf('main')).toHaveFocus());
    });

    it('keeps the focus on Retry when Retry fails again', async () => {
      const api = fakeApi();
      api.listWorktrees.mockRejectedValue(new ApiError(500, 'GET /x'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));

      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
    });

    it('user sees an empty state when the project has no worktree', async () => {
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: [] }) });

      expect(await screen.findByText(/No worktrees yet/)).toBeInTheDocument();
      expect(screen.queryByRole('list')).not.toBeInTheDocument();
    });
  });

  describe('the list', () => {
    it('user sees the branch, the full path and the repository of each worktree', async () => {
      await renderWorktrees();

      const repository = await screen.findByRole('list', { name: 'Worktrees of /src/fleet' });
      const featureRow = within(repository).getByText('t1/api').closest('li')!;
      expect(within(featureRow).getByText('/home/me/.openfleet/worktrees/t1-api')).toBeInTheDocument();
      expect(within(repository).getAllByRole('listitem')).toHaveLength(2);
    });

    it('user sees which worktrees are clean and which are modified', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree({ branch: 'clean-one' }), worktree({ branch: 'dirty-one', path: '/w/dirty', isDirty: true, removable: false, notRemovableReason: 'dirty' })] });
      await renderWorktrees({ api });

      expect(within((await screen.findByText('clean-one')).closest('li')!).getByText('Clean')).toBeInTheDocument();
      expect(within(screen.getByText('dirty-one').closest('li')!).getByText('Modified')).toBeInTheDocument();
    });

    it('user sees which session works in a worktree, and no session otherwise', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree({ branch: 'busy', path: '/w/busy', isInUse: true, inUseBySessionId: 's-gimli', removable: false, notRemovableReason: 'in_use' }), worktree({ branch: 'idle', path: '/w/idle' })] });
      await renderWorktrees({ api, sessions: [{ id: 's-gimli', name: 'Gimli' }] });

      expect(within((await screen.findByText('busy')).closest('li')!).getByText('In use by Gimli')).toBeInTheDocument();
      expect(within(screen.getByText('idle').closest('li')!).getByText('No session')).toBeInTheDocument();
    });

    it('user opens the session working in a worktree from its usage line', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('in_use', { isInUse: true, inUseBySessionId: 's-gimli' })] });
      await renderWorktrees({ api, sessions: [{ id: 's-gimli', name: 'Gimli' }] });

      await userEvent.click(await screen.findByRole('link', { name: 'In use by Gimli' }));

      await waitFor(() => expect(TestBed.inject(Router).url).toBe('/session/s-gimli'));
    });

    it('gives the session link the accent colour and a target of at least 24px', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('in_use', { isInUse: true, inUseBySessionId: 's-gimli' })] });
      await renderWorktrees({ api, sessions: [{ id: 's-gimli', name: 'Gimli' }] });

      const link = getComputedStyle(await screen.findByRole('link', { name: 'In use by Gimli' }));

      expect(link.color).toBe('var(--accent)');
      expect(link.minHeight).toBe('1.5rem');
    });

    it('offers no link when the session working in a worktree is unknown', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('in_use', { isInUse: true, inUseBySessionId: 's-gone' })] });
      await renderWorktrees({ api });

      expect(await screen.findByText('In use by a session')).toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it.each([
      [1, '1 worktree'],
      [2, '2 worktrees'],
    ])('labels the counter next to the card title for %s', async (count, label) => {
      const items = Array.from({ length: count }, (_, index) => worktree({ branch: `task/${index}`, path: `/w/${index}` }));
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: items }) });

      expect(await screen.findByText(label)).toBeInTheDocument();
    });

    it('user sees a detached worktree by its short head', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('detached', { branch: null, isDetached: true, head: 'abc1234def5678', path: '/w/detached' })] });
      await renderWorktrees({ api });

      expect(await screen.findByText('detached · abc1234')).toBeInTheDocument();
    });

    it('names the Remove button of a detached worktree by its short head, not by its path', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('detached', { branch: null, isDetached: true, head: 'abc1234def5678', path: '/w/detached' })] });
      await renderWorktrees({ api });

      const button = await screen.findByRole('button', { name: 'Remove worktree detached · abc1234' });
      expect(button).not.toHaveAccessibleName(/\/w\/detached/);
    });

    it('keeps the Remove buttons of two detached worktrees at the same commit distinct', async () => {
      const sameCommit = { branch: null, isDetached: true, head: 'abc1234def5678' };
      const api = fakeApi({ [FLEET_ID]: [refused('detached', { ...sameCommit, path: '/w/first' }), refused('detached', { ...sameCommit, path: '/w/second' })] });
      await renderWorktrees({ api });

      expect(await screen.findByRole('button', { name: 'Remove worktree detached · abc1234 (first)' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove worktree detached · abc1234 (second)' })).toBeInTheDocument();
    });

    it('user sees a worktree whose folder is gone as missing', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('missing', { branch: 'gone', isPrunable: true, path: '/w/gone' })] });
      await renderWorktrees({ api });

      expect(within((await screen.findByText('gone')).closest('li')!).getByText('Missing')).toBeInTheDocument();
    });

    it('user does not see a worktree a session works in as missing when git no longer finds it', async () => {
      const api = fakeApi({ [FLEET_ID]: [refused('in_use', { branch: 'broken', isPrunable: true, path: '/w/broken', isInUse: true, inUseBySessionId: 's-gone' })] });
      await renderWorktrees({ api });

      const row = within((await screen.findByText('broken')).closest('li')!);

      expect(row.getByText('Not found by git')).toBeInTheDocument();
      expect(row.queryByText('Missing')).not.toBeInTheDocument();
    });

    const leftover = (overrides: Partial<WorktreeEntry> = {}) => refused('removal_refused',{ branch: 'half', path: '/w/half', isDirty: true, ...overrides });
    const rowOfLeftover = async () => (await screen.findByText('half')).closest('li')!;

    it('user sees the folder of an incomplete removal as leftover files, with what to do and no Remove button', async () => {
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: [leftover()] }) });

      const row = await rowOfLeftover();
      expect(within(row).getByText('Leftover files')).toBeInTheDocument();
      expect(row).toHaveTextContent('Do not commit what is left: Git no longer tracks this folder. First save any files to keep, then run chmod -R u+w on it and delete it. The branch is kept.');
      expect(within(row).queryByRole('button')).toBeNull();
    });

    it('asks to close the session first when one works in the leftover folder', async () => {
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: [leftover({ isInUse: true, inUseBySessionId: 's-gimli' })] }) });

      expect(await rowOfLeftover()).toHaveTextContent('Do not commit what is left: Git no longer tracks this folder. Close the session working in it, save any files to keep, then run chmod -R u+w on it and delete it. The branch is kept.');
    });

    const unreachable = (overrides: Partial<WorktreeEntry> = {}) => leftover({ isUnreachable: true, head: '', ...overrides });

    it('user sees an unreachable folder as unreachable, with why and no Remove button nor leftover advice', async () => {
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: [unreachable()] }) });

      const row = await rowOfLeftover();
      expect(within(row).getByText('Unreachable')).toBeInTheDocument();
      expect(row).toHaveTextContent('OpenFleet cannot reach its worktrees folder for now (permissions, an unmounted volume, or a renamed, missing or empty folder), so the state of this worktree is unknown. Do not remove or prune anything: check that the worktrees folder is mounted and readable.');
      expect(within(row).queryByRole('button')).toBeNull();
      expect(within(row).queryByText('Leftover files')).not.toBeInTheDocument();
      expect(row).not.toHaveTextContent('chmod');
    });

    it('names the session that works in an unreachable folder', async () => {
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: [unreachable({ isInUse: true, inUseBySessionId: 's-gimli' })] }), sessions: [{ id: 's-gimli', name: 'Gimli' }] });

      expect(await rowOfLeftover()).toHaveTextContent('In use by Gimli');
    });

    it('shows a branch name made of markup as plain text', async () => {
      const hostile = '<img src=x onerror=alert(1)>';
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: [worktree({ branch: hostile })] }) });

      expect(await screen.findByText(hostile)).toBeInTheDocument();
      expect(document.querySelector('img')).toBeNull();
    });

    it('lists fifty worktrees and keeps a very long path whole, readable by wrapping', async () => {
      const longPath = `/home/me/.openfleet/worktrees/${'very-long-segment-'.repeat(30)}end`;
      const many = Array.from({ length: 50 }, (_, index) => worktree({ branch: `task/${index}`, path: index === 49 ? longPath : `/w/${index}` }));
      await renderWorktrees({ api: fakeApi({ [FLEET_ID]: many }) });

      expect(await screen.findAllByRole('listitem')).toHaveLength(50);
      expect(screen.getByText(longPath)).toBeInTheDocument();
    });
  });

  describe('a worktree that cannot be removed', () => {
    const reasonsOfATrackedWorktree = WORKTREE_REFUSAL_REASONS.filter((reason) => reason !== 'removal_refused');

    it.each(reasonsOfATrackedWorktree)('user reads why in words when the reason is %s', async (reason) => {
      const api = fakeApi({ [FLEET_ID]: [refused(reason, { branch: 'kept' })] });
      await renderWorktrees({ api });

      const row = (await screen.findByText('kept')).closest('li')!;
      expect(within(row).getByText(refusalSentence(reason))).toBeInTheDocument();
      expect(row).not.toHaveTextContent(reason.includes('_') ? reason : `(${reason})`);
    });

    it('offers no action: Remove is unavailable and a click opens nothing and removes nothing', async () => {
      const api = fakeApi({ [FLEET_ID]: [mainWorktree()] });
      await renderWorktrees({ api });

      const button = await screen.findByRole('button', { name: 'Remove worktree main' });
      await userEvent.click(button);

      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(refusalSentence('main'));
      expect(screen.queryByRole('group', { name: /^Confirm removing/ })).not.toBeInTheDocument();
      expect(api.removeWorktree).not.toHaveBeenCalled();
    });
  });

  describe('removing a worktree', () => {
    it('asks for a confirmation that names the loss of ignored files and keeps the branch', async () => {
      await renderWorktrees();

      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      expect(confirmation()).toHaveTextContent(/every file git ignores/);
      expect(confirmation()).toHaveTextContent(/node_modules, \.env/);
      expect(confirmation()).toHaveTextContent(/branch and its commits are kept/);
    });

    it('moves the focus to Cancel when the confirmation opens', async () => {
      await renderWorktrees();

      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await waitFor(() => expect(within(confirmation()).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    });

    it('removes nothing when the user cancels, and the focus returns to Remove', async () => {
      const { api } = await renderWorktrees();
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(within(confirmation()).getByRole('button', { name: 'Cancel' }));

      expect(api.removeWorktree).not.toHaveBeenCalled();
      expect(screen.queryByRole('group', { name: /^Confirm removing/ })).not.toBeInTheDocument();
      await waitFor(() => expect(removeButtonOf('t1/api')).toHaveFocus());
    });

    it('cancels with Escape', async () => {
      await renderWorktrees();
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.keyboard('{Escape}');

      expect(screen.queryByRole('group', { name: /^Confirm removing/ })).not.toBeInTheDocument();
    });

    it('removes the worktree by its path once, then it disappears and the user is told what was deleted', async () => {
      const { api } = await renderWorktrees();
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(confirmButton());

      expect(api.removeWorktree).toHaveBeenCalledExactlyOnceWith(FLEET_ID, '/home/me/.openfleet/worktrees/t1-api');
      await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
      expect(screen.getByRole('status', { name: 'Removal result' })).toHaveTextContent('Removed t1/api — 4 ignored files deleted. The branch is kept.');
    });

    it('lists the worktrees again after a removal so a changed state is visible', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree(), worktree({ branch: 't2/web', path: '/w/t2' })] });
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      api.listWorktrees.mockResolvedValue(listOf([refused('in_use', { branch: 't2/web', path: '/w/t2' })]));

      await userEvent.click(confirmButton());

      await waitFor(() => expect(removeButtonOf('t2/web')).toHaveAttribute('aria-disabled', 'true'));
    });

    it('keeps the worktree on screen until the daemon confirms', async () => {
      const api = fakeApi();
      let confirmRemoval: () => void = () => undefined;
      api.removeWorktree.mockImplementation((_projectId, path) => new Promise((resolve) => (confirmRemoval = () => resolve({ removed: path, branch: 't1/api' }))));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(confirmButton());

      expect(screen.getByText('t1/api')).toBeInTheDocument();
      expect(within(confirmation()).getByRole('button', { name: 'Removing…' })).toHaveAttribute('aria-disabled', 'true');
      api.listWorktrees.mockResolvedValue(listOf([mainWorktree()]));
      confirmRemoval();
      await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
    });

    it('shows Cancel and the Remove of every row as disabled while a removal runs', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree(), worktree({ branch: 't2/web', path: '/w/t2' })] });
      api.removeWorktree.mockImplementation(() => new Promise(() => undefined));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      expect(removeButtonOf('t2/web')).not.toHaveAttribute('aria-disabled');

      await userEvent.click(confirmButton());

      expect(within(confirmation()).getByRole('button', { name: 'Cancel' })).toHaveAttribute('aria-disabled', 'true');
      expect(removeButtonOf('t2/web')).toHaveAttribute('aria-disabled', 'true');
    });

    it('sends a single request when the user confirms twice in a row', async () => {
      const api = fakeApi();
      api.removeWorktree.mockImplementation(() => new Promise(() => undefined));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.dblClick(confirmButton());

      expect(api.removeWorktree).toHaveBeenCalledTimes(1);
    });

    it('says the daemon refused, in words and without a code, and keeps the worktree', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(refusalError('constraint_violation', 'dirty'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(confirmButton());

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('It has uncommitted, staged or untracked files — commit or discard them first.');
      expect(alert).not.toHaveTextContent(/constraint_violation|raw daemon words|400|409/);
      expect(screen.getByText('t1/api')).toBeInTheDocument();
    });

    const userRemovesAndTheDaemonRefuses = async (words: { message: string; hint: string }) => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(refusalError('constraint_violation', 'removal_refused', words));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      await userEvent.click(confirmButton());
      return screen.findByRole('alert');
    };

    it('tells the user not to commit what a stopped removal left, and how to finish it', async () => {
      const alert = await userRemovesAndTheDaemonRefuses({
        message: 'do not commit what is left: git was stopped while removing the worktree.',
        hint: 'Delete the directory, then run git worktree remove <path> in the repository.',
      });

      expect(alert).toHaveTextContent('Do not commit what is left: git was stopped while removing the worktree. Delete the directory, then run git worktree remove <path> in the repository.');
    });

    it('gives the words of the daemon when git refuses to remove the worktree', async () => {
      const alert = await userRemovesAndTheDaemonRefuses({
        message: 'git refused to remove the worktree.',
        hint: 'It changed while it was being removed; check it with git status.',
      });

      expect(alert).toHaveTextContent('Git refused to remove the worktree. It changed while it was being removed; check it with git status.');
    });

    it('names the directory of the worktree that was not removed, in the failure message itself', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(refusalError('constraint_violation', 'removal_refused', { message: 'do not commit what is left.', hint: 'Delete the directory.' }));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(confirmButton());

      const [[, removedPath]] = api.removeWorktree.mock.calls;
      expect(await screen.findByRole('alert')).toHaveTextContent(removedPath);
    });

    it('returns the focus to the Remove button of the same row after a refusal', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(refusalError('constraint_violation', 'dirty'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(confirmButton());

      await waitFor(() => expect(removeButtonOf('t1/api')).toHaveFocus());
    });

    it('lists the worktrees again after a refusal so a changed state is visible', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(refusalError('directory_in_use', 'in_use'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      api.listWorktrees.mockResolvedValue(listOf([mainWorktree(), refused('in_use', { isInUse: true, inUseBySessionId: 's1' })]));

      await userEvent.click(confirmButton());

      await waitFor(() => expect(screen.getByRole('button', { name: 'Remove worktree t1/api' })).toHaveAttribute('aria-disabled', 'true'));
      expect(screen.getByRole('alert')).toHaveTextContent('A session is working in it — close that session first.');
    });

    it.each([
      ['the request times out', new DOMException('signal timed out', 'TimeoutError')],
      ['the connection fails', new TypeError('Failed to fetch')],
    ])('does not claim a result when %s, and lists the worktrees again', async (_case, failure) => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(failure);
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      const listingsBeforeRemoving = api.listWorktrees.mock.calls.length;

      await userEvent.click(confirmButton());

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('The daemon did not answer: the worktree may or may not be removed — check the list before trying again.');
      expect(alert).not.toHaveTextContent('was not removed');
      expect(api.listWorktrees.mock.calls.length).toBeGreaterThan(listingsBeforeRemoving);
    });

    it('offers Retry, with the focus on it, when the result is unknown and the worktrees cannot be listed again', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(new TypeError('Failed to fetch'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      api.listWorktrees.mockRejectedValue(new TypeError('Failed to fetch'));

      await userEvent.click(confirmButton());

      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
      expect(screen.getByText('The worktrees could not be listed — check your connection, then try again.')).toBeInTheDocument();
      expect(screen.getByText(/the worktree may or may not be removed/)).toBeInTheDocument();
      expect(screen.queryByRole('list')).not.toBeInTheDocument();
    });

    it.each([
      ['its answer is lost', new TypeError('Failed to fetch')],
      ['it fails after deleting part', refusalError('constraint_violation', 'removal_refused')],
    ])('keeps the focus on the failure message when %s and the worktree has left the list', async (_case, failure) => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(failure);
      const { fixture } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      api.listWorktrees.mockResolvedValue(listOf([mainWorktree()]));

      await userEvent.click(confirmButton());
      await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
      await fixture.whenStable();

      await waitFor(() => expect(document.activeElement).toContainElement(screen.getByRole('alert')));
      expect(document.activeElement).not.toBe(document.body);
    });

    it('keeps the focus on the failure message when the answer is lost and the worktree leaves the list later', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(new TypeError('Failed to fetch'));
      const { fixture } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      let listWithoutTheWorktree: () => void = () => undefined;
      api.listWorktrees.mockImplementationOnce(() => new Promise((resolve) => (listWithoutTheWorktree = () => resolve(listOf([mainWorktree()])))));
      await userEvent.click(confirmButton());
      await waitFor(() => expect(removeButtonOf('t1/api')).toHaveFocus());

      listWithoutTheWorktree();
      await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
      await fixture.whenStable();

      await waitFor(() => expect(document.activeElement).toContainElement(screen.getByRole('alert')));
      expect(document.activeElement).not.toBe(document.body);
    });

    it('keeps the focus on the failure message when the row becomes leftover files and loses its Remove button', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValue(new TypeError('Failed to fetch'));
      const { fixture } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      let listTheLeftover: () => void = () => undefined;
      const leftoverList = listOf([mainWorktree(), refused('removal_refused', { isDirty: true })]);
      api.listWorktrees.mockImplementationOnce(() => new Promise((resolve) => (listTheLeftover = () => resolve(leftoverList))));
      await userEvent.click(confirmButton());
      await waitFor(() => expect(removeButtonOf('t1/api')).toHaveFocus());

      listTheLeftover();
      await screen.findByText('Leftover files');
      await fixture.whenStable();

      await waitFor(() => expect(document.activeElement).toContainElement(screen.getByRole('alert')));
    });

    it('lets the user retry when the daemon cannot be reached', async () => {
      const api = fakeApi();
      api.removeWorktree.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      await userEvent.click(confirmButton());

      await screen.findByRole('alert');
      await userEvent.click(screen.getByRole('button', { name: 'Remove worktree t1/api' }));
      await userEvent.click(confirmButton());
      await waitFor(() => expect(api.removeWorktree).toHaveBeenCalledTimes(2));
    });
  });

  describe('focus held outside the card', () => {
    const unreachable = () => new TypeError('Failed to fetch');
    const settle = async (fixture: { whenStable: () => Promise<unknown>; detectChanges: () => void }) => {
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const userTypesElsewhere = () => {
      const field = document.body.appendChild(document.createElement('input'));
      field.focus();
      return field;
    };
    afterEach(() => document.querySelectorAll('body > input').forEach((field) => field.remove()));

    it.each([
      ['brings the list', () => Promise.resolve(listOf([mainWorktree(), worktree()]))],
      ['fails again', () => Promise.reject(unreachable())],
    ])('stays where the user types when Retry %s', async (_case, listingAnswer) => {
      const api = fakeApi();
      api.listWorktrees.mockRejectedValueOnce(unreachable());
      const { fixture } = await renderWorktrees({ api });
      let answerRetry: () => void = () => undefined;
      api.listWorktrees.mockImplementationOnce(() => new Promise((resolve) => (answerRetry = () => resolve(listingAnswer()))));
      await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
      const field = userTypesElsewhere();

      answerRetry();
      await settle(fixture);

      expect(field).toHaveFocus();
    });

    it.each(['succeeds', 'fails'] as const)('stays where the user types when a removal %s late', async (outcome) => {
      const api = fakeApi();
      let endRemoval: () => void = () => undefined;
      api.removeWorktree.mockImplementation((_projectId, path) =>
        new Promise((resolve, reject) => (endRemoval = () => (outcome === 'succeeds' ? resolve({ removed: path, branch: 't1/api' }) : reject(unreachable())))),
      );
      const { fixture } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      await userEvent.click(confirmButton());
      const field = userTypesElsewhere();

      endRemoval();
      await settle(fixture);

      expect(field).toHaveFocus();
    });
  });

  describe('the name in a removal result', () => {
    const detached = (path: string) => worktree({ branch: null, isDetached: true, head: 'abc1234def5678', path });
    const userRemovesADetachedWorktree = async (items: WorktreeEntry[], name: string) => {
      const api = fakeApi({ [FLEET_ID]: items });
      let confirmRemoval: () => void = () => undefined;
      api.removeWorktree.mockImplementation((_projectId, path) => new Promise((resolve) => (confirmRemoval = () => resolve({ removed: path, branch: '' }))));
      const projectId = signal(FLEET_ID);
      const { fixture } = await renderWorktrees({ api, projectId });
      await userEvent.click(await screen.findByRole('button', { name: `Remove worktree ${name}` }));
      await userEvent.click(confirmButton());
      return { api, fixture, projectId, confirmRemoval: () => confirmRemoval() };
    };

    it('has no folder suffix for a lone detached worktree listed again meanwhile', async () => {
      const { api, projectId, fixture, confirmRemoval } = await userRemovesADetachedWorktree([detached('/w/only')], 'detached · abc1234');
      api.listWorktrees.mockImplementation(() => Promise.resolve(listOf([detached('/w/only')])));
      projectId.set(ARMADA_ID);
      await fixture.whenStable();
      projectId.set(FLEET_ID);
      await screen.findByRole('button', { name: 'Remove worktree detached · abc1234' });

      confirmRemoval();

      expect(await screen.findByRole('status', { name: 'Removal result' })).toHaveTextContent('Removed detached · abc1234. The branch is kept.');
    });

    it('keeps the folder suffix of a twin detached worktree while the list loads', async () => {
      const twins = [detached('/w/first'), detached('/w/second')];
      const { api, projectId, fixture, confirmRemoval } = await userRemovesADetachedWorktree(twins, 'detached · abc1234 (first)');
      api.listWorktrees.mockImplementation(() => new Promise<never>(() => undefined));
      projectId.set(ARMADA_ID);
      await fixture.whenStable();
      projectId.set(FLEET_ID);
      await fixture.whenStable();
      await screen.findByRole('status', { name: 'Loading worktrees' });

      confirmRemoval();

      expect(await screen.findByRole('status', { name: 'Removal result' })).toHaveTextContent('Removed detached · abc1234 (first). The branch is kept.');
    });
  });

  describe('switching project', () => {
    it('shows the worktrees of the new project and none of the previous one', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree({ branch: 'fleet-branch' })], [ARMADA_ID]: [worktree({ branch: 'armada-branch', path: '/w/armada', repoPath: '/src/armada' })] });
      const { projectId } = await renderWorktrees({ api });
      expect(await screen.findByText('fleet-branch')).toBeInTheDocument();

      projectId.set(ARMADA_ID);

      expect(await screen.findByText('armada-branch')).toBeInTheDocument();
      expect(screen.queryByText('fleet-branch')).not.toBeInTheDocument();
    });

    it('keeps a removal busy when the removal of the project the user left ends', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree()], [ARMADA_ID]: [worktree({ branch: 'armada-branch', path: '/w/armada' })] });
      let endFleetRemoval: () => void = () => undefined;
      api.removeWorktree.mockImplementation((projectId, path) =>
        new Promise((resolve) => {
          if (projectId === FLEET_ID) endFleetRemoval = () => resolve({ removed: path, branch: 't1/api' });
        }),
      );
      const { projectId, fixture } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      await userEvent.click(confirmButton());
      projectId.set(ARMADA_ID);
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree armada-branch' }));
      await userEvent.click(confirmButton());

      endFleetRemoval();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(within(confirmation()).getByRole('button', { name: 'Removing…' })).toHaveAttribute('aria-disabled', 'true');
    });

    const partialRemoval = () => refusalError('constraint_violation', 'removal_refused', { message: 'do not commit what is left.' });

    const userLeavesTheProjectDuringARemovalAndComesBack = async ({ listOnReturn }: { listOnReturn?: Promise<ReturnType<typeof listOf>> } = {}) => {
      const api = fakeApi({ [FLEET_ID]: [worktree(), worktree({ branch: 't2/web', path: '/w/t2' })], [ARMADA_ID]: [] });
      const firstRemoval = { succeed: (): void => undefined, fail: (_error: Error): void => undefined };
      const secondRemoval = { succeed: (): void => undefined, fail: (_error: Error): void => undefined };
      api.removeWorktree.mockImplementation((_projectId, path) =>
        new Promise((resolve, reject) => {
          const isSecond = path === '/w/t2';
          const removal = isSecond ? secondRemoval : firstRemoval;
          removal.succeed = () => resolve({ removed: path, branch: isSecond ? 't2/web' : 't1/api' });
          removal.fail = reject;
        }),
      );
      const { projectId, fixture } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
      await userEvent.click(confirmButton());
      projectId.set(ARMADA_ID);
      expect(await screen.findByText(/No worktrees yet/)).toBeInTheDocument();
      if (listOnReturn) api.listWorktrees.mockImplementationOnce(() => listOnReturn as Promise<never>);
      projectId.set(FLEET_ID);
      if (listOnReturn) await screen.findByRole('status', { name: 'Loading worktrees' });
      else await screen.findByRole('button', { name: 'Remove worktree t2/web' });
      api.listWorktrees.mockResolvedValue(listOf([worktree({ branch: 't2/web', path: '/w/t2' })]));
      return { api, firstRemoval, secondRemoval, fixture };
    };

    const answersOnScreen = () => [...screen.queryAllByRole('alert'), ...screen.queryAllByRole('status', { name: 'Removal result' })].map((answer) => answer.textContent).join(' | ');

    const userStartsAnotherRemoval = async () => {
      await userEvent.click(removeButtonOf('t2/web'));
      await userEvent.click(confirmButton());
    };

    it('shows the failure of a removal started before leaving the project and coming back', async () => {
      const { firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack();

      firstRemoval.fail(partialRemoval());

      expect(await screen.findByRole('alert')).toHaveTextContent('Do not commit what is left.');
    });

    it('shows the result of a removal started before leaving the project and coming back', async () => {
      const { firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack();

      firstRemoval.succeed();

      expect(await screen.findByRole('status', { name: 'Removal result' })).toHaveTextContent('Removed t1/api');
    });

    it.each([
      ['succeeds', 'status', 'Removed t1/api'],
      ['fails', 'alert', 'Do not commit what is left.'],
    ] as const)('shows the answer and leaves a newer confirmation alone when an earlier removal %s', async (outcome, role, words) => {
      const { firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userStartsAnotherRemoval();

      if (outcome === 'succeeds') firstRemoval.succeed();
      else firstRemoval.fail(partialRemoval());
      await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
      await fixture.whenStable();

      expect(screen.getByRole(role)).toHaveTextContent(words);
      expect(within(confirmation()).getByRole('button', { name: 'Removing…' })).toHaveAttribute('aria-disabled', 'true');
    });

    it.each(['succeeds', 'fails'] as const)('keeps a newer confirmation that is not confirmed yet open when an earlier removal %s', async (outcome) => {
      const { firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userEvent.click(removeButtonOf('t2/web'));
      await waitFor(() => expect(within(confirmation()).getByRole('button', { name: 'Cancel' })).toHaveFocus());

      if (outcome === 'succeeds') firstRemoval.succeed();
      else firstRemoval.fail(partialRemoval());
      await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
      await fixture.whenStable();

      expect(within(confirmation()).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    });

    it.each([
      ['the older removal answers first', ['first', 'second']],
      ['the newer removal answers first', ['second', 'first']],
    ] as const)('keeps every warning on screen when %s', async (_case, order) => {
      const { firstRemoval, secondRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userStartsAnotherRemoval();
      const removals = { first: firstRemoval, second: secondRemoval };

      for (const which of order) {
        removals[which].fail(partialRemoval());
        await fixture.whenStable();
      }

      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
      expect(answersOnScreen()).toContain('/home/me/.openfleet/worktrees/t1-api');
      expect(answersOnScreen()).toContain('/w/t2');
    });

    it.each([
      ['the older removal answers first', ['first', 'second']],
      ['the newer removal answers first', ['second', 'first']],
    ] as const)('keeps a warning and a result on screen when %s', async (_case, order) => {
      const { firstRemoval, secondRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userStartsAnotherRemoval();
      const answer = { first: () => firstRemoval.fail(partialRemoval()), second: () => secondRemoval.succeed() };

      for (const which of order) {
        answer[which]();
        await fixture.whenStable();
      }

      await waitFor(() => expect(answersOnScreen()).toContain('Removed t2/web'));
      expect(answersOnScreen()).toContain('Do not commit what is left.');
    });

    it.each([
      ['the older removal answers first', ['first', 'second']],
      ['the newer removal answers first', ['second', 'first']],
    ] as const)('keeps both results on screen when %s', async (_case, order) => {
      const { firstRemoval, secondRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userStartsAnotherRemoval();
      const removals = { first: firstRemoval, second: secondRemoval };

      for (const which of order) {
        removals[which].succeed();
        await fixture.whenStable();
      }

      await waitFor(() => expect(answersOnScreen()).toContain('Removed t2/web'));
      expect(answersOnScreen()).toContain('Removed t1/api');
    });

    it('clears the earlier answers when the user asks for a new removal', async () => {
      const { firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack();
      firstRemoval.fail(partialRemoval());
      await screen.findByRole('alert');

      await userEvent.click(removeButtonOf('t2/web'));

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    const pendingList = () => {
      let arrive: (list: ReturnType<typeof listOf>) => void = () => undefined;
      let fail: (error: Error) => void = () => undefined;
      const promise = new Promise<ReturnType<typeof listOf>>((resolve, reject) => {
        arrive = resolve;
        fail = reject;
      });
      return { promise, arrive: (items: WorktreeEntry[]) => arrive(listOf(items)), fail: (error: Error) => fail(error) };
    };
    const bothWorktrees = () => [worktree(), worktree({ branch: 't2/web', path: '/w/t2' })];
    const unreachable = () => new TypeError('Failed to fetch');

    it.each([
      ['fails with a refusal', () => partialRemoval()],
      ['fails without an answer', () => unreachable()],
    ])('offers Retry when an earlier removal %s while the list loads and listing fails', async (_case, failure) => {
      const { api, firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack({ listOnReturn: pendingList().promise });
      api.listWorktrees.mockRejectedValue(unreachable());

      firstRemoval.fail(failure());

      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('offers Retry when an earlier removal ends without an answer and listing fails', async () => {
      const { api, firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack();
      api.listWorktrees.mockRejectedValue(unreachable());

      firstRemoval.fail(unreachable());

      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('still offers Retry for a newer removal without an answer when an earlier refusal lists again', async () => {
      const { api, firstRemoval, secondRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userStartsAnotherRemoval();
      api.listWorktrees.mockImplementationOnce(() => new Promise<never>(() => undefined)).mockRejectedValue(unreachable());

      secondRemoval.fail(unreachable());
      await fixture.whenStable();
      firstRemoval.fail(partialRemoval());

      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('closes an open confirmation when its row stays listed and turns into leftover files', async () => {
      const { api, firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userEvent.click(removeButtonOf('t2/web'));
      api.listWorktrees.mockResolvedValue(listOf([refused('removal_refused', { branch: 't2/web', path: '/w/t2', isDirty: true })]));

      firstRemoval.succeed();
      await screen.findByText('Leftover files');
      await fixture.whenStable();

      expect(screen.queryByRole('group', { name: /^Confirm removing/ })).not.toBeInTheDocument();
    });

    describe('a focused session link when the worktrees are listed again', () => {
      const usedByGimli = () => refused('in_use', { branch: 't2/web', path: '/w/t2', isInUse: true, inUseBySessionId: 's-gimli' });
      async function userHoldsTheSessionLinkWhileTheListIsOnItsWay() {
        const listAfterRemoval = pendingList();
        const api = fakeApi({ [FLEET_ID]: [worktree(), usedByGimli()] });
        const { fixture } = await renderWorktrees({ api, sessions: [{ id: 's-gimli', name: 'Gimli' }] });
        await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
        api.listWorktrees.mockReturnValue(listAfterRemoval.promise);
        await userEvent.click(confirmButton());
        await fixture.whenStable();
        screen.getByRole('link', { name: 'In use by Gimli' }).focus();
        return { listAfterRemoval, fixture };
      }

      it('keeps the focus on the link while its row still has the session', async () => {
        const { listAfterRemoval, fixture } = await userHoldsTheSessionLinkWhileTheListIsOnItsWay();

        listAfterRemoval.arrive([usedByGimli()]);
        await fixture.whenStable();

        expect(screen.getByRole('link', { name: 'In use by Gimli' })).toHaveFocus();
      });

      it('moves the focus to the Remove button of its row when the row has lost its session', async () => {
        const { listAfterRemoval, fixture } = await userHoldsTheSessionLinkWhileTheListIsOnItsWay();

        listAfterRemoval.arrive([worktree({ branch: 't3/cli', path: '/w/t3' }), worktree({ branch: 't2/web', path: '/w/t2' })]);
        await fixture.whenStable();

        await waitFor(() => expect(removeButtonOf('t2/web')).toHaveFocus());
      });
    });

    it('lists again when an earlier removal succeeds, so its row does not come back under the result', async () => {
      const listOnReturn = pendingList();
      const { firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack({ listOnReturn: listOnReturn.promise });

      firstRemoval.succeed();
      await fixture.whenStable();
      listOnReturn.arrive(bothWorktrees());

      expect(await screen.findByRole('button', { name: 'Remove worktree t2/web' })).toBeInTheDocument();
      await fixture.whenStable();
      expect(screen.queryByRole('button', { name: 'Remove worktree t1/api' })).not.toBeInTheDocument();
    });

    it('keeps a removed row gone when a listing asked before the removal arrives after it', async () => {
      const { api, firstRemoval, secondRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
      await userStartsAnotherRemoval();
      const staleList = pendingList();
      api.listWorktrees.mockImplementationOnce(() => staleList.promise as Promise<never>).mockResolvedValue(listOf([]));
      firstRemoval.fail(partialRemoval());
      await fixture.whenStable();

      secondRemoval.succeed();
      await fixture.whenStable();
      staleList.arrive([worktree({ branch: 't2/web', path: '/w/t2' })]);
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
      await fixture.whenStable();

      expect(screen.queryByRole('button', { name: 'Remove worktree t2/web' })).not.toBeInTheDocument();
    });

    describe('focus when the worktrees are listed again', () => {
      const answerHoldingFocus = () => (document.activeElement === document.body ? null : (document.activeElement as HTMLElement));
      const settle = async (fixture: { whenStable: () => Promise<unknown>; detectChanges: () => void }) => {
        await new Promise((resolve) => setTimeout(resolve));
        fixture.detectChanges();
        await fixture.whenStable();
      };
      const userComesBackToAListThatCannotBeListed = async () => {
        const listOnReturn = pendingList();
        const setup = await userLeavesTheProjectDuringARemovalAndComesBack({ listOnReturn: listOnReturn.promise });
        listOnReturn.fail(unreachable());
        await screen.findByRole('button', { name: 'Retry' });
        return setup;
      };
      const retryButton = () => screen.getByRole('button', { name: 'Retry' });

      it.each(['succeeds', 'fails'] as const)('leaves Retry for the first worktree action when an earlier removal %s and the list arrives', async (outcome) => {
        const { firstRemoval } = await userComesBackToAListThatCannotBeListed();
        retryButton().focus();

        if (outcome === 'succeeds') firstRemoval.succeed();
        else firstRemoval.fail(partialRemoval());

        await waitFor(() => expect(removeButtonOf('t2/web')).toHaveFocus());
      });

      it('leaves the empty state for the first worktree action when worktrees arrive', async () => {
        const listOnReturn = pendingList();
        const { firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack({ listOnReturn: listOnReturn.promise });
        listOnReturn.arrive([]);
        (await screen.findByText(/No worktrees yet/)).focus();

        firstRemoval.fail(partialRemoval());

        await waitFor(() => expect(removeButtonOf('t2/web')).toHaveFocus());
      });

      it('leaves the empty state for Retry when the worktrees cannot be listed', async () => {
        const listOnReturn = pendingList();
        const { api, firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack({ listOnReturn: listOnReturn.promise });
        listOnReturn.arrive([]);
        (await screen.findByText(/No worktrees yet/)).focus();
        api.listWorktrees.mockRejectedValue(unreachable());

        firstRemoval.fail(unreachable());

        await waitFor(() => expect(retryButton()).toHaveFocus());
      });

      it('falls back to the first landing point when a focused row leaves with no answer about it', async () => {
        const { api, firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack();
        removeButtonOf('t2/web').focus();
        api.listWorktrees.mockResolvedValue(listOf([]));

        firstRemoval.succeed();

        await waitFor(() => expect(screen.getByText(/No worktrees yet/)).toHaveFocus());
      });

      it('keeps the focus Retry owes when an earlier removal lists again before Retry answers', async () => {
        const { api, firstRemoval } = await userComesBackToAListThatCannotBeListed();
        api.listWorktrees.mockImplementationOnce(() => pendingList().promise as Promise<never>);
        await userEvent.click(retryButton());

        firstRemoval.succeed();

        await waitFor(() => expect(removeButtonOf('t2/web')).toHaveFocus());
      });

      it('drops the focus Retry owes when the user switches project', async () => {
        const api = fakeApi({ [FLEET_ID]: [worktree()], [ARMADA_ID]: [] });
        api.listWorktrees.mockRejectedValueOnce(unreachable());
        const { projectId, fixture } = await renderWorktrees({ api });
        api.listWorktrees.mockImplementationOnce(() => pendingList().promise as Promise<never>);
        await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));

        projectId.set(ARMADA_ID);
        await screen.findByText(/No worktrees yet/);
        await settle(fixture);

        expect(document.body).toHaveFocus();
      });

      it.each([
        ['succeeds', 'status'],
        ['fails and its row has left the list', 'alert'],
      ] as const)('lands on the answer when the removal %s while its Remove button has the focus', async (outcome, role) => {
        const { firstRemoval } = await userLeavesTheProjectDuringARemovalAndComesBack();
        removeButtonOf('t1/api').focus();

        if (role === 'status') firstRemoval.succeed();
        else firstRemoval.fail(partialRemoval());

        await waitFor(() => expect(answerHoldingFocus()).toContainElement(screen.queryByRole(role)));
      });

      it('lands on the answer and drops the open confirmation when the removal of its worktree succeeds', async () => {
        const { api, firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
        await userEvent.click(removeButtonOf('t1/api'));
        await waitFor(() => expect(within(confirmation()).getByRole('button', { name: 'Cancel' })).toHaveFocus());
        api.listWorktrees.mockResolvedValue(listOf(bothWorktrees()));

        firstRemoval.succeed();

        await waitFor(() => expect(answerHoldingFocus()).toContainElement(screen.queryByRole('status', { name: 'Removal result' })));
        await fixture.whenStable();
        expect(screen.queryByRole('group', { name: /^Confirm removing/ })).not.toBeInTheDocument();
      });

      it.each(['succeeds', 'fails'] as const)('takes nothing from another worktree when the removal %s', async (outcome) => {
        const { firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
        removeButtonOf('t2/web').focus();

        if (outcome === 'succeeds') firstRemoval.succeed();
        else firstRemoval.fail(partialRemoval());
        await waitFor(() => expect(screen.queryByText('t1/api', { selector: 'li *' })).not.toBeInTheDocument());
        await fixture.whenStable();

        expect(removeButtonOf('t2/web')).toHaveFocus();
      });

      it('takes nothing from a control outside the card when the list gives way to Retry', async () => {
        const { api, firstRemoval, fixture } = await userLeavesTheProjectDuringARemovalAndComesBack();
        const elsewhere = document.body.appendChild(document.createElement('button'));
        elsewhere.focus();
        api.listWorktrees.mockRejectedValue(unreachable());

        firstRemoval.fail(unreachable());
        await screen.findByRole('button', { name: 'Retry' });
        await fixture.whenStable();

        expect(elsewhere).toHaveFocus();
        elsewhere.remove();
      });

      it('leaves the focus where the user left it when the failed removal keeps its row', async () => {
        const api = fakeApi();
        api.removeWorktree.mockRejectedValue(refusalError('constraint_violation', 'dirty'));
        const { fixture } = await renderWorktrees({ api });
        await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));
        const listAfterFailure = pendingList();
        api.listWorktrees.mockImplementationOnce(() => listAfterFailure.promise as Promise<never>);
        await userEvent.click(confirmButton());
        await waitFor(() => expect(removeButtonOf('t1/api')).toHaveFocus());
        removeButtonOf('t1/api').blur();

        listAfterFailure.arrive([mainWorktree(), worktree()]);
        await settle(fixture);
        await settle(fixture);

        expect(document.body).toHaveFocus();
      });
    });

    it('ignores a late answer for the project the user left', async () => {
      let answerFleet: (list: ReturnType<typeof listOf>) => void = () => undefined;
      const api = fakeApi({ [ARMADA_ID]: [worktree({ branch: 'armada-branch', path: '/w/armada' })] });
      api.listWorktrees.mockImplementation((projectId: string) =>
        projectId === FLEET_ID ? new Promise((resolve) => (answerFleet = resolve)) : Promise.resolve(listOf([worktree({ branch: 'armada-branch', path: '/w/armada' })])),
      );
      const { projectId, fixture } = await renderWorktrees({ api });

      projectId.set(ARMADA_ID);
      expect(await screen.findByText('armada-branch')).toBeInTheDocument();
      answerFleet(listOf([worktree({ branch: 'fleet-branch' })]));

      await fixture.whenStable();
      fixture.detectChanges();
      expect(screen.queryByText('fleet-branch')).not.toBeInTheDocument();
      expect(screen.getByText('armada-branch')).toBeInTheDocument();
    });

    it('closes a confirmation opened for the previous project', async () => {
      const api = fakeApi({ [FLEET_ID]: [worktree()], [ARMADA_ID]: [worktree({ branch: 'other', path: '/w/other' })] });
      const { projectId } = await renderWorktrees({ api });
      await userEvent.click(await screen.findByRole('button', { name: 'Remove worktree t1/api' }));

      projectId.set(ARMADA_ID);

      expect(await screen.findByText('other')).toBeInTheDocument();
      expect(screen.queryByRole('group', { name: /^Confirm removing/ })).not.toBeInTheDocument();
    });
  });
});
