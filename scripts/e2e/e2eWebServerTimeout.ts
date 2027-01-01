const E2E_WEBSERVER_TIMEOUT_ENV = 'OPENFLEET_E2E_WEBSERVER_TIMEOUT_MS';
/** The longest delay a Node timer holds. */
const MAX_TIMEOUT_MILLISECONDS = 2_147_483_647;
const DECIMAL_DIGITS_PATTERN = /^\d+$/;

/**
 * Reads the start-up timeout of the e2e web servers from OPENFLEET_E2E_WEBSERVER_TIMEOUT_MS.
 * Returns undefined when the variable is absent or empty, which leaves Playwright's default.
 */
export function resolveE2eWebServerTimeout(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const override = env[E2E_WEBSERVER_TIMEOUT_ENV];
  if (!override) return undefined;

  const digits = override.trim();
  const milliseconds = Number(digits);
  const isDecimalNumber = DECIMAL_DIGITS_PATTERN.test(digits);
  const isInRange = milliseconds >= 1 && milliseconds <= MAX_TIMEOUT_MILLISECONDS;
  if (!isDecimalNumber || !isInRange) {
    throw new Error(`${E2E_WEBSERVER_TIMEOUT_ENV} must be a number of milliseconds between 1 and ${MAX_TIMEOUT_MILLISECONDS}, got "${override}"`);
  }
  return milliseconds;
}
