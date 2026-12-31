import { userInfo } from 'node:os';
import { beforeAll, describe, expect, it } from 'vitest';
import { GEMINI_LIVE_VARIABLE, STDIN_IS_TERMINAL_VARIABLE } from '../../testSetup/liveTestExclusion.testkit.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { refuseUnlessItIsASafeInteractiveRun } from './geminiLiveHome.testkit.js';
import { defaultSystemPoliciesDirectory } from './geminiPolicyCheck.js';
import {
  LIVE_BINARY_VARIABLE, LIVE_LOGIN_ROOT_VARIABLE, LIVE_REPOSITORY_VARIABLE, formatLiveReport, refuseAnUnsafeLiveSetup, runTheLiveTurn,
} from './geminiLiveTurn.testkit.js';

const isGeminiLive = process.env[GEMINI_LIVE_VARIABLE] === '1';
const TURN_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 180_000;

interface LiveSetup {
  binaryPath: string;
  loginRoot: string;
  repositoryName: string;
  userHome: string;
}

function readTheLiveSetup(environment: NodeJS.ProcessEnv): LiveSetup {
  const missingVariables = [LIVE_BINARY_VARIABLE, LIVE_LOGIN_ROOT_VARIABLE, LIVE_REPOSITORY_VARIABLE].filter((name) => !environment[name]);
  if (missingVariables.length > 0) throw new Error(`refused: ${missingVariables.join(', ')} must be set, see docs/gemini-live-test.md`);
  // `userInfo().homedir` comes from the account database: the test setup replaces HOME by a temporary folder.
  const setup = { binaryPath: environment[LIVE_BINARY_VARIABLE]!, loginRoot: environment[LIVE_LOGIN_ROOT_VARIABLE]!, repositoryName: environment[LIVE_REPOSITORY_VARIABLE]!, userHome: userInfo().homedir };
  refuseAnUnsafeLiveSetup(setup);
  return setup;
}

// Needs a Gemini login made by hand under the login root, and the decision of the maintainer to spend one real turn: see docs/gemini-live-test.md.
// Collected only with OPENFLEET_GEMINI_LIVE=1 (never by CI, the pre-push or OPENFLEET_LIVE=1). The guard runs before anything is started.
describe.skipIf(!isGeminiLive)('GeminiCliHarness (live, needs a Gemini login made by hand, run by a person from a terminal)', () => {
  let setup: LiveSetup;

  beforeAll(() => {
    const stdinIsTerminal = process.env[STDIN_IS_TERMINAL_VARIABLE] === '1';
    refuseUnlessItIsASafeInteractiveRun({ environment: process.env, stdinIsTerminal });
    setup = readTheLiveSetup(process.env);
  });

  it('links the login into the session home, starts the session and leaves the Gemini folder of the user as it was', async () => {
    const report = await runTheLiveTurn({
      buildHarness: ({ sessionsRoot }) => new GeminiCliHarness({
        binaryPath: setup.binaryPath, sessionsRoot, loginRoot: setup.loginRoot, userHome: setup.userHome, systemPoliciesDirectory: defaultSystemPoliciesDirectory(),
      }),
      loginRoot: setup.loginRoot,
      repositoryName: setup.repositoryName,
      userHome: setup.userHome,
      turnTimeoutMs: TURN_TIMEOUT_MS,
    });

    const reportText = formatLiveReport(report);
    console.info(`\n${reportText}\n`);
    expect(report.outcome, reportText).toBe('tour réussi');
    expect(report.userGeminiFolderChange, reportText).toBe('inchangé');
    expect(report.sessionHomeFailures, reportText).toEqual([]);
  }, TEST_TIMEOUT_MS);
});
