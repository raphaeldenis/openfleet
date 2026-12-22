import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The only home-directory names a tracked file may spell out: placeholders, never a real person or client. */
const NEUTRAL_HOME_NAMES: ReadonlySet<string> = new Set([
  'someone', 'user', 'runner', 'test', 'tester', 'example', 'me', 'jdoe', 'jdoe2', 'other', 'secret', 'synthetic', 'x', 'review-user', 'of',
]);

const NAME_CHARACTERS = String.raw`[A-Za-z0-9._-]`;
const NOT_INSIDE_A_LONGER_WORD = String.raw`(?<![A-Za-z0-9._-])`;

/** `/Users/<name>` and `/home/<name>`, plain or with JSON-escaped slashes; the name is the first capture group. */
const SLASH_HOME_PATH = new RegExp(String.raw`${NOT_INSIDE_A_LONGER_WORD}\\?/(?:Users|home)\\?/(${NAME_CHARACTERS}+)`, 'g');

/** The directory name Claude derives from a path: `-Users-<name>` with an optional `-…` tail; the dashes of the name and of the rest cannot be told apart, so the capture is the whole dashed tail. */
const DASHED_HOME_PATH = new RegExp(String.raw`${NOT_INSIDE_A_LONGER_WORD}-Users-([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)`, 'g');

const NEUTRAL_NAME_FOLLOWED_BY_DASH = [...NEUTRAL_HOME_NAMES].map((name) => `${name}-`);

/** Returns the neutral name that opens the dashed tail, otherwise the first dash-separated word. */
const nameOpeningDashedTail = (dashedTail: string): string => {
  const neutralOpening = NEUTRAL_NAME_FOLLOWED_BY_DASH.find((neutralWithDash) => `${dashedTail}-`.startsWith(neutralWithDash));
  const firstWord = dashedTail.split('-')[0] ?? '';
  return neutralOpening === undefined ? firstWord : neutralOpening.slice(0, -1);
};

/** `C:\Users\<name>`, plain or with JSON-escaped backslashes; the name is the first capture group. */
const WINDOWS_HOME_PATH = new RegExp(String.raw`${NOT_INSIDE_A_LONGER_WORD}[A-Za-z]:\\{1,2}Users\\{1,2}(${NAME_CHARACTERS}+)`, 'g');

const HOME_PATH_FORMS: readonly { readonly pattern: RegExp; readonly nameOf: (capture: string) => string }[] = [
  { pattern: SLASH_HOME_PATH, nameOf: (capture) => capture },
  { pattern: WINDOWS_HOME_PATH, nameOf: (capture) => capture },
  { pattern: DASHED_HOME_PATH, nameOf: nameOpeningDashedTail },
];

interface PersonalPathSighting {
  readonly line: number;
  readonly name: string;
}

const isDottedDirectory = (name: string): boolean => name.startsWith('.');
const isNeutralName = (name: string): boolean => NEUTRAL_HOME_NAMES.has(name) || isDottedDirectory(name);

const findNonNeutralHomePaths = (text: string): readonly PersonalPathSighting[] =>
  text.split('\n').flatMap((lineText, lineIndex) =>
    HOME_PATH_FORMS.flatMap(({ pattern, nameOf }) =>
      [...lineText.matchAll(pattern)]
        .map((match) => nameOf(match[1] ?? ''))
        .filter((name) => !isNeutralName(name))
        .map((name) => ({ line: lineIndex + 1, name })),
    ),
  );

const formatSighting = (file: string, { line, name }: PersonalPathSighting): string => `${file}:${line} home name "${name}"`;

const isBinary = (content: Buffer): boolean => content.includes(0);

const trackedFiles = (root: string): readonly string[] =>
  execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString('utf8').split('\0').filter(Boolean);

const readTrackedContent = (root: string, file: string): Buffer | undefined => {
  try {
    return readFileSync(join(root, file));
  } catch {
    return undefined;
  }
};

/** Lists the home-path sightings of the tracked text files, and the tracked files that could not be read at all. */
const scanTrackedFiles = (root: string) => {
  const sightings: string[] = [];
  const unreadableFiles: string[] = [];
  for (const file of trackedFiles(root)) {
    const content = readTrackedContent(root, file);
    if (content === undefined) unreadableFiles.push(file);
    else if (!isBinary(content)) sightings.push(...findNonNeutralHomePaths(content.toString('utf8')).map((sighting) => formatSighting(file, sighting)));
  }
  return { sightings, unreadableFiles };
};

const pathFrom = (...segments: readonly string[]): string => segments.join('/');
const NON_NEUTRAL_NAME = ['some', 'body', 'else'].join('');

