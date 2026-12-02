import { readFileSync } from 'node:fs';

const RULE_SEPARATOR = '[[rule]]';
const DENIES_SHELL_RULE = [/toolName\s*=\s*"run_shell_command"/, /decision\s*=\s*"deny"/];

/**
 * Throws unless the admin policy file at `path` exists, can be read and holds a rule that denies `run_shell_command`.
 * It reads that one file only. NOT CHECKED: the system policy folder of the user, whose `.toml` files make the CLI ignore every
 * `--admin-policy` path (review 2026-12-02); reading it is out of this module's scope, a further check is for the manager to decide.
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
