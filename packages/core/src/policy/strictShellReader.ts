/** A word as the shell passes it: quotes removed, nothing left to expand but the globs written outside quotes. */
export interface StrictWord {
  text: string;
  isQuoted: boolean;
  hasGlob: boolean;
}

export interface StrictCommand {
  program: StrictWord;
  args: StrictWord[];
  /** Targets of the `<` redirections. */
  inputPaths: StrictWord[];
  isFedByPipe: boolean;
}

/**
 * The only redirections read, each as written: the operator with the digit against it, if any. `>`, `>>` and `&>`
 * send output to the null device, `<` reads a path, and the two duplications join the standard outputs.
 */
export const ACCEPTED_REDIRECTIONS: readonly string[] = ['>', '>>', '&>', '<', '1>', '2>', '1>>', '2>>', '2>&1', '1>&2'];

const PRINTABLE = String.raw`(?:[^\p{C}\p{Zl}\p{Zp}]|\t)`;
const SINGLE_QUOTED = String.raw`'(?<single>(?:(?!')${PRINTABLE}|\n)*)'`;
const DOUBLE_QUOTED = String.raw`"(?<double>(?:(?!["\\$\x60])${PRINTABLE}|\n|\\${PRINTABLE}|\$(?="))*)"`;
const PLAIN = String.raw`(?<plain>[\p{L}\p{M}\p{N}\-_.,/:@%+=*?\[\]])`;

/** Every form the reader accepts. A text holding anything else is not read. */
const TOKEN = new RegExp(
  [
    String.raw`(?<blank>[ \t]+)`,
    SINGLE_QUOTED,
    DOUBLE_QUOTED,
    String.raw`\\(?<escaped>${PRINTABLE})`,
    PLAIN,
    String.raw`(?<separator>&&|\|\||\||;|\n)`,
    String.raw`(?<redirection>>&\d(?=$|[ \t\n;|&])|&>|>>|>|<(?=[ \t]))`,
  ].join('|'),
  'uy',
);

const DISCARD_TARGET = '/dev/null';
const DIGIT = /^\d$/;
const GLOB_CHARACTERS = new Set(['*', '?', '[', ']']);
const CONTINUING_SEPARATORS: ReadonlySet<string> = new Set(['|', '||', '&&']);
const ESCAPE_IN_DOUBLE_QUOTES = /\\([$`"\\])/g;

interface WordUnderConstruction extends StrictWord {
  /** The text ahead of the first glob character written outside quotes. */
  literalPrefix: string;
}

type RedirectAwaitingTarget = 'discard' | 'input';

class StrictReading {
  private readonly commands: StrictCommand[] = [];
  private words: StrictWord[] = [];
  private inputPaths: StrictWord[] = [];
  private word: WordUnderConstruction | undefined;
  private awaiting: RedirectAwaitingTarget | undefined;
  private hasRedirect = false;
  private isFedByPipe = false;
  private expectsCommand = false;

  read(text: string): StrictCommand[] | undefined {
    const token = new RegExp(TOKEN);
    while (token.lastIndex < text.length) {
      const groups = token.exec(text)?.groups;
      if (groups === undefined || !this.accept(groups)) return undefined;
    }
    return this.finish();
  }

  private accept(groups: Record<string, string | undefined>): boolean {
    const { blank, single, double, escaped, plain, separator, redirection } = groups;
    if (blank !== undefined) return this.endWord();
    if (single !== undefined) return this.appendQuoted(single);
    if (double !== undefined) return this.appendQuoted(double.replace(ESCAPE_IN_DOUBLE_QUOTES, '$1'));
    if (escaped !== undefined) return this.appendQuoted(escaped);
    if (plain !== undefined) return this.appendPlain(plain);
    if (separator !== undefined) return this.separate(separator);
    return this.redirect(redirection as string);
  }

  private currentWord(): WordUnderConstruction {
    this.word ??= { text: '', literalPrefix: '', isQuoted: false, hasGlob: false };
    return this.word;
  }

  private appendQuoted(text: string): boolean {
    const word = this.currentWord();
    word.isQuoted = true;
    this.appendText(word, text);
    return true;
  }

  private appendPlain(character: string): boolean {
    const word = this.currentWord();
    const startsWithEquals = character === '=' && word.text === '';
    if (startsWithEquals) return false;
    if (GLOB_CHARACTERS.has(character)) word.hasGlob = true;
    this.appendText(word, character);
    return true;
  }

  private appendText(word: WordUnderConstruction, text: string): void {
    word.text += text;
    if (!word.hasGlob) word.literalPrefix += text;
  }

  /**
   * The digit written against an operator, taken out of the words; empty without one, and nothing when the digit
   * ends a longer or quoted word.
   */
  private takeDescriptor(): string | undefined {
    const word = this.word;
    if (word === undefined || !DIGIT.test(word.text.slice(-1))) return '';
    const isLoneDigit = word.text.length === 1 && !word.isQuoted;
    if (!isLoneDigit) return undefined;
    this.word = undefined;
    return word.text;
  }

  private redirect(operator: string): boolean {
    const descriptor = this.takeDescriptor();
    if (descriptor === undefined || !ACCEPTED_REDIRECTIONS.includes(`${descriptor}${operator}`)) return false;
    if (!this.endWord() || this.awaiting !== undefined) return false;
    this.hasRedirect = true;
    const isDuplication = operator.startsWith('>&');
    if (!isDuplication) this.awaiting = operator === '<' ? 'input' : 'discard';
    return true;
  }

  private endWord(): boolean {
    const word = this.word;
    if (word === undefined) return true;
    this.word = undefined;
    const couldExpandToAnOption = word.literalPrefix === '' || word.literalPrefix.startsWith('-');
    const isUnsafeGlob = word.hasGlob && (couldExpandToAnOption || word.text.includes('..'));
    if (isUnsafeGlob) return false;
    const strictWord: StrictWord = { text: word.text, isQuoted: word.isQuoted, hasGlob: word.hasGlob };
    const awaiting = this.awaiting;
    this.awaiting = undefined;
    if (awaiting === 'discard') return word.text === DISCARD_TARGET;
    if (awaiting === 'input') this.inputPaths.push(strictWord);
    else this.words.push(strictWord);
    return true;
  }

  private separate(separator: string): boolean {
    if (!this.endWord() || this.awaiting !== undefined) return false;
    const isEmpty = this.words.length === 0 && !this.hasRedirect;
    if (isEmpty) return separator === '\n';
    if (!this.endCommand()) return false;
    this.isFedByPipe = separator === '|';
    this.expectsCommand = CONTINUING_SEPARATORS.has(separator);
    return true;
  }

  private endCommand(): boolean {
    const [program, ...args] = this.words;
    if (program === undefined) return false;
    this.commands.push({ program, args, inputPaths: this.inputPaths, isFedByPipe: this.isFedByPipe });
    this.words = [];
    this.inputPaths = [];
    this.hasRedirect = false;
    return true;
  }

  private finish(): StrictCommand[] | undefined {
    if (!this.endWord() || this.awaiting !== undefined) return undefined;
    const isEmpty = this.words.length === 0 && !this.hasRedirect;
    if (isEmpty) return this.expectsCommand ? undefined : this.commands;
    return this.endCommand() ? this.commands : undefined;
  }
}

/** Splits shell text into the commands it runs, or nothing when the text holds a form outside the accepted ones. */
export function readStrictShell(text: string): StrictCommand[] | undefined {
  return new StrictReading().read(text);
}
