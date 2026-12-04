import { execFileSync } from 'node:child_process';

const PS_EXECUTABLE = '/bin/ps';
const DEFAULT_TIMEOUT_MS = 2000;
const MAX_TABLE_BYTES = 8 * 1024 * 1024;
const TABLE_LINE_PATTERN = /^\d+\s+\S+$/;

export type ProcessGroupObservation = 'empty' | 'occupied' | 'indeterminate';

/**
 * Looks at the process table to tell whether a process group still holds a live member (a zombie is not live).
 * Runs the fixed `/bin/ps` with a time limit. A missing command, a failure, a timeout, an empty output or a table
 * the parser does not recognise is `indeterminate`, never `empty`: only a readable table without the group is proof.
 */
export function observeProcessGroup({ processGroupId, psPath = PS_EXECUTABLE, timeoutMs = DEFAULT_TIMEOUT_MS }: { processGroupId: number; psPath?: string; timeoutMs?: number }): ProcessGroupObservation {
  const processTable = readProcessTable({ psPath, timeoutMs });
  if (processTable === undefined) return 'indeterminate';

  const lines = processTable.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const isTableReadable = lines.length > 0 && lines.every((line) => TABLE_LINE_PATTERN.test(line));
  if (!isTableReadable) return 'indeterminate';

  const hasALiveMember = lines.some((line) => {
    const [groupId, state] = line.split(/\s+/);
    return Number(groupId) === processGroupId && !state!.startsWith('Z');
  });
  return hasALiveMember ? 'occupied' : 'empty';
}

function readProcessTable({ psPath, timeoutMs }: { psPath: string; timeoutMs: number }): string | undefined {
  try {
    return execFileSync(psPath, ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_TABLE_BYTES, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}
