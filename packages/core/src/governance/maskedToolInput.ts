import { maskedCommandSecrets } from '../policy/commandSecrets.js';
import { MASK, SECRET_KEY } from '../redact.js';

const MAX_DEPTH = 32;
const PASSWORD_ABBREVIATION_KEY = /passwd|pwd|passphrase/i;

/** A field named like a credential holds one whatever its type: a number under `password` is a PIN, not a counter. */
const holdsCredential = (key: string): boolean => SECRET_KEY.test(key) || PASSWORD_ABBREVIATION_KEY.test(key);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Returns the argument masked with the argument before it in view, so `['--token', value]` hides the value the way `--token value` does.
 * An argument whose previous one changes when read in company is masked whole.
 */
function maskedArgument(argument: string, previousArgument: unknown): string {
  if (typeof previousArgument !== 'string') return maskedCommandSecrets(argument);
  const maskedPrevious = maskedCommandSecrets(previousArgument);
  const maskedPair = maskedCommandSecrets(`${previousArgument} ${argument}`);
  const previousStaysFirst = maskedPair.startsWith(`${maskedPrevious} `);
  return previousStaysFirst ? maskedPair.slice(maskedPrevious.length + 1) : MASK;
}

function maskedAtDepth(toolInput: unknown, depth: number): unknown {
  if (typeof toolInput === 'string') return maskedCommandSecrets(toolInput);
  if (typeof toolInput === 'bigint') return toolInput.toString();
  const isContainer = Array.isArray(toolInput) || isRecord(toolInput);
  if (!isContainer) return toolInput;
  const isBelowDepthLimit = depth >= MAX_DEPTH;
  if (isBelowDepthLimit) return MASK;
  const maskedChild = (child: unknown) => maskedAtDepth(child, depth + 1);
  if (Array.isArray(toolInput)) {
    return toolInput.map((item, index, list) => (typeof item === 'string' ? maskedArgument(item, list[index - 1]) : maskedChild(item)));
  }
  return Object.fromEntries(Object.entries(toolInput as Record<string, unknown>).map(([key, value]) => [key, holdsCredential(key) ? MASK : maskedChild(value)]));
}

/**
 * Returns the tool input with the credentials the rules recognise replaced by a mask and the rest left as written
 * (what no rule can tell from ordinary text stays readable: see "what stays readable in an approval" in docs/command-policy.md):
 * a string is read as a command line (assignments, options, headers, URL credentials, typed tokens),
 * the value of a field whose name holds a secret word (`token`, `password`, `apiKey`, `Authorization`, …) is masked whole,
 * a subtree nested deeper than the depth limit (which also cuts a cycle) is replaced by a mask,
 * and an input the masking cannot walk is replaced whole by a mask, never returned raw.
 */
export function maskedToolInput(toolInput: unknown): unknown {
  try {
    return maskedAtDepth(toolInput, 0);
  } catch {
    return MASK;
  }
}
