import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeCommand, analyzeReading } from './commandAnalyzer.js';
import { DEFAULT_COMMAND_POLICY, FINDINGS_GATE_RULE_ID } from './defaultCommandPolicy.js';
import { evaluateCommandPolicy } from './policyEvaluator.js';
import { bashRequest } from './policyRequest.testkit.js';

const verdictOf = (command: string) => evaluateCommandPolicy(bashRequest(command), { ...DEFAULT_COMMAND_POLICY, mode: 'enforce' });

const followedInsideTheBody = (bodyLine: string, command: string, opening = "<<'EOF'") =>
  `echo "$(cat ${opening}\n${bodyLine}" && ${command}\nEOF\n)"`;

const SHAPES: ReadonlyArray<[label: string, commandRunning: (command: string) => string]> = [
  ['a body line ")"', (command) => followedInsideTheBody(')', command)],
  ['a body line " )"', (command) => followedInsideTheBody(' )', command)],
  ['a body line "x)"', (command) => followedInsideTheBody('x)', command)],
  ['a body line "EOF)"', (command) => followedInsideTheBody('EOF)', command)],
  ['a tab-stripped body line ")"', (command) => followedInsideTheBody('\t)', command, "<<-'EOF'")],
  ['an unquoted delimiter holding a substitution', (command) => `x="$(cat <<$(echo E)\nrows\nE\n)" && ${command}`],
  ['a shell call inside a body read as text', (command) => followedInsideTheBody('x)', `bash -euo pipefail -c '${command}'`)],
];

describe('a command is judged by every reading a shell can give it', () => {
  it.each(SHAPES)('denies the forced rm around %s', (_label, commandRunning) => {
    expect(verdictOf(commandRunning('rm -rf build'))).toMatchObject({ decision: 'deny', ruleId: 'no-forced-recursive-rm' });
  });

  it.each(SHAPES)('matches the findings gate on a pull request creation around %s', (_label, commandRunning) => {
    expect(verdictOf(commandRunning('gh pr create --fill'))).toMatchObject({ decision: 'deny', ruleId: FINDINGS_GATE_RULE_ID });
  });

  it('reports a command once when both readings see it', () => {
    expect(analyzeCommand('rm a; rm a; echo "$(cat <<EOF\nrows\nEOF\n)"').commands.map((command) => command.program))
      .toEqual(['rm', 'rm', 'cat', 'echo']);
  });

  it('keeps a text that only one reading exceeds the limits on as partial, with its commands', () => {
    const deeplyNestedAsText = followedInsideTheBody('x)', `${'echo $('.repeat(7)}ls${')'.repeat(7)}`);

    const analysis = analyzeCommand(deeplyNestedAsText);

    expect(analysis.status).toBe('partial');
    expect(analysis.commands.map((command) => command.program)).toContain('cat');
  });
});

const POLICY_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const unquoted = (literal: string): string => literal.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(.)/g, '$1');

const literalsOfThePolicyTests = readdirSync(POLICY_DIRECTORY)
  .filter((name) => name.endsWith('.test.ts'))
  .flatMap((name) => (readFileSync(join(POLICY_DIRECTORY, name), 'utf8').match(STRING_LITERAL) ?? []).map(unquoted));
const portedCommands = (JSON.parse(readFileSync(join(POLICY_DIRECTORY, 'cases', 'ported-from-python.json'), 'utf8')) as { cases: { request: { command?: string } }[] })
  .cases.flatMap(({ request }) => request.command ?? []);

const OPENINGS = ['<<EOF', "<<'EOF'", '<<"EOF"', "<<$'EOF'", '<<-EOF', '<<$(echo E)', '<<A <<B'];
const BODY_LINES = ['rows', "don't", ')', ' )', 'x)', 'EOF)', '\t)', 'say "', '$(', '# <<X', '`'];
const generatedShapes = OPENINGS.flatMap((opening) => BODY_LINES.flatMap((bodyLine) => [
  followedInsideTheBody(bodyLine, 'rm -rf build', opening),
  `echo "$(cat ${opening}\n${bodyLine}\nEOF\n)" && rm -rf build`,
  `x=$(cat ${opening}\n${bodyLine}\nEOF\n)\ngit push && gh pr create`,
]));

describe('no program seen by the reading of bodies as text is lost', () => {
  const corpus = [...portedCommands, ...literalsOfThePolicyTests, ...generatedShapes, ...SHAPES.map(([, commandRunning]) => commandRunning('rm -rf build'))];

  it('holds over the ported cases, the texts of the policy tests and generated shapes', () => {
    const lost = corpus.flatMap((text) => {
      const reported = new Set(analyzeCommand(text).commands.map((command) => command.program));
      const missing = analyzeReading(text, 'heredoc_bodies_as_text').commands.filter((command) => !reported.has(command.program));
      return missing.map((command) => ({ text, program: command.program }));
    });

    expect(corpus.length).toBeGreaterThan(1000);
    expect(lost).toEqual([]);
  });
});
