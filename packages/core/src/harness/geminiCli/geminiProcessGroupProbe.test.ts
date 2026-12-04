import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { observeProcessGroup } from './geminiProcessGroupProbe.js';

const A_GROUP_ID = 4242;
// Far above the production limit: the fake ps is a shell script, and a loaded machine can take seconds to spawn it.
const GENEROUS_TIMEOUT_MS = 30_000;

describe('observeProcessGroup', () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'gemini-probe-')));
  });

  function fakePs(script: string): string {
    const path = join(sandbox, `ps-${Math.random().toString(36).slice(2)}`);
    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it('reports a group with a live member as occupied', () => {
    const psPath = fakePs(`printf '  1 Ss\\n  ${A_GROUP_ID} S+\\n'`);

    expect(observeProcessGroup({ processGroupId: A_GROUP_ID, psPath, timeoutMs: GENEROUS_TIMEOUT_MS })).toBe('occupied');
  });

  it('reports a group that holds zombies only, or nothing, as empty when the table is readable', () => {
    const psPath = fakePs(`printf '  1 Ss\\n  ${A_GROUP_ID} Z+\\n  77 S\\n'`);

    expect(observeProcessGroup({ processGroupId: A_GROUP_ID, psPath, timeoutMs: GENEROUS_TIMEOUT_MS })).toBe('empty');
  });

  it.each([
    ['an empty output', 'true'],
    ['an unrecognised format', "printf 'usage: ps [options]\\n'"],
    ['a failing command', 'exit 3'],
  ])('reports %s as indeterminate, never as an empty group', (_label, script) => {
    expect(observeProcessGroup({ processGroupId: A_GROUP_ID, psPath: fakePs(script), timeoutMs: GENEROUS_TIMEOUT_MS })).toBe('indeterminate');
  });

  it('reports a missing executable as indeterminate', () => {
    expect(observeProcessGroup({ processGroupId: A_GROUP_ID, psPath: join(sandbox, 'no-such-ps') })).toBe('indeterminate');
  });

  it('reports a command that outlasts its time limit as indeterminate, once the limit has passed', () => {
    const startedAt = Date.now();

    const observation = observeProcessGroup({ processGroupId: A_GROUP_ID, psPath: fakePs('sleep 5'), timeoutMs: 200 });

    expect(observation).toBe('indeterminate');
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it('keeps a time limit of two seconds by default', () => {
    const psPath = fakePs(`sleep 4; printf '  ${A_GROUP_ID} S\\n'`);

    expect(observeProcessGroup({ processGroupId: A_GROUP_ID, psPath })).toBe('indeterminate');
  });

  it('sees a real group as occupied while its leader lives and as empty once the leader is reaped', async () => {
    const leader = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
    const leaderId = leader.pid!;
    const observedWhileAlive = observeProcessGroup({ processGroupId: leaderId, timeoutMs: GENEROUS_TIMEOUT_MS });
    const reaped = new Promise<void>((resolveReaped) => leader.on('close', () => resolveReaped()));
    process.kill(leaderId, 'SIGKILL');
    await reaped;

    expect([observedWhileAlive, observeProcessGroup({ processGroupId: leaderId, timeoutMs: GENEROUS_TIMEOUT_MS })]).toEqual(['occupied', 'empty']);
  });
});
