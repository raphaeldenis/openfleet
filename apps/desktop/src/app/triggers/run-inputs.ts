import type { PlaybookInputDeclaration } from '@openfleet/shared';

export type RunInputs = { inputs: Record<string, unknown> } | { problem: string };

type Parsed = { value: unknown } | { expected: string };

const parsedNumber = (text: string): Parsed => {
  const value = Number(text);
  return text.trim() !== '' && Number.isFinite(value) ? { value } : { expected: 'a number' };
};

const parsedJson = (text: string): Parsed => {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return { expected: 'valid JSON' };
  }
};

const PARSERS: Record<PlaybookInputDeclaration['type'], (text: string) => Parsed> = {
  string: (text) => ({ value: text }),
  number: parsedNumber,
  bool: (text) => ({ value: text === 'true' }),
  json: parsedJson,
};

/** The inputs of a run from the texts typed, each in its declared type; an empty field is left out so the daemon applies the default. */
export function runInputsOf({ declared, textOf }: { declared: readonly PlaybookInputDeclaration[]; textOf: (name: string) => string }): RunInputs {
  const entries: [string, unknown][] = [];
  for (const { name, type } of declared) {
    const text = textOf(name);
    if (text === '') continue;
    const parsed = PARSERS[type](text);
    if ('expected' in parsed) return { problem: `${name} must be ${parsed.expected}.` };
    entries.push([name, parsed.value]);
  }
  return { inputs: Object.fromEntries(entries) };
}
