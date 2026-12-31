import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenFleetError } from '@openfleet/shared';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { describeError } from './describeError.js';

const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HINT_SOURCES = ['hint property', 'HINT constant', 'WorktreeError', 'fallback', 'refuse', 'invalidBody', 'badOutput'] as const;
type HintSource = (typeof HINT_SOURCES)[number];
interface HintExpression { source: HintSource; expression: ts.Expression | undefined }

/** The position of the hint among the arguments of each constructor or helper that takes it unnamed. */
const HINT_POSITION_BY_CALLEE = { WorktreeError: 2, refuse: 2, invalidBody: 1, badOutput: 0 } as const satisfies Partial<Record<HintSource, number>>;

const productionFiles = readdirSync(SOURCE_ROOT, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  .map((file) => join(SOURCE_ROOT, file));

const isHintProperty = (node: ts.Node): node is ts.PropertyAssignment => ts.isPropertyAssignment(node) && node.name.getText() === 'hint';
const isHintConstant = (node: ts.Node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && /HINT$/.test(node.name.getText());
const isFallback = (node: ts.Expression): node is ts.BinaryExpression => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
const isCalleeTakingAHint = (name: string): name is keyof typeof HINT_POSITION_BY_CALLEE => Object.hasOwn(HINT_POSITION_BY_CALLEE, name);

function hintExpressionOf(node: ts.Node): HintExpression | undefined {
  if (isHintProperty(node)) {
    const { initializer } = node;
    return isFallback(initializer) ? { source: 'fallback', expression: initializer.right } : { source: 'hint property', expression: initializer };
  }
  if (isHintConstant(node)) return { source: 'HINT constant', expression: node.initializer };
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) return positionalHintOf(node);
  return undefined;
}

function positionalHintOf(call: ts.CallExpression | ts.NewExpression): HintExpression | undefined {
  const callee = call.expression.getText();
  return isCalleeTakingAHint(callee) ? { source: callee, expression: call.arguments?.[HINT_POSITION_BY_CALLEE[callee]] } : undefined;
}

/** The hints written as fixed text; one built from values at run time has no length to read here. */
function writtenHintsOf(path: string): Array<{ source: HintSource; location: string; hint: string }> {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const hints: Array<{ source: HintSource; location: string; hint: string }> = [];
  const visit = (node: ts.Node): void => {
    const found = hintExpressionOf(node);
    if (found?.expression && ts.isStringLiteralLike(found.expression)) {
      const line = file.getLineAndCharacterOfPosition(found.expression.getStart()).line + 1;
      hints.push({ source: found.source, location: `${relative(SOURCE_ROOT, path)}:${line}`, hint: found.expression.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hints;
}

const isCutForTheCaller = (hint: string): boolean => describeError(new OpenFleetError('row_cap', 'full.', { hint })).hint !== hint;

describe('the hints written in the daemon sources', () => {
  const writtenHints = productionFiles.flatMap(writtenHintsOf);

  it.each(HINT_SOURCES)('are read from every way of writing one: %s', (source) => {
    expect(writtenHints.filter((written) => written.source === source)).not.toHaveLength(0);
  });

  it('include the one of a stopped worktree add', () => {
    expect(writtenHints.map(({ hint }) => hint)).toContainEqual(expect.stringContaining('If git refuses, never force'));
  });

  it('reach the caller whole', () => {
    const cutHints = writtenHints.filter(({ hint }) => isCutForTheCaller(hint));

    expect(cutHints.map(({ location, hint }) => `${location} (${Array.from(hint).length})`)).toEqual([]);
  });
});
