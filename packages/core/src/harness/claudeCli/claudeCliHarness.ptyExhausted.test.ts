import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.fn();
vi.mock('node-pty', () => ({ spawn }));
vi.mock('./trustDirectory.js', () => ({ markDirectoryTrusted: vi.fn() }));
vi.mock('../../process/executableOnPath.js', async (importOriginal) => ({ ...(await importOriginal<object>()), findExecutable: () => '/mocked/bin/claude' }));

const { ClaudeCliHarness } = await import('./claudeCliHarness.js');

const launch = {
  sessionId: '22222222-2222-4222-8222-222222222222',
  directory: '/tmp/wt',
  model: 'claude-sonnet-5',
  hookUrl: 'http://127.0.0.1:7331/hooks/tok-hook',
  mcpUrl: 'http://127.0.0.1:7331/mcp',
  mcpToken: 'tok-mcp',
  displayName: '⚔️ Gimli - CCM-1',
};

const harnessWithPtyUsage = (usage: () => { inUse: number; limit: number } | undefined, platform: NodeJS.Platform = 'darwin') =>
  new ClaudeCliHarness(mkdtempSync(join(tmpdir(), 'of-pty-sessions-')), { PATH: '/mocked/bin' }, join(tmpdir(), 'of-pty-claude.json'), undefined, usage, platform);

const withFreePtys = (free: number) => ({ inUse: 511 - free, limit: 511 });
const aSpawnedProcess = () => ({ pid: 1, onData: () => ({ dispose: () => undefined }), onExit: () => ({ dispose: () => undefined }) });

const startFailure = (harness: InstanceType<typeof ClaudeCliHarness>) => { try { harness.start(launch); } catch (error) { return error; } return undefined; };

describe('ClaudeCliHarness when pty.spawn fails', () => {
  beforeEach(() => { spawn.mockReset(); });

  it('throws pty_exhausted when the last ptys are taken between the headroom check and the spawn', () => {
    spawn.mockImplementation(() => { throw new Error('posix_spawnp failed.'); });
    const usages = [withFreePtys(8), withFreePtys(0)];

    const failure = startFailure(harnessWithPtyUsage(() => usages.shift())) as OpenFleetError;

    expect(failure).toBeInstanceOf(OpenFleetError);
    expect(failure.code).toBe('pty_exhausted');
    expect(failure.message).toBe('no pty available: 511 of 511 in use');
  });

  it('rethrows the original error when ptys remain', () => {
    const original = new Error('posix_spawnp failed.');
    spawn.mockImplementation(() => { throw original; });

    expect(startFailure(harnessWithPtyUsage(() => ({ inUse: 3, limit: 511 })))).toBe(original);
  });
});

describe('ClaudeCliHarness pty headroom before pty.spawn', () => {
  beforeEach(() => { spawn.mockReset().mockImplementation(aSpawnedProcess); });

  it('spawns on macOS with 8 free ptys', () => {
    harnessWithPtyUsage(() => withFreePtys(8)).start(launch);

    expect(spawn).toHaveBeenCalledOnce();
  });

  it('refuses on macOS with 7 free ptys, without calling node-pty', () => {
    const failure = startFailure(harnessWithPtyUsage(() => withFreePtys(7))) as OpenFleetError;

    expect(failure.code).toBe('pty_exhausted');
    expect(failure.message).toBe('no pty available: 504 of 511 in use');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses on macOS when the pty usage cannot be read', () => {
    const failure = startFailure(harnessWithPtyUsage(() => undefined)) as OpenFleetError;

    expect(failure.code).toBe('pty_exhausted');
    expect(failure.message).toBe('no pty available');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reads the usage again at each start', () => {
    const usages = [withFreePtys(8), withFreePtys(7)];
    const harness = harnessWithPtyUsage(() => usages.shift());

    harness.start(launch);
    const failure = startFailure(harness) as OpenFleetError;

    expect(failure.code).toBe('pty_exhausted');
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('spawns on Linux, where the pty usage is never known', () => {
    harnessWithPtyUsage(() => undefined, 'linux').start(launch);

    expect(spawn).toHaveBeenCalledOnce();
  });
});
