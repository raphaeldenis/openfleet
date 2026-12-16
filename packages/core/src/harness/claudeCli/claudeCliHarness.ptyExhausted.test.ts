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

const harnessWithPtyUsage = (usage: () => { inUse: number; limit: number } | undefined) =>
  new ClaudeCliHarness(mkdtempSync(join(tmpdir(), 'of-pty-sessions-')), { PATH: '/mocked/bin' }, join(tmpdir(), 'of-pty-claude.json'), undefined, usage);

const startFailure = (harness: InstanceType<typeof ClaudeCliHarness>) => { try { harness.start(launch); } catch (error) { return error; } return undefined; };

describe('ClaudeCliHarness when pty.spawn fails', () => {
  beforeEach(() => { spawn.mockReset(); });

  it('throws pty_exhausted when every pty of the machine is in use', () => {
    spawn.mockImplementation(() => { throw new Error('posix_spawnp failed.'); });

    const failure = startFailure(harnessWithPtyUsage(() => ({ inUse: 511, limit: 511 }))) as OpenFleetError;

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
