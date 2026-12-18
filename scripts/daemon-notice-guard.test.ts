import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CORE_SOURCE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages/core/src');

const LITERAL_OPENING_WITH_A_DAEMON_PREFIX = /['"`]\s*\[(?:openfleet|pulse|sleep|verdict|arbiter|scheduled event|child_restart|harness_exited)/gi;
const DAEMON_PREFIX_CONSTANT = /\b(?:PULSE|SCHEDULED_EVENT|CHILD_RESTARTED|CHILD_RESTART_EXHAUSTED|HARNESS_EXITED|SLEEP|OPENFLEET_NOTICE|VERDICT|ARBITER)_PREFIX\b/g;
const TEST_SUPPORT_FILE = /\.(?:test|testkit)\.ts$|\/(?:testing|__testing__|__fixtures__)\//;

interface DaemonPrefixAllowance {
  readonly reason: string;
  /** How many times the file names a daemon prefix; one more or one less fails the guard. */
  readonly expectedUses: number;
}

/** The files that may name a daemon prefix, each with the reason and the number of uses; every other file builds its daemon notices with `notice` from `sessions/daemonNotice.ts`. */
const FILES_ALLOWED_TO_NAME_A_DAEMON_PREFIX: Record<string, DaemonPrefixAllowance> = {
  'sessions/daemonLines.ts': { expectedUses: 27, reason: 'defines the prefixes and the SQL filter of the daemon lines' },
  'sessions/daemonNotice.ts': { expectedUses: 10, reason: 'the builder that opens every notice with its prefix' },
  'sessions/messageQueue.ts': { expectedUses: 4, reason: 'filters the daemon lines out of the queue counters' },
  'managers/pulseScheduler.ts': { expectedUses: 4, reason: 'the wake lines list several children, which needs a join helper for fields' },
  'managers/childSilenceWatch.ts': { expectedUses: 2, reason: 'the scheduled event prefix closes its bracket after a title and a date, which the template does not express' },
  'managers/scheduledEventService.ts': { expectedUses: 2, reason: 'same irregular scheduled event prefix; the text is the manager\'s own event, written for itself' },
  'managers/sleepHandoff.ts': { expectedUses: 2, reason: 'a text written in the source, with no free field' },
  'process/leftoverProcesses/leftoverProcessesReporter.ts': { expectedUses: 2, reason: 'the line comes from a whitelist of process names, built before the notice' },
  'escalation/escalationService.ts': { expectedUses: 3, reason: 'built from ids, enums and constant reasons; the ticket is not yet a field' },
  'mcp/shipVerdictTools.ts': { expectedUses: 2, reason: 'sent with the sender id, so it is wrapped in the untrusted agent envelope, and its claims are sanitised' },
  'workingState/handoverLedger.ts': { expectedUses: 1, reason: 'recognises a pulse prompt, sends nothing' },
  'harness/geminiCli/geminiCliHarness.ts': { expectedUses: 7, reason: 'a stop message for the session itself, not a notice to a manager' },
};

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const LINE_COMMENT = /^\s*\/\/.*$/gm;

export const daemonPrefixUsesIn = (source: string): string[] => {
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  return [...(code.match(LITERAL_OPENING_WITH_A_DAEMON_PREFIX) ?? []), ...(code.match(DAEMON_PREFIX_CONSTANT) ?? [])];
};

export const daemonPrefixUseCountMismatch = ({ source, expectedUses }: { source: string; expectedUses: number }): { expectedUses: number; actualUses: number } | undefined => {
  const actualUses = daemonPrefixUsesIn(source).length;
  const matchesTheAllowance = actualUses === expectedUses;
  return matchesTheAllowance ? undefined : { expectedUses, actualUses };
};

const coreProductionFiles =(): string[] =>
  (readdirSync(CORE_SOURCE_ROOT, { recursive: true }) as string[])
    .filter((path) => path.endsWith('.ts') && !TEST_SUPPORT_FILE.test(path));

describe('the daemon notices of the core', () => {
  it('flags a notice that opens with a daemon prefix written by hand', () => {
    expect(daemonPrefixUsesIn('const body = `[OpenFleet] ${session.name} stalled`;')).toEqual(['`[OpenFleet']);
  });

  it('flags a notice that opens with a daemon prefix constant', () => {
    expect(daemonPrefixUsesIn('const body = `${OPENFLEET_NOTICE_PREFIX} ${session.name} stalled`;')).toEqual(['OPENFLEET_NOTICE_PREFIX']);
  });

  it('ignores a daemon prefix quoted in a comment', () => {
    const source = "/** the text opens with `[arbiter]`. */\n// a `[pulse] line` in a line comment\nconst x = 1;";

    expect(daemonPrefixUsesIn(source)).toEqual([]);
  });

  it('lets a notice built with notice() pass', () => {
    expect(daemonPrefixUsesIn("notice('openfleet')`${sessionNameField(session.name)} stalled`")).toEqual([]);
  });

  it('refuses a source that names one daemon prefix more than the file is allowed', () => {
    const source = "const a = '[pulse] one';\nconst b = '[pulse] two';";

    expect(daemonPrefixUseCountMismatch({ source, expectedUses: 1 })).toEqual({ expectedUses: 1, actualUses: 2 });
  });

  it('refuses a source that names one daemon prefix less than the file is allowed, so the stale allowance shows', () => {
    const source = "const a = '[pulse] one';";

    expect(daemonPrefixUseCountMismatch({ source, expectedUses: 2 })).toEqual({ expectedUses: 2, actualUses: 1 });
  });

  it('accepts a source that names exactly the allowed number of daemon prefixes', () => {
    const source = "const a = '[pulse] one';\nconst b = PULSE_PREFIX;";

    expect(daemonPrefixUseCountMismatch({ source, expectedUses: 2 })).toBeUndefined();
  });

  it('names a daemon prefix only in the files that are allowed to, each with its reason', () => {
    const offendingFiles = coreProductionFiles().filter((path) => {
      const isAllowed = path in FILES_ALLOWED_TO_NAME_A_DAEMON_PREFIX;
      return !isAllowed && daemonPrefixUsesIn(readFileSync(join(CORE_SOURCE_ROOT, path), 'utf8')).length > 0;
    });

    expect(offendingFiles).toEqual([]);
  });

  it('lets each allowed file name exactly the number of daemon prefixes written beside its reason', () => {
    const mismatches = Object.entries(FILES_ALLOWED_TO_NAME_A_DAEMON_PREFIX).flatMap(([path, { expectedUses }]) => {
      const source = readFileSync(join(CORE_SOURCE_ROOT, path), 'utf8');
      const mismatch = daemonPrefixUseCountMismatch({ source, expectedUses });
      return mismatch ? [{ path, ...mismatch }] : [];
    });

    expect(mismatches).toEqual([]);
  });
});
