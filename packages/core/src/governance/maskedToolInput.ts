import { maskedCommandSecrets } from '../policy/commandSecrets.js';
import { MASK, SECRET_KEY } from '../redact.js';

const MAX_DEPTH = 32;
const PASSWORD_ABBREVIATION_KEY = /passwd|pwd|passphrase/i;

/** A field named like a credential holds one whatever its type: a number under `password` is a PIN, not a counter. */
const holdsCredential = (key: string): boolean => SECRET_KEY.test(key) || PASSWORD_ABBREVIATION_KEY.test(key);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Shaped `user:password`, so the rules of `curl --user` see the credential they wait for. */
const CREDENTIAL_PROBE = 'user:probe';

const LETTER = /[A-Za-z]/;

/** `-pSECRET`: a dash, a letter, then anything at all (line breaks included) up to the end of the argument. */
const hasValueStuckToShortOption = (argument: string): boolean => argument.length > 2 && argument.startsWith('-') && LETTER.test(argument[1]!);

/** True when the program masks the value stuck to the short option (`mysql -pSECRET`, `redis-cli -aSECRET`, `curl -uUSER:SECRET`): the probe only decides that, the whole rest of the argument is masked. */
function holdsAttachedSecret({ program, shortOption }: { program: string; shortOption: string }): boolean {
  const probed = maskedCommandSecrets(`${program} ${shortOption}${CREDENTIAL_PROBE}`);
  return !probed.endsWith(`${shortOption}${CREDENTIAL_PROBE}`);
}

/** The command words an argument is read after: the program, which the rules of `sshpass -p`, `mysql -p…` and the like need in view. */
const programOf = (argumentList: unknown[]): string | undefined => (typeof argumentList[0] === 'string' ? argumentList[0] : undefined);

const withProgram = (program: string | undefined, argument: string): string => (program === undefined ? argument : `${program} ${argument}`);

/** True when the argument before takes a secret as its next argument: a probe placed after it comes back masked. */
function takesSecretNext({ program, previousArgument }: { program: string | undefined; previousArgument: unknown }): boolean {
  if (typeof previousArgument !== 'string') return false;
  const probed = maskedCommandSecrets(`${withProgram(program, previousArgument)} ${CREDENTIAL_PROBE}`);
  return !probed.endsWith(` ${CREDENTIAL_PROBE}`);
}

/** The text after the `=` of an `--option=value` argument, when the argument starts with a dash and its option holds a secret (`NAME=value rest` stays a command line). */
function optionValueStart({ program, argument }: { program: string | undefined; argument: string }): number | undefined {
  const equalsAt = argument.indexOf('=');
  const optionName = argument.slice(0, equalsAt);
  const isOneWordOption = equalsAt > 0 && optionName.startsWith('-') && !/\s/.test(optionName);
  const holdsSecret = isOneWordOption && takesSecretNext({ program, previousArgument: optionName });
  return holdsSecret ? equalsAt + 1 : undefined;
}

/** Masks the argument with the program in view, then removes the program from the answer. */
function maskedAfterProgram({ program, argument }: { program: string; argument: string }): string {
  const maskedProgram = maskedCommandSecrets(program);
  const masked = maskedCommandSecrets(`${program} ${argument}`);
  const programStaysFirst = masked.startsWith(`${maskedProgram} `);
  return programStaysFirst ? masked.slice(maskedProgram.length + 1) : MASK;
}

function maskedStringArgument({ program, argument }: { program: string | undefined; argument: string }): string {
  const valueStart = optionValueStart({ program, argument });
  if (valueStart !== undefined) return `${argument.slice(0, valueStart)}${MASK}`;
  const shortOption = argument.slice(0, 2);
  const isSecretStuckToShortOption = program !== undefined && hasValueStuckToShortOption(argument) && holdsAttachedSecret({ program, shortOption });
  if (isSecretStuckToShortOption) return `${shortOption}${MASK}`;
  return program === undefined ? maskedCommandSecrets(argument) : maskedAfterProgram({ program, argument });
}

/** Masks each argument of a list on its own, with the program in view; the argument after a sensitive option is masked whole, whatever its type. */
function maskedArgumentList(argumentList: unknown[], maskedChild: (child: unknown) => unknown): unknown[] {
  const program = programOf(argumentList);
  const isTheProgram = (index: number) => index === 0;
  const programInView = (index: number) => (isTheProgram(index) ? undefined : program);
  const followsSecretOption = (index: number) => !isTheProgram(index) && takesSecretNext({ program: programInView(index - 1), previousArgument: argumentList[index - 1] });
  const maskedArgument = (argument: unknown, index: number) => (typeof argument === 'string' ? maskedStringArgument({ program: programInView(index), argument }) : maskedChild(argument));
  return argumentList.map((argument, index) => (followsSecretOption(index) ? MASK : maskedArgument(argument, index)));
}

function maskedAtDepth({ toolInput, depth, maxDepth }: { toolInput: unknown; depth: number; maxDepth: number }): unknown {
  if (typeof toolInput === 'string') return maskedCommandSecrets(toolInput);
  if (typeof toolInput === 'bigint') return toolInput.toString();
  const isContainer = Array.isArray(toolInput) || isRecord(toolInput);
  if (!isContainer) return toolInput;
  const isBelowDepthLimit = depth >= maxDepth;
  if (isBelowDepthLimit) return MASK;
  const maskedChild = (child: unknown) => maskedAtDepth({ toolInput: child, depth: depth + 1, maxDepth });
  if (Array.isArray(toolInput)) {
    return maskedArgumentList(toolInput, maskedChild);
  }
  return Object.fromEntries(Object.entries(toolInput as Record<string, unknown>).map(([key, value]) => [key, holdsCredential(key) ? MASK : maskedChild(value)]));
}

/**
 * Returns the tool input with the credentials the rules recognise replaced by a mask and the rest left as written
 * (what no rule can tell from ordinary text stays readable: see "what stays readable in an approval" in docs/command-policy.md):
 * a string is read as a command line (assignments, options, headers, URL credentials, typed tokens),
 * the value of a field whose name holds a secret word (`token`, `password`, `apiKey`, `Authorization`, …) is masked whole,
 * a subtree nested deeper than the depth limit (`maxDepth`, 32 by default; it also cuts a cycle) is replaced by a mask,
 * and an input the masking cannot walk is replaced whole by a mask, never returned raw.
 */
export function maskedToolInput(toolInput: unknown, { maxDepth = MAX_DEPTH }: { maxDepth?: number } = {}): unknown {
  try {
    return maskedAtDepth({ toolInput, depth: 0, maxDepth });
  } catch {
    return MASK;
  }
}
