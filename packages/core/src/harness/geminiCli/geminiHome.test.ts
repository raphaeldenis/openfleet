import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildGeminiEnvironment } from './geminiEnvironment.js';
import { buildGeminiLaunchConfig } from './geminiLaunchConfig.js';
import {
  assertGeminiDirHoldsOnlyAllowedEntries,
  prepareGeminiHome,
  refuseASessionsRootThatOverlapsTheLoginRoot,
  removeSettingsAfterTurn,
  repositoryHomeFor,
  sessionHomeFor,
  type GeminiHomeInput,
} from './geminiHome.js';

const MCP_URL = 'http://127.0.0.1:7331/mcp';
const MCP_TOKEN = 'tok-mcp-very-secret';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_NAME = 'c4-links-collab-catman-app';
const LOGIN_FILES = ['gemini-credentials.json', 'google_accounts.json', 'installation_id', 'projects.json', 'state.json', 'trustedFolders.json'];

let sandbox: string;
let userHome: string;
let repositoryDirectory: string;
let sessionsRoot: string;
let loginRoot: string;

const permissionBitsOf = (path: string) => statSync(path).mode & 0o777;

function inputFor(overrides: Partial<GeminiHomeInput> = {}): GeminiHomeInput {
  return {
    sessionHome: sessionHomeFor({ sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId: SESSION_ID }),
    repositoryHome: repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }),
    sessionsRoot,
    loginRoot,
    userHome,
    repositoryDirectory,
    mcpUrl: MCP_URL,
    mcpToken: MCP_TOKEN,
    ...overrides,
  };
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'gemini-home-test-'));
  userHome = join(sandbox, 'user-home');
  repositoryDirectory = join(sandbox, 'repo');
  sessionsRoot = join(userHome, '.openfleet', 'sessions');
  loginRoot = join(userHome, '.openfleet', 'gemini-login');
  mkdirSync(join(userHome, '.gemini'), { recursive: true });
  mkdirSync(repositoryDirectory, { recursive: true });
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('sessionHomeFor and repositoryHomeFor', () => {
  it('puts the session home under the sessions root, in a folder of its own per repository and session', () => {
    expect(sessionHomeFor({ sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId: SESSION_ID })).toBe(join(sessionsRoot, 'gemini', REPOSITORY_NAME, 'sessions', SESSION_ID));
  });

  it('puts the repository home under the login root, outside the sessions root', () => {
    expect(repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME })).toBe(join(loginRoot, REPOSITORY_NAME));
  });

  it.each(['../escape', 'a/b', '..', '.', '', 'x\u0000y'])('refuses the repository name %j, which is not a single folder name', (repositoryName) => {
    expect(() => repositoryHomeFor({ loginRoot, repositoryName })).toThrow(/repository name/);
  });

  it.each(['../escape', 'a/b', '..', ''])('refuses the session id %j, which is not a single folder name', (sessionId) => {
    expect(() => sessionHomeFor({ sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId })).toThrow(/session id/);
  });
});

