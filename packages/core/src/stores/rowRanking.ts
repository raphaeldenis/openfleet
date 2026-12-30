export interface RankedRow { id: string; rank: number | undefined }
export interface RankWrite { rowId: string; rank: number }
/** The row the moved row goes next to; with neither, it goes to the end. */
export interface RowNeighbor { beforeRowId?: string | undefined; afterRowId?: string | undefined }

/** `rows` without the moved row, with the moved row back in at the place the neighbor names. */
function rowsInNewOrder(rows: RankedRow[], movedRow: RankedRow, { beforeRowId, afterRowId }: RowNeighbor): RankedRow[] {
  const otherRows = rows.filter((row) => row.id !== movedRow.id);
  const indexOfRow = (rowId: string) => otherRows.findIndex((row) => row.id === rowId);
  const newIndex = beforeRowId !== undefined ? indexOfRow(beforeRowId) : afterRowId !== undefined ? indexOfRow(afterRowId) + 1 : otherRows.length;
  return [...otherRows.slice(0, newIndex), movedRow, ...otherRows.slice(newIndex)];
}

/** A rank that sorts strictly between the two neighbors, or undefined when there is none. Unranked rows sort after every ranked row. */
function rankBetween(previous: RankedRow | undefined, next: RankedRow | undefined): number | undefined {
  const followsUnrankedRow = previous !== undefined && previous.rank === undefined;
  if (followsUnrankedRow) return undefined;
  const lower = previous?.rank;
  const upper = next?.rank;
  const rank = lower === undefined ? (upper === undefined ? 1 : upper - 1) : upper === undefined ? lower + 1 : (lower + upper) / 2;
  const isAboveLower = lower === undefined || lower < rank;
  const isBelowUpper = upper === undefined || rank < upper;
  return isAboveLower && isBelowUpper ? rank : undefined;
}

/**
 * The ranks to write so that `movedRowId` sits next to its neighbor. `rows` are in their current order.
 * Only the moved row is written when a rank fits between its new neighbors; otherwise the rows are numbered 1..n.
 */
export function rankWritesFor(rows: RankedRow[], { movedRowId, ...neighbor }: RowNeighbor & { movedRowId: string }): RankWrite[] {
  const movedRow = rows.find((row) => row.id === movedRowId)!;
  const newOrder = rowsInNewOrder(rows, movedRow, neighbor);
  const isAlreadyThere = newOrder.every((row, index) => row.id === rows[index]!.id);
  if (isAlreadyThere) return [];

  const newIndex = newOrder.indexOf(movedRow);
  const rank = rankBetween(newOrder[newIndex - 1], newOrder[newIndex + 1]);
  if (rank !== undefined) return [{ rowId: movedRowId, rank }];

  return newOrder.flatMap((row, index) => (row.rank === index + 1 ? [] : [{ rowId: row.id, rank: index + 1 }]));
}
