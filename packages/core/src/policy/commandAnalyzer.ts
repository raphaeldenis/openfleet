import { scanShell, substitutionScriptsOf, type OperatorToken, type RedirectOperator, type RedirectToken, type ShellReading, type ShellToken, type WordToken } from './shellScanner.js';

export const MAX_COMMAND_CHARS = 64 * 1024;
export const MAX_NESTING_DEPTH = 5;
export const MAX_COMMANDS = 2000;

export type CommandOrigin = 'top' | 'inline_shell' | 'substitution' | 'subshell' | 'eval' | 'heredoc_script';
export type AnalysisStatus = 'complete' | 'partial' | 'limit_exceeded';

export interface CommandRedirect { operator: RedirectOperator; fd?: number; target: string; heredocBody?: string }

export interface SimpleCommand {
  /** Basename of the program, after the transparent wrappers are removed. */
  program: string;
  /** The program word as written, path included (`./bin/pytest`); `program` keeps only its basename. */
  invokedAs: string;
  args: string[];
  assignments: string[];
  wrappers: string[];
  /** The options (and their values) the transparent wrappers consumed, such as `-C /dir` of `env`. */
  wrapperOptions: string[];
  redirects: CommandRedirect[];
  fedByPipe: boolean;
  origin: CommandOrigin;
  depth: number;
  /** True when the analysed text sets a shell variable on its own (`PATH=x; cmd`), which changes how every later command resolves. */
  textHasBareAssignment: boolean;
}

export interface CommandAnalysis { status: AnalysisStatus; commands: SimpleCommand[] }

interface Placement { origin: CommandOrigin; depth: number }
interface PendingHeredoc { body: string; expandsSubstitutions: boolean }
interface PendingCommand {
  words: WordToken[];
  redirects: CommandRedirect[];
  substitutions: string[];
  heredocs: PendingHeredoc[];
}
interface ScriptState {
  pending: PendingCommand;
  redirectAwaitingTarget: { token: RedirectToken; redirect: CommandRedirect } | undefined;
  subshellDepth: number;
  pipeFeedsNext: boolean;
}
interface WrapperSpec { optionsWithValue: ReadonlySet<string>; takesAssignments: boolean }
interface ShellInvocation { inlineScript?: string; readsStdin: boolean }

const NO_VALUED_OPTIONS: ReadonlySet<string> = new Set();
const TRANSPARENT_WRAPPERS: ReadonlyMap<string, WrapperSpec> = new Map([
  ['env', { optionsWithValue: new Set(['-u', '-C', '--unset', '--chdir']), takesAssignments: true }],
  ['rtk', { optionsWithValue: NO_VALUED_OPTIONS, takesAssignments: false }],
  ['time', { optionsWithValue: new Set(['-f', '-o', '--format', '--output']), takesAssignments: false }],
  ['command', { optionsWithValue: NO_VALUED_OPTIONS, takesAssignments: false }],
  ['nice', { optionsWithValue: new Set(['-n', '--adjustment']), takesAssignments: false }],
  ['nohup', { optionsWithValue: NO_VALUED_OPTIONS, takesAssignments: false }],
  ['exec', { optionsWithValue: new Set(['-a']), takesAssignments: false }],
  ['xargs', { optionsWithValue: new Set(['-n', '-I', '-L', '-P', '-s', '-E', '-d', '-a', '--max-args', '--replace', '--max-procs']), takesAssignments: false }],
]);
const LEADING_KEYWORDS: ReadonlySet<string> = new Set(['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', '!', '{', '}']);
const SHELL_PROGRAMS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SHELL_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
/** A cluster of short options ending in `o` or `O` (`-eo`, `+O`) names its value in the next argument. */
const SHELL_CLUSTER_TAKING_A_VALUE = /[oO]$/;
const FIND_EXEC_OPTIONS: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_EXEC_TERMINATORS: ReadonlySet<string> = new Set([';', '+']);
/** Stands for the program of a line that only redirects (`> f`, `{ …; } > f`, `done > f`, `exec > f`): the shell's `:` no-op. */
const BARE_REDIRECT_PROGRAM = ':';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const isAssignment = (text: string): boolean => ASSIGNMENT.test(text);
const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

