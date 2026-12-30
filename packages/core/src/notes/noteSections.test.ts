import { describe, expect, it } from 'vitest';
import { cpuMillisecondsToRun, expectBestCpuUnder, expectLinearGrowth } from '../__testing__/linearGrowth.js';
import { addSection, appendSection, deleteSectionById, getSection, hasContentOutsideSections, listSections, planStaleSectionWrite, replaceSection, SectionError, identifySections, replaceSectionById } from './noteSections.js';

describe('planStaleSectionWrite', () => {
  const base = '## Mission\nm1\n\n## Expertise\ne1';

  it('merges the write onto the current body when the target section is unchanged', () => {
    const current = '## Mission\nm2\n\n## Expertise\ne1';

    const plan = planStaleSectionWrite({ baseBodyMd: base, currentBodyMd: current, heading: 'Expertise', content: 'e2' });

    expect(plan).toEqual({ outcome: 'merge', bodyMd: '## Mission\nm2\n\n## Expertise\ne2' });
  });

  it('reports the target when its content changed', () => {
    const current = '## Mission\nm1\n\n## Expertise\nother';

    const plan = planStaleSectionWrite({ baseBodyMd: base, currentBodyMd: current, heading: 'Expertise', content: 'e2' });

    expect(plan).toEqual({ outcome: 'conflict', conflictingSections: ['Expertise'] });
  });

  it('reports the target when it was deleted, created or is ambiguous', () => {
    const deleted = '## Mission\nm1';
    const duplicated = `${base}\n\n## Expertise\ne1`;

    expect(planStaleSectionWrite({ baseBodyMd: base, currentBodyMd: deleted, heading: 'Expertise', content: 'x' }).outcome).toBe('conflict');
    expect(planStaleSectionWrite({ baseBodyMd: deleted, currentBodyMd: base, heading: 'Expertise', content: 'x' }).outcome).toBe('conflict');
    expect(planStaleSectionWrite({ baseBodyMd: duplicated, currentBodyMd: duplicated, heading: 'Expertise', content: 'x' }).outcome).toBe('conflict');
  });

  it('reports the target when the body has no sections', () => {
    const plan = planStaleSectionWrite({ baseBodyMd: 'text', currentBodyMd: 'text more', heading: 'Expertise', content: 'x' });

    expect(plan).toEqual({ outcome: 'conflict', conflictingSections: ['Expertise'] });
  });
});

