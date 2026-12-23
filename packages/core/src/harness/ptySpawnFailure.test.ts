import { OpenFleetError } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { classifyPtySpawnFailure } from './ptySpawnFailure.js';

const failureWithErrno = (errno: string) => Object.assign(new Error('posix_spawnp failed.'), { code: errno });
const everyPtyInUse = () => ({ inUse: 511, limit: 511 });
const fewPtysInUse = () => ({ inUse: 12, limit: 511 });
const unknownUsage = () => undefined;

describe('classifyPtySpawnFailure', () => {
  it('names ENXIO pty_exhausted, with the errno and the usage in the message and the detail', () => {
    const classified = classifyPtySpawnFailure(failureWithErrno('ENXIO'), fewPtysInUse) as OpenFleetError;

    expect(classified).toBeInstanceOf(OpenFleetError);
    expect(classified.code).toBe('pty_exhausted');
    expect(classified.message).toContain('ENXIO');
    expect(classified.message).toContain('no pty available: 12 of 511 in use');
    expect(classified.options.detail).toEqual({ inUse: 12, limit: 511, errno: 'ENXIO' });
  });

  it('names EAGAIN pty_exhausted', () => {
    const classified = classifyPtySpawnFailure(failureWithErrno('EAGAIN'), fewPtysInUse) as OpenFleetError;

    expect(classified.code).toBe('pty_exhausted');
  });

  it('names an errno failure pty_exhausted even when the usage is unknown', () => {
    const classified = classifyPtySpawnFailure(failureWithErrno('ENXIO'), unknownUsage) as OpenFleetError;

    expect(classified.code).toBe('pty_exhausted');
    expect(classified.options.detail).toEqual({ errno: 'ENXIO' });
  });

  it('keeps ENOENT as the original error, message intact', () => {
    const original = failureWithErrno('ENOENT');

    const classified = classifyPtySpawnFailure(original, fewPtysInUse);

    expect(classified).toBe(original);
    expect((classified as Error).message).toBe('posix_spawnp failed.');
  });

  it('names a failure without errno pty_exhausted when the usage reaches the limit', () => {
    const classified = classifyPtySpawnFailure(new Error('posix_spawnp failed.'), everyPtyInUse) as OpenFleetError;

    expect(classified.code).toBe('pty_exhausted');
    expect(classified.message).toBe('no pty available: 511 of 511 in use');
    expect(classified.options.detail).toEqual({ inUse: 511, limit: 511 });
  });

  it('keeps a failure without errno as the original error when the usage is under the limit', () => {
    const original = new Error('posix_spawnp failed.');

    expect(classifyPtySpawnFailure(original, fewPtysInUse)).toBe(original);
  });

  it('keeps a failure without errno as the original error when the usage is unknown', () => {
    const original = new Error('forkpty(3) failed.');

    expect(classifyPtySpawnFailure(original, unknownUsage)).toBe(original);
  });

  it('keeps ENOENT as the original error even when every pty is in use', () => {
    const original = failureWithErrno('ENOENT');

    expect(classifyPtySpawnFailure(original, everyPtyInUse)).toBe(original);
  });

  it('keeps a non-Error value as is even when every pty is in use', () => {
    expect(classifyPtySpawnFailure('boom', everyPtyInUse)).toBe('boom');
  });

  it('keeps a failure that is not the ambiguous node-pty spawn message as the original error when every pty is in use', () => {
    const original = new Error('Could not set master fd to nonblocking.');

    expect(classifyPtySpawnFailure(original, everyPtyInUse)).toBe(original);
  });

  it('names the forkpty(3) failure without errno pty_exhausted when every pty is in use', () => {
    const classified = classifyPtySpawnFailure(new Error('forkpty(3) failed.'), everyPtyInUse) as OpenFleetError;

    expect(classified.code).toBe('pty_exhausted');
  });

  // The prefixes node-pty 1.2.0-beta.19 formats on macOS, each followed by ": <strerror>".
  describe.each([
    'posix_openpt failed',
    'grantpt failed',
    'unlockpt failed',
    'ioctl(TIOCPTYGNAME) failed',
    'open slave pty failed',
    'tcsetattr failed',
    'ioctl(TIOCSWINSZ) failed',
    'posix_spawnattr_setflags failed',
    'posix_spawnattr_setsigdefault failed',
    'posix_spawnattr_setsigmask failed',
    'posix_spawn failed',
  ])('the "%s" failure without errno', (prefix) => {
    const failure = new Error(`${prefix}: Device not configured`);

    it('is named pty_exhausted when every pty is in use', () => {
      const classified = classifyPtySpawnFailure(failure, everyPtyInUse) as OpenFleetError;

      expect(classified.code).toBe('pty_exhausted');
    });

    it('stays the original error when the usage is under the limit', () => {
      expect(classifyPtySpawnFailure(failure, fewPtysInUse)).toBe(failure);
    });
  });

  it('keeps a thrown non-error value as is', () => {
    expect(classifyPtySpawnFailure('boom', fewPtysInUse)).toBe('boom');
  });
});
