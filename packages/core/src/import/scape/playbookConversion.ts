import {
  DEFAULT_PLAYBOOK_NAME, MAX_NAME_CHARS, OpenFleetError, PlaybookInputsSchema,
  type PlaybookCell, type PlaybookFlow, type PlaybookInputDeclaration,
} from '@openfleet/shared';
import { ZodError } from 'zod';
import { parsePlaybookCell } from '../../playbooks/cellParsing.js';
import { SECRET_NAME } from '../../playbooks/kernel/secretName.js';
import { assertNoRemovedInputIsRead, assertPlaybookIsSound } from '../../playbooks/playbookRules.js';
import { holdsALiteralCredential } from './literalCredentials.js';
import type { ScapePlaybook } from './scapeSource.js';

/** The columns of each imported table of one project, by table id. */
export type ImportedTables = ReadonlyMap<string, ReadonlySet<string>>;

export interface NativePlaybook {
  name: string;
  inputs: PlaybookInputDeclaration[];
  flow: PlaybookFlow;
  secretNames: string[];
}

export type PlaybookConversion = { cellKinds: string[] } & ({ native: NativePlaybook } | { notConvertedBecause: string });

type DocumentNode = Record<string, unknown> & { type?: unknown; children?: unknown };

/** The kinds a run executes: a bash command is never executed, and the other kinds have no runner. */
const CONVERTIBLE_KINDS: ReadonlySet<string> = new Set(['http', 'manual', 'readFromStore', 'writeToStore', 'waitFor', 'subPlaybook']);
const STEP_CELL_FIELDS = ['id', 'label', 'next', 'retry', 'timeoutSeconds', 'outputs'] as const;
const STEP_NODE_FIELDS: ReadonlySet<string> = new Set(['type', 'version', 'kind', 'args', 'outputCache', ...STEP_CELL_FIELDS]);
/** `secrets` carries what the document declares about secrets: it is never read. */
const INPUTS_NODE_FIELDS: ReadonlySet<string> = new Set(['type', 'version', 'inputs', 'secrets']);
/** The fields of a cell that its arguments may not set; a waitFor alone carries its timeout in its arguments. */
const FIELDS_ARGS_MAY_NOT_SET = ['kind', 'id', 'label', 'next', 'retry', 'outputs'];
const PRINTABLE_IDENTIFIER = /^[A-Za-z_-]{1,32}$/;

class Unconvertible extends Error {}

/** A kind or a field name comes from the source document: only a plain identifier is ever printed. */
const printable = (value: unknown): string => (typeof value === 'string' && PRINTABLE_IDENTIFIER.test(value) ? value : 'other');

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function nodesOf(node: unknown): DocumentNode[] {
  if (!isRecord(node)) return [];
  const children = Array.isArray(node.children) ? node.children : [];
  return [node as DocumentNode, ...children.flatMap(nodesOf)];
}

function documentNodesOf(playbook: ScapePlaybook): DocumentNode[] {
  try {
    return nodesOf((JSON.parse(playbook.lexicalContent) as { root?: unknown }).root);
  } catch {
    return [];
  }
}

function assertOnlyKnownFields(node: DocumentNode, known: ReadonlySet<string>, nodeName: string): void {
  const unknownField = Object.keys(node).find((field) => !known.has(field));
  if (unknownField !== undefined) throw new Unconvertible(`unknown ${nodeName} field ${printable(unknownField)}`);
}

function cellOf(step: DocumentNode, position: number): PlaybookCell {
  const { kind } = step;
  if (typeof kind !== 'string' || !CONVERTIBLE_KINDS.has(kind)) throw new Unconvertible(`unsupported cell kind ${printable(step.kind)}`);
  assertOnlyKnownFields(step, STEP_NODE_FIELDS, 'playbook step');
  if (!isRecord(step.args)) throw new Unconvertible('step without arguments');
  const forbiddenInArgs = kind === 'waitFor' ? FIELDS_ARGS_MAY_NOT_SET : [...FIELDS_ARGS_MAY_NOT_SET, 'timeoutSeconds'];
  const misplaced = forbiddenInArgs.find((field) => field in (step.args as Record<string, unknown>));
  if (misplaced !== undefined) throw new Unconvertible(`unknown ${kind} argument ${misplaced}`);
  const cellFields = STEP_CELL_FIELDS.map((field) => [field, step[field]] as const).filter(([, value]) => value !== undefined && value !== null && value !== '');
  try {
    return parsePlaybookCell({ id: `c${position + 1}`, ...step.args, ...Object.fromEntries(cellFields), kind });
  } catch (error) {
    const isRefusal = error instanceof OpenFleetError || error instanceof ZodError;
    if (isRefusal) throw new Unconvertible(`invalid ${kind} cell`);
    throw error;
  }
}

function inputsOf(inputsNodes: DocumentNode[]): PlaybookInputDeclaration[] {
  const declarations = inputsNodes.flatMap((node) => {
    assertOnlyKnownFields(node, INPUTS_NODE_FIELDS, 'playbook inputs');
    return Array.isArray(node.inputs) ? (node.inputs as unknown[]) : [];
  });
  const typed = declarations.map((declaration) => (isRecord(declaration) ? { type: 'string', ...declaration } : declaration));
  const parsed = PlaybookInputsSchema.safeParse(typed);
  if (!parsed.success) throw new Unconvertible('invalid inputs');
  return parsed.data;
}

