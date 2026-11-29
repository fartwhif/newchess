import { prisma } from "./db";
import { SQUARES, type Square } from "./constants";

/** What the `board` op answers: the newest version, its board and its move details. */
export interface BoardPayload {
  stageId: string;
  board: Record<string, string>;
  detail: { coords: string; detail: unknown }[];
}

/**
 * Newest row of `board` (the version chain's head), or null when the table is empty.
 * `id` comes back as a BigInt through Prisma; only `stageId` and the 64 square columns are
 * read, so it is never inspected here.
 */
export async function latestBoardRow(): Promise<Record<string, unknown> | null> {
  const rows = await prisma.board.findMany({ orderBy: { id: "desc" }, take: 1 });
  return rows[0] ?? null;
}

/** The 64 squares of one board row, in a1..h8 order, as stored (already wire spellings). */
export function squaresFromRow(row: Record<string, unknown>): Record<Square, string> {
  const board = {} as Record<Square, string>;
  for (const s of SQUARES) {
    board[s] = String(row[s]);
  }
  return board;
}

/**
 * Build the `op=board` payload.
 *
 * `board` is the 64 squares in file-major order; `detail` is one `{coords, detail}` entry
 * per non-null `boarddetail` column of the same stageId row, in the same square order,
 * with the stored JSON text parsed. A value that no longer parses is skipped with a log
 * rather than emitted: the old server interpolated whatever was in the column straight
 * into this JSON and, in that state, produced output `JSON.parse` would have rejected.
 */
export async function buildBoardPayload(): Promise<BoardPayload | null> {
  const row = await latestBoardRow();
  if (!row) {
    return null;
  }
  const stageId = String(row.stageId);
  const board = squaresFromRow(row);

  const detailRow = await prisma.boardDetail.findFirst({
    where: { stageId },
    orderBy: { id: "desc" },
  });

  const detail: { coords: string; detail: unknown }[] = [];
  if (detailRow) {
    for (const s of SQUARES) {
      const raw = (detailRow as Record<string, unknown>)[s];
      if (raw === null || raw === undefined) {
        continue;
      }
      try {
        detail.push({ coords: s, detail: JSON.parse(String(raw)) });
      } catch {
        console.log(`listener board: skipped unparseable detail on ${s}`);
      }
    }
  }

  return { stageId, board, detail };
}
