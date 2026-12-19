export const CLAUDE_LIVE_VARIABLE = 'OPENFLEET_LIVE';
export const GEMINI_LIVE_VARIABLE = 'OPENFLEET_GEMINI_LIVE';
export const STDIN_IS_TERMINAL_VARIABLE = 'OPENFLEET_GEMINI_LIVE_STDIN_IS_TERMINAL';

export const EVERY_LIVE_TEST_FILE_BUT_GEMINI = '**/!(geminiCliHarness).live.test.ts';
export const GEMINI_LIVE_TEST_FILES = '**/geminiCliHarness.live.test.ts';

const EXPLICIT_OPT_IN = '1';

/** The live files vitest must not collect: each one needs its own explicit variable, OPENFLEET_LIVE never opens the Gemini file, and CI never does either. */
export function excludedLiveTestFiles(environment: NodeJS.ProcessEnv): string[] {
  const isClaudeLiveRun = environment[CLAUDE_LIVE_VARIABLE] === EXPLICIT_OPT_IN;
  const isRunInCi = (environment['CI'] ?? '') !== '';
  const isGeminiLiveRun = environment[GEMINI_LIVE_VARIABLE] === EXPLICIT_OPT_IN && !isRunInCi;
  const claudeExclusion = isClaudeLiveRun ? [] : [EVERY_LIVE_TEST_FILE_BUT_GEMINI];
  const geminiExclusion = isGeminiLiveRun ? [] : [GEMINI_LIVE_TEST_FILES];
  return [...claudeExclusion, ...geminiExclusion];
}

/** A vitest worker reads a piped stdin, so the terminal of the launching process is recorded for it, replacing whatever value was inherited. */
export function workerEnvironmentRecordingTheTerminal({ stdinIsTerminal }: { stdinIsTerminal: boolean }): Record<string, string> {
  return { [STDIN_IS_TERMINAL_VARIABLE]: stdinIsTerminal ? '1' : '0' };
}
