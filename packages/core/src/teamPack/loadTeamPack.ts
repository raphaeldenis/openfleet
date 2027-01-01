import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  referencedVariables,
  RoleBriefFrontMatterSchema,
  TeamPackManifestSchema,
  TeamPermissionProfileSchema,
  TeamProfileSchema,
  TemplateRenderError,
  type RoleBriefFrontMatter,
  type TeamPackItem,
  type TeamPackManifest,
  type TeamPermissionProfile,
  type TeamProfile,
} from '@openfleet/shared';
import type * as z from 'zod';
import { isPathWithin } from '../git/worktrees.js';
import { maskedSecrets } from '../redact.js';
import { teamPackSha256, withUnixLineEndings } from './teamPackSha256.js';

export interface TeamRoleBrief {
  frontMatter: RoleBriefFrontMatter;
  body: string;
}

/** The checked content of a pack; each record is keyed by item key. */
export interface TeamPack {
  manifest: TeamPackManifest;
  briefs: Record<string, TeamRoleBrief>;
  profiles: Record<string, TeamProfile>;
  permissionProfiles: Record<string, TeamPermissionProfile>;
}

const MANIFEST_FILE = 'pack.json';
const SUPPORTED_SCHEMA = 1;
const UNVERSIONED_DAEMON = 'dev';
const SHIPPED_PERMISSION_MODES: readonly string[] = ['manual', 'plan'];
const SECRET_PLACEHOLDER_OPENING = '{{secret:';
const PLACEHOLDER_OPENING = '{{';

// The source tree keeps the pack beside src/; the daemon bundle keeps it beside daemon.bundle.mjs.
const CANDIDATE_DIRECTORIES = [new URL('./templates/team/', import.meta.url), new URL('../../templates/team/', import.meta.url)];

const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n/;
const FRONT_MATTER_LINE = /^([A-Za-z]+): (.*)$/;

const SHELL_TOOLS = new Set(['bash', 'powershell', 'shell', 'run_shell_command']);
const RULE_MATCH = /^([^()]*)(?:\((.*)\))?$/s;
const STARTS_WITH_A_LITERAL = /^[A-Za-z0-9_./]/;

const refusal = (reason: string) => new Error(`team pack: ${reason}`);
const invalid = (file: string, detail: string) => refusal(`invalid ${file}: ${detail}`);

export function shippedTeamPackDirectory(): string {
  const found = CANDIDATE_DIRECTORIES.find((directory) => existsSync(directory));
  if (!found) throw refusal('the shipped folder templates/team is missing from this build');
  return fileURLToPath(found);
}

function assertNoSecret(file: string, text: string): void {
  const holdsSecret = text.includes(SECRET_PLACEHOLDER_OPENING) || maskedSecrets(text) !== text;
  if (holdsSecret) throw refusal(`secret token or token pattern: ${file}`);
}

function assertKnownPlaceholders(file: string, text: string): void {
  try {
    referencedVariables(text);
  } catch (error) {
    if (!(error instanceof TemplateRenderError)) throw error;
    const reason = error.code === 'unknown_variable' ? error.message : 'malformed placeholder';
    throw refusal(`${reason}: ${file}`);
  }
}

function readContainedFile(directory: string, file: string): string {
  const path = join(directory, file);
  if (!existsSync(path)) throw refusal(`missing file: ${file}`);
  if (!isPathWithin(path, directory)) throw refusal(`file outside the pack folder: ${file}`);
  return withUnixLineEndings(readFileSync(path, 'utf8'));
}

function assertCleanText(file: string, text: string): void {
  assertNoSecret(file, text);
  assertKnownPlaceholders(file, text);
}

function readItemFile(directory: string, item: TeamPackItem): string {
  const text = readContainedFile(directory, item.file);
  if (teamPackSha256(text) !== item.sha256) throw refusal(`sha256 mismatch: ${item.file}`);
  assertCleanText(item.file, text);
  return text;
}

/** The parser message is left out: it can quote the file. */
function parsedJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw invalid(file, 'not valid JSON');
  }
}

function checked<Schema extends z.ZodType>(file: string, schema: Schema, value: unknown): z.infer<Schema> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const field = issue.code === 'unrecognized_keys' ? issue.keys[0]! : issue.path.join('.');
  throw invalid(file, field);
}

const releaseNumbersOf = (version: string): number[] => version.split('-')[0]!.split('.').map(Number);

function isOlderThan(version: string, minimum: string): boolean {
  const numbers = releaseNumbersOf(version);
  const minimumNumbers = releaseNumbersOf(minimum);
  const firstDifference = minimumNumbers.findIndex((minimumNumber, index) => numbers[index] !== minimumNumber);
  return firstDifference !== -1 && numbers[firstDifference]! < minimumNumbers[firstDifference]!;
}

