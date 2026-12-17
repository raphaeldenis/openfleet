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

function namesGroupedOf(names: string[]): string {
  const occurrencesByName = new Map<string, number>();
  names.forEach((name) => occurrencesByName.set(name, (occurrencesByName.get(name) ?? 0) + 1));
  return [...occurrencesByName].map(([name, occurrences]) => (occurrences === 1 ? name : `${name} x${occurrences}`)).join(', ');
}

export function leftoverProcessesLineOf({ count, names, extraCount }: LeftoverProcessesFinding): string {
  const othersSuffix = extraCount > 0 ? ` et ${extraCount} autres` : '';
  return `${LEFTOVER_PROCESSES_CODE}: ${count} (${namesGroupedOf(names)})${othersSuffix}`;
}
