import { describe, expect, it } from 'vitest';
import { LEFTOVER_PROCESSES_LINE_MAX_CHARS, leftoverProcessesFindingOf, leftoverProcessesLineOf } from './leftoverProcessesFinding.js';

const processesCalled = (...names: string[]) => names.map((name, index) => ({ pid: index + 1, name }));
const processesNamed =(name: string, howMany: number, firstPid = 1) => Array.from({ length: howMany }, (_, index) => ({ pid: firstPid + index, name }));

describe('the leftover processes finding', () => {
  it('counts every process and names them', () => {
    const finding = leftoverProcessesFindingOf(processesCalled('node', 'vitest'));

    expect(finding).toEqual({ count: 2, names: ['node', 'vitest'], extraCount: 0 });
  });

  it('stands a process name that is not a plain command name as unnamed, so no free text reaches the journal', () => {
    const finding = leftoverProcessesFindingOf(processesCalled('node worker --token=abc', '', 'x'.repeat(40)));

    expect(finding.names).toEqual(['unnamed', 'unnamed', 'unnamed']);
  });

  it('names at most 90 processes and counts the others, so the total stays exact', () => {
    const finding = leftoverProcessesFindingOf(processesNamed('node', 120));

    expect(finding.count).toBe(120);
    expect(finding.names).toHaveLength(90);
    expect(finding.extraCount).toBe(30);
  });

  it('names exactly 90 processes without any other', () => {
    const finding = leftoverProcessesFindingOf(processesNamed('node', 90));

    expect(finding).toMatchObject({ count: 90, extraCount: 0 });
  });
});

describe('the leftover processes line', () => {
  it('states the code, the count and the names grouped', () => {
    const line = leftoverProcessesLineOf(leftoverProcessesFindingOf([...processesNamed('node', 4), ...processesCalled('vitest').map((leftover) => ({ ...leftover, pid: leftover.pid + 4 }))]));

    expect(line).toBe('LEFTOVER_PROCESSES: 5 (node x4, vitest)');
  });

  it('never builds a line longer than the limit of the journal, whatever the names: the processes that do not fit become others', () => {
    const processes = processesCalled(...Array.from({ length: 91 }, (_, index) => `worker-${index}-${'x'.repeat(20)}`));

    const line = leftoverProcessesLineOf(leftoverProcessesFindingOf(processes));

    expect(line.length).toBeLessThanOrEqual(LEFTOVER_PROCESSES_LINE_MAX_CHARS);
    expect(line).toMatch(/^LEFTOVER_PROCESSES: 91 \(worker-0-x+/);
    expect(line).toMatch(/\) et \d+ autres$/);
  });

  it('says how many more there are beyond the named ones', () => {
    const line = leftoverProcessesLineOf(leftoverProcessesFindingOf(processesNamed('node', 95)));

    expect(line).toBe('LEFTOVER_PROCESSES: 95 (node x90) et 5 autres');
  });
});