function readManifest(directory: string, daemonVersion: string): TeamPackManifest {
  const text = readContainedFile(directory, MANIFEST_FILE);
  assertCleanText(MANIFEST_FILE, text);
  const json = parsedJson(MANIFEST_FILE, text);
  // The schema number is read first: a later schema may hold fields this one does not know.
  const schema = (json as { schema?: unknown } | null)?.schema;
  const isUnsupportedSchema = typeof schema === 'number' && schema !== SUPPORTED_SCHEMA;
  if (isUnsupportedSchema) throw refusal(`schema ${schema} is not supported`);
  const manifest = checked(MANIFEST_FILE, TeamPackManifestSchema, json);
  const isDaemonTooOld = daemonVersion !== UNVERSIONED_DAEMON && isOlderThan(daemonVersion, manifest.minDaemon);
  if (isDaemonTooOld) throw refusal(`needs daemon ${manifest.minDaemon} or newer`);
  return manifest;
}

function frontMatterFields(file: string, block: string): Record<string, unknown> {
  const entries = block.split('\n').map((line) => {
    const [, key, value] = FRONT_MATTER_LINE.exec(line) ?? [];
    if (key === undefined || value === undefined) throw invalid(file, 'front matter');
    return [key, key === 'requires' ? parsedJson(file, value) : value] as const;
  });
  return Object.fromEntries(entries);
}

function briefOf(file: string, text: string): TeamRoleBrief {
  const match = FRONT_MATTER.exec(text);
  if (!match) throw invalid(file, 'front matter');
  const frontMatter = checked(file, RoleBriefFrontMatterSchema, frontMatterFields(file, match[1]!));
  return { frontMatter, body: text.slice(match[0].length) };
}

function assertShippedMode(file: string, mode: string): void {
  if (!SHIPPED_PERMISSION_MODES.includes(mode)) throw refusal(`permission mode ${mode} is not allowed: ${file}`);
}

/** A sanity check on how an allow rule is written, not a boundary: it does not judge what a command can do. */
function namesEveryShellCommand(match: string): boolean {
  const parts = RULE_MATCH.exec(match);
  if (!parts) return true;
  const [, tool = '', pattern = ''] = parts;
  if (tool.includes('*')) return true;
  return SHELL_TOOLS.has(tool.trim().toLowerCase()) && !STARTS_WITH_A_LITERAL.test(pattern.trim());
}

function assertShippedRule(file: string, rule: TeamPermissionProfile['rules'][number], ruleIndex: number): void {
  const within = rule.paths?.within ?? [];
  const namedPathIndex = within.findIndex((scope) => typeof scope === 'string');
  if (namedPathIndex !== -1) throw invalid(file, `rules.${ruleIndex}.paths.within.${namedPathIndex}`);
  const patterns = [rule.match, ...(rule.paths?.deny ?? [])];
  if (patterns.some((pattern) => pattern.includes(PLACEHOLDER_OPENING))) throw refusal(`variable in a permission rule: ${file}`);
  if (rule.decision === 'allow' && namesEveryShellCommand(rule.match)) throw refusal(`rule allows every shell command: ${file}`);
}

function profileOf(file: string, text: string): TeamProfile {
  const profile = checked(file, TeamProfileSchema, parsedJson(file, text));
  assertShippedMode(file, profile.permissionMode);
  return profile;
}

function permissionProfileOf(file: string, text: string): TeamPermissionProfile {
  const permissionProfile = checked(file, TeamPermissionProfileSchema, parsedJson(file, text));
  assertShippedMode(file, permissionProfile.mode);
  if (permissionProfile.default === 'allow') throw refusal(`default decision allow is not allowed: ${file}`);
  permissionProfile.rules.forEach((rule, index) => assertShippedRule(file, rule, index));
  return permissionProfile;
}

function assertReferencesResolve({ manifest, briefs, profiles, permissionProfiles }: TeamPack): void {
  const itemKeys = new Set(manifest.items.map((item) => item.key));
  const permissionProfileIds = new Set(Object.values(permissionProfiles).map((permissionProfile) => permissionProfile.id));
  const assertHeld = (requiredKeys: string[]) => {
    const missingKey = requiredKeys.find((key) => !itemKeys.has(key));
    if (missingKey !== undefined) throw refusal(`missing required item "${missingKey}"`);
  };
  Object.values(briefs).forEach((brief) => assertHeld(brief.frontMatter.requires));
  Object.values(profiles).forEach((profile) => {
    if (!briefs[profile.briefKey]) throw refusal(`missing role brief "${profile.briefKey}"`);
    assertHeld(profile.requires);
    if (!permissionProfileIds.has(profile.permissionProfile)) throw refusal(`missing permission profile "${profile.permissionProfile}"`);
  });
}

/** Reads the files the manifest of `directory` lists and checks them; throws a `team pack: …` error on the first refusal. */
export function loadTeamPack({ directory, daemonVersion }: { directory: string; daemonVersion: string }): TeamPack {
  const pack: TeamPack = { manifest: readManifest(directory, daemonVersion), briefs: {}, profiles: {}, permissionProfiles: {} };
  for (const item of pack.manifest.items) {
    const text = readItemFile(directory, item);
    if (item.kind === 'role-brief') pack.briefs[item.key] = briefOf(item.file, text);
    if (item.kind === 'profile') pack.profiles[item.key] = profileOf(item.file, text);
    if (item.kind === 'permission-profile') pack.permissionProfiles[item.key] = permissionProfileOf(item.file, text);
  }
  assertReferencesResolve(pack);
  return pack;
}
