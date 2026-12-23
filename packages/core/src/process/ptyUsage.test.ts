import { describe, expect, it, vi } from 'vitest';

const execFileSync = vi.fn(() => '511\n');
vi.mock('node:child_process', () => ({ execFileSync }));

const { probePtyUsage, readPtyLimit } = await import('./ptyUsage.js');

const onMac = (overrides: Partial<Parameters<typeof probePtyUsage>[0]> = {}) => ({
  platform: 'darwin' as NodeJS.Platform,
  readLimit: () => '511\n',
  listDevices: () => ['null', 'ttys000', 'ttys001', 'tty', 'ttyp0', 'console'],
  ...overrides,
});

describe('probePtyUsage', () => {
  it('counts the /dev/ttysNNN entries against the sysctl limit on macOS', () => {
    expect(probePtyUsage(onMac())).toEqual({ inUse: 2, limit: 511 });
  });

  it('does not count the legacy ttys0 to ttys9 entries macOS keeps in /dev', () => {
    const listDevices = () => ['ttys0', 'ttys9', 'ttys000'];

    expect(probePtyUsage(onMac({ listDevices }))).toEqual({ inUse: 1, limit: 511 });
  });

  it('is unknown on a platform it does not cover', () => {
    expect(probePtyUsage(onMac({ platform: 'linux' }))).toBeUndefined();
  });

  it('is unknown when the limit read throws', () => {
    expect(probePtyUsage(onMac({ readLimit: () => { throw new Error('no sysctl'); } }))).toBeUndefined();
  });

  it('is unknown when the limit is not a positive number', () => {
    expect(probePtyUsage(onMac({ readLimit: () => 'garbage' }))).toBeUndefined();
  });

  it('is unknown when the limit has anything after its digits', () => {
    expect(probePtyUsage(onMac({ readLimit: () => '1x' }))).toBeUndefined();
  });

  it('is unknown when the device listing throws', () => {
    expect(probePtyUsage(onMac({ listDevices: () => { throw new Error('EACCES'); } }))).toBeUndefined();
  });

  it('reads the limit with the absolute sysctl path, a timeout and a SIGKILL on timeout', () => {
    readPtyLimit();

    expect(execFileSync).toHaveBeenCalledWith('/usr/sbin/sysctl', ['-n', 'kern.tty.ptmx_max'], expect.objectContaining({ timeout: 1000, killSignal: 'SIGKILL' }));
  });
});
