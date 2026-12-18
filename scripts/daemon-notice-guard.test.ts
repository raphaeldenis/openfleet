import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CORE_SOURCE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages/core/src');

const LITERAL_OPENING_WITH_A_DAEMON_PREFIX = /['"`]\s*\[(?:openfleet|pulse|sleep|verdict|arbiter|scheduled event|child_restart|harness_exited)/gi;
const DAEMON_PREFIX_CONSTANT = /\b(?:PULSE|SCHEDULED_EVENT|CHILD_RESTARTED|CHILD_RESTART_EXHAUSTED|HARNESS_EXITED|SLEEP|OPENFLEET_NOTICE|VERDICT|ARBITER)_PREFIX\b/g;
const TEST_SUPPORT_FILE = /\.(?:test|testkit)\.ts$|\/(?:testing|__testing__|__fixtures__)\//;

/** The files that may name a daemon prefix, each with the reason; every other file builds its daemon notices with `notice` from `sessions/daemonNotice.ts`. */
const FILES_ALLOWED_TO_NAME_A_DAEMON_PREFIX: Record<string, string> = {
  'sessions/daemonLines.ts': 'defines the prefixes and the SQL filter of the daemon lines',
  'sessions/daemonNotice.ts': 'the builder that opens every notice with its prefix',
  'sessions/messageQueue.ts': 'filters the daemon lines out of the queue counters',
  'managers/pulseScheduler.ts': 'the wake lines list several children, which needs a join helper for fields',
  'managers/childSilenceWatch.ts': 'the scheduled event prefix closes its bracket after a title and a date, which the template does not express',
  'managers/scheduledEventService.ts': 'same irregular scheduled event prefix; the text is the manager\'s own event, written for itself',
  'managers/sleepHandoff.ts': 'a text written in the source, with no free field',
  'process/leftoverProcesses/leftoverProcessesReporter.ts': 'the line comes from a whitelist of process names, built before the notice',
  'escalation/escalationService.ts': 'built from ids, enums and constant reasons; the ticket is not yet a field',
  'mcp/shipVerdictTools.ts': 'sent with the sender id, so it is wrapped in the untrusted agent envelope, and its claims are sanitised',
  'workingState/handoverLedger.ts': 'recognises a pulse prompt, sends nothing',
  'harness/geminiCli/geminiCliHarness.ts': 'a stop message for the session itself, not a notice to a manager',
};

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const LINE_COMMENT = /^\s*\/\/.*$/gm;

export const daemonPrefixUsesIn = (source: string): string[] => {
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  return [...(code.match(LITERAL_OPENING_WITH_A_DAEMON_PREFIX) ?? []), ...(code.match(DAEMON_PREFIX_CONSTANT) ?? [])];
};

const coreProductionFiles = (): string[] =>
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

  it('names a daemon prefix only in the files that are allowed to, each with its reason', () => {
    const offendingFiles = coreProductionFiles().filter((path) => {
      const isAllowed = path in FILES_ALLOWED_TO_NAME_A_DAEMON_PREFIX;
      return !isAllowed && daemonPrefixUsesIn(readFileSync(join(CORE_SOURCE_ROOT, path), 'utf8')).length > 0;
    });

    expect(offendingFiles).toEqual([]);
  });

  it('keeps no file in the allowed list that no longer names a daemon prefix', () => {
    const staleEntries = Object.keys(FILES_ALLOWED_TO_NAME_A_DAEMON_PREFIX).filter((path) => daemonPrefixUsesIn(readFileSync(join(CORE_SOURCE_ROOT, path), 'utf8')).length === 0);

    expect(staleEntries).toEqual([]);
  });
});
