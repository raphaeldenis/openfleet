import { describe, expect, it } from 'vitest';
import { leftoverProcessesFindingOf, leftoverProcessesLineOf } from './leftoverProcessesFinding.js';

const processesNamed = (name: string, howMany: number, firstPid = 1) => Array.from({ length: howMany }, (_, index) => ({ pid: firstPid + index, name }));

describe('the leftover processes finding', () => {
  it('counts every process and names them', () => {
    const finding = leftoverProcessesFindingOf([{ pid: 10, name: 'node' }, { pid: 11, name: 'vitest' }]);

    expect(finding).toEqual({ count: 2, names: ['node', 'vitest'], extraCount: 0 });
  });

  it('stands a process name that is not a plain command name as unnamed, so no free text reaches the journal', () => {
    const finding = leftoverProcessesFindingOf([{ pid: 1, name: 'node worker --token=abc' }, { pid: 2, name: '' }, { pid: 3, name: 'x'.repeat(40) }]);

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
    const line = leftoverProcessesLineOf(leftoverProcessesFindingOf([...processesNamed('node', 4), { pid: 99, name: 'vitest' }]));

    expect(line).toBe('LEFTOVER_PROCESSES: 5 (node x4, vitest)');
  });

  it('says how many more there are beyond the named ones', () => {
    const line = leftoverProcessesLineOf(leftoverProcessesFindingOf(processesNamed('node', 95)));

    expect(line).toBe('LEFTOVER_PROCESSES: 95 (node x90) et 5 autres');
  });
});