describe('listSections', () => {
  it('lists each ## heading with its 0-based first and last line', () => {
    const body = '# Title\n\n## Transport\nold\n\n## Events\nkeep this';

    const sections = listSections(body);

    expect(sections).toEqual([
      { heading: 'Transport', level: 2, startLine: 2, endLine: 4 },
      { heading: 'Events', level: 2, startLine: 5, endLine: 6 },
    ]);
  });

  it('keeps a ### subsection inside its parent section', () => {
    const body = '## Parent\nintro\n### Child\ndetail\n## Next\nx';

    const sections = listSections(body);

    expect(sections.map((section) => section.heading)).toEqual(['Parent', 'Next']);
    expect(sections[0]).toMatchObject({ startLine: 0, endLine: 3 });
  });

  it('ends a section at the next # heading', () => {
    const body = '## Notes\nline\n# Appendix\nother';

    const sections = listSections(body);

    expect(sections).toEqual([{ heading: 'Notes', level: 2, startLine: 0, endLine: 1 }]);
  });

  it('ignores headings inside ``` and ~~~ fenced code blocks', () => {
    const body = '## Real\n```md\n## fake\n```\n~~~\n## also fake\n~~~\n## After';

    const headings = listSections(body).map((section) => section.heading);

    expect(headings).toEqual(['Real', 'After']);
  });

  it('lists every section when a heading appears twice', () => {
    const body = '## Log\nfirst\n## Log\nsecond';

    const sections = listSections(body);

    expect(sections.map((section) => section.startLine)).toEqual([0, 2]);
  });

  it('does not treat a hash without a following space as a heading', () => {
    const body = '#hashtag\n##Squashed\n## Real\nx';

    const headings = listSections(body).map((section) => section.heading);

    expect(headings).toEqual(['Real']);
  });

  it('returns no sections for a body without ## headings', () => {
    expect(listSections('# Title\njust text')).toEqual([]);
  });

  it('accepts up to three leading spaces before the hashes and rejects four', () => {
    const body = '   ## Indented\nx\n    ## Code\ny';

    const headings = listSections(body).map((section) => section.heading);

    expect(headings).toEqual(['Indented']);
  });

  it('drops closing hashes from the title but keeps a hash glued to the text', () => {
    const body = '## A ##\nx\n## C#\ny\n## D   #  \nz';

    const headings = listSections(body).map((section) => section.heading);

    expect(headings).toEqual(['A', 'C#', 'D']);
  });

  it('ignores a leading byte order mark when matching the first heading', () => {
    const sections = listSections('\uFEFF## First\nx');

    expect(sections).toEqual([{ heading: 'First', level: 2, startLine: 0, endLine: 1 }]);
  });

  it('parses a 40 KB heading line with a long whitespace run in linear time', () => {
    const body = `## a${' '.repeat(40_000)}b`;

    expectBestCpuUnder(() => listSections(body), 50);
  });

  it('parses 100 000 sections in linear time', () => {
    const sectionCount = 100_000;
    const body = Array.from({ length: sectionCount }, (_, index) => `## S${index}\ntext`).join('\n');

    expectBestCpuUnder(() => listSections(body), 1000);
    expect(listSections(body)).toHaveLength(sectionCount);
  });

  it('parses 100 000 lines of unclosed backtick and tilde fences in linear time', () => {
    const lineCount = 100_000;
    const repeatedLines = ['```js', '~~~js', 'text'];
    const body = ['## A', ...Array.from({ length: lineCount }, (_, index) => repeatedLines[index % repeatedLines.length])].join('\n');

    expectBestCpuUnder(() => listSections(body), 1000);
    expect(listSections(body)).toHaveLength(1);
  });

  it('sees a heading that sits between two fenced blocks using the same fence character', () => {
    const body = '## A\n```\nx\n```\n## R\n```\ny\n```';

    const headings = listSections(body).map((section) => section.heading);

    expect(headings).toEqual(['A', 'R']);
  });

  it('treats a bare "##" line as a heading with an empty title', () => {
    const body = '##\nx\n## Next\ny';

    const headings = listSections(body).map((section) => section.heading);

    expect(headings).toEqual(['', 'Next']);
  });

  it('accepts a tab between the hashes and the title', () => {
    const sections = listSections('##\tTitle\nx');

    expect(sections).toEqual([{ heading: 'Title', level: 2, startLine: 0, endLine: 1 }]);
  });
});

describe('getSection', () => {
  it('returns the content under a heading without the heading or trailing blank lines', () => {
    const body = '# Title\n\n## Transport\nold\nmore\n\n## Events\nkeep this';

    expect(getSection(body, 'Transport')).toBe('old\nmore');
  });

  it('includes ### subsections in the parent content', () => {
    const body = '## Parent\nintro\n### Child\ndetail\n## Next\nx';

    expect(getSection(body, 'Parent')).toBe('intro\n### Child\ndetail');
  });

  it('includes fenced lines that look like headings', () => {
    const body = '## Code\n```\n## fake\n```\nafter\n## Next\nx';

    expect(getSection(body, 'Code')).toBe('```\n## fake\n```\nafter');
  });

  it('returns undefined when the heading does not exist', () => {
    expect(getSection('## A\nx', 'Missing')).toBeUndefined();
  });

  it('returns an empty string for a heading without content', () => {
    expect(getSection('## Empty\n\n## Next\nx', 'Empty')).toBe('');
  });

  it('matches the heading exactly once surrounding whitespace is trimmed', () => {
    const body = '##   Transport  \nold';

    expect(getSection(body, '  Transport ')).toBe('old');
    expect(getSection(body, 'transport')).toBeUndefined();
    expect(getSection(body, 'Trans')).toBeUndefined();
  });

  it('targets the first section when a heading appears twice', () => {
    const body = '## Log\nfirst\n## Log\nsecond';

    expect(getSection(body, 'Log')).toBe('first');
  });

  it('keeps CRLF line breaks inside multi-line content', () => {
    const body = '## A\r\none\r\ntwo\r\n## B\r\nx';

    expect(getSection(body, 'A')).toBe('one\r\ntwo');
  });

  it('drops a whitespace-only line before the next heading', () => {
    const body = '## A\nx\n   \n## B\ny';

    expect(getSection(body, 'A')).toBe('x');
  });

  it('finds a heading whatever the Unicode normalization form on either side', () => {
    const decomposed = '## Café\nx';
    const composed = '## Café\ny';

    expect(getSection(decomposed, 'Café')).toBe('x');
    expect(getSection(composed, 'Café')).toBe('y');
  });
});

