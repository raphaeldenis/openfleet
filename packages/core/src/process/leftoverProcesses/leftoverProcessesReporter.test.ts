import { describe, expect, it } from 'vitest';
import { OPENFLEET_NOTICE_PREFIX } from '../../sessions/daemonLines.js';
import { leftoverProcessesFindingOf } from './leftoverProcessesFinding.js';
import { createLeftoverProcessesReporter } from './leftoverProcessesReporter.js';

const finding = leftoverProcessesFindingOf([{ pid: 7, name: 'node' }, { pid: 8, name: 'node' }]);
const LINE = 'LEFTOVER_PROCESSES: 2 (node x2)';
const childWithParent = { id: 'child-1', name: 'worker', directory: '/wt/x', branch: 'feat/x', parentId: 'parent-1' };

function aReporter({ tellParentThrows = false } = {}) {
  const journaled: Array<{ sessionId: string; line: string }> = [];
  const logged: string[] = [];
  const toldParents: Array<{ parentId: string; body: string }> = [];
  const report = createLeftoverProcessesReporter({
    journal: ({ session, line }) => journaled.push({ sessionId: session.id, line }),
    logWarning: (line) => logged.push(line),
    tellParent: ({ parentId, body }) => {
      if (tellParentThrows) throw new Error('parent is gone');
      toldParents.push({ parentId, body });
    },
  });
  return { report, journaled, logged, toldParents };
}

describe('the report of the processes a closed session left behind', () => {
  it('journals the line, logs it and tells the parent of the session', () => {
    const { report, journaled, logged, toldParents } = aReporter();

    report(childWithParent, finding);

    expect(journaled).toEqual([{ sessionId: 'child-1', line: LINE }]);
    expect(logged).toEqual([expect.stringContaining(LINE)]);
    expect(toldParents).toEqual([{ parentId: 'parent-1', body: expect.stringContaining(LINE) }]);
    expect(toldParents[0]?.body.startsWith(OPENFLEET_NOTICE_PREFIX)).toBe(true);
  });

  it('names the child in the notice to the parent, and says nothing was killed', () => {
    const { report, toldParents } = aReporter();

    report(childWithParent, finding);

    expect(toldParents[0]?.body).toContain('worker (child-1)');
    expect(toldParents[0]?.body).toContain('not stopped');
  });

  it('journals and logs only when the session has no parent', () => {
    const { report, journaled, logged, toldParents } = aReporter();

    report({ ...childWithParent, parentId: undefined }, finding);

    expect(journaled).toHaveLength(1);
    expect(logged).toHaveLength(1);
    expect(toldParents).toEqual([]);
  });

  it('still journals and logs when the parent cannot be told', () => {
    const { report, journaled, logged } = aReporter({ tellParentThrows: true });

    expect(() => report(childWithParent, finding)).not.toThrow();
    expect(journaled).toHaveLength(1);
    expect(logged[0]).toContain(LINE);
  });
});