describe('prepareGeminiHome — the hard guard on where the home may live', () => {
  it('refuses the real Gemini folder of the user and writes nothing in it', () => {
    const userGeminiDir = join(userHome, '.gemini');

    expect(() => prepareGeminiHome(inputFor({ sessionHome: userGeminiDir }))).toThrow(/user gemini folder/i);
    expect(existsSync(join(userGeminiDir, '.gemini'))).toBe(false);
  });

  it('refuses the parent of the Gemini folder of the user, the home of the user', () => {
    expect(() => prepareGeminiHome(inputFor({ sessionHome: userHome }))).toThrow(/user gemini folder/i);
    expect(existsSync(join(userHome, '.gemini', 'settings.json'))).toBe(false);
  });

  it('refuses any ancestor of the Gemini folder of the user', () => {
    expect(() => prepareGeminiHome(inputFor({ sessionHome: sandbox }))).toThrow(/user gemini folder/i);
  });

  it('refuses a folder inside the Gemini folder of the user', () => {
    expect(() => prepareGeminiHome(inputFor({ sessionHome: join(userHome, '.gemini', 'sessions', 's1') }))).toThrow(/user gemini folder/i);
  });

  it('refuses a folder that is a symlink to the Gemini folder of the user', () => {
    const linkToUserGeminiDir = join(sandbox, 'innocent-looking-home');
    symlinkSync(join(userHome, '.gemini'), linkToUserGeminiDir);

    expect(() => prepareGeminiHome(inputFor({ sessionHome: linkToUserGeminiDir }))).toThrow(/user gemini folder/i);
    expect(existsSync(join(userHome, '.gemini', '.gemini'))).toBe(false);
  });

  it('refuses a folder under a symlink that leads to the Gemini folder of the user', () => {
    const linkToUserGeminiDir = join(sandbox, 'innocent-looking-home');
    symlinkSync(join(userHome, '.gemini'), linkToUserGeminiDir);

    expect(() => prepareGeminiHome(inputFor({ sessionHome: join(linkToUserGeminiDir, 'deeper', 'home') }))).toThrow(/user gemini folder/i);
  });

  it('refuses the repository directory itself and writes nothing in it', () => {
    expect(() => prepareGeminiHome(inputFor({ sessionHome: repositoryDirectory }))).toThrow(/repository/i);
    expect(existsSync(join(repositoryDirectory, '.gemini'))).toBe(false);
  });

  it('refuses a folder under the repository directory and creates nothing there', () => {
    const insideRepository = join(repositoryDirectory, 'tmp', 'gemini-home');

    expect(() => prepareGeminiHome(inputFor({ sessionHome: insideRepository }))).toThrow(/repository/i);
    expect(existsSync(join(repositoryDirectory, 'tmp'))).toBe(false);
  });

  it('refuses a folder that is a symlink into the repository directory', () => {
    const linkIntoRepository = join(sandbox, 'link-into-repo');
    symlinkSync(repositoryDirectory, linkIntoRepository);

    expect(() => prepareGeminiHome(inputFor({ sessionHome: linkIntoRepository }))).toThrow(/repository/i);
  });

  it('refuses a relative session home', () => {
    expect(() => prepareGeminiHome(inputFor({ sessionHome: 'relative/home' }))).toThrow(/absolute/);
  });

  it('accepts the usual session home under the sessions root', () => {
    expect(() => prepareGeminiHome(inputFor())).not.toThrow();
  });
});

