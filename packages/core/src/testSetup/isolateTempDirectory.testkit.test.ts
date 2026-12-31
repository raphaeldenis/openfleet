import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import setupTempDirectory, { RUN_TEMP_DIRECTORY_VARIABLE } from './isolateTempDirectory.testkit.js';

const VARIABLES_UNDER_TEST = ['TMPDIR', RUN_TEMP_DIRECTORY_VARIABLE];

let sandbox: string;
let valuesOfTheRun: [string, string | undefined][];

beforeEach(() => {
  valuesOfTheRun = VARIABLES_UNDER_TEST.map((name) => [name, process.env[name]]);
  sandbox = mkdtempSync(join(tmpdir(), 'sandbox-'));
  process.env.TMPDIR = sandbox;
  delete process.env[RUN_TEMP_DIRECTORY_VARIABLE];
});

afterEach(() => {
  for (const [name, value] of valuesOfTheRun) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

describe('the temp directory of a test run', () => {
  it('is a new folder under the current tmpdir that os.tmpdir() returns', () => {
    setupTempDirectory();

    expect(dirname(tmpdir())).toBe(sandbox);
    expect(process.env.TMPDIR).toBe(tmpdir());
  });

  it('is removed by teardown with everything in it, read-only subfolders included', async () => {
    const teardown = setupTempDirectory();
    const locked = join(tmpdir(), 'leftover', 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'file.txt'), 'content');
    chmodSync(locked, 0o500);
    chmodSync(dirname(locked), 0o500);

    await teardown();

    expect(readdirSync(sandbox)).toEqual([]);
  });

  it('leaves the event loop free while teardown removes it', async () => {
    const teardown = setupTempDirectory();
    mkdirSync(join(tmpdir(), 'leftover'));
    let hasTheEventLoopTurned = false;
    setImmediate(() => {
      hasTheEventLoopTurned = true;
    });

    await teardown();

    expect(hasTheEventLoopTurned).toBe(true);
  });

  it('gives TMPDIR its former value back on teardown', async () => {
    const teardown = setupTempDirectory();

    await teardown();

    expect(process.env.TMPDIR).toBe(sandbox);
  });

  it('leaves TMPDIR unset on teardown when it was unset', async () => {
    delete process.env.TMPDIR;
    const teardown = setupTempDirectory();

    await teardown();

    expect('TMPDIR' in process.env).toBe(false);
  });

  it('does not nest when set up a second time in the same run', async () => {
    const outerTeardown = setupTempDirectory();
    const runDirectory = tmpdir();

    const innerTeardown = setupTempDirectory();
    const directoryAfterSecondSetup = tmpdir();
    await innerTeardown();

    expect(directoryAfterSecondSetup).toBe(runDirectory);
    expect(existsSync(runDirectory)).toBe(true);
    await outerTeardown();
    expect(existsSync(runDirectory)).toBe(false);
  });

  it('is the only folder teardown removes, whatever TMPDIR and the links inside it point at', async () => {
    const neighbour = join(sandbox, 'neighbour');
    mkdirSync(neighbour);
    writeFileSync(join(neighbour, 'kept.txt'), 'content');
    chmodSync(neighbour, 0o500);
    const teardown = setupTempDirectory();
    const runDirectory = tmpdir();
    symlinkSync(neighbour, join(runDirectory, 'link'));
    process.env.TMPDIR = neighbour;

    await teardown();

    expect(existsSync(runDirectory)).toBe(false);
    expect(readdirSync(neighbour)).toEqual(['kept.txt']);
    expect(statSync(neighbour).mode & 0o777).toBe(0o500);
    chmodSync(neighbour, 0o700);
  });

  it('that cannot be removed warns without failing the run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = setupTempDirectory();
    const runDirectory = tmpdir();
    chmodSync(sandbox, 0o500);

    await expect(teardown()).resolves.toBeUndefined();

    chmodSync(sandbox, 0o700);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(runDirectory));
    warn.mockRestore();
  });
});