function parseShellInvocation(args: string[], takesValue: (option: string) => boolean): ShellInvocation {
  let index = 0;
  let hasCommandOption = false;
  let hasStdinOption = false;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === '--') {
      index += 1;
      break;
    }
    const isOption = (arg.startsWith('-') || arg.startsWith('+')) && arg.length > 1;
    if (!isOption) break;
    const isLongOption = arg.startsWith('--');
    if (!isLongOption) {
      hasCommandOption = hasCommandOption || arg.includes('c');
      hasStdinOption = hasStdinOption || arg.includes('s');
    }
    index += takesValue(arg) ? 2 : 1;
  }
  if (hasCommandOption) return { inlineScript: args[index], readsStdin: false };
  const hasScriptFile = index < args.length;
  return { readsStdin: hasStdinOption || !hasScriptFile };
}

const isListedOptionWithValue = (option: string): boolean => SHELL_OPTIONS_WITH_VALUE.has(option);
const isClusterTakingValue = (option: string): boolean => !option.startsWith('--') && SHELL_CLUSTER_TAKING_A_VALUE.test(option);

/**
 * The ways a shell call can be read: a cluster ending in `o` or `O` takes the next argument, or only an option listed by
 * itself does. Both are kept, since a cluster can hold the name of its value and shells disagree.
 */
function shellInvocationsOf(args: string[]): ShellInvocation[] {
  const byList = parseShellInvocation(args, isListedOptionWithValue);
  const byCluster = parseShellInvocation(args, (option) => isListedOptionWithValue(option) || isClusterTakingValue(option));
  const readTheSame = byList.inlineScript === byCluster.inlineScript && byList.readsStdin === byCluster.readsStdin;
  return readTheSame ? [byList] : [byList, byCluster];
}

function dropLeadingKeywords(words: WordToken[]): WordToken[] {
  const firstReal = words.findIndex((word) => word.isQuoted || !LEADING_KEYWORDS.has(word.text));
  return firstReal === -1 ? [] : words.slice(firstReal);
}

function skipWrapper(texts: string[], wrapperIndex: number, spec: WrapperSpec, collected: { assignments: string[]; options: string[] }): number {
  const { assignments, options } = collected;
  let index = wrapperIndex + 1;
  if (texts[wrapperIndex] === 'rtk' && texts[index] === 'proxy') index += 1;
  while (index < texts.length) {
    const text = texts[index] as string;
    const isOption = text.startsWith('-') && text.length > 1;
    if (text === '--') return index + 1;
    if (isOption) {
      const width = spec.optionsWithValue.has(text) ? 2 : 1;
      options.push(...texts.slice(index, index + width));
      index += width;
    }
    else if (spec.takesAssignments && isAssignment(text)) {
      assignments.push(text);
      index += 1;
    } else break;
  }
  return index;
}

function unwrapProgram(texts: string[]): { assignments: string[]; wrappers: string[]; wrapperOptions: string[]; programIndex: number } {
  const assignments: string[] = [];
  const wrappers: string[] = [];
  const wrapperOptions: string[] = [];
  let index = 0;
  while (index < texts.length) {
    const text = texts[index] as string;
    const wrapper = TRANSPARENT_WRAPPERS.get(basenameOf(text));
    if (isAssignment(text)) {
      assignments.push(text);
      index += 1;
    } else if (wrapper !== undefined) {
      wrappers.push(basenameOf(text));
      index = skipWrapper(texts, index, wrapper, { assignments, options: wrapperOptions });
    } else break;
  }
  return { assignments, wrappers, wrapperOptions, programIndex: index };
}

const emptyPending = (): PendingCommand => ({ words: [], redirects: [], substitutions: [], heredocs: [] });

class AnalysisRun {
  readonly commands: SimpleCommand[] = [];
  status: AnalysisStatus = 'complete';
  hasBareAssignment = false;
  private isStopped = false;

  constructor(private readonly reading: ShellReading) {}

  analyzeScript(source: string, context: Placement): void {
    const { tokens, isPartial } = scanShell(source, this.reading);
    if (isPartial) this.markPartial();
    const state: ScriptState = { pending: emptyPending(), redirectAwaitingTarget: undefined, subshellDepth: 0, pipeFeedsNext: false };
    for (const token of tokens) {
      if (this.isStopped) return;
      this.consume(token, state, context);
    }
    this.flush(state, context);
  }

