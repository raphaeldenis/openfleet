import { describe, expect, it } from 'vitest';
import { probePtyUsage } from './ptyUsage.js';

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

  it('is unknown on a platform it does not cover', () => {
    expect(probePtyUsage(onMac({ platform: 'linux' }))).toBeUndefined();
  });

  it('is unknown when the limit read throws', () => {
    expect(probePtyUsage(onMac({ readLimit: () => { throw new Error('no sysctl'); } }))).toBeUndefined();
  });

  it('is unknown when the limit is not a positive number', () => {
    expect(probePtyUsage(onMac({ readLimit: () => 'garbage' }))).toBeUndefined();
  });

  it('is unknown when the device listing throws', () => {
    expect(probePtyUsage(onMac({ listDevices: () => { throw new Error('EACCES'); } }))).toBeUndefined();
  });
});