describe('personal-paths guard: finding home paths', () => {
  it('flags a /Users path whose name is not neutral', () => {
    const text = `cwd: ${pathFrom('', 'Users', NON_NEUTRAL_NAME, 'project')}`;

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 1, name: NON_NEUTRAL_NAME }]);
  });

  it('flags a /home path whose name is not neutral', () => {
    const text = `cwd: ${pathFrom('', 'home', NON_NEUTRAL_NAME, 'project')}`;

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 1, name: NON_NEUTRAL_NAME }]);
  });

  it('flags the dashed project-directory form', () => {
    const text = `dir: -Users-${NON_NEUTRAL_NAME}-Documents-project`;

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 1, name: NON_NEUTRAL_NAME }]);
  });

  it('flags the dashed form that ends right after the name', () => {
    const text = `dir: -Users-${NON_NEUTRAL_NAME}`;

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 1, name: NON_NEUTRAL_NAME }]);
  });

  it('flags the JSON-escaped form', () => {
    const text = String.raw`"cwd": "\/Users\/${NON_NEUTRAL_NAME}\/project"`;

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 1, name: NON_NEUTRAL_NAME }]);
  });

  it.each([{ form: 'plain', separator: '\\' }, { form: 'JSON-escaped', separator: '\\\\' }])('flags the $form Windows form', ({ separator }) => {
    const text = ['C:', 'Users', NON_NEUTRAL_NAME, 'project'].join(separator);

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 1, name: NON_NEUTRAL_NAME }]);
  });

  it('reports the 1-based line of each sighting', () => {
    const text = ['clean', pathFrom('', 'Users', 'someone', 'a'), pathFrom('', 'Users', NON_NEUTRAL_NAME, 'b')].join('\n');

    expect(findNonNeutralHomePaths(text)).toEqual([{ line: 3, name: NON_NEUTRAL_NAME }]);
  });

  it.each([...NEUTRAL_HOME_NAMES])('accepts the neutral name %s in every form', (neutralName) => {
    const text = [
      pathFrom('', 'Users', neutralName, 'x'),
      pathFrom('', 'home', neutralName, 'x'),
      `-Users-${neutralName}-x`,
      `-Users-${neutralName}`,
      ['C:', 'Users', neutralName, 'x'].join('\\'),
      ['C:', 'Users', neutralName, 'x'].join('\\\\'),
      ['C:', 'Users', '.hidden', 'x'].join('\\'),
      String.raw`\/Users\/${neutralName}\/x`,
    ].join('\n');

    expect(findNonNeutralHomePaths(text)).toEqual([]);
  });

  it('ignores a dotted directory after /home, which is not a user name', () => {
    const text = [pathFrom('', 'home', '.openfleet', 'db'), '-Users-.openfleet'].join('\n');

    expect(findNonNeutralHomePaths(text)).toEqual([]);
  });

  it('ignores a placeholder in angle brackets', () => {
    const text = `${pathFrom('', 'Users')}/<name>/project`;

    expect(findNonNeutralHomePaths(text)).toEqual([]);
  });

  it('does not match a home segment inside another path', () => {
    const text = pathFrom('', 'srv', 'home', NON_NEUTRAL_NAME);

    expect(findNonNeutralHomePaths(text)).toEqual([]);
  });

  it('names the file and line in the failure message without echoing the line text', () => {
    const message = formatSighting('docs/a.md', { line: 7, name: NON_NEUTRAL_NAME });

    expect(message).toBe(`docs/a.md:7 home name "${NON_NEUTRAL_NAME}"`);
  });
});

describe('personal-paths guard: tracked files', () => {
  it('contains no home path whose name is outside the neutral list', () => {
    expect(scanTrackedFiles(REPOSITORY_ROOT).sightings).toEqual([]);
  });

  it('reads every tracked file of the repository', () => {
    expect(scanTrackedFiles(REPOSITORY_ROOT).unreadableFiles).toEqual([]);
  });

  it('names a tracked file it cannot read instead of skipping it silently', () => {
    const repository = mkdtempSync(join(tmpdir(), 'personal-paths-guard-'));
    execFileSync('git', ['init', '--quiet'], { cwd: repository });
    writeFileSync(join(repository, 'vanished.txt'), 'content');
    execFileSync('git', ['add', 'vanished.txt'], { cwd: repository });
    rmSync(join(repository, 'vanished.txt'));

    expect(scanTrackedFiles(repository).unreadableFiles).toEqual(['vanished.txt']);

    rmSync(repository, { recursive: true });
  });
});
