import { mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempDirTracker } from '../../tempDirTracker.js';
import { leftoversInWorktree } from './leftoversInWorktree.js';
import { createWorktreeRootsResolver } from './worktreeRootsResolver.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const SESSION_ID = 'child-1';
const FOREIGN_PID = 4242;
const DAEMON_PID = 1;

function aResolver({ recordedRealPath }: { recordedRealPath: string | null | undefined }) {
  return createWorktreeRootsResolver({ recordedRealPathOf: () => recordedRealPath, realpath });
}

describe('the roots of the worktree of a closed session', () => {
  it('is the real path recorded when the session was created, whatever alias the directory is spelled with', async () => {
    const aliasResolver = createWorktreeRootsResolver({ recordedRealPathOf: () => '/private/tmp/of-wt/feat-x', realpath: async () => '/private/tmp/of-wt/feat-x' });

    const roots = await aliasResolver({ id: SESSION_ID, directory: '/tmp/of-wt/feat-x' });

    expect(roots).toEqual(['/private/tmp/of-wt/feat-x']);
  });

  it('is the recorded real path while the directory still resolves to it', async () => {
    const directory = tempDirs.make('of-roots-');

    const roots = await aResolver({ recordedRealPath: realpathSync(directory) })({ id: SESSION_ID, directory });

    expect(roots).toEqual([realpathSync(directory)]);
  });

  it('is empty when the directory was replaced by a link to another folder: no foreign process is counted', async () => {
    const parent = tempDirs.make('of-roots-');
    const foreignFolder = join(parent, 'foreign');
    const directory = join(parent, 'worktree');
    mkdirSync(foreignFolder);
    mkdirSync(directory);
    const recordedRealPath = realpathSync(directory);
    rmSync(directory, { recursive: true });
    symlinkSync(foreignFolder, directory);

    const roots = await aResolver({ recordedRealPath })({ id: SESSION_ID, directory });

    expect(roots).toEqual([]);
    const foreignProcess = { pid: FOREIGN_PID, name: 'node', directory: realpathSync(foreignFolder) };
    expect(leftoversInWorktree({ workingDirectories: [foreignProcess], worktreeRoots: roots, daemonPid: DAEMON_PID })).toEqual([]);
  });

  it('is empty when the directory is gone', async () => {
    const directory = join(tempDirs.make('of-roots-'), 'gone');

    expect(await aResolver({ recordedRealPath: '/private/tmp/of-wt/gone' })({ id: SESSION_ID, directory })).toEqual([]);
  });

  it('is empty when no real path was recorded at creation', async () => {
    const directory = tempDirs.make('of-roots-');

    expect(await aResolver({ recordedRealPath: null })({ id: SESSION_ID, directory })).toEqual([]);
    expect(await aResolver({ recordedRealPath: undefined })({ id: SESSION_ID, directory })).toEqual([]);
  });
});
