import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { claudeProjectsDir } from './harness/claudeProjectsDir.js';

const insideTheTemporaryDirectory = (path: string) => path.startsWith(realpathSync(tmpdir())) || path.startsWith(tmpdir());

describe('a test never sees the home of the machine that runs it', () => {
  it('resolves the user home inside the temporary directory', () => {
    const home = homedir();

    expect(insideTheTemporaryDirectory(home), `homedir() is ${home}, the real home of the machine`).toBe(true);
  });

  it('looks for the Claude projects under that isolated home', () => {
    const projectsDirectory = claudeProjectsDir();

    expect(insideTheTemporaryDirectory(projectsDirectory), `Claude projects are read from ${projectsDirectory}`).toBe(true);
  });
});
