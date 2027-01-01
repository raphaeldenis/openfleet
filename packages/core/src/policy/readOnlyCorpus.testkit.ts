/** Generated command texts: programs × options × operands × redirections, then joined by separators. */
const PROGRAMS = ['cat', 'head', 'tail', 'wc', 'ls', 'cut', 'tr', 'sort', 'uniq', 'sed', 'grep', 'rg', 'find', 'awk'];
const OPTIONS = ['', '-n', '-c', '-r', '-l', '-n 3', '-20', '-e p', '-ne p', '--color=never', '--', '-o out', "--glob '*.ts'"];
const ONE_FILE_OPERANDS = ['a', '/etc/hosts', '../up', '-x'];
const MANY_WORD_OPERANDS = ['p a', 'x src/*.ts', "'b c' a", "'' a", './*', "'# = { } ( ) ~ ^ ! &' a"];
const REDIRECTIONS = ['', '> /dev/null', '>>/dev/null', '&> /dev/null', '2>/dev/null', '2>&1', '< a'];
/** Written between the options and the operands. */
const INNER_REDIRECTIONS = ['&>/dev/null', '2>/dev/null', '1>>/dev/null', '2>&1'];
const SEPARATORS = [' | ', ' && ', ' || ', '; '];

const spaced = (...parts: string[]): string => parts.filter((part) => part !== '').join(' ');

const optionsOf = (program: string): string[] => (program === 'sort' ? OPTIONS.filter((option) => option !== '-o out') : OPTIONS);

const operandsOf = (program: string): string[] => (program === 'uniq' ? ONE_FILE_OPERANDS : [...ONE_FILE_OPERANDS, ...MANY_WORD_OPERANDS]);

const joinedCommandOf = (program: string): string => `${program} ${program === 'uniq' ? 'a' : 'p a'}`;

export function generatedCommands(): string[] {
  const simple = PROGRAMS.flatMap((program) =>
    optionsOf(program).flatMap((option) =>
      operandsOf(program).flatMap((operand) => REDIRECTIONS.map((redirection) => spaced(program, option, operand, redirection)))));
  const joined = SEPARATORS.flatMap((separator) =>
    PROGRAMS.flatMap((first) => PROGRAMS.map((second) => `${joinedCommandOf(first)} 2>&1 ${separator}${joinedCommandOf(second)}`)));
  const split = PROGRAMS.flatMap((program) =>
    optionsOf(program).flatMap((option) => INNER_REDIRECTIONS.map((redirection) => spaced(program, option, redirection, '-e p a'))));
  return [...simple, ...joined, ...split];
}
