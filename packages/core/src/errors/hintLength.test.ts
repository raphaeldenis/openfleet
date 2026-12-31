import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenFleetError } from '@openfleet/shared';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { describeError } from './describeError.js';

const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));
// The third argument of `new WorktreeError(code, message, hint)`.
const WORKTREE_ERROR_HINT_POSITION = 2;

const productionFiles = readdirSync(SOURCE_ROOT, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  .map((file) => join(SOURCE_ROOT, file));

const isHintProperty = (node: ts.Node): node is ts.PropertyAssignment => ts.isPropertyAssignment(node) && node.name.getText() === 'hint';
const isHintConstant = (node: ts.Node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && /HINT$/.test(node.name.getText());
const isWorktreeError = (node: ts.Node): node is ts.NewExpression => ts.isNewExpression(node) && node.expression.getText() === 'WorktreeError';

function hintExpressionOf(node: ts.Node): ts.Expression | undefined {
  if (isHintProperty(node) || isHintConstant(node)) return node.initializer;
  if (isWorktreeError(node)) return node.arguments?.[WORKTREE_ERROR_HINT_POSITION];
  return undefined;
}

/** The hints written as fixed text; one built from values at run time has no length to read here. */
function writtenHintsOf(path: string): Array<{ location: string; hint: string }> {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const hints: Array<{ location: string; hint: string }> = [];
  const visit = (node: ts.Node): void => {
    const expression = hintExpressionOf(node);
    if (expression && ts.isStringLiteralLike(expression)) {
      const line = source.getLineAndCharacterOfPosition(expression.getStart()).line + 1;
      hints.push({ location: `${relative(SOURCE_ROOT, path)}:${line}`, hint: expression.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hints;
}

const isCutForTheCaller = (hint: string): boolean => describeError(new OpenFleetError('row_cap', 'full.', { hint })).hint !== hint;

describe('the hints written in the daemon sources', () => {
  const writtenHints = productionFiles.flatMap(writtenHintsOf);

  it('include the one of a stopped worktree add', () => {
    expect(writtenHints.map(({ hint }) => hint)).toContainEqual(expect.stringContaining('If git refuses, never force'));
  });

  it('reach the caller whole', () => {
    const cutHints = writtenHints.filter(({ hint }) => isCutForTheCaller(hint));

    expect(cutHints.map(({ location, hint }) => `${location} (${Array.from(hint).length})`)).toEqual([]);
  });
});