  private markPartial(): void {
    if (this.status === 'complete') this.status = 'partial';
  }

  private markLimitExceeded(): void {
    this.status = 'limit_exceeded';
  }

  private consume(token: ShellToken, state: ScriptState, context: Placement): void {
    if (token.kind === 'word') this.consumeWord(token, state);
    else if (token.kind === 'redirect') this.consumeRedirect(token, state);
    else this.consumeOperator(token, state, context);
  }

  private consumeWord(word: WordToken, state: ScriptState): void {
    state.pending.substitutions.push(...word.substitutions);
    const awaiting = state.redirectAwaitingTarget;
    if (awaiting === undefined) {
      state.pending.words.push(word);
      return;
    }
    awaiting.redirect.target = word.text;
    if (awaiting.token.heredoc !== undefined) {
      awaiting.redirect.heredocBody = awaiting.token.heredoc.body;
      state.pending.heredocs.push(awaiting.token.heredoc);
    }
    state.redirectAwaitingTarget = undefined;
  }

  private consumeRedirect(token: RedirectToken, state: ScriptState): void {
    const redirect: CommandRedirect = token.fd === undefined ? { operator: token.operator, target: '' } : { operator: token.operator, fd: token.fd, target: '' };
    state.pending.redirects.push(redirect);
    state.redirectAwaitingTarget = { token, redirect };
  }

  private consumeOperator({ operator }: OperatorToken, state: ScriptState, context: Placement): void {
    this.flush(state, context);
    if (operator === '(') state.subshellDepth += 1;
    else if (operator === ')') state.subshellDepth = Math.max(0, state.subshellDepth - 1);
    const feedsNextCommand = operator === '|' || operator === '|&';
    const keepsPipePending = operator === '(' || operator === ')';
    if (feedsNextCommand) state.pipeFeedsNext = true;
    else if (!keepsPipePending) state.pipeFeedsNext = false;
  }

  private flush(state: ScriptState, context: Placement): void {
    const { words, redirects, substitutions, heredocs } = state.pending;
    state.pending = emptyPending();
    state.redirectAwaitingTarget = undefined;
    for (const script of substitutions) this.analyzeNested(script, 'substitution', context);
    for (const heredoc of heredocs) this.analyzeHeredocExpansions(heredoc, context);
    const commandWords = dropLeadingKeywords(words);
    const isBareRedirect = commandWords.length === 0 && redirects.length > 0;
    if (commandWords.length === 0 && !isBareRedirect) return;
    const isInSubshell = state.subshellDepth > 0 && context.origin === 'top';
    const placement: Placement = { origin: isInSubshell ? 'subshell' : context.origin, depth: context.depth };
    this.emitCommand({ texts: commandWords.map((word) => word.text), redirects, fedByPipe: state.pipeFeedsNext, placement });
    state.pipeFeedsNext = false;
  }

  private analyzeHeredocExpansions(heredoc: PendingHeredoc, context: Placement): void {
    if (!heredoc.expandsSubstitutions) return;
    const { scripts, isPartial } = substitutionScriptsOf(heredoc.body, this.reading);
    if (isPartial) this.markPartial();
    for (const script of scripts) this.analyzeNested(script, 'substitution', context);
  }

  private emitCommand({ texts, redirects, fedByPipe, placement }: { texts: string[]; redirects: CommandRedirect[]; fedByPipe: boolean; placement: Placement }): void {
    const { assignments, wrappers, wrapperOptions, programIndex } = unwrapProgram(texts);
    const invokedAs = texts[programIndex] ?? '';
    const namedProgram = basenameOf(invokedAs);
    const program = namedProgram === '' && redirects.length > 0 ? BARE_REDIRECT_PROGRAM : namedProgram;
    const namesNoProgram = programIndex >= texts.length;
    const isBareAssignment = namesNoProgram && assignments.length > 0 && wrappers.length === 0;
    if (isBareAssignment) this.hasBareAssignment = true;
    if (program === '') return;
    const command: SimpleCommand = { program, invokedAs, args: texts.slice(programIndex + 1), assignments, wrappers, wrapperOptions, redirects, fedByPipe, origin: placement.origin, depth: placement.depth, textHasBareAssignment: false };
    if (this.commands.length >= MAX_COMMANDS) {
      this.markLimitExceeded();
      this.isStopped = true;
      return;
    }
    this.commands.push(command);
    this.analyzeNestedScripts(command, placement);
    if (program === 'find') this.analyzeFindExec(command, placement);
  }

