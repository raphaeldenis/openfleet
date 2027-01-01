import type { PolicyRequest } from '@openfleet/shared';
import { analyzeCommand } from './commandAnalyzer.js';
import { isReadableUnderRoots, type ReadScope } from './readOnlyAccess.js';
import { readStrictShell, type StrictCommand, type StrictWord } from './strictShellReader.js';

interface ProgramSpec {
  /** Short options that stand alone. */
  flags: string;
  /** Short options that take the rest of their group, or else the next word. */
  valued?: string;
  longFlags?: readonly string[];
  longValued?: readonly string[];
  /** A long option may take the next word as its value. */
  takesSeparateLongValue?: boolean;
  /** `-20` is a line count. */
  takesCount?: boolean;
  /** Options are only accepted ahead of the first operand. */
  endsOptionsAtFirstOperand?: boolean;
}

interface ParsedArguments {
  options: ReadonlySet<string>;
  operands: StrictWord[];
  /** Values of `-e`, in order. */
  expressions: StrictWord[];
}

const words = (list: string): string[] => list.split(' ');

const PROGRAMS: ReadonlyMap<string, ProgramSpec> = new Map<string, ProgramSpec>([
  ['cat', { flags: 'belnstuv', endsOptionsAtFirstOperand: true }],
  ['head', { flags: 'qv', valued: 'nc', longValued: words('--lines --bytes'), takesCount: true, endsOptionsAtFirstOperand: true }],
  ['tail', { flags: 'qvr', valued: 'nc', longValued: words('--lines --bytes'), takesCount: true, endsOptionsAtFirstOperand: true }],
  ['wc', { flags: 'lwcmL', endsOptionsAtFirstOperand: true }],
  ['ls', { flags: '1aACcdeFfGghiklmnOopqrRSsTtUux@', longFlags: ['--color'], longValued: ['--color'], endsOptionsAtFirstOperand: true }],
  ['cut', { flags: 'nsw', valued: 'bcdf', endsOptionsAtFirstOperand: true }],
  ['tr', { flags: 'cCdsu', endsOptionsAtFirstOperand: true }],
  ['uniq', { flags: 'cdui', valued: 'fs', endsOptionsAtFirstOperand: true }],
  ['sed', { flags: 'nEr', valued: 'e', endsOptionsAtFirstOperand: true }],
  ['sort', {
    flags: 'bcCdfghiMmnRrsuVz',
    valued: 'ktS',
    longFlags: words('--reverse --numeric-sort --unique --version-sort --human-numeric-sort --general-numeric-sort --month-sort --check --stable --ignore-case --ignore-leading-blanks --dictionary-order --merge --zero-terminated'),
    longValued: words('--key --field-separator'),
  }],
  ['grep', {
    flags: 'nilLrcowvEFPGxhHqsabI',
    valued: 'eABCm',
    longFlags: words('--line-number --ignore-case --files-with-matches --files-without-match --recursive --count --only-matching --word-regexp --invert-match --extended-regexp --fixed-strings --perl-regexp --basic-regexp --line-regexp --no-filename --with-filename --quiet --silent --no-messages --text --byte-offset --color'),
    longValued: words('--regexp --after-context --before-context --context --max-count --include --exclude --exclude-dir --color --label --binary-files'),
  }],
  ['rg', {
    flags: 'nilcowvFHNSsxuqUPpIab.0',
    valued: 'egtTABCmMrEjd',
    longFlags: words('--files --hidden --no-ignore --no-ignore-vcs --no-config --line-number --no-line-number --ignore-case --smart-case --case-sensitive --files-with-matches --files-without-match --count --count-matches --only-matching --word-regexp --line-regexp --invert-match --fixed-strings --with-filename --no-filename --no-heading --heading --column --vimgrep --json --multiline --multiline-dotall --pcre2 --pretty --quiet --text --byte-offset --stats --trim --null --unrestricted'),
    longValued: words('--regexp --glob --iglob --type --type-not --after-context --before-context --context --max-count --max-columns --replace --encoding --threads --max-depth --color --colors --sort --sortr --max-filesize'),
    takesSeparateLongValue: true,
  }],
]);

