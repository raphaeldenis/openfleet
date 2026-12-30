import { defineConfig } from '@playwright/test';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '../../packages/shared/src/e2e';
import { E2E_API_ENV, E2E_WEB_URL_ENV, resolveE2ePorts } from '../../scripts/e2e/e2ePorts';
import { ensureE2eHome } from '../../scripts/e2e/e2eHome';
import { ensureE2eSeed } from '../../scripts/e2e/e2eSeed';

const e2eHome = ensureE2eHome();
ensureE2eSeed(e2eHome);
const { webPort, daemonPort } = resolveE2ePorts();
const daemonUrl = process.env[E2E_API_ENV]!;
const webUrl = process.env[E2E_WEB_URL_ENV]!;

/** The daemon holds one command policy for all specs: the specs that write it share a single worker. */
const COMMAND_POLICY_SPECS = ['**/command-policy.spec.ts', '**/manager-children-layout.spec.ts'];

export default defineConfig({
  testDir: './e2e',
  use: { baseURL: webUrl },
  projects: [
    { name: 'command-policy-writers', testMatch: COMMAND_POLICY_SPECS, workers: 1 },
    { name: 'isolated', testIgnore: COMMAND_POLICY_SPECS },
  ],
  webServer: [
    {
      command: 'pnpm --filter @openfleet/core exec tsx src/main.ts',
      cwd: '../..',
      url: `${daemonUrl}/health`,
      reuseExistingServer: false,
      env: { OPENFLEET_HOME: e2eHome, OPENFLEET_PORT: String(daemonPort), OPENFLEET_ALLOWED_ORIGINS: webUrl, [E2E_FLAG_ENV]: E2E_FLAG_ON },
    },
    {
      command: `pnpm exec ng serve --port ${webPort}`,
      url: webUrl,
      reuseExistingServer: false,
    },
  ],
});
