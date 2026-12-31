import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { REFERENCE_PATH } from './referencePath.js';
import { REGENERATE_COMMAND, renderErrorReference } from './renderErrorReference.js';

const firstDifferingLine = (committed: string, rendered: string): string => {
  const committedLines = committed.split('\n');
  const renderedLines = rendered.split('\n');
  const index = renderedLines.findIndex((line, position) => line !== committedLines[position]);
  const position = index === -1 ? renderedLines.length : index;
  return `line ${position + 1}: committed ${JSON.stringify(committedLines[position])}, generated ${JSON.stringify(renderedLines[position])}`;
};

const sectionOf = (reference: string, title: string): string =>
  reference.split('\n## ').find((section) => section.startsWith(`${title}\n`)) ?? '';

const CORE_DIRECTORY = fileURLToPath(new URL('../../packages/core/src/', import.meta.url));

const classesAnsweredByARule = (): string[] => {
  const coreSources = readdirSync(CORE_DIRECTORY, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .map((file) => readFileSync(`${CORE_DIRECTORY}${file}`, 'utf8'));
  const declarations = coreSources.flatMap((source) => [...source.matchAll(/class (\w+) extends (\w+)/g)]);
  const describeErrorSource = readFileSync(`${CORE_DIRECTORY}errors/describeError.ts`, 'utf8');
  const answered = new Set([...describeErrorSource.matchAll(/when\((\w+),/g)].map(([, name]) => name!));
  // A set visits the names added while it is iterated, so subclasses of subclasses are reached.
  for (const parent of answered) {
    declarations.filter(([, , parentName]) => parentName === parent).forEach(([, name]) => answered.add(name!));
  }
  return [...answered];
};

describe('docs/errors.md', () => {
  it('is the reference generated from ERROR_CODES', () => {
    const committed = readFileSync(REFERENCE_PATH, 'utf8');
    const rendered = renderErrorReference();

    const isUpToDate = committed === rendered;

    expect(isUpToDate, `docs/errors.md is out of date (${firstDifferingLine(committed, rendered)}): run ${REGENERATE_COMMAND}`).toBe(true);
  });

  it('lists every code of the registry', () => {
    const section = sectionOf(renderErrorReference(), 'Codes');

    const missingCodes = Object.keys(ERROR_CODES).filter((code) => !section.includes(`| \`${code}\` |`));

    expect(missingCodes).toEqual([]);
  });

  it('gives the default message of describeError and the class that raises it', () => {
    const section = sectionOf(renderErrorReference(), 'Default messages of describeError');

    expect(section).toContain('| `docs_folder_not_writable` | `DocsFolderNotWritableError` | the docs folder is not writable. | fix the folder permissions, then try again. |');
  });

  it('lists every class that a describeError rule answers, subclasses included', () => {
    const section = sectionOf(renderErrorReference(), 'Default messages of describeError');

    const answeredClasses = classesAnsweredByARule();
    const missingClasses = answeredClasses.filter((name) => !section.includes(`\`${name}\``));

    expect(answeredClasses.length).toBeGreaterThan(40);
    expect(missingClasses).toEqual([]);
  });

  it('gives the generic desktop copy of each code', () => {
    const section = sectionOf(renderErrorReference(), 'Desktop: generic copy by code');

    expect(section).toContain('| `stale_revision` | This item changed since you opened it |');
    expect(Object.keys(ERROR_CODES).filter((code) => !section.includes(`| \`${code}\` |`))).toEqual([]);
  });
});
