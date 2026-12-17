import type { LeftoverProcess } from './lsofLeftoverProcessLister.js';

export const LEFTOVER_PROCESSES_CODE = 'LEFTOVER_PROCESSES';
export const MAX_NAMED_LEFTOVER_PROCESSES = 90;

export interface LeftoverProcessesFinding {
  /** Every leftover process, named or not. */
  count: number;
  /** The names of the first MAX_NAMED_LEFTOVER_PROCESSES processes, one per process. */
  names: string[];
  /** The processes counted but not named. */
  extraCount: number;
}

/** What a plain command name is made of; the journal keeps a line only when every name matches it. */
export const PLAIN_COMMAND_NAME_PATTERN = '[A-Za-z0-9._+-]{1,32}';
const UNNAMED = 'unnamed';
const PLAIN_COMMAND_NAME = new RegExp(`^${PLAIN_COMMAND_NAME_PATTERN}$`);

const plainNameOf = (name: string): string => (PLAIN_COMMAND_NAME.test(name) ? name : UNNAMED);

export function leftoverProcessesFindingOf(processes: LeftoverProcess[]): LeftoverProcessesFinding {
  const namedProcesses = processes.slice(0, MAX_NAMED_LEFTOVER_PROCESSES);
  return { count: processes.length, names: namedProcesses.map(({ name }) => plainNameOf(name)), extraCount: processes.length - namedProcesses.length };
}

/** Under the 300 characters the journal keeps of a detail, so the line is never cut in the middle of a name. */
export const LEFTOVER_PROCESSES_LINE_MAX_CHARS = 280;

interface NameGroup { label: string; occurrences: number }

function nameGroupsOf(names: string[]): NameGroup[] {
  const occurrencesByName = new Map<string, number>();
  names.forEach((name) => occurrencesByName.set(name, (occurrencesByName.get(name) ?? 0) + 1));
  return [...occurrencesByName].map(([name, occurrences]) => ({ label: occurrences === 1 ? name : `${name} x${occurrences}`, occurrences }));
}

function lineOf({ count, labels, othersCount }: { count: number; labels: string[]; othersCount: number }): string {
  const othersSuffix = othersCount > 0 ? ` et ${othersCount} autres` : '';
  return `${LEFTOVER_PROCESSES_CODE}: ${count} (${labels.join(', ')})${othersSuffix}`;
}

/** Names as many groups as fit the limit; the processes of the groups left out count among the others, so the total stays exact. */
export function leftoverProcessesLineOf({ count, names }: LeftoverProcessesFinding): string {
  const labels: string[] = [];
  let namedProcesses = 0;
  for (const { label, occurrences } of nameGroupsOf(names)) {
    const candidate = lineOf({ count, labels: [...labels, label], othersCount: count - namedProcesses - occurrences });
    const doesNotFit = candidate.length > LEFTOVER_PROCESSES_LINE_MAX_CHARS;
    const isFirstGroup = labels.length === 0;
    if (doesNotFit && !isFirstGroup) break;
    labels.push(label);
    namedProcesses += occurrences;
  }
  return lineOf({ count, labels, othersCount: count - namedProcesses });
}