describe('replaceSection', () => {
  it('replaces only the content between one ## heading and the next', () => {
    const body = '# Title\n\n## Transport\nold\n\n## Events\nkeep this';
    expect(replaceSection(body, 'Transport', 'new')).toBe('# Title\n\n## Transport\nnew\n\n## Events\nkeep this');
  });

  it('throws a clear error when the heading does not exist', () => {
    expect(() => replaceSection('# T\n## A\nx', 'Missing', 'y')).toThrow(/section "Missing" not found/);
  });

  it('replaces a ### subsection together with the rest of its parent section', () => {
    const body = '## Parent\nintro\n### Child\ndetail\n## Next\nx';

    expect(replaceSection(body, 'Parent', 'fresh')).toBe('## Parent\nfresh\n## Next\nx');
  });

  it('is not fooled by a fenced ## heading inside the section', () => {
    const body = '## Code\n```\n## fake\n```\n## Next\nx';

    expect(replaceSection(body, 'Code', 'plain')).toBe('## Code\nplain\n## Next\nx');
  });

  it('replaces the first section when a heading appears twice', () => {
    const body = '## Log\nfirst\n## Log\nsecond';

    expect(replaceSection(body, 'Log', 'changed')).toBe('## Log\nchanged\n## Log\nsecond');
  });

  it('keeps the CRLF line breaks of a CRLF body', () => {
    const body = '# T\r\n\r\n## A\r\nold\r\n\r\n## B\r\nkeep';

    const replaced = replaceSection(body, 'A', 'new');

    expect(replaced).toBe('# T\r\n\r\n## A\r\nnew\r\n\r\n## B\r\nkeep');
  });

  it('writes multi-line new content with the line breaks of a CRLF body', () => {
    const body = '## A\r\nold\r\n## B\r\nkeep';

    const replaced = replaceSection(body, 'A', 'one\ntwo');

    expect(replaced).toBe('## A\r\none\r\ntwo\r\n## B\r\nkeep');
  });

  it('gives an unchanged body back when replacing a section with its own content', () => {
    const body = '# T\n\n## A\nx\n\n## B\ny\n';

    expect(replaceSection(body, 'A', getSection(body, 'A')!)).toBe(body);
  });

  it('fills a section that has a heading but no content', () => {
    expect(replaceSection('## A\n\n## B\nx', 'A', 'filled')).toBe('## A\nfilled\n\n## B\nx');
  });

  it('fills a last section that is only a heading line', () => {
    expect(replaceSection('## A\nx\n## B', 'B', 'filled')).toBe('## A\nx\n## B\nfilled');
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('keeps the final %s when filling an empty last section', (_name, lineBreak) => {
    const body = ['## A', 'x', '## B', ''].join(lineBreak);

    expect(replaceSection(body, 'B', 'filled')).toBe(['## A', 'x', '## B', 'filled', ''].join(lineBreak));
  });

  it('clears a section when the new content is empty', () => {
    expect(replaceSection('## A\nx\n\n## B\ny', 'A', '')).toBe('## A\n\n## B\ny');
  });

  it('keeps a whitespace-only line that precedes the next heading', () => {
    expect(replaceSection('## A\nx\n   \n## B\ny', 'A', 'z')).toBe('## A\nz\n   \n## B\ny');
  });

  it('gives a mixed CRLF/LF body back unchanged when replacing a section with its own content', () => {
    const body = '## A\r\none\ntwo\r\n\r\n## B\r\nx\ny\n';

    expect(replaceSection(body, 'A', getSection(body, 'A')!)).toBe(body);
    expect(replaceSection(body, 'B', getSection(body, 'B')!)).toBe(body);
  });

  it('keeps the byte order mark in front of the first heading', () => {
    expect(replaceSection('\uFEFF## A\nold\n## B\nkeep', 'A', 'new')).toBe('\uFEFF## A\nnew\n## B\nkeep');
  });

  describe('fences that only look like fences', () => {
    const sectionB = '## B\nkeep me';

    it.each([
      ['a list-prefixed fence with an indented closer', `## A\n- \`\`\`\n  ## fake\n  \`\`\`\n${sectionB}`],
      ['an ordered-list fence with an info string', `## A\n1. \`\`\`js\n  ## fake\n  \`\`\`\n${sectionB}`],
      ['a fence that never closes', `## A\n\`\`\`\ntext\n${sectionB}`],
      ['a tilde fence that never closes', `## A\n~~~\ntext\n${sectionB}`],
      ['a closer with trailing spaces', `## A\n\`\`\`\ntext\n\`\`\`   \n${sectionB}`],
    ])('keeps the next section intact with %s', (_name, body) => {
      const replaced = replaceSection(body, 'A', 'replacement');

      expect(replaced.endsWith(sectionB)).toBe(true);
      expect(getSection(replaced, 'B')).toBe('keep me');
    });

    it.each([
      ['a tilde line inside a backtick fence', `## A\n\`\`\`\n~~~\n## fake\n\`\`\`\n${sectionB}`],
      ['a triple-backtick line inside a four-backtick fence', `## A\n\`\`\`\`\n\`\`\`\n## fake\n\`\`\`\n\`\`\`\`\n${sectionB}`],
      ['an info-string line that cannot close a fence', `## A\n\`\`\`\n## fake\n\`\`\`js\n## fake too\n\`\`\`\n${sectionB}`],
    ])('keeps a real fence open across %s', (_name, body) => {
      const replaced = replaceSection(body, 'A', 'replacement');

      expect(replaced).toBe(`## A\nreplacement\n${sectionB}`);
    });

    // A four-space indent (past the 0-3 allowed by FENCE_PATTERN) and a backtick-in-info span
    // (which canOpen must reject) never open a fence, so on their own they don't prove anything:
    // with no later closer downstream, an implementation that wrongly treated them as openers
    // would behave identically to a correct one (nothing to pair with either way). Each case
    // below adds a real downstream closer and a heading in between, so a wrongly-permissive
    // opener would swallow that heading and the assertion would fail.
    it('does not let a four-space-indented line open a fence, even with a later real closer', () => {
      const body = '## A\n    ```\n## R\nkept\n```\n## B\nkeep me';

      const replaced = replaceSection(body, 'A', 'replacement');

      expect(replaced).toBe('## A\nreplacement\n## R\nkept\n```\n## B\nkeep me');
    });

    it('does not let an inline triple-backtick span open a fence, even with a later real closer', () => {
      const body = '## A\n```x``` is inline\n## R\nkept\n```\n## B\nkeep me';

      const replaced = replaceSection(body, 'A', 'replacement');

      expect(replaced).toBe('## A\nreplacement\n## R\nkept\n```\n## B\nkeep me');
    });
  });

  describe('structure invariant', () => {
    const body = '## A\nold\n## B\n```\ncode\n```';

    it.each([
      ['content that repeats the heading', 'text\n## A\nmore'],
      ['content that contains another heading', 'text\n## B\nmore'],
      ['content that opens a fence swallowing the next heading', '```js\ntext'],
    ])('refuses %s', (_name, content) => {
      const replaceWithContent = () => replaceSection(body, 'A', content);

      expect(replaceWithContent).toThrow('content would change the section structure');
    });

    it.each(['', '   ', 'New\n## Injected'])('refuses the heading %j', (heading) => {
      const replaceUnderHeading = () => replaceSection(body, heading, 'x');

      expect(replaceUnderHeading).toThrow();
    });

    it('rejects a heading argument ending in closing #s with a clear message', () => {
      const replaceUnderClosedHeading = () => replaceSection(body, 'Log ##', 'x');

      expect(replaceUnderClosedHeading).toThrow(/closing #s/);
    });

    it('rejects a heading argument made only of #s with a clear message', () => {
      const replaceUnderHashOnlyHeading = () => replaceSection(body, '###', 'x');

      expect(replaceUnderHashOnlyHeading).toThrow(/closing #s/);
    });

    it('refuses content that introduces a level-1 heading', () => {
      const introducesLevelOneHeading = () => replaceSection(body, 'A', 'text\n# top\nmore');

      expect(introducesLevelOneHeading).toThrow('content would change the section structure');
    });

    it('refuses content that restates a following heading hidden inside a fence, leaving the body unchanged', () => {
      const bodyWithFencedSibling = '## A\nold\n## B\n```\nvaluable\n```';

      const replaceWithHiddenHeading = () => replaceSection(bodyWithFencedSibling, 'A', '## B\nimpostor\n```');

      expect(replaceWithHiddenHeading).toThrow('content would change the section structure');
      expect(getSection(bodyWithFencedSibling, 'B')).toBe('```\nvaluable\n```');
    });

    it('refuses a new section whose content closes an unclosed fence and repeats the heading it hides', () => {
      const bodyWithUnclosedFence = '~~~md\n## A\nold';

      const addThatHidesA = () => addSection(bodyWithUnclosedFence, 'B', '~~~\n## A\nold\n## B\nnew');

      expect(addThatHidesA).toThrow('content would change the section structure');
    });

    it('refuses content that shifts a fence boundary and swaps a real heading for one nested inside a former fence', () => {
      const bodyWithNestedHeading = '## A\nx\n## B\ny\n```\n## B\n```\n## C\nz';

      const replaceThatShiftsFenceBoundary = () => replaceSection(bodyWithNestedHeading, 'A', '```');

      expect(replaceThatShiftsFenceBoundary).toThrow('content would change the section structure');
    });
  });
});

describe('appendSection', () => {
  it('creates the heading at the end when it does not exist yet', () => {
    expect(appendSection('# T\n## A\nx', 'Log', 'entry 1')).toBe('# T\n## A\nx\n\n## Log\nentry 1');
  });

  it('appends under an existing heading, after its current content', () => {
    expect(appendSection('# T\n## Log\nentry 1', 'Log', 'entry 2')).toBe('# T\n## Log\nentry 1\nentry 2');
  });

  it('appends before the blank line that separates the next section', () => {
    const body = '## Log\nentry 1\n\n## Next\nx';

    expect(appendSection(body, 'Log', 'entry 2')).toBe('## Log\nentry 1\nentry 2\n\n## Next\nx');
  });

  it('starts the content directly under a heading that is still empty', () => {
    expect(appendSection('## Log\n\n## Next\nx', 'Log', 'entry 1')).toBe('## Log\nentry 1\n\n## Next\nx');
  });

  it('appends to the first section when a heading appears twice', () => {
    const body = '## Log\nfirst\n## Log\nsecond';

    expect(appendSection(body, 'Log', 'more')).toBe('## Log\nfirst\nmore\n## Log\nsecond');
  });

  it('creates a missing section after a body that already ends with a blank line', () => {
    expect(appendSection('## A\nx\n\n', 'Log', 'entry')).toBe('## A\nx\n\n## Log\nentry');
  });

  it('creates a missing section in an empty body', () => {
    expect(appendSection('', 'Log', 'entry')).toBe('## Log\nentry');
  });

  it('keeps the CRLF line breaks of a CRLF body when creating and extending a section', () => {
    const created = appendSection('## A\r\nx', 'Log', 'one');
    const extended = appendSection(created, 'Log', 'two');

    expect(created).toBe('## A\r\nx\r\n\r\n## Log\r\none');
    expect(extended).toBe('## A\r\nx\r\n\r\n## Log\r\none\r\ntwo');
  });

  it('leaves every existing byte of a mixed CRLF/LF body untouched and writes the new line with the first line break', () => {
    const body = '## A\r\none\ntwo\r\n## B\r\nx\ny';

    const appended = appendSection(body, 'A', 'three');

    expect(appended).toBe('## A\r\none\ntwo\r\nthree\r\n## B\r\nx\ny');
  });

  it('trims the heading of the section it creates', () => {
    expect(appendSection('## A\nx', '  Log ', 'entry')).toBe('## A\nx\n\n## Log\nentry');
  });

  it('keeps the final line break of a body that ends with one', () => {
    expect(appendSection('## Log\nentry 1\n', 'Log', 'entry 2')).toBe('## Log\nentry 1\nentry 2\n');
  });

  it('returns the body unchanged when appended content is empty', () => {
    const body = '## A\nx\n## B\ny';

    expect(appendSection(body, 'A', '')).toBe(body);
  });

  it('writes multi-line appended content with the line breaks of a CRLF body', () => {
    const body = '## A\r\nold\r\n## B\r\nkeep';

    const appended = appendSection(body, 'A', 'one\ntwo');

    expect(appended).toBe('## A\r\nold\r\none\r\ntwo\r\n## B\r\nkeep');
  });

  describe('structure invariant', () => {
    const body = '## A\nold\n## B\n```\ncode\n```';

    it.each([
      ['content that repeats the heading', 'A', 'text\n## A\nmore'],
      ['content that contains another heading', 'A', 'text\n## B\nmore'],
      ['content that opens a fence swallowing the next heading', 'A', '```js\ntext'],
      ['content that adds a heading to a new section', 'Log', 'entry\n## Extra'],
    ])('refuses %s', (_name, heading, content) => {
      const appendContent = () => appendSection(body, heading, content);

      expect(appendContent).toThrow('content would change the section structure');
    });

    it.each(['', '   ', 'New\n## Injected'])('refuses the heading %j', (heading) => {
      const appendUnderHeading = () => appendSection(body, heading, 'x');

      expect(appendUnderHeading).toThrow();
    });

    it('rejects a heading argument ending in closing #s with a clear message', () => {
      const appendUnderClosedHeading = () => appendSection(body, 'Log ##', 'x');

      expect(appendUnderClosedHeading).toThrow(/closing #s/);
    });

    it('rejects a heading argument made only of #s with a clear message', () => {
      const appendUnderHashOnlyHeading = () => appendSection(body, '###', 'x');

      expect(appendUnderHashOnlyHeading).toThrow(/closing #s/);
    });

    it('refuses content that restates a following heading hidden inside a fence, leaving the body unchanged', () => {
      const bodyWithFencedSibling = '## A\nold\n## B\n```\nvaluable\n```';

      const appendWithHiddenHeading = () => appendSection(bodyWithFencedSibling, 'A', '## B\nimpostor\n```');

      expect(appendWithHiddenHeading).toThrow('content would change the section structure');
      expect(getSection(bodyWithFencedSibling, 'B')).toBe('```\nvaluable\n```');
    });

    it('refuses new-section content that hides a fake heading and heading inside a fence that swallows the real ones', () => {
      const bodyWithUnclosedFence = '## A\n```\n## B\nkeep';

      const appendThatHidesRealHeadings = () => appendSection(bodyWithUnclosedFence, 'Log', '```\n## B\nfake\n## Log\nentry');

      expect(appendThatHidesRealHeadings).toThrow('content would change the section structure');
    });
  });
});

const FRAGMENTS = [
  '## Log', '## Log (2)', '## Plan ##', '# Top', '### Deeper', '  # Indented', '```', '~~~', '```ts', '', '', '- item', '1. Step',
  'a | b', '--- | ---', '> quote', '[x]:', 'text', 'é 🚀', '    code',
];
const CONTENTS = ['', 'new', 'one\ntwo', '- x\n\n1. y', 'a | b\n--- | ---', '### sub\nbody', '```\n## fenced\n```', 'trailing\n\n'];

const seededRandom = (seed: number) => () => {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
};

const randomBodies = (runs: number, seed: number) => {
  const random = seededRandom(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;
  const bodies = Array.from({ length: runs }, () => {
    const lineBreak = pick(['\n', '\r\n']);
    const byteOrderMark = pick(['', '', '', '\uFEFF']);
    return byteOrderMark + Array.from({ length: 1 + Math.floor(random() * 14) }, () => pick(FRAGMENTS)).join(lineBreak) + pick(['', lineBreak]);
  });
  return { bodies, pick, random };
};

describe('hasContentOutsideSections', () => {
  it('grows linearly with the number of sections', () => {
    const measure = cpuMillisecondsToRun((size) => '## A\n'.repeat(size), hasContentOutsideSections);

    expectLinearGrowth(measure, { smallSize: 5_000, largeSize: 20_000 });
  });
});

describe('addSection', () => {
  it('creates a new ## section at the end, even when the title exists', () => {
    expect(addSection('## Log\none', 'Log', 'two')).toBe('## Log\none\n\n## Log\ntwo');
  });

  it('refuses content that would change the section structure', () => {
    expect(() => addSection('## Log\none', 'Plan', 'x\n## Other')).toThrow('content would change the section structure');
  });

  it('keeps every existing byte after every accepted add', () => {
    const { bodies, pick } = randomBodies(2000, 20261230);
    let acceptedAdds = 0;

    for (const body of bodies) {
      let written: string;
      try {
        written = addSection(body, 'Added', pick(CONTENTS));
      } catch (error) {
        expect(error).toBeInstanceOf(SectionError);
        continue;
      }
      acceptedAdds++;

      expect(written.startsWith(body), JSON.stringify({ body, written })).toBe(true);
      expect(listSections(written)).toHaveLength(listSections(body).length + 1);
    }

    expect(acceptedAdds).toBeGreaterThan(500);
  });
});

describe('deleteSectionById', () => {
  const deleteAt = (bodyMd: string, index: number) => {
    const note = { id: 'note', rev: 1, bodyMd };
    return deleteSectionById(note, identifySections(note)[index]!.sectionId);
  };

  it.each([
    ['a middle section', '# T\n## A\na\n\n## B\nb\n\n## C\nc', 1, '# T\n## A\na\n\n## C\nc'],
    ['the last section', '## A\na\n\n## B\nb', 1, '## A\na\n\n'],
    ['the only section', '## A\na', 0, ''],
    ['a section before a # heading', '## A\na\n# End\nkeep', 0, '# End\nkeep'],
    ['the first section of a body with a byte order mark', '\uFEFF## A\na\n## B\nb', 0, '\uFEFF## B\nb'],
  ])('removes %s and nothing else', (_label, body, index, expected) => {
    expect(deleteAt(body, index)).toBe(expected);
  });

  it('keeps a # heading and its text byte for byte when the section before them goes', () => {
    const body = '## A\n# Title\nprotected\n## B';

    expect(deleteAt(body, 0)).toBe('# Title\nprotected\n## B');
  });

  it('refuses an id that matches no section', () => {
    expect(() => deleteSectionById({ id: 'note', rev: 1, bodyMd: '## A\na' }, 'nope')).toThrow(SectionError);
  });

  it('keeps every byte outside the target after every accepted delete', () => {
    const { bodies, random } = randomBodies(3000, 30122026);
    let acceptedDeletes = 0;

    for (const body of bodies) {
      const sections = listSections(body);
      if (sections.length === 0) continue;
      const targetIndex = Math.floor(random() * sections.length);

      let written: string;
      try {
        written = deleteAt(body, targetIndex);
      } catch (error) {
        expect(error).toBeInstanceOf(SectionError);
        continue;
      }
      acceptedDeletes++;

      const lines = body.split(/(?<=\n)/);
      const { startLine, endLine } = sections[targetIndex]!;
      const before = lines.slice(0, startLine).join('');
      const keptByteOrderMark = startLine === 0 && body.startsWith('\uFEFF') ? '\uFEFF' : '';
      expect(written, JSON.stringify({ body })).toBe(before + keptByteOrderMark + lines.slice(endLine + 1).join(''));
    }

    expect(acceptedDeletes).toBeGreaterThan(500);
  });
});

describe('replaceSectionById: bytes outside the target section', () => {
  it('are identical after every accepted write', () => {
    const random = seededRandom(20261230);
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;
    let acceptedWrites = 0;

    for (let run = 0; run < 3000; run++) {
      const lineBreak = pick(['\n', '\r\n']);
      const body = Array.from({ length: 1 + Math.floor(random() * 14) }, () => pick(FRAGMENTS)).join(lineBreak) + pick(['', lineBreak]);
      const note = { id: 'note', rev: 1, bodyMd: body };
      const sections = identifySections(note);
      if (sections.length === 0) continue;
      const targetIndex = Math.floor(random() * sections.length);
      const target = sections[targetIndex]!;

      let written: string;
      try {
        written = replaceSectionById(note, target.sectionId, pick(CONTENTS));
      } catch (error) {
        expect(error).toBeInstanceOf(SectionError);
        continue;
      }
      acceptedWrites++;

      const { startLine } = listSections(body)[targetIndex]!;
      const targetStart = body.split(/(?<=\n)/).slice(0, startLine).join('').length;
      const bytesBefore = body.slice(0, targetStart);
      // The line break closing an empty section that ends the body belongs to its heading line: the write consumes it.
      const following = body.slice(targetStart + target.text.length);
      const isOwnTerminator = target.content === '' && /^\r?\n$/.test(following);
      const bytesAfter = isOwnTerminator ? '' : following;
      expect(written.startsWith(bytesBefore), JSON.stringify({ body, written })).toBe(true);
      expect(written.endsWith(bytesAfter), JSON.stringify({ body, written })).toBe(true);
    }

    expect(acceptedWrites).toBeGreaterThan(500);
  });
});

describe('a written section that hides or moves a heading', () => {
  const writers = {
    replaceSection: (bodyMd: string, content: string) => replaceSection(bodyMd, 'A', content),
    replaceSectionById: (bodyMd: string, content: string) => {
      const note = { id: 'note', rev: 1, bodyMd };
      return replaceSectionById(note, identifySections(note)[0]!.sectionId, content);
    },
    appendSection: (bodyMd: string, content: string) => appendSection(bodyMd, 'A', content),
  };

  describe.each(Object.entries(writers))('through %s', (_writer, write) => {
    it.each(['~~~', '```'])('is refused with %s fences', (fence) => {
      const cases = [
        { body: `## A\n## B\n# H\n${fence}`, content: `## B\n# H\n${fence}` },
        { body: `## A\n# H\n${fence}`, content: `# H\n${fence}` },
        { body: `${fence}\n## A`, content: `${fence}\n## A` },
      ];

      for (const { body, content } of cases) {
        expect(() => write(body, content), body).toThrow('content would change the section structure');
      }
    });

    it('accepts balanced fenced code and ### subheadings that move the following headings', () => {
      const content = '### Sub\n```\n## not a heading\n```\n~~~\n# neither\n~~~';

      const written = write('## A\n## B\nkept\n# H\n## C', content);

      expect(written).toBe(`## A\n${content}\n## B\nkept\n# H\n## C`);
    });
  });
});