  private analyzeNestedScripts(command: SimpleCommand, placement: Placement): void {
    if (command.program === 'eval') {
      this.analyzeNested(command.args.join(' '), 'eval', placement);
      return;
    }
    if (!SHELL_PROGRAMS.has(command.program)) return;
    for (const invocation of shellInvocationsOf(command.args)) {
      if (invocation.inlineScript !== undefined) this.analyzeNested(invocation.inlineScript, 'inline_shell', placement);
      else if (invocation.readsStdin) this.analyzeStdinScript(command, placement);
    }
  }

  private analyzeStdinScript(command: SimpleCommand, placement: Placement): void {
    for (const redirect of command.redirects) {
      const script = redirect.operator === '<<' ? redirect.heredocBody : redirect.operator === '<<<' ? redirect.target : undefined;
      if (script !== undefined) this.analyzeNested(script, 'heredoc_script', placement);
    }
  }

  private analyzeFindExec(command: SimpleCommand, placement: Placement): void {
    let index = 0;
    while (index < command.args.length) {
      if (!FIND_EXEC_OPTIONS.has(command.args[index] as string)) {
        index += 1;
        continue;
      }
      const terminator = command.args.findIndex((arg, position) => position > index && FIND_EXEC_TERMINATORS.has(arg));
      const end = terminator === -1 ? command.args.length : terminator;
      this.emitCommand({ texts: command.args.slice(index + 1, end), redirects: [], fedByPipe: false, placement });
      index = end + 1;
    }
  }

  private analyzeNested(script: string, origin: CommandOrigin, placement: Placement): void {
    const depth = placement.depth + 1;
    if (depth > MAX_NESTING_DEPTH) {
      this.markLimitExceeded();
      return;
    }
    this.analyzeScript(script, { origin, depth });
  }
}

/** The commands of `first`, then those `second` runs more often than `first` does. */
function mergedCommands(first: SimpleCommand[], second: SimpleCommand[]): SimpleCommand[] {
  const unmatched = new Map<string, number>();
  for (const command of first) {
    const key = JSON.stringify(command);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const added = second.filter((command) => {
    const key = JSON.stringify(command);
    const remaining = unmatched.get(key) ?? 0;
    unmatched.set(key, remaining - 1);
    return remaining <= 0;
  });
  return [...first, ...added];
}

/** The worse of two statuses, except that the limits are exceeded only when both readings exceed them. */
function mergedStatus(first: AnalysisStatus, second: AnalysisStatus): AnalysisStatus {
  if (first === 'limit_exceeded' && second === 'limit_exceeded') return 'limit_exceeded';
  return first === 'complete' && second === 'complete' ? 'complete' : 'partial';
}

/** The analysis of the text as one family of shells reads it. */
export function analyzeReading(text: string, reading: ShellReading): CommandAnalysis {
  if (text.length > MAX_COMMAND_CHARS) return { status: 'limit_exceeded', commands: [] };
  const run = new AnalysisRun(reading);
  run.analyzeScript(text, { origin: 'top', depth: 0 });
  if (run.hasBareAssignment) for (const command of run.commands) command.textHasBareAssignment = true;
  return { status: run.status, commands: run.commands };
}

/**
 * Reads shell text into the simple commands it runs, looking through quotes, pipes, groups, substitutions, heredocs,
 * `sh -c`, `eval`, `find -exec` and transparent wrappers. Variables and globs are not expanded.
 * Where shells disagree on the text, the commands of every reading are reported.
 * Never throws; a text it cannot fully read is reported as `partial` with everything readable kept.
 */
export function analyzeCommand(text: string): CommandAnalysis {
  const asData = analyzeReading(text, 'heredoc_bodies_as_data');
  const asText = analyzeReading(text, 'heredoc_bodies_as_text');
  return { status: mergedStatus(asData.status, asText.status), commands: mergedCommands(asData.commands, asText.commands) };
}
