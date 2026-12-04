import { maskedCommandSecrets } from '../policy/commandSecrets.js';
import { MASK, SECRET_KEY } from '../redact.js';

const PASSWORD_ABBREVIATION_KEY = /passwd|pwd|passphrase/i;

/** A field named like a credential holds one whatever its type: a number under `password` is a PIN, not a counter. */
const holdsCredential = (key: string): boolean => SECRET_KEY.test(key) || PASSWORD_ABBREVIATION_KEY.test(key);

const isRecord =(value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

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

const maskedListItem = (item: unknown, index: number, list: unknown[]): unknown =>
  typeof item === 'string' ? maskedArgument(item, list[index - 1]) : maskedToolInput(item);

/**
 * Returns the tool input with every credential replaced by a mask and the rest left as written:
 * a string is read as a command line (assignments, options, headers, URL credentials, typed tokens),
 * and the value of a field whose name holds a secret word (`token`, `password`, `apiKey`, `Authorization`, …) is masked whole.
 */
export function maskedToolInput(toolInput: unknown): unknown {
  if (typeof toolInput === 'string') return maskedCommandSecrets(toolInput);
  if (Array.isArray(toolInput)) return toolInput.map(maskedListItem);
  if (!isRecord(toolInput)) return toolInput;
  return Object.fromEntries(Object.entries(toolInput).map(([key, value]) => [key, holdsCredential(key) ? MASK : maskedToolInput(value)]));
}
