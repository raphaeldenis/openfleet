import { isatty } from 'node:tty';
import { configDefaults, defineConfig } from 'vitest/config';
import { excludedLiveTestFiles, workerEnvironmentRecordingTheTerminal } from './src/testSetup/liveTestExclusion.testkit.js';

// 20 s: the integration suites (SQLite on disk, git, spawned processes) take under 3 s alone and several times that on a loaded machine; see docs/test-load-timeouts.md.
const INTEGRATION_TIMEOUT_MILLISECONDS = 20_000;

// The live suites need a logged-in CLI: each file is not collected at all unless its own explicit variable asks for it
// (`pnpm test:live` sets OPENFLEET_LIVE=1 for the claude file; OPENFLEET_GEMINI_LIVE=1 is the only way to the gemini file, see docs/gemini-live-test.md).
const excludedFiles = [...configDefaults.exclude, ...excludedLiveTestFiles(process.env)];

// Every test file runs with a temporary HOME and CLAUDE_CONFIG_DIR: no test reads or writes the home of the machine.
const HOME_ISOLATION_SETUP = './src/testSetup/isolateHome.testkit.ts';

// Every fetch of a test opens its own connection: a socket reused after the event loop stalled on a synchronous call fails with ECONNRESET.
const CLOSE_CONNECTION_SETUP = './src/testSetup/closeConnectionAfterEachFetch.testkit.ts';

// Every temporary folder of a run lives in one folder, removed when the run ends.
const TEMP_DIRECTORY_GLOBAL_SETUP = './src/testSetup/isolateTempDirectory.testkit.ts';

export default defineConfig({ test: { globalSetup: [TEMP_DIRECTORY_GLOBAL_SETUP], include: ['src/**/*.test.ts'], exclude: excludedFiles, env: workerEnvironmentRecordingTheTerminal({ stdinIsTerminal: isatty(0) }), setupFiles: [HOME_ISOLATION_SETUP, CLOSE_CONNECTION_SETUP], passWithNoTests: true, testTimeout: INTEGRATION_TIMEOUT_MILLISECONDS, hookTimeout: INTEGRATION_TIMEOUT_MILLISECONDS } });
