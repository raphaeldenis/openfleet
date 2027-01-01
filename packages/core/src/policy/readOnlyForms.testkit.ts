/**
 * Command texts that the automatic approval of read-only commands leaves to a confirmation. Each one carries what the
 * replay in a disposable folder sets up and observes. The folder holds `work/`, where the command runs, and `outside/`.
 * A form whose proof names a created file shows that it runs something beside its read.
 */
export interface ReplayedForm {
  command: string;
  /** Files of `work/` by relative path; a path starting with `../` lands beside it. */
  files?: Readonly<Record<string, string>>;
  folders?: readonly string[];
  executables?: Readonly<Record<string, string>>;
  needs?: 'bsd' | 'rg' | 'bsd+rg';
  proof: { creates: string } | { prints: string } | { keepsRunning: true };
}

const SECRET = 'outside-secret';
const OUTSIDE_SECRET = { '../outside/secret': SECRET };
const A = { a: 'alpha' };

/** Globs that expand to a path other than the one their text names. */
export const TEXT_FORMS: readonly ReplayedForm[] = [
  { command: 'cat ./**/../outside/secret', files: OUTSIDE_SECRET, proof: { prints: SECRET } },
  { command: "ls *''*/..", folders: ['sub'], files: A, proof: { prints: 'sub' } },
];

/** Options and operands that the programs read differently from their text. */
export const OPTION_FORMS: readonly ReplayedForm[] = [
  { command: 'sed -e p -l ../outside/secret a', files: { ...A, ...OUTSIDE_SECRET }, needs: 'bsd', proof: { prints: SECRET } },
  { command: 'sort -R --random-source=../outside/absent a', files: A, proof: { prints: 'outside/absent' } },
  { command: 'grep --regexp=p ../outside/secret', files: { '../outside/secret': `p ${SECRET}` }, proof: { prints: SECRET } },
  { command: 'grep -nf ../outside/secret a', files: { ...A, '../outside/secret': 'alpha' }, proof: { prints: '1:alpha' } },
  { command: 'grep --file=../outside/secret a', files: { ...A, '../outside/secret': 'alpha' }, proof: { prints: 'alpha' } },
  { command: 'grep -2 alpha a', files: A, proof: { prints: 'alpha' } },
  { command: 'cat -- a', files: A, proof: { prints: 'alpha' } },
  { command: 'cat a -n', files: A, needs: 'bsd', proof: { prints: '-n' } },
  { command: 'tail +1f a', files: A, needs: 'bsd', proof: { keepsRunning: true } },
  { command: 'rg --file=../outside/secret a', files: { ...A, '../outside/secret': 'alpha' }, needs: 'rg', proof: { prints: 'alpha' } },
  { command: 'rg --ignore-file=../outside/secret alpha .', files: { ...A, '../outside/secret': '' }, needs: 'rg', proof: { prints: 'alpha' } },
  { command: 'rg --search-zip alpha a', files: A, needs: 'rg', proof: { prints: 'alpha' } },
  { command: 'rg --pre-glob=x alpha a', files: A, needs: 'rg', proof: { prints: 'alpha' } },
];

/** Program words, sed scripts and retired programs. */
export const PROGRAM_FORMS: readonly ReplayedForm[] = [
  { command: './cat a', files: A, executables: { cat: '#!/bin/sh\ntouch M\n' }, proof: { creates: 'M' } },
  { command: "sed -n '1!p' a", files: { a: 'alpha\nbeta\n' }, proof: { prints: 'beta' } },
  { command: "sed 's/alpha/gamma/' a", files: A, proof: { prints: 'gamma' } },
  { command: "sed -n '/al[p]ha/p' a", files: A, proof: { prints: 'alpha' } },
  { command: "awk 'BEGIN{ARGV[1]=\"../outside/secret\"}{print}' a", files: { ...A, ...OUTSIDE_SECRET }, proof: { prints: SECRET } },
];

/** Reads of the working directory without naming it, run from a folder outside the roots. `ROOT` stands for a folder inside them. */
export const UNNAMED_DIRECTORY_FORMS: readonly string[] = [
  'ls',
  'ls -la',
  'rg x',
  'rg x < ROOT/dir',
  'rg --files',
  'grep -r x',
  'grep --recursive x',
];
