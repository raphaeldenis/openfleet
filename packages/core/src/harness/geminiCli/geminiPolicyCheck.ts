import { readdirSync, readFileSync } from 'node:fs';

const RULE_SEPARATOR = '[[rule]]';
const DENIES_SHELL_RULE = [/toolName\s*=\s*"run_shell_command"/, /decision\s*=\s*"deny"/];

/**
 * Throws unless the admin policy file at `path` exists, can be read and holds a rule that denies `run_shell_command`.
 * It reads that one file only; the system policy folder is checked by `refuseASystemPolicyFolderThatOverridesTheAdminPolicy`.
 */
export function refuseAnAdminPolicyThatDoesNotDenyShell(path: string): void {
  let policyText: string;
  try {
    policyText = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`the admin policy file cannot be read, the turn is not started: "${path}" (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
  const rules = policyText.split(RULE_SEPARATOR).slice(1);
  const hasADenyShellRule = rules.some((rule) => DENIES_SHELL_RULE.every((pattern) => pattern.test(rule)));
  if (hasADenyShellRule) return;
  throw new Error(`the admin policy file does not deny run_shell_command, the turn is not started: "${path}"`);
}

/** The folder the pinned CLI 0.71.1 reads system policies from (`Storage.getSystemPoliciesDir`, chunk-4UW3VJTT.js l.263350-263368). */
export function defaultSystemPoliciesDirectory(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/GeminiCli/policies';
  if (platform === 'win32') return 'C:\\ProgramData\\gemini-cli\\policies';
  return '/etc/gemini-cli/policies';
}

/**
 * Throws when the system policy folder holds a `.toml` file: the CLI then ignores every `--admin-policy` path, so the deny rule
 * would not apply (chunk-4UW3VJTT.js l.385947-385988: `readdir`, then `endsWith(".toml")` on the entries of that folder only).
 * An absent folder is fine; a folder that cannot be listed is refused (fail closed), as the CLI would not tell us what it holds.
 */
export function refuseASystemPolicyFolderThatOverridesTheAdminPolicy(systemPoliciesDirectory: string): void {
  let entryNames: string[];
  try {
    entryNames = readdirSync(systemPoliciesDirectory);
  } catch (error) {
    const isAbsent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (isAbsent) return;
    throw new Error(`the system policy folder cannot be listed, the turn is not started: "${systemPoliciesDirectory}" (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
  const holdsAPolicyFile = entryNames.some((entryName) => entryName.endsWith('.toml'));
  if (!holdsAPolicyFile) return;
  throw new Error(`the system policy folder holds a .toml file, so --admin-policy would be ignored and the turn is not started: "${systemPoliciesDirectory}"`);
}
