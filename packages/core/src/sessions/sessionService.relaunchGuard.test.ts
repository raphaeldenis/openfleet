import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const CORE_SOURCE_ROOT = join(import.meta.dirname, '..');
const SESSION_SERVICE_FILE = 'sessions/sessionService.ts';
const METHODS_ALLOWED_TO_RESTART_A_SESSION = ['reopen', 'reopenChecked', 'resumeAll', 'relaunchUnlessRefused', 'performRelaunch'];
const COMMENT_LINE = /^\s*(\/\/|\*|\/\*)/;
const DIRECT_RESTART_CALL = /(?:\.|this\.)(?:reopen|resumeOne)\(/g;
const METHOD_DECLARATION = /^ {2}(?:private |public |protected |async |static )*([A-Za-z_]\w*)\(/;

function productionSourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : productionSourceFiles(path);
    const isProduction = path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.testkit.ts') && !path.endsWith('.d.ts');
    return isProduction ? [path] : [];
  });
}

/** For each direct restart call in a file: the file and the method that holds it. */
function directRestartCallers(path: string): string[] {
  const lines = readFileSync(path, 'utf8').split('\n');
  return lines.flatMap((line, index) => {
    const isComment = COMMENT_LINE.test(line);
    const hasCall = !isComment && DIRECT_RESTART_CALL.test(line);
    DIRECT_RESTART_CALL.lastIndex = 0;
    if (!hasCall) return [];
    const declaringLine = lines.slice(0, index + 1).reverse().find((candidate) => METHOD_DECLARATION.test(candidate));
    const method = declaringLine?.match(METHOD_DECLARATION)?.[1] ?? '(outside a method)';
    return [`${relative(CORE_SOURCE_ROOT, path)}#${method}`];
  });
}

describe('every relaunch of a session goes through the reservation check', () => {
  it('has no production code that reopens or resumes a session outside reopen itself, reopenChecked, resumeAll, relaunchUnlessRefused and performRelaunch', () => {
    const callers = productionSourceFiles(CORE_SOURCE_ROOT).flatMap(directRestartCallers);
    const allowedCallers = METHODS_ALLOWED_TO_RESTART_A_SESSION.map((method) => `${SESSION_SERVICE_FILE}#${method}`);

    const unguardedCallers = callers.filter((caller) => !allowedCallers.includes(caller));

    expect(unguardedCallers).toEqual([]);
  });
});
