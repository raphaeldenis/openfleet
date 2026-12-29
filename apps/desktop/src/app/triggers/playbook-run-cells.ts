import { escapedControlsDeep, escapedControlsOf } from '@openfleet/shared';
import type { PlaybookRunView, PlaybookView } from '../core/playbook-trigger-views';

/** One line of the result of a run: a step it executed, or a cell it did not reach. */
export interface CellResult {
  key: string;
  label: string;
  status: string;
  errorCode: string | null;
  output: string | undefined;
}

const outputTextOf = (output: unknown): string | undefined => (output === null ? undefined : JSON.stringify(escapedControlsDeep(output), null, 2));

/**
 * The steps of a run in the order it executed them.
 * A run of the current revision names each after its cell and also lists the cells it did not reach.
 * The cells of another revision are unknown here, so its steps are named by their id.
 */
export function cellResultsOf({ run, playbook }: { run: PlaybookRunView; playbook: PlaybookView }): CellResult[] {
  const labelByCellId = new Map(playbook.flow.cells.map((cell) => [cell.id, cell.label ?? cell.id]));
  const isCurrentRevision = run.playbookRev === playbook.contentRev;
  const nameOf = (cellId: string) => escapedControlsOf((isCurrentRevision ? labelByCellId.get(cellId) : undefined) ?? cellId);
  const executed = run.steps.map((step) => ({ key: `step-${step.seq}`, label: nameOf(step.stepId), status: step.status, errorCode: step.errorCode, output: outputTextOf(step.output) }));
  if (!isCurrentRevision) return executed;
  const executedCellIds = new Set(run.steps.map((step) => step.stepId));
  const unreached = playbook.flow.cells
    .filter((cell) => !executedCellIds.has(cell.id))
    .map((cell) => ({ key: `cell-${cell.id}`, label: nameOf(cell.id), status: 'not run', errorCode: null, output: undefined }));
  return [...executed, ...unreached];
}
