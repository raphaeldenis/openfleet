import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Playwright specs under `apps/desktop/e2e` run in their own runner and config, so they are not scanned. */
const SCANNED_ROOTS = ['packages/core/src', 'packages/shared/src', 'apps/desktop/src', 'scripts'];
const TEST_SOURCE_PATH = /\.(?:test|spec|testkit)\.ts$|(?:^|\/)__testing__\/.*\.ts$|(?:^|\/)test-setup\.ts$/;
const THIS_GUARD = 'scripts/wallclock-budget-guard.test.ts';

/** A wait whose budget is this many milliseconds or more already matches the ceiling a test can have: the global test timeout. */
const WALL_CLOCK_WAIT_CEILING_MS = 20_000;

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const LINE_COMMENT = /^\s*\/\/.*$/gm;

const MILLISECONDS = String.raw`(\d[\d_]*)`;

const SHORT_POLL_OF_A_BOOTED_DAEMON = 'polls a booted daemon for a state with a short literal, not LONG_WALL_CLOCK_WAIT_MS';
const SHORT_POLL_OF_THE_UI = 'waits for a rendered state with a short literal, not LONG_WALL_CLOCK_WAIT_MS';
const SHORT_DEADLINE_ON_A_SOCKET = 'gives up on a socket event after a short literal, not LONG_WALL_CLOCK_WAIT_MS';
const SHORT_DEFAULT_OF_A_PLAYBOOK_WAIT_HELPER = 'the local waitUntil helper defaults to a short literal, not LONG_WALL_CLOCK_WAIT_MS';
const SHORT_TEST_TIMEOUT_AROUND_A_CHILD_PROCESS = 'the specs run a real child process under a test timeout below the 20 s global ceiling';
const SHORT_DEADLINE_OF_A_RAW_SOCKET_HELPER =
  'a raw-socket helper settles its wait after a short literal, not LONG_WALL_CLOCK_WAIT_MS; under load it resolved with an empty reply and refused a pre-push on 2026-12-11 (TEST-LOAD-WALLCLOCK-SWEEP03)';
const PENDING_PROBE = 'asserts that a promise is still pending after a few milliseconds; a loaded machine cannot make it fail';