const PROGRAMS_WITHOUT_GLOBS: ReadonlySet<string> = new Set(['sort', 'uniq']);
const COUNT_OPTION =/^-[0-9]+$/;
const SED_ADDRESS = String.raw`(?:\d+|\$|\/[^/\[\\\n]*\/)`;
/**
 * One sed command that only selects (print, delete, quit or number), or none. Each blank has one place to go, which
 * keeps the match linear.
 */
const SED_SELECTION = String.raw`(?:(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?[ \t]*)?[pqd=][ \t]*)?`;
const SED_SELECTING_SCRIPT = new RegExp(String.raw`^[ \t]*${SED_SELECTION}(?:[;\n][ \t]*${SED_SELECTION})*$`);
/** A longer line is left to a confirmation, whatever it reads. */
const MAX_APPROVED_TEXT_CHARS = 8192;

const isOptionWord = (text: string): boolean => text.startsWith('-') && text.length > 1;

function parseArguments(args: StrictWord[], spec: ProgramSpec): ParsedArguments | undefined {
  const options = new Set<string>();
  const operands: StrictWord[] = [];
  const expressions: StrictWord[] = [];
  const remaining = args.values();
  const takeValue = (option: string, attached: string | undefined): boolean => {
    const value = attached === undefined ? remaining.next().value : { text: attached, isQuoted: false, hasGlob: false };
    if (value === undefined || value.hasGlob) return false;
    if (option === '-e') expressions.push(value);
    return true;
  };
  const readLongOption = (text: string): boolean => {
    const equalsAt = text.indexOf('=');
    const name = equalsAt === -1 ? text : text.slice(0, equalsAt);
    const attached = equalsAt === -1 ? undefined : text.slice(equalsAt + 1);
    options.add(name);
    if (attached === undefined && spec.longFlags?.includes(name)) return true;
    const isValued = spec.longValued?.includes(name) ?? false;
    const hasUsableValue = attached !== undefined || spec.takesSeparateLongValue === true;
    return isValued && hasUsableValue && takeValue(name, attached);
  };
  const readShortOptions = (cluster: string): boolean => {
    for (const [position, letter] of [...cluster].entries()) {
      options.add(`-${letter}`);
      if (spec.valued?.includes(letter)) {
        const attached = cluster.slice(position + 1);
        return takeValue(`-${letter}`, attached === '' ? undefined : attached);
      }
      if (!spec.flags.includes(letter)) return false;
    }
    return true;
  };
  for (const word of remaining) {
    const { text } = word;
    const isReadAsFile = spec.endsOptionsAtFirstOperand === true && operands.length > 0 && text.startsWith('-');
    if (text === '--' || isReadAsFile) return undefined;
    if (!isOptionWord(text)) operands.push(word);
    else if (spec.takesCount === true && COUNT_OPTION.test(text)) continue;
    else if (!(text.startsWith('--') ? readLongOption(text) : readShortOptions(text.slice(1)))) return undefined;
  }
  return { options, operands, expressions };
}

export function isSelectingSedScript(script: string): boolean {
  return SED_SELECTING_SCRIPT.test(script);
}

function sedFiles({ operands, expressions }: ParsedArguments): StrictWord[] | undefined {
  const isScriptGivenByOption = expressions.length > 0;
  const scripts = isScriptGivenByOption ? expressions : operands.slice(0, 1);
  const areSelecting = scripts.length > 0 && scripts.every((script) => !script.hasGlob && isSelectingSedScript(script.text));
  if (!areSelecting) return undefined;
  return isScriptGivenByOption ? operands : operands.slice(1);
}

