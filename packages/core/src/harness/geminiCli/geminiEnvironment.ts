import { isAbsolute } from 'node:path';

const CONSTANT_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';

export interface GeminiEnvironmentInput {
  sessionHome: string;
  googleCloudProject?: string;
}

/** Builds the whole environment of a Gemini child from an allow-list: nothing of the caller's environment is copied. */
export function buildGeminiEnvironment({ sessionHome, googleCloudProject }: GeminiEnvironmentInput): Record<string, string> {
  if (!isAbsolute(sessionHome)) throw new Error(`refusing to run Gemini with a session home that is not an absolute path: "${sessionHome}"`);

  const environment: Record<string, string> = {
    PATH: CONSTANT_PATH,
    HOME: sessionHome,
    GEMINI_CLI_HOME: sessionHome,
    GEMINI_FORCE_FILE_STORAGE: 'true',
    GEMINI_CLI_TRUST_WORKSPACE: 'true',
    GEMINI_TELEMETRY_ENABLED: 'false',
  };
  if (googleCloudProject !== undefined) environment['GOOGLE_CLOUD_PROJECT'] = googleCloudProject;
  return environment;
}
