import { cpSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderTemplate, TeamVariablesSchema, type TeamVariables } from '@openfleet/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { syntheticToken } from '../syntheticTokens.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { loadTeamPack, shippedTeamPackDirectory } from './loadTeamPack.js';
import { teamPackSha256 } from './teamPackSha256.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const BRIEF = 'roles/dev.md';
const PROFILE = 'profiles/dev.json';
const PERMISSIONS = 'permissions/worker.json';

const copyOfShippedPack = (): string => {
  const directory = join(tempDirs.make('of-team-pack-'), 'team');
  cpSync(shippedTeamPackDirectory(), directory, { recursive: true });
  return directory;
};

const textOf = (directory: string, file: string) => readFileSync(join(directory, file), 'utf8');
const jsonOf = (directory: string, file: string) => JSON.parse(textOf(directory, file));
const writeJson = (directory: string, file: string, value: unknown) => writeFileSync(join(directory, file), JSON.stringify(value, null, 2));

/** Records the current hash of every listed file, so that a refusal comes from the alteration and not from its hash. */
const rehash = (directory: string): void => {
  const manifest = jsonOf(directory, 'pack.json');
  for (const item of manifest.items) {
    const path = join(directory, item.file);
    if (existsSync(path)) item.sha256 = teamPackSha256(readFileSync(path, 'utf8'));
  }
  writeJson(directory, 'pack.json', manifest);
};

const alteredPack = (alter: (directory: string) => void): string => {
  const directory = copyOfShippedPack();
  alter(directory);
  rehash(directory);
  return directory;
};

const packWithJson = (file: string, change: (json: any) => void) =>
  alteredPack((directory) => {
    const json = jsonOf(directory, file);
    change(json);
    writeJson(directory, file, json);
  });

const packWithBriefLine = (line: string) => alteredPack((directory) => writeFileSync(join(directory, BRIEF), `${textOf(directory, BRIEF)}\n${line}\n`));

const load = (directory: string, daemonVersion = 'dev') => loadTeamPack({ directory, daemonVersion });