/** The only sites that may wait on a short wall-clock literal, each counted per file and form. The list only shrinks: an entry whose count no longer matches fails the guard. */
const WALL_CLOCK_EXCEPTIONS: readonly WallClockException[] = [
  { file: 'packages/core/src/daemon.commandPolicyConfig.test.ts', form: 'poll option', expectedUses: 1, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/api/sessionClearInFlight.test.ts', form: 'poll option', expectedUses: 4, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/api/degradedHealth.test.ts', form: 'giving-up timer', expectedUses: 1, reason: SHORT_DEADLINE_ON_A_SOCKET },
  { file: 'packages/core/src/api/malformedRequest.test.ts', form: 'sentinel timer', expectedUses: 1, reason: SHORT_DEADLINE_OF_A_RAW_SOCKET_HELPER },
  { file: 'packages/core/src/api/wsOrigin.test.ts', form: 'sentinel timer', expectedUses: 1, reason: SHORT_DEADLINE_OF_A_RAW_SOCKET_HELPER },
  { file: 'packages/core/src/api/routeErrors.qe.test.ts', form: 'giving-up timer', expectedUses: 1, reason: SHORT_DEADLINE_ON_A_SOCKET },
  { file: 'packages/core/src/api/wsOrigin.test.ts', form: 'giving-up timer', expectedUses: 2, reason: SHORT_DEADLINE_ON_A_SOCKET },
  { file: 'packages/core/src/api/wsShutdown.test.ts', form: 'giving-up timer', expectedUses: 2, reason: SHORT_DEADLINE_ON_A_SOCKET },
  { file: 'packages/core/src/api/wsTicket.test.ts', form: 'giving-up timer', expectedUses: 1, reason: SHORT_DEADLINE_ON_A_SOCKET },
  { file: 'packages/core/src/escalation/arbiter.qe.test.ts', form: 'poll option', expectedUses: 13, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/escalation/criteriaApproval.qe.test.ts', form: 'poll option', expectedUses: 1, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/escalation/escalationRaised.qe.test.ts', form: 'poll option', expectedUses: 4, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/escalation/reopen.qe.test.ts', form: 'poll option', expectedUses: 1, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/escalation/resolutionSanitization.qe.test.ts', form: 'poll option', expectedUses: 1, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/managers/managerBase.reading.test.ts', form: 'poll option', expectedUses: 1, reason: SHORT_POLL_OF_A_BOOTED_DAEMON },
  { file: 'packages/core/src/playbooks/playbookRunner.daemon.test.ts', form: 'wait helper default', expectedUses: 1, reason: SHORT_DEFAULT_OF_A_PLAYBOOK_WAIT_HELPER },
  { file: 'packages/core/src/playbooks/playbookRunner.forEach.daemon.test.ts', form: 'wait helper default', expectedUses: 1, reason: SHORT_DEFAULT_OF_A_PLAYBOOK_WAIT_HELPER },
  { file: 'packages/core/src/playbooks/playbookRunner.http.daemon.test.ts', form: 'wait helper default', expectedUses: 1, reason: SHORT_DEFAULT_OF_A_PLAYBOOK_WAIT_HELPER },
  { file: 'packages/core/src/playbooks/playbookRunner.retry.daemon.test.ts', form: 'wait helper default', expectedUses: 1, reason: SHORT_DEFAULT_OF_A_PLAYBOOK_WAIT_HELPER },
  { file: 'packages/core/src/playbooks/playbookRunner.store.daemon.test.ts', form: 'wait helper default', expectedUses: 1, reason: SHORT_DEFAULT_OF_A_PLAYBOOK_WAIT_HELPER },
  { file: 'packages/core/src/playbooks/scriptStepProcess.test.ts', form: 'test timeout', expectedUses: 3, reason: SHORT_TEST_TIMEOUT_AROUND_A_CHILD_PROCESS },
  { file: 'apps/desktop/src/app/core/fleet-api.service.spec.ts', form: 'giving-up timer', expectedUses: 1, reason: PENDING_PROBE },
  { file: 'apps/desktop/src/app/settings/settings.general.spec.ts', form: 'poll option', expectedUses: 1, reason: SHORT_POLL_OF_THE_UI },
];

/** Each form captures the digits of the budget in its first group. */
const WALL_CLOCK_FORMS: readonly { readonly form: string; readonly patterns: readonly RegExp[] }[] = [
  {
    form: 'poll option',
    patterns: [
      new RegExp(String.raw`(?:waitFor|poll|toPass|findBy\w*|findAllBy\w*|waitUntil)\b[^\n]*\btimeout\s*:\s*${MILLISECONDS}`, 'g'),
      new RegExp(String.raw`^\s*\}\s*,\s*\{\s*timeout\s*:\s*${MILLISECONDS}`, 'gm'),
    ],
  },
  { form: 'wait helper default', patterns: [new RegExp(String.raw`\b(?:waitFor|waitUntil)\w*\b[^\n]*?\btimeoutMs\s*=\s*${MILLISECONDS}`, 'g')] },
  { form: 'wait helper argument', patterns: [new RegExp(String.raw`\b(?:waitFor|waitUntil)\w*\([^\n)]*,\s*${MILLISECONDS}\s*\)`, 'g')] },
  { form: 'giving-up timer', patterns: [new RegExp(String.raw`setTimeout\(\s*\(\)\s*=>[^\n]*?\b(?:resolve|reject)\w*\(\s*['"][^'"\n]*['"]\s*\)[^\n]*?,\s*${MILLISECONDS}\s*\)`, 'g')] },
  {
    form: 'test timeout',
    patterns: [
      new RegExp(String.raw`^\s*\}\s*,\s*${MILLISECONDS}\s*\);?\s*$`, 'gm'),
      new RegExp(String.raw`\b(?:it|test|describe)(?:\.\w+)*\([^\n]*,\s*${MILLISECONDS}\s*\);?\s*$`, 'gm'),
    ],
  },
];

interface WallClockLiteral {
  readonly form: string;
  readonly milliseconds: number;
}

const codeOf = (source: string): string => source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');

const millisecondsOf = (digits: string): number => Number(digits.replaceAll('_', ''));

const SENTINEL_TIMER_FORM = 'sentinel timer';
const TIMER_ON_A_NAMED_CALLBACK = new RegExp(String.raw`setTimeout\(\s*([A-Za-z_$][\w$]*)\s*,\s*${MILLISECONDS}\s*\)`, 'g');

/** A callback declared as a function in the file (`const finish = () => resolve(…)`) settles the wait of a helper; the resolver of a plain sleep is a parameter or a `let` variable, never a declared function. */
const isDeclaredAsFunctionIn = ({ code, name }: { code: string; name: string }): boolean =>
  new RegExp(String.raw`\bconst\s+${name}\s*=\s*(?:async\s*)?\(|\bfunction\s+${name}\s*\(`).test(code);

const sentinelTimerLiteralsIn = (code: string): WallClockLiteral[] =>
  [...code.matchAll(TIMER_ON_A_NAMED_CALLBACK)]
    .filter(([, name]) => isDeclaredAsFunctionIn({ code, name: name ?? '' }))
    .map(([, , digits]) => ({ form: SENTINEL_TIMER_FORM, milliseconds: millisecondsOf(digits ?? '0') }));

export const wallClockLiteralsIn = (source: string): WallClockLiteral[] => {
  const code = codeOf(source);
  const literals = [
    ...WALL_CLOCK_FORMS.flatMap(({ form, patterns }) =>
      patterns.flatMap((pattern) => [...code.matchAll(pattern)].map(([, digits]) => ({ form, milliseconds: millisecondsOf(digits ?? '0') }))),
    ),
    ...sentinelTimerLiteralsIn(code),
  ];
  return literals.filter(({ milliseconds }) => milliseconds < WALL_CLOCK_WAIT_CEILING_MS);
};

interface WallClockException {
  readonly file: string;
  readonly form: string;
  readonly reason: string;
  readonly expectedUses: number;
}

interface UseCountMismatch {
  readonly file: string;
  readonly form: string;
  readonly expectedUses: number;
  readonly actualUses: number;
}

const useKey = ({ file, form }: { file: string; form: string }): string => `${file}\n${form}`;

const actualUseCounts = (sources: Record<string, string>): Map<string, UseCountMismatch> => {
  const counts = new Map<string, UseCountMismatch>();
  for (const [file, source] of Object.entries(sources)) {
    for (const { form } of wallClockLiteralsIn(source)) {
      const previous = counts.get(useKey({ file, form }));
      counts.set(useKey({ file, form }), { file, form, expectedUses: 0, actualUses: (previous?.actualUses ?? 0) + 1 });
    }
  }
  return counts;
};

export const wallClockBudgetViolations = ({ sources, exceptions }: { sources: Record<string, string>; exceptions: readonly WallClockException[] }) => {
  const uses = actualUseCounts(sources);
  for (const { file, form, expectedUses } of exceptions) {
    const key = useKey({ file, form });
    uses.set(key, { file, form, expectedUses, actualUses: uses.get(key)?.actualUses ?? 0 });
  }
  const mismatches = [...uses.values()].filter(({ expectedUses, actualUses }) => actualUses !== expectedUses);
  const uncoveredLiterals = mismatches.filter(({ expectedUses, actualUses }) => actualUses > expectedUses);
  const staleExceptions = mismatches.filter(({ expectedUses, actualUses }) => actualUses < expectedUses);
  return { uncoveredLiterals, staleExceptions };
};

const HOW_TO_WAIT_LONG_ENOUGH = 'Wait with LONG_WALL_CLOCK_WAIT_MS from packages/core/src/__testing__/wallClockWait.ts.';
const HOW_TO_KEEP_A_LEGITIMATE_WAIT = 'A legitimate short wait gets an entry { file, form, reason, expectedUses } in WALL_CLOCK_EXCEPTIONS of scripts/wallclock-budget-guard.test.ts.';

const uncoveredLineOf = ({ file, form, expectedUses, actualUses }: UseCountMismatch): string =>
  `${file}: ${actualUses} ${form} under ${WALL_CLOCK_WAIT_CEILING_MS} ms, ${expectedUses} allowed.`;

const staleLineOf = ({ file, form, expectedUses, actualUses }: UseCountMismatch): string =>
  `${file}: ${actualUses} ${form} under ${WALL_CLOCK_WAIT_CEILING_MS} ms, the exception counts ${expectedUses}. Lower its expectedUses to ${actualUses}, or remove the entry when it reaches 0.`;

export const describeWallClockViolations = ({ uncoveredLiterals, staleExceptions }: ReturnType<typeof wallClockBudgetViolations>): string => {
  const hasUncoveredLiterals = uncoveredLiterals.length > 0;
  const remedies = hasUncoveredLiterals ? [HOW_TO_WAIT_LONG_ENOUGH, HOW_TO_KEEP_A_LEGITIMATE_WAIT] : [];
  return [...uncoveredLiterals.map(uncoveredLineOf), ...remedies, ...staleExceptions.map(staleLineOf)].join('\n');
};

const testSourcesOfTheRepository = (excludedPaths: readonly string[] = [THIS_GUARD]): Record<string, string> => {
  const paths = SCANNED_ROOTS.flatMap((root) =>
    (readdirSync(join(REPOSITORY_ROOT, root), { recursive: true }) as string[]).map((path) => `${root}/${path}`),
  );
  const testPaths = paths.filter((path) => TEST_SOURCE_PATH.test(path) && !path.includes('node_modules/') && !excludedPaths.includes(path));
  return Object.fromEntries(testPaths.map((path) => [path, readFileSync(join(REPOSITORY_ROOT, path), 'utf8')]));
};

describe('the wall-clock wait budgets of the tests', () => {
  it('declares the long wall-clock wait once, in the shared testing module', () => {
    const sharedModule = 'packages/core/src/__testing__/wallClockWait.ts';
    const MODULE_LEVEL_THIRTY_SECONDS_WAIT = /^(?:export\s+)?const\s+\w*WAIT\w*\s*=\s*30_?000\b/m;

    const filesWithTheirOwnLongWait = Object.entries(testSourcesOfTheRepository([THIS_GUARD, sharedModule]))
      .filter(([, source]) => MODULE_LEVEL_THIRTY_SECONDS_WAIT.test(codeOf(source)))
      .map(([path]) => path);

    expect(filesWithTheirOwnLongWait).toEqual([]);
  });

  it('lets no test wait on a literal under the long wall-clock wait beyond the listed exceptions', () => {
    const violations = wallClockBudgetViolations({ sources: testSourcesOfTheRepository(), exceptions: WALL_CLOCK_EXCEPTIONS });

    expect(describeWallClockViolations(violations)).toBe('');
  });

  it('flags a poll option that waits fewer milliseconds than the long wall-clock wait', () => {
    const source = "await vi.waitFor(() => expect(rows()).toHaveLength(1), { timeout: 5000 });";

    expect(wallClockLiteralsIn(source)).toEqual([{ form: 'poll option', milliseconds: 5000 }]);
  });

  it('flags the default budget of a wait helper', () => {
    const source = 'const waitUntil = async (what: string, isDone: () => boolean, timeoutMs = 15_000) => {';

    expect(wallClockLiteralsIn(source)).toEqual([{ form: 'wait helper default', milliseconds: 15_000 }]);
  });

  it('flags a budget passed as the last argument of a wait helper', () => {
    const source = 'await waitForFrame(socket, 3000);';

    expect(wallClockLiteralsIn(source)).toEqual([{ form: 'wait helper argument', milliseconds: 3000 }]);
  });

  it('flags a timer that gives up on an event after a fixed delay', () => {
    const source = "const timer = setTimeout(() => resolve('hung'), 3000);";

    expect(wallClockLiteralsIn(source)).toEqual([{ form: 'giving-up timer', milliseconds: 3000 }]);
  });

  it('flags a timer whose named callback only settles the wait of a test helper', () => {
    const source = [
      'const sendRawRequest = (raw: string) => new Promise<string>((resolve) => {',
      "  const finish = () => resolve(received.split('\\r\\n')[0] ?? '');",
      "  socket.on('close', finish);",
      '  setTimeout(finish, 1500);',
      '});',
    ].join('\n');

    expect(wallClockLiteralsIn(source)).toEqual([{ form: 'sentinel timer', milliseconds: 1500 }]);
  });

  it('ignores a sleep on the promise resolver and a timeout handed to the code under test', () => {
    const source = [
      'await new Promise((resolve) => setTimeout(resolve, 50));',
      'await new Promise((done) => setTimeout(done, 50));',
      'const server = createServer({ timeoutMs: 1500 });',
    ].join('\n');

    expect(wallClockLiteralsIn(source)).toEqual([]);
  });

  it('ignores a sleep on a resolver that the file declares as a variable', () => {
    const source = [
      'let resolve!: (value: string) => void;',
      'const promise = new Promise<string>((onResolve) => { resolve = onResolve; });',
      'await new Promise((resolve) => setTimeout(resolve, 50));',
    ].join('\n');

    expect(wallClockLiteralsIn(source)).toEqual([]);
  });

  it('ignores a plain sleep, which cannot fail by lasting too long', () => {
    expect(wallClockLiteralsIn('await new Promise((resolve) => setTimeout(resolve, 50));')).toEqual([]);
  });

  it('flags a test timeout below the global ceiling and ignores one that raises it', () => {
    const source = "it('a', async () => {\n  }, 15_000);\nit('b', async () => {\n  }, 25_000);";

    expect(wallClockLiteralsIn(source)).toEqual([{ form: 'test timeout', milliseconds: 15_000 }]);
  });

  it('ignores a wait that uses the long wall-clock wait constant', () => {
    expect(wallClockLiteralsIn('await vi.waitFor(check, { timeout: LONG_WALL_CLOCK_WAIT_MS });')).toEqual([]);
  });

  it('tells how to fix a new literal and how to keep a legitimate one', () => {
    const violations = {
      uncoveredLiterals: [{ file: 'api/new.test.ts', form: 'poll option', expectedUses: 0, actualUses: 1 }],
      staleExceptions: [],
    };

    expect(describeWallClockViolations(violations)).toBe(
      [
        'api/new.test.ts: 1 poll option under 20000 ms, 0 allowed.',
        'Wait with LONG_WALL_CLOCK_WAIT_MS from packages/core/src/__testing__/wallClockWait.ts.',
        'A legitimate short wait gets an entry { file, form, reason, expectedUses } in WALL_CLOCK_EXCEPTIONS of scripts/wallclock-budget-guard.test.ts.',
      ].join('\n'),
    );
  });

  it('tells which exception to lower or remove when it matches fewer literals than it counts', () => {
    const violations = {
      uncoveredLiterals: [],
      staleExceptions: [{ file: 'api/clean.test.ts', form: 'poll option', expectedUses: 2, actualUses: 1 }],
    };

    expect(describeWallClockViolations(violations)).toBe(
      'api/clean.test.ts: 1 poll option under 20000 ms, the exception counts 2. Lower its expectedUses to 1, or remove the entry when it reaches 0.',
    );
  });

  it('reports an exception that no longer matches any literal, so the stale entry shows', () => {
    const sources = { 'api/clean.test.ts': 'await vi.waitFor(check, { timeout: LONG_WALL_CLOCK_WAIT_MS });' };
    const exceptions = [{ file: 'api/clean.test.ts', form: 'poll option', reason: 'a short wait', expectedUses: 1 }];

    expect(wallClockBudgetViolations({ sources, exceptions })).toEqual({
      uncoveredLiterals: [],
      staleExceptions: [{ file: 'api/clean.test.ts', form: 'poll option', expectedUses: 1, actualUses: 0 }],
    });
  });

  it('refuses a new short poll option in a file that has no exception', () => {
    const sources = { 'api/new.test.ts': 'await vi.waitFor(check, { timeout: 5000 });' };

    expect(wallClockBudgetViolations({ sources, exceptions: [] })).toEqual({
      uncoveredLiterals: [{ file: 'api/new.test.ts', form: 'poll option', expectedUses: 0, actualUses: 1 }],
      staleExceptions: [],
    });
  });

  it('refuses one more short poll option than the exception of the file counts', () => {
    const sources = { 'api/grown.test.ts': 'await vi.waitFor(a, { timeout: 5000 });\nawait vi.waitFor(b, { timeout: 3000 });' };
    const exceptions = [{ file: 'api/grown.test.ts', form: 'poll option', reason: 'a short wait', expectedUses: 1 }];

    expect(wallClockBudgetViolations({ sources, exceptions })).toEqual({
      uncoveredLiterals: [{ file: 'api/grown.test.ts', form: 'poll option', expectedUses: 1, actualUses: 2 }],
      staleExceptions: [],
    });
  });
});