describe('prepareGeminiHome — settings.json', () => {
  const settingsOf = (input: GeminiHomeInput) => JSON.parse(readFileSync(prepareGeminiHome(input).settingsPath, 'utf8')) as Record<string, any>;

  it('writes settings.json in 0600 inside a 0700 folder', () => {
    const { settingsPath, geminiDir } = prepareGeminiHome(inputFor());

    expect(permissionBitsOf(settingsPath)).toBe(0o600);
    expect(permissionBitsOf(geminiDir)).toBe(0o700);
  });

  it('keeps the tool away from the environment file of the repository and from telemetry', () => {
    const settings = settingsOf(inputFor());

    expect(settings['advanced']['ignoreLocalEnv']).toBe(true);
    expect(settings['privacy']['usageStatisticsEnabled']).toBe(false);
    expect(settings['telemetry']['enabled']).toBe(false);
  });

  it('excludes exactly the tools that write, run commands or reach the web', () => {
    const settings = settingsOf(inputFor());

    expect(settings['tools']['exclude']).toEqual(['write_file', 'replace', 'run_shell_command', 'web_fetch', 'google_web_search']);
  });

  it('declares the openfleet MCP server over http with the bearer header', () => {
    const settings = settingsOf(inputFor());

    expect(settings['mcpServers']['openfleet']).toEqual({ type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${MCP_TOKEN}` } });
  });

  it('regenerates the file at each spawn, so a rotated token replaces the old one', () => {
    prepareGeminiHome(inputFor({ mcpToken: 'first-token' }));

    const { settingsPath } = prepareGeminiHome(inputFor({ mcpToken: 'second-token' }));

    const text = readFileSync(settingsPath, 'utf8');
    expect(text).toContain('second-token');
    expect(text).not.toContain('first-token');
    expect(permissionBitsOf(settingsPath)).toBe(0o600);
  });

  it('tightens the permission of a settings.json that an earlier run left wide open', () => {
    const first = prepareGeminiHome(inputFor());
    chmodSync(first.settingsPath, 0o644);

    const { settingsPath } = prepareGeminiHome(inputFor());

    expect(permissionBitsOf(settingsPath)).toBe(0o600);
  });
});

describe('prepareGeminiHome — the deny policy', () => {
  it('writes a TOML policy that denies run_shell_command', () => {
    const { adminPolicyPath } = prepareGeminiHome(inputFor());

    const policy = readFileSync(adminPolicyPath, 'utf8');
    expect(policy).toContain('toolName = "run_shell_command"');
    expect(policy).toContain('decision = "deny"');
    expect(policy).not.toContain(MCP_TOKEN);
  });
});

describe('prepareGeminiHome — the token never leaves the settings file', () => {
  it('keeps the token out of the argv and the environment built for the turn', () => {
    const { adminPolicyPath } = prepareGeminiHome(inputFor());
    const sessionHome = inputFor().sessionHome;

    const { args } = buildGeminiLaunchConfig({ conversationId: SESSION_ID, isFirstTurn: true, model: 'pro', adminPolicyPath });
    const environment = buildGeminiEnvironment({ sessionHome });

    expect([...args, ...Object.keys(environment), ...Object.values(environment)].join('\n')).not.toContain(MCP_TOKEN);
  });

  it('deletes the settings file after the turn and keeps nothing that holds the token', () => {
    const prepared = prepareGeminiHome(inputFor());

    removeSettingsAfterTurn(prepared);

    expect(existsSync(prepared.settingsPath)).toBe(false);
    expect(readFileSync(prepared.adminPolicyPath, 'utf8')).not.toContain(MCP_TOKEN);
  });

  it('deletes the settings file even when it is already gone', () => {
    const prepared = prepareGeminiHome(inputFor());
    rmSync(prepared.settingsPath);

    expect(() => removeSettingsAfterTurn(prepared)).not.toThrow();
  });
});

describe('prepareGeminiHome — login files', () => {
  const writeLoginFilesInRepositoryHome = (names: string[]) => {
    const repositoryGeminiDir = join(repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }), '.gemini');
    mkdirSync(repositoryGeminiDir, { recursive: true });
    names.forEach((name) => writeFileSync(join(repositoryGeminiDir, name), `content of ${name}`));
    return repositoryGeminiDir;
  };

  it.each(LOGIN_FILES)('links %s to the repository home instead of copying it', (name) => {
    const repositoryGeminiDir = writeLoginFilesInRepositoryHome(LOGIN_FILES);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(lstatSync(join(geminiDir, name)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(geminiDir, name))).toBe(join(repositoryGeminiDir, name));
  });

  it.each(LOGIN_FILES)('lets the session read the own content of %s through its link', (name) => {
    writeLoginFilesInRepositoryHome(LOGIN_FILES);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(readFileSync(join(geminiDir, name), 'utf8')).toBe(`content of ${name}`);
  });

  it('does not link a login file the repository home does not have', () => {
    writeLoginFilesInRepositoryHome(['gemini-credentials.json']);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(existsSync(join(geminiDir, 'google_accounts.json'))).toBe(false);
  });

  it('links gemini-credentials.json, the login file of the file storage of gemini-cli', () => {
    const repositoryGeminiDir = writeLoginFilesInRepositoryHome(['gemini-credentials.json']);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(readlinkSync(join(geminiDir, 'gemini-credentials.json'))).toBe(join(repositoryGeminiDir, 'gemini-credentials.json'));
  });

  it('never links oauth_creds.json, the former login file that gemini-cli migrates and removes', () => {
    writeLoginFilesInRepositoryHome(['oauth_creds.json', 'gemini-credentials.json']);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(existsSync(join(geminiDir, 'oauth_creds.json'))).toBe(false);
  });

  it('links nothing, creates no gemini-credentials.json and leaves the file alone when the repository home holds only the former oauth_creds.json', () => {
    const repositoryGeminiDir = writeLoginFilesInRepositoryHome(['oauth_creds.json']);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(existsSync(join(geminiDir, 'oauth_creds.json'))).toBe(false);
    expect(existsSync(join(geminiDir, 'gemini-credentials.json'))).toBe(false);
    expect(existsSync(join(repositoryGeminiDir, 'gemini-credentials.json'))).toBe(false);
    expect(readFileSync(join(repositoryGeminiDir, 'oauth_creds.json'), 'utf8')).toBe('content of oauth_creds.json');
  });

  it('refuses by name a former oauth_creds.json link already present in the session home', () => {
    const repositoryGeminiDir = writeLoginFilesInRepositoryHome(['oauth_creds.json']);
    const sessionGeminiDir = join(inputFor().sessionHome, '.gemini');
    mkdirSync(sessionGeminiDir, { recursive: true });
    symlinkSync(join(repositoryGeminiDir, 'oauth_creds.json'), join(sessionGeminiDir, 'oauth_creds.json'));

    expect(() => prepareGeminiHome(inputFor())).toThrow(/not allowed.*oauth_creds\.json/);
  });

  it('keeps linking google_accounts.json next to gemini-credentials.json', () => {
    const repositoryGeminiDir = writeLoginFilesInRepositoryHome(['gemini-credentials.json', 'google_accounts.json']);

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(readlinkSync(join(geminiDir, 'google_accounts.json'))).toBe(join(repositoryGeminiDir, 'google_accounts.json'));
  });

  it('replaces a stale link left by an earlier spawn', () => {
    const repositoryGeminiDir = writeLoginFilesInRepositoryHome(['gemini-credentials.json']);
    prepareGeminiHome(inputFor());

    const { geminiDir } = prepareGeminiHome(inputFor());

    expect(readlinkSync(join(geminiDir, 'gemini-credentials.json'))).toBe(join(repositoryGeminiDir, 'gemini-credentials.json'));
  });
});

describe('the closed list of entries of the Gemini folder', () => {
  const INTRUDERS = ['extensions', 'commands', 'skills', 'policies', 'GEMINI.md', 'oauth_creds.json', 'something-else'];

  it.each(INTRUDERS)('prepareGeminiHome refuses the intruding entry %s before writing anything', (intruder) => {
    const sessionHome = inputFor().sessionHome;
    const geminiDir = join(sessionHome, '.gemini');
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(join(geminiDir, intruder), 'planted');

    expect(() => prepareGeminiHome(inputFor())).toThrow(new RegExp(`not allowed.*${intruder.replace('.', '\\.')}`));
    expect(existsSync(join(geminiDir, 'settings.json'))).toBe(false);
  });

  it.each(INTRUDERS)('assertGeminiDirHoldsOnlyAllowedEntries names the intruder %s', (intruder) => {
    const geminiDir = join(sandbox, 'dir-to-check');
    mkdirSync(geminiDir);
    mkdirSync(join(geminiDir, intruder));

    expect(() => assertGeminiDirHoldsOnlyAllowedEntries(geminiDir)).toThrow(intruder);
  });

  it('accepts the settings, the policy, the login links and the conversations folder', () => {
    const geminiDir = join(sandbox, 'dir-to-check');
    mkdirSync(join(geminiDir, 'tmp'), { recursive: true });
    ['settings.json', ...LOGIN_FILES].forEach((name) => writeFileSync(join(geminiDir, name), ''));
    const { adminPolicyPath } = prepareGeminiHome(inputFor());
    writeFileSync(join(geminiDir, adminPolicyPath.split('/').pop() as string), '');

    expect(() => assertGeminiDirHoldsOnlyAllowedEntries(geminiDir)).not.toThrow();
  });

  it('accepts gemini-credentials.json in the Gemini folder', () => {
    const geminiDir = join(sandbox, 'dir-to-check');
    mkdirSync(geminiDir);
    writeFileSync(join(geminiDir, 'gemini-credentials.json'), '');

    expect(() => assertGeminiDirHoldsOnlyAllowedEntries(geminiDir)).not.toThrow();
  });

  it('accepts a conversations folder the tool created between two turns', () => {
    const { geminiDir } = prepareGeminiHome(inputFor());
    mkdirSync(join(geminiDir, 'tmp', 'abc123', 'chats'), { recursive: true });

    expect(() => prepareGeminiHome(inputFor())).not.toThrow();
  });

  it('accepts a folder that does not exist yet', () => {
    expect(() => assertGeminiDirHoldsOnlyAllowedEntries(join(sandbox, 'missing'))).not.toThrow();
  });
});

const entryExists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

describe('prepareGeminiHome — no symbolic link on the managed paths', () => {
  const sessionHome = () => inputFor().sessionHome;
  const geminiDirOfSession = () => join(sessionHome(), '.gemini');

  it('refuses a .gemini link to the Gemini folder of the user, before any write or chmod', () => {
    const userGeminiDir = join(userHome, '.gemini');
    chmodSync(userGeminiDir, 0o755);
    mkdirSync(sessionHome(), { recursive: true });
    symlinkSync(userGeminiDir, geminiDirOfSession());

    expect(() => prepareGeminiHome(inputFor())).toThrow(/symbolic link/);
    expect(permissionBitsOf(userGeminiDir)).toBe(0o755);
    expect(entryExists(join(userGeminiDir, 'settings.json'))).toBe(false);
    expect(entryExists(join(userGeminiDir, 'openfleet-deny-shell.toml'))).toBe(false);
  });

  it('refuses a .gemini link to the repository and writes nothing there', () => {
    mkdirSync(sessionHome(), { recursive: true });
    symlinkSync(repositoryDirectory, geminiDirOfSession());

    expect(() => prepareGeminiHome(inputFor())).toThrow(/symbolic link/);
    expect(entryExists(join(repositoryDirectory, 'settings.json'))).toBe(false);
  });

  it('refuses a dangling .gemini link and does not create its target', () => {
    const missingTarget = join(sandbox, 'not-there-yet');
    mkdirSync(sessionHome(), { recursive: true });
    symlinkSync(missingTarget, geminiDirOfSession());

    expect(() => prepareGeminiHome(inputFor())).toThrow(/symbolic link/);
    expect(entryExists(missingTarget)).toBe(false);
  });

  it('refuses a tmp link to the repository', () => {
    mkdirSync(geminiDirOfSession(), { recursive: true });
    symlinkSync(repositoryDirectory, join(geminiDirOfSession(), 'tmp'));

    expect(() => prepareGeminiHome(inputFor())).toThrow(/symbolic link/);
    expect(entryExists(join(geminiDirOfSession(), 'settings.json'))).toBe(false);
  });

  it.each(['settings.json', 'openfleet-deny-shell.toml'])('refuses a link planted at %s and leaves its target untouched', (fileName) => {
    const target = join(sandbox, 'victim.txt');
    writeFileSync(target, 'precious');
    mkdirSync(geminiDirOfSession(), { recursive: true });
    symlinkSync(target, join(geminiDirOfSession(), fileName));

    expect(() => prepareGeminiHome(inputFor())).toThrow(/symbolic link/);
    expect(readFileSync(target, 'utf8')).toBe('precious');
  });

  it('refuses a session home that is itself a link to a folder', () => {
    const realFolder = join(sandbox, 'real-folder');
    mkdirSync(realFolder);
    mkdirSync(join(sessionHome(), '..'), { recursive: true });
    symlinkSync(realFolder, sessionHome());

    expect(() => prepareGeminiHome(inputFor())).toThrow(/symbolic link/);
    expect(entryExists(join(realFolder, '.gemini'))).toBe(false);
  });
});

describe('absolute paths are required everywhere', () => {
  it('refuses a relative login root when it builds the repository home', () => {
    expect(() => repositoryHomeFor({ loginRoot: 'relative/login', repositoryName: REPOSITORY_NAME })).toThrow(/absolute/);
  });

  it('refuses a relative sessions root when it builds the session home', () => {
    expect(() => sessionHomeFor({ sessionsRoot: 'relative/sessions', repositoryName: REPOSITORY_NAME, sessionId: SESSION_ID })).toThrow(/absolute/);
  });

  it.each(['repositoryHome', 'loginRoot', 'sessionsRoot', 'userHome', 'repositoryDirectory'] as const)('refuses a relative %s and writes nothing', (field) => {
    expect(() => prepareGeminiHome(inputFor({ [field]: 'relative/path' }))).toThrow(/absolute/);
    expect(entryExists(inputFor().sessionHome)).toBe(false);
  });
});

describe('prepareGeminiHome — the repository home', () => {
  const messageOfARefusalNextToTheUserOrTheRepository = (repositoryHome: string) => `refusing a repository home that is, contains or sits inside the user gemini folder or the repository: "${repositoryHome}"`;

  beforeEach(() => {
    loginRoot = join(sandbox, 'login-parent');
    userHome = join(loginRoot, 'user-home');
    repositoryDirectory = join(loginRoot, 'repo');
    sessionsRoot = join(sandbox, 'sessions-elsewhere');
    mkdirSync(join(userHome, '.gemini'), { recursive: true });
    mkdirSync(repositoryDirectory, { recursive: true });
  });

  const refusedWithNothingWritten = (repositoryHome: string, message: string) => {
    expect(() => prepareGeminiHome(inputFor({ repositoryHome }))).toThrow(new Error(message));
    expect(entryExists(inputFor().sessionHome)).toBe(false);
  };

  it('refuses the home of the user', () => {
    refusedWithNothingWritten(userHome, messageOfARefusalNextToTheUserOrTheRepository(userHome));
  });

  it('refuses an alias of the home of the user', () => {
    const aliasOfUserHome = join(loginRoot, 'alias-of-user-home');
    symlinkSync(userHome, aliasOfUserHome);

    refusedWithNothingWritten(aliasOfUserHome, messageOfARefusalNextToTheUserOrTheRepository(aliasOfUserHome));
  });

  it('refuses a folder that contains the Gemini folder of the user', () => {
    refusedWithNothingWritten(loginRoot, messageOfARefusalNextToTheUserOrTheRepository(loginRoot));
  });

  it('refuses a folder inside the Gemini folder of the user', () => {
    const folderInsideUserGeminiDir = join(userHome, '.gemini', 'reserved');

    refusedWithNothingWritten(folderInsideUserGeminiDir, messageOfARefusalNextToTheUserOrTheRepository(folderInsideUserGeminiDir));
  });

  it('refuses the repository directory', () => {
    refusedWithNothingWritten(repositoryDirectory, messageOfARefusalNextToTheUserOrTheRepository(repositoryDirectory));
  });

  it('refuses a folder inside the repository directory', () => {
    const folderInsideRepository = join(repositoryDirectory, 'reserved');

    refusedWithNothingWritten(folderInsideRepository, messageOfARefusalNextToTheUserOrTheRepository(folderInsideRepository));
  });

  it('refuses a folder outside the login root', () => {
    const folderOutsideLoginRoot = join(sandbox, 'outside-the-login-root');

    refusedWithNothingWritten(folderOutsideLoginRoot, `refusing a repository home that resolves outside the login root: "${folderOutsideLoginRoot}"`);
  });

  it('refuses a repository home whose .gemini is a link', () => {
    const repositoryHome = repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME });
    mkdirSync(repositoryHome, { recursive: true });
    symlinkSync(join(userHome, '.gemini'), join(repositoryHome, '.gemini'));

    refusedWithNothingWritten(repositoryHome, `refusing a symbolic link at a path the Gemini home manages: "${join(repositoryHome, '.gemini')}"`);
  });
});

describe('prepareGeminiHome — the homes reached through links', () => {
  const settingsFilesUnder = (folder: string) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => basename(path) === 'settings.json');

  it('refuses a session home that a link in its parents moves under the login root, and writes no settings file anywhere', () => {
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(loginRoot, { recursive: true });
    symlinkSync(loginRoot, join(sessionsRoot, 'gemini'));

    expect(() => prepareGeminiHome(inputFor())).toThrow(/session home.*sessions root/);

    expect(settingsFilesUnder(sandbox)).toEqual([]);
    expect(entryExists(join(loginRoot, REPOSITORY_NAME))).toBe(false);
  });

  it('refuses a repository home that is a link to a folder under the sessions root', () => {
    const legacyFolder = join(sessionsRoot, 'legacy');
    mkdirSync(legacyFolder, { recursive: true });
    mkdirSync(loginRoot, { recursive: true });
    symlinkSync(legacyFolder, repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }));

    expect(() => prepareGeminiHome(inputFor())).toThrow(/repository home.*login root/);

    expect(entryExists(inputFor().sessionHome)).toBe(false);
  });

  it('refuses a repository home that is a link to a folder outside the login root, and creates no session home', () => {
    const elsewhereFolder = join(sandbox, 'elsewhere-folder');
    const repositoryHome = repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME });
    mkdirSync(elsewhereFolder, { recursive: true });
    mkdirSync(loginRoot, { recursive: true });
    symlinkSync(elsewhereFolder, repositoryHome);

    expect(() => prepareGeminiHome(inputFor())).toThrow(new Error(`refusing a repository home that resolves outside the login root: "${repositoryHome}"`));

    expect(entryExists(inputFor().sessionHome)).toBe(false);
  });
});

describe('refuseASessionsRootThatOverlapsTheLoginRoot', () => {
  const refusal = (loginRootOfTheCase: string) => new Error(`refusing a login root that is, contains or sits inside the sessions root: "${loginRootOfTheCase}"`);

  it('refuses a login root equal to the sessions root', () => {
    expect(() => refuseASessionsRootThatOverlapsTheLoginRoot({ sessionsRoot, loginRoot: sessionsRoot })).toThrow(refusal(sessionsRoot));
  });

  it('refuses a login root nested in the sessions root', () => {
    const nestedLoginRoot = join(sessionsRoot, 'gemini-login');

    expect(() => refuseASessionsRootThatOverlapsTheLoginRoot({ sessionsRoot, loginRoot: nestedLoginRoot })).toThrow(refusal(nestedLoginRoot));
  });

  it('refuses a login root that encloses the sessions root', () => {
    const enclosingLoginRoot = dirname(sessionsRoot);

    expect(() => refuseASessionsRootThatOverlapsTheLoginRoot({ sessionsRoot, loginRoot: enclosingLoginRoot })).toThrow(refusal(enclosingLoginRoot));
  });

  it('refuses a login root that is a link to the inside of the sessions root', () => {
    mkdirSync(join(sessionsRoot, 'inside'), { recursive: true });
    symlinkSync(join(sessionsRoot, 'inside'), loginRoot);

    expect(() => refuseASessionsRootThatOverlapsTheLoginRoot({ sessionsRoot, loginRoot })).toThrow(refusal(loginRoot));
  });

  it('accepts a login root next to the sessions root', () => {
    expect(() => refuseASessionsRootThatOverlapsTheLoginRoot({ sessionsRoot, loginRoot })).not.toThrow();
  });
});

describe('prepareGeminiHome — the login root', () => {
  const refusedWithNothingWritten = (overrides: Partial<GeminiHomeInput>) => {
    const loginRootOfTheCase = overrides.loginRoot ?? loginRoot;
    const repositoryHome = repositoryHomeFor({ loginRoot: loginRootOfTheCase, repositoryName: REPOSITORY_NAME });
    expect(() => prepareGeminiHome(inputFor({ repositoryHome, ...overrides }))).toThrow(/login root/);
    expect(entryExists(inputFor().sessionHome)).toBe(false);
  };

  it('refuses the sessions root, which the boot sweep empties', () => {
    refusedWithNothingWritten({ loginRoot: sessionsRoot });
  });

  it('refuses a folder inside the sessions root', () => {
    refusedWithNothingWritten({ loginRoot: join(sessionsRoot, 'gemini-login') });
  });

  it('refuses a folder that contains the sessions root', () => {
    refusedWithNothingWritten({ loginRoot: dirname(sessionsRoot) });
  });

  it('refuses an alias of the sessions root', () => {
    const aliasOfSessionsRoot = join(sandbox, 'alias-of-sessions-root');
    mkdirSync(sessionsRoot, { recursive: true });
    symlinkSync(sessionsRoot, aliasOfSessionsRoot);

    refusedWithNothingWritten({ loginRoot: aliasOfSessionsRoot });
  });

  it('accepts a folder next to the sessions root', () => {
    const loginRootNextToSessionsRoot = join(sandbox, 'elsewhere');
    const repositoryHome = repositoryHomeFor({ loginRoot: loginRootNextToSessionsRoot, repositoryName: REPOSITORY_NAME });

    expect(() => prepareGeminiHome(inputFor({ loginRoot: loginRootNextToSessionsRoot, repositoryHome }))).not.toThrow();
  });
});

describe('prepareGeminiHome — a login file with another name or a folder is never linked', () => {
  const linkOfSession = (name: string) => join(inputFor().sessionHome, '.gemini', name);
  const loginFolder = () => join(repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }), '.gemini');

  beforeEach(() => {
    mkdirSync(loginFolder(), { recursive: true });
  });

  it.each(LOGIN_FILES)('does not link %s when it has two hard links', (name) => {
    writeFileSync(join(loginFolder(), name), 'creds');
    linkSync(join(loginFolder(), name), join(sandbox, `second-name-of-${name}`));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession(name))).toBe(false);
  });

  it.each(LOGIN_FILES)('does not link %s when it is a folder', (name) => {
    mkdirSync(join(loginFolder(), name));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession(name))).toBe(false);
  });
});

describe('prepareGeminiHome — only a regular login file inside the repository home is linked', () => {
  const repositoryGeminiDir = () => join(repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }), '.gemini');
  const linkOfSession = () => join(inputFor().sessionHome, '.gemini', 'gemini-credentials.json');

  beforeEach(() => {
    mkdirSync(repositoryGeminiDir(), { recursive: true });
  });

  it('does not link a source that is a link to the personal credentials of the user', () => {
    writeFileSync(join(userHome, '.gemini', 'gemini-credentials.json'), 'personal');
    symlinkSync(join(userHome, '.gemini', 'gemini-credentials.json'), join(repositoryGeminiDir(), 'gemini-credentials.json'));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
  });

  it('does not link a source that is a hard link to the personal credentials of the user', () => {
    const personalCreds = join(userHome, '.gemini', 'gemini-credentials.json');
    writeFileSync(personalCreds, 'personal');
    linkSync(personalCreds, join(repositoryGeminiDir(), 'gemini-credentials.json'));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
  });

  it('removes a link of an earlier spawn when its source became a hard link', () => {
    const source = join(repositoryGeminiDir(), 'gemini-credentials.json');
    writeFileSync(source, 'creds');
    prepareGeminiHome(inputFor());
    linkSync(source, join(sandbox, 'second-name-of-the-creds'));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
  });

  it('does not link a dangling source', () => {
    symlinkSync(join(sandbox, 'nowhere.json'), join(repositoryGeminiDir(), 'gemini-credentials.json'));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
  });

  it('does not link a source that is a folder', () => {
    mkdirSync(join(repositoryGeminiDir(), 'gemini-credentials.json'));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
  });

  it('removes a link left by an earlier spawn when its source is gone', () => {
    writeFileSync(join(repositoryGeminiDir(), 'gemini-credentials.json'), 'creds');
    prepareGeminiHome(inputFor());
    rmSync(join(repositoryGeminiDir(), 'gemini-credentials.json'));

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
  });

  it('removes a pre-existing link that points anywhere else when the source is absent', () => {
    const personalCreds = join(userHome, '.gemini', 'gemini-credentials.json');
    writeFileSync(personalCreds, 'personal');
    mkdirSync(join(inputFor().sessionHome, '.gemini'), { recursive: true });
    symlinkSync(personalCreds, linkOfSession());

    prepareGeminiHome(inputFor());

    expect(entryExists(linkOfSession())).toBe(false);
    expect(readFileSync(personalCreds, 'utf8')).toBe('personal');
  });
});

describe('prepareGeminiHome — the token is written last and only the turn that wrote it deletes it', () => {
  const sessionHome = () => inputFor().sessionHome;
  const settingsPathOfSession = () => join(sessionHome(), '.gemini', 'settings.json');

  it('writes no settings file when the policy cannot be written', () => {
    mkdirSync(join(sessionHome(), '.gemini', 'openfleet-deny-shell.toml'), { recursive: true });

    expect(() => prepareGeminiHome(inputFor())).toThrow();
    expect(entryExists(settingsPathOfSession())).toBe(false);
  });

  it('writes no settings file when a login link cannot be replaced', () => {
    const blockingFolder = join(sessionHome(), '.gemini', 'gemini-credentials.json');
    mkdirSync(join(blockingFolder, 'not-empty'), { recursive: true });

    expect(() => prepareGeminiHome(inputFor())).toThrow();
    expect(entryExists(settingsPathOfSession())).toBe(false);
  });

  it('keeps the settings of turn B when the delayed cleanup of turn A runs during turn B', () => {
    const turnA = prepareGeminiHome(inputFor({ mcpToken: 'token-of-turn-a' }));
    const turnB = prepareGeminiHome(inputFor({ mcpToken: 'token-of-turn-b' }));

    removeSettingsAfterTurn(turnA);

    expect(readFileSync(turnB.settingsPath, 'utf8')).toContain('token-of-turn-b');
    removeSettingsAfterTurn(turnB);
    expect(entryExists(turnB.settingsPath)).toBe(false);
  });

  it('deletes nothing through a .gemini folder that was swapped for a link to the very folder that holds the file of the turn', () => {
    const turn = prepareGeminiHome(inputFor({ mcpToken: 'token-of-the-witness' }));
    const witnessFolder = join(sandbox, 'witness-folder');
    renameSync(turn.geminiDir, witnessFolder);
    symlinkSync(witnessFolder, turn.geminiDir);

    removeSettingsAfterTurn(turn);

    expect(readFileSync(join(witnessFolder, 'settings.json'), 'utf8')).toContain('token-of-the-witness');
  });

  it('deletes nothing in a .gemini folder that replaced the one of the turn, even when it holds another name of the same file', () => {
    const turn = prepareGeminiHome(inputFor());
    const movedFolder = join(sandbox, 'moved-folder');
    renameSync(turn.geminiDir, movedFolder);
    mkdirSync(turn.geminiDir);
    linkSync(join(movedFolder, 'settings.json'), join(turn.geminiDir, 'settings.json'));

    removeSettingsAfterTurn(turn);

    expect(entryExists(join(turn.geminiDir, 'settings.json'))).toBe(true);
  });

  it('deletes nothing when the settings file was swapped for a file of someone else', () => {
    const turn = prepareGeminiHome(inputFor());
    rmSync(turn.settingsPath);
    writeFileSync(turn.settingsPath, 'someone else');

    removeSettingsAfterTurn(turn);

    expect(readFileSync(turn.settingsPath, 'utf8')).toBe('someone else');
  });
});

describe('prepareGeminiHome — features outside the closed list', () => {
  it('turns the checkpointing of Gemini off, which would write a history folder', () => {
    const { settingsPath } = prepareGeminiHome(inputFor());

    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>;
    expect(settings['general']['checkpointing']['enabled']).toBe(false);
  });
});
