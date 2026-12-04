import { maskedCommandSecrets } from '../policy/commandSecrets.js';
import { isSecretEntry, MASK } from '../redact.js';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Returns the tool input with every credential replaced by a mask and the rest left as written:
 * a string is read as a command line (assignments, options, headers, URL credentials, typed tokens),
 * and the value of a field whose name holds a secret word (`token`, `password`, `apiKey`, `Authorization`, …) is masked whole.
 */
export function maskedToolInput(toolInput: unknown): unknown {
  if (typeof toolInput === 'string') return maskedCommandSecrets(toolInput);
  if (Array.isArray(toolInput)) return toolInput.map(maskedToolInput);
  if (!isRecord(toolInput)) return toolInput;
  return Object.fromEntries(Object.entries(toolInput).map(([key, value]) => [key, isSecretEntry(key, value) ? MASK : maskedToolInput(value)]));
}