/** The names the secrets column declares; undefined when the column is not JSON. The parse error is dropped: it quotes the column. */
export function declaredSecretNamesOf(playbook: ScapePlaybook): string[] | undefined {
  try {
    const declarations: unknown = JSON.parse(playbook.secrets);
    return Array.isArray(declarations) ? declarations.filter((name): name is string => typeof name === 'string') : [];
  } catch {
    return undefined;
  }
}

const columnNamesOf = (cell: Extract<PlaybookCell, { kind: 'readFromStore' | 'writeToStore' }>): string[] => {
  if (cell.kind === 'writeToStore') return [...Object.keys(cell.rowMappings), ...(cell.naturalKeyColumnID === undefined ? [] : [cell.naturalKeyColumnID])];
  return [...(cell.columns ?? []), cell.whereColumnID, cell.sortColumnID].filter((column): column is string => column !== undefined);
};

function assertStoreCellsReachImportedTables(cells: PlaybookCell[], tables: ImportedTables): void {
  for (const cell of cells) {
    if (cell.kind !== 'readFromStore' && cell.kind !== 'writeToStore') continue;
    const columns = tables.get(cell.storeID);
    if (columns === undefined) throw new Unconvertible('table not imported');
    if (!columnNamesOf(cell).every((column) => columns.has(column))) throw new Unconvertible('column not imported');
  }
}

const isUnknownNode = ({ type }: DocumentNode): boolean => {
  if (type === undefined) return false;
  if (typeof type !== 'string') return true;
  return type.startsWith('playbook-') && type !== 'playbook-step' && type !== 'playbook-inputs';
};

interface NativePlaybookSource {
  playbook: ScapePlaybook;
  nodes: DocumentNode[];
  tables: ImportedTables;
  /** The inputs the stored playbook declares; none for a playbook not stored yet, null when they cannot be read. */
  storedInputs: readonly PlaybookInputDeclaration[] | null;
}

function nativePlaybookOf({ playbook, nodes, tables, storedInputs }: NativePlaybookSource): NativePlaybook {
  if (storedInputs === null) throw new Unconvertible('unreadable stored playbook');
  if (nodes.length === 0) throw new Unconvertible('unreadable document');
  const unknownNode = nodes.find(isUnknownNode);
  if (unknownNode !== undefined) throw new Unconvertible(`unknown node ${printable(unknownNode.type)}`);
  const steps = nodes.filter((node) => node.type === 'playbook-step');
  if (steps.length === 0) throw new Unconvertible('no step');
  const flow = { cells: steps.map(cellOf) };
  const inputs = inputsOf(nodes.filter((node) => node.type === 'playbook-inputs'));
  const document = JSON.stringify({ inputs, flow });
  const isMissingStepIds = steps.some((step) => step.id === undefined);
  if (isMissingStepIds && document.includes('steps.')) throw new Unconvertible('step reference without step ids');
  if (holdsALiteralCredential({ document, cells: flow.cells })) throw new Unconvertible('literal credential');
  assertStoreCellsReachImportedTables(flow.cells, tables);
  const referencedSecretNames = soundSecretNamesOf({ inputs, flow }, storedInputs);
  const declaredSecretNames = declaredSecretNamesOf(playbook);
  if (declaredSecretNames === undefined) throw new Unconvertible('invalid secrets');
  const secretNames = [...new Set([...declaredSecretNames, ...referencedSecretNames])].sort();
  if (!secretNames.every((name) => SECRET_NAME.test(name))) throw new Unconvertible('invalid secret name');
  const name = playbook.name?.trim().slice(0, MAX_NAME_CHARS) || DEFAULT_PLAYBOOK_NAME;
  return { name, inputs, flow, secretNames };
}

/** The checks every save makes; the refusal keeps its code only, since its message can quote the document. */
function soundSecretNamesOf(document: { inputs: PlaybookInputDeclaration[]; flow: PlaybookFlow }, storedInputs: readonly PlaybookInputDeclaration[]): string[] {
  try {
    assertNoRemovedInputIsRead(storedInputs, document);
    return assertPlaybookIsSound(document).secretNames;
  } catch (error) {
    if (error instanceof OpenFleetError) throw new Unconvertible(`refused: ${error.code}`);
    throw error;
  }
}

/** Converts a Scape playbook when every cell of it has a native form; else says why it stays archived only. */
export function convertPlaybook({ playbook, tables, storedInputs }: Omit<NativePlaybookSource, 'nodes'>): PlaybookConversion {
  const nodes = documentNodesOf(playbook);
  const cellKinds = nodes.filter((node) => node.type === 'playbook-step').map((step) => printable(step.kind));
  try {
    return { cellKinds, native: nativePlaybookOf({ playbook, nodes, tables, storedInputs }) };
  } catch (error) {
    if (error instanceof Unconvertible) return { cellKinds, notConvertedBecause: error.message };
    throw error;
  }
}