function searchedFiles({ options, operands }: ParsedArguments): StrictWord[] | undefined {
  const isPatternGivenByOption = ['-e', '--regexp', '--files'].some((option) => options.has(option));
  if (isPatternGivenByOption) return operands;
  const [pattern, ...paths] = operands;
  return pattern?.hasGlob === true ? undefined : paths;
}

/** The operands the program opens, or nothing when the arguments are not understood. */
function filesOf(program: string, args: StrictWord[], parsed: ParsedArguments): StrictWord[] | undefined {
  const hasGlobArgument = args.some((arg) => arg.hasGlob);
  if (program === 'sed') return sedFiles(parsed);
  if (program === 'grep' || program === 'rg') return searchedFiles(parsed);
  if (program === 'tr') return hasGlobArgument ? undefined : [];
  if (program === 'sort') return hasGlobArgument ? undefined : parsed.operands;
  if (program === 'uniq') return hasGlobArgument || parsed.operands.length > 1 ? undefined : parsed.operands;
  if (program === 'tail' && parsed.operands.some((operand) => operand.text.startsWith('+'))) return undefined;
  return parsed.operands;
}

function readsTheWorkingDirectory(program: string, { options }: ParsedArguments, { files, isFedByPipe }: { files: StrictWord[]; isFedByPipe: boolean }): boolean {
  const namesAFile = files.some((file) => file.text !== '-');
  if (namesAFile) return false;
  if (program === 'ls') return true;
  if (program === 'grep') return options.has('-r') || options.has('--recursive');
  return program === 'rg' && (options.has('--files') || !isFedByPipe);
}

function isUnderstoodWithin({ program, args, inputPaths, isFedByPipe }: StrictCommand, scope: ReadScope): boolean {
  const spec = program.isQuoted ? undefined : PROGRAMS.get(program.text);
  if (spec === undefined) return false;
  const parsed = parseArguments(args, spec);
  if (parsed === undefined) return false;
  const files = filesOf(program.text, args, parsed);
  if (files === undefined) return false;
  const globbedInput = inputPaths.some((path) => path.hasGlob);
  if (globbedInput && PROGRAMS_WITHOUT_GLOBS.has(program.text)) return false;
  const unnamed = readsTheWorkingDirectory(program.text, parsed, { files, isFedByPipe }) ? ['.'] : [];
  const readPaths = [...[...files, ...inputPaths].map((word) => word.text), ...unnamed];
  return readPaths.every((path) => isReadableUnderRoots(path, scope));
}

function isReadTheSameByTheAnalyzer(text: string, commands: StrictCommand[]): boolean {
  const strict = commands.map(({ program, args }) => [program.text, ...args.map((arg) => arg.text)]);
  const analyzed = analyzeCommand(text).commands.map(({ invokedAs, args }) => [invokedAs, ...args]);
  return JSON.stringify(strict) === JSON.stringify(analyzed);
}

function judge(text: string, scope: ReadScope): boolean {
  if (text.length > MAX_APPROVED_TEXT_CHARS) return false;
  const commands = readStrictShell(text);
  if (commands === undefined) return false;
  return commands.every((command) => isUnderstoodWithin(command, scope)) && isReadTheSameByTheAnalyzer(text, commands);
}

/** The verdicts of each request, one per set of roots: every command of a line asks for the verdict of the whole text. */
const judgements = new WeakMap<PolicyRequest, Map<string, boolean>>();

/**
 * Tells whether the whole command text of the request is read without doubt: only accepted shell forms, only listed
 * programs and options, and every path they open inside the roots.
 */
export function isStrictReadWithin(request: PolicyRequest, scope: ReadScope): boolean {
  const verdicts = judgements.get(request) ?? new Map<string, boolean>();
  judgements.set(request, verdicts);
  const roots = JSON.stringify(scope.roots);
  const verdict = verdicts.get(roots) ?? judge(request.command as string, scope);
  verdicts.set(roots, verdict);
  return verdict;
}