const refusalOf = (directory: string, daemonVersion = 'dev'): string => {
  try {
    load(directory, daemonVersion);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('the pack was not refused');
};

describe('the shipped team pack', () => {
  it('loads with its DEV brief, DEV profile and worker permission profile', () => {
    const pack = load(shippedTeamPackDirectory());

    expect(pack.manifest.packId).toBe('openfleet-default');
    expect(pack.briefs['role.dev']?.frontMatter.role).toBe('dev');
    expect(pack.profiles['profile.dev']).toMatchObject({ model: 'sonnet', escalationRung: 'opus', permissionMode: 'manual', permissionProfile: 'worker' });
    expect(pack.permissionProfiles['perm.worker']?.id).toBe('worker');
  });

  it.each(['pnpm zorbulax:verify', ''])('renders the DEV brief when the verify command is "%s"', (verify) => {
    const variables = Object.fromEntries(
      Object.entries(TeamVariablesSchema.shape).map(([namespace, schema]) => [namespace, Object.fromEntries(Object.keys(schema.shape).map((key) => [key, '']))]),
    ) as TeamVariables;

    const rendered = renderTemplate(load(shippedTeamPackDirectory()).briefs['role.dev']!.body, { ...variables, commands: { ...variables.commands, verify } });

    expect(rendered).toContain(`Verify command of this project: ${verify}`);
    expect(rendered).toContain('data-testid');
  });
});

describe('a pack file that differs from its manifest', () => {
  it('is refused when one character changes', () => {
    const directory = copyOfShippedPack();
    writeFileSync(join(directory, BRIEF), textOf(directory, BRIEF).replace('# DEV', '# DEW'));

    expect(refusalOf(directory)).toBe(`team pack: sha256 mismatch: ${BRIEF}`);
  });

  it.each([PROFILE, PERMISSIONS])('is refused when %s no longer matches its hash', (file) => {
    const directory = copyOfShippedPack();
    writeFileSync(join(directory, file), `${textOf(directory, file)}\n`);

    expect(refusalOf(directory)).toBe(`team pack: sha256 mismatch: ${file}`);
  });

  it('is refused on the hash of an item the daemon does not read further', () => {
    const directory = copyOfShippedPack();
    const manifest = jsonOf(directory, 'pack.json');
    manifest.items.push({ key: 'doc.zorbulax', kind: 'document', file: 'zorbulax.md', sha256: 'a'.repeat(64) });
    writeJson(directory, 'pack.json', manifest);
    writeFileSync(join(directory, 'zorbulax.md'), 'quenthira\n');

    expect(refusalOf(directory)).toBe('team pack: sha256 mismatch: zorbulax.md');
  });

  it('loads when its lines end with CRLF', () => {
    const directory = copyOfShippedPack();
    for (const file of [BRIEF, PROFILE, PERMISSIONS]) writeFileSync(join(directory, file), textOf(directory, file).replaceAll('\n', '\r\n'));

    expect(load(directory).briefs['role.dev']?.frontMatter.role).toBe('dev');
  });
});

describe('a pack that reaches outside its folder', () => {
  const moveOutsideAndLink = (directory: string, entry: string) => {
    const outside = join(tempDirs.make('of-team-pack-outside-'), 'moved');
    renameSync(join(directory, entry), outside);
    symlinkSync(outside, join(directory, entry));
  };

  it.each([
    ['a file', BRIEF, BRIEF],
    ['a subfolder', 'roles', BRIEF],
    ['pack.json', 'pack.json', 'pack.json'],
  ])('is refused when %s is a link that leaves it', (_what, linked, reported) => {
    const directory = copyOfShippedPack();
    moveOutsideAndLink(directory, linked);

    expect(refusalOf(directory)).toBe(`team pack: file outside the pack folder: ${reported}`);
  });

  it.each(['../dev.md', '/roles/dev.md', 'roles\\dev.md'])('is refused when the manifest lists "%s"', (file) => {
    const directory = packWithJson('pack.json', (manifest) => (manifest.items[0].file = file));

    expect(refusalOf(directory)).toBe('team pack: invalid pack.json: items.0.file');
  });
});

describe('a pack that holds a secret', () => {
  it('is refused on a secret placeholder', () => {
    const directory = packWithBriefLine('{{secret:quenthira}}');

    expect(refusalOf(directory)).toBe(`team pack: secret token or token pattern: ${BRIEF}`);
  });

  it('is refused on a token pattern, without writing the value', () => {
    const value = syntheticToken({ shape: 'github', bodyLength: 36 });
    const directory = packWithBriefLine(`Use ${value} to sign in.`);

    expect(refusalOf(directory)).toBe(`team pack: secret token or token pattern: ${BRIEF}`);
  });
});

describe('a pack with a bad placeholder', () => {
  it('is refused on a variable outside the catalogue', () => {
    expect(refusalOf(packWithBriefLine('{{zorbulax.name}}'))).toBe(`team pack: unknown variable "zorbulax.name": ${BRIEF}`);
  });

  it('is refused on a malformed placeholder', () => {
    expect(refusalOf(packWithBriefLine('{{zorbulax'))).toBe(`team pack: malformed placeholder: ${BRIEF}`);
  });
});

describe('a manifest that holds what no pack file may hold', () => {
  it.each([
    ['{{secret:quenthira}}', 'secret token or token pattern: pack.json'],
    ['{{zorbulax.name}}', 'unknown variable "zorbulax.name": pack.json'],
  ])('is refused on %s', (packId, refusal) => {
    expect(refusalOf(packWithJson('pack.json', (manifest) => (manifest.packId = packId)))).toBe(`team pack: ${refusal}`);
  });
});

describe('a pack made for another daemon', () => {
  const packNeeding = (minDaemon: string) => packWithJson('pack.json', (manifest) => (manifest.minDaemon = minDaemon));

  it.each(['2.2.9', '2.3.3'])('is refused by daemon %s when it needs 2.3.4', (daemonVersion) => {
    expect(refusalOf(packNeeding('2.3.4'), daemonVersion)).toBe('team pack: needs daemon 2.3.4 or newer');
  });

  it.each(['2.3.4', '2.4.0'])('loads on daemon %s when it needs 2.3.4', (daemonVersion) => {
    expect(load(packNeeding('2.3.4'), daemonVersion).manifest.minDaemon).toBe('2.3.4');
  });

  it('is refused on an unsupported schema', () => {
    expect(refusalOf(packWithJson('pack.json', (manifest) => (manifest.schema = 2)))).toBe('team pack: schema 2 is not supported');
  });

  it.each(['1.9.9', '0.10.0'])('is refused by daemon %s when it needs 2.0.0', (daemonVersion) => {
    const directory = packWithJson('pack.json', (manifest) => (manifest.minDaemon = '2.0.0'));

    expect(refusalOf(directory, daemonVersion)).toBe('team pack: needs daemon 2.0.0 or newer');
  });

  it.each(['2.0.0', '2.0.1', '10.0.0', 'dev'])('loads on daemon %s when it needs 2.0.0', (daemonVersion) => {
    const directory = packWithJson('pack.json', (manifest) => (manifest.minDaemon = '2.0.0'));

    expect(load(directory, daemonVersion).manifest.minDaemon).toBe('2.0.0');
  });
});

describe('a pack with a missing reference', () => {
  it.each([
    ['a role brief', (profile: any) => (profile.briefKey = 'role.zorbulax'), 'missing role brief "role.zorbulax"'],
    ['a required item', (profile: any) => (profile.requires = ['doc.zorbulax']), 'missing required item "doc.zorbulax"'],
    ['a permission profile', (profile: any) => (profile.permissionProfile = 'zorbulax'), 'missing permission profile "zorbulax"'],
  ])('is refused when a profile names %s it does not hold', (_what, change, refusal) => {
    expect(refusalOf(packWithJson(PROFILE, change))).toBe(`team pack: ${refusal}`);
  });

  it('is refused when a brief requires an item it does not hold', () => {
    const directory = alteredPack((pack) => writeFileSync(join(pack, BRIEF), textOf(pack, BRIEF).replace('requires: []', 'requires: ["doc.zorbulax"]')));

    expect(refusalOf(directory)).toBe('team pack: missing required item "doc.zorbulax"');
  });

  it('is refused when a listed file is absent', () => {
    const directory = copyOfShippedPack();
    rmSync(join(directory, BRIEF));

    expect(refusalOf(directory)).toBe(`team pack: missing file: ${BRIEF}`);
  });

  it('is refused when pack.json is absent', () => {
    const directory = copyOfShippedPack();
    rmSync(join(directory, 'pack.json'));

    expect(refusalOf(directory)).toBe('team pack: missing file: pack.json');
  });
});

describe('the permission modes of a shipped pack', () => {
  const REFUSED_MODES = ['auto', 'dontAsk', 'bypassPermissions', 'acceptEdits'];

  it.each(REFUSED_MODES)('refuses the profile mode %s', (mode) => {
    const directory = packWithJson(PROFILE, (profile) => (profile.permissionMode = mode));

    expect(refusalOf(directory)).toBe(`team pack: permission mode ${mode} is not allowed: ${PROFILE}`);
  });

  it.each(REFUSED_MODES)('refuses the permission profile mode %s', (mode) => {
    const directory = packWithJson(PERMISSIONS, (permissions) => (permissions.mode = mode));

    expect(refusalOf(directory)).toBe(`team pack: permission mode ${mode} is not allowed: ${PERMISSIONS}`);
  });

  it('accepts plan', () => {
    const directory = packWithJson(PROFILE, (profile) => (profile.permissionMode = 'plan'));

    expect(load(directory).profiles['profile.dev']?.permissionMode).toBe('plan');
  });
});

describe('the permission rules of a shipped pack', () => {
  const packWithRule = (rule: object) => packWithJson(PERMISSIONS, (permissions) => (permissions.rules = [rule]));

  it.each(['Bash', 'Bash()', 'Bash(*)', 'Bash(**)', 'Bash(:*)', 'Bash( * )', 'Bash(?*)', 'PowerShell(*)', 'run_shell_command', '*', 'B*'])(
    'refuses the allow rule "%s"',
    (match) => {
      expect(refusalOf(packWithRule({ match, decision: 'allow' }))).toBe(`team pack: rule allows every shell command: ${PERMISSIONS}`);
    },
  );

  const harmlessRule = { match: 'Edit', decision: 'allow' };

  it('refuses a faulty rule that follows a sound one', () => {
    const directory = packWithJson(PERMISSIONS, (permissions) => (permissions.rules = [harmlessRule, { match: 'Bash(*)', decision: 'allow' }]));

    expect(refusalOf(directory)).toBe(`team pack: rule allows every shell command: ${PERMISSIONS}`);
  });

  it('refuses a path that follows a root in what an edit stays within', () => {
    const directory = packWithRule({ match: 'Edit', decision: 'allow', paths: { within: [{ root: 'worktree' }, 'zorbulax'] } });

    expect(refusalOf(directory)).toBe(`team pack: invalid ${PERMISSIONS}: rules.0.paths.within.1`);
  });

  it('refuses a variable in a deny rule', () => {
    const directory = packWithRule({ match: 'Bash({{commands.test}}*)', decision: 'deny', why: 'No tests.' });

    expect(refusalOf(directory)).toBe(`team pack: variable in a permission rule: ${PERMISSIONS}`);
  });

  it('refuses a profile that allows by default', () => {
    const directory = packWithJson(PERMISSIONS, (permissions) => (permissions.default = 'allow'));

    expect(refusalOf(directory)).toBe(`team pack: default decision allow is not allowed: ${PERMISSIONS}`);
  });

  it.each(['gate', 'deny'])('accepts a profile that answers %s by default', (decision) => {
    const directory = packWithJson(PERMISSIONS, (permissions) => (permissions.default = decision));

    expect(load(directory).permissionProfiles['perm.worker']?.default).toBe(decision);
  });

  it('accepts a deny rule that covers every shell command', () => {
    const directory = packWithRule({ match: 'Bash(*)', decision: 'deny', why: 'No shell.' });

    expect(load(directory).permissionProfiles['perm.worker']?.rules).toHaveLength(1);
  });

  it.each([
    ['match', { match: 'Bash({{commands.test}}*)', decision: 'allow' }],
    ['a denied path', { match: 'Edit', decision: 'allow', paths: { deny: ['{{project.docsFolder}}/*'] } }],
  ])('refuses a variable in %s', (_where, rule) => {
    expect(refusalOf(packWithRule(rule))).toBe(`team pack: variable in a permission rule: ${PERMISSIONS}`);
  });

  it.each(['{{project.repoPath}}', 'zorbulax', '<worktree>', { root: 'zorbulax' }])('refuses %j as what an edit stays within', (within) => {
    const directory = packWithRule({ match: 'Edit', decision: 'allow', paths: { within: [within] } });

    expect(refusalOf(directory)).toBe(`team pack: invalid ${PERMISSIONS}: rules.0.paths.within.0`);
  });
});

describe('a pack file that does not read', () => {
  it.each([PERMISSIONS, PROFILE])('refuses broken JSON in %s', (file) => {
    const directory = alteredPack((pack) => writeFileSync(join(pack, file), '{ "zorbulax": '));

    expect(refusalOf(directory)).toBe(`team pack: invalid ${file}: not valid JSON`);
  });

  it('refuses broken JSON in pack.json', () => {
    const directory = copyOfShippedPack();
    writeFileSync(join(directory, 'pack.json'), '{ "zorbulax": ');

    expect(refusalOf(directory)).toBe('team pack: invalid pack.json: not valid JSON');
  });

  it('names an unknown field', () => {
    expect(refusalOf(packWithJson(PROFILE, (profile) => (profile.zorbulax = true)))).toBe(`team pack: invalid ${PROFILE}: zorbulax`);
  });

  it('refuses a brief without its front matter', () => {
    const directory = alteredPack((pack) => writeFileSync(join(pack, BRIEF), '# DEV\n'));

    expect(refusalOf(directory)).toBe(`team pack: invalid ${BRIEF}: front matter`);
  });
});
