import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const DESKTOP_COPY_PATH = 'apps/desktop/src/app/core/error-copy.ts';
const TABLE_NAME = 'COPY_BY_CODE';

export interface DesktopCopy {
  code: string;
  what: string;
  fix?: string;
}

function unreadable(reason: string): never {
  throw new Error(`cannot read ${TABLE_NAME} from ${DESKTOP_COPY_PATH}: ${reason}`);
}

const propertiesOf = (literal: ts.Expression | undefined, owner: string): [string, ts.Expression][] => {
  if (!literal || !ts.isObjectLiteralExpression(literal)) unreadable(`${owner} is not an object literal`);
  return literal.properties.map((property) => {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) unreadable(`${owner} holds something other than a plain property`);
    return [property.name.text, property.initializer];
  });
};

const textOf = (expression: ts.Expression, owner: string): string =>
  ts.isStringLiteralLike(expression) ? expression.text : unreadable(`${owner} is not a string literal`);

function tableInitializer(): ts.Expression | undefined {
  const path = fileURLToPath(new URL(`../../${DESKTOP_COPY_PATH}`, import.meta.url));
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const declarations = source.statements.filter(ts.isVariableStatement).flatMap((statement) => [...statement.declarationList.declarations]);
  return declarations.find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === TABLE_NAME)?.initializer;
}

/** The generic copy of each code, read from the source of the desktop app: importing the module would load Angular. */
export function desktopCopy(): DesktopCopy[] {
  return propertiesOf(tableInitializer(), TABLE_NAME).map(([code, entry]) => {
    const fields = new Map(propertiesOf(entry, code));
    const what = fields.get('what');
    const fix = fields.get('fix');
    if (!what) unreadable(`${code} has no \`what\``);
    return { code, what: textOf(what, `${code}.what`), fix: fix && textOf(fix, `${code}.fix`) };
  });
}
