import { afterEach, describe, expect, it } from 'vitest';
import { buildGeminiEnvironment } from './geminiEnvironment.js';

const SESSION_HOME = '/home/of/sessions/s1/gemini-home';
const CANARY_NAME = 'OPENFLEET_CANARY_SECRET';

describe('buildGeminiEnvironment', () => {
  afterEach(() => {
    delete process.env[CANARY_NAME];
    delete process.env['GEMINI_API_KEY'];
  });

  it('holds exactly the allow-listed variables', () => {
    const environment = buildGeminiEnvironment({ sessionHome: SESSION_HOME });

    expect(environment).toEqual({
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      HOME: SESSION_HOME,
      GEMINI_CLI_HOME: SESSION_HOME,
      GEMINI_FORCE_FILE_STORAGE: 'true',
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
      GEMINI_TELEMETRY_ENABLED: 'false',
    });
  });

  it('leaves out a variable of the caller, a canary and an API key included', () => {
    process.env[CANARY_NAME] = 'leaked';
    process.env['GEMINI_API_KEY'] = 'leaked-key';

    const environment = buildGeminiEnvironment({ sessionHome: SESSION_HOME });

    expect(environment).not.toHaveProperty(CANARY_NAME);
    expect(environment).not.toHaveProperty('GEMINI_API_KEY');
    expect(Object.values(environment)).not.toContain('leaked');
  });

  it('keeps a constant PATH whatever the PATH of the caller is', () => {
    const callerPath = process.env['PATH'];
    process.env['PATH'] = '/somewhere/else';

    const environment = buildGeminiEnvironment({ sessionHome: SESSION_HOME });

    process.env['PATH'] = callerPath;
    expect(environment['PATH']).toBe('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');
  });

  it('adds the Google Cloud project when the daemon configures one', () => {
    const environment = buildGeminiEnvironment({ sessionHome: SESSION_HOME, googleCloudProject: 'my-project' });

    expect(environment['GOOGLE_CLOUD_PROJECT']).toBe('my-project');
  });

  it('refuses a session home that is not an absolute path', () => {
    expect(() => buildGeminiEnvironment({ sessionHome: 'relative/home' })).toThrow(/absolute/);
  });
});
