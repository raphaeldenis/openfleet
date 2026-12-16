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

  it('keeps a thrown non-error value as is', () => {
    expect(classifyPtySpawnFailure('boom', fewPtysInUse)).toBe('boom');
  });
});
