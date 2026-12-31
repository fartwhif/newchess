import { SQUARES } from "./display.js";

export type BoardSnapshot = Record<string, string | null>;

export interface LastMove {
  from: string;
  to: string;
}

export interface AnimatedPiece {
  from: string;
  to: string;
  piece: string;
  promotionTo?: string;
}

export interface BoardAnimation {
  moves: AnimatedPiece[];
  captured: string[];
}

function normalized(board: BoardSnapshot): BoardSnapshot {
  const out: BoardSnapshot = {};
  for (const name of SQUARES) out[name] = board[name] ?? null;
  return out;
}

function isPiece(value: string | null | undefined): value is string {
  return typeof value === "string" && value !== "blank" && value.includes("-");
}

function kindOf(piece: string): string {
  return piece.split("-")[0];
}

function colorOf(piece: string): string {
  return piece.split("-")[1];
}

function fileOf(name: string): number {
  return "abcdefgh".indexOf(name[0]);
}

function rankOf(name: string): number {
  return Number(name[1]);
}

function square(file: number, rank: number): string {
  return `${"abcdefgh"[file]}${rank}`;
}

function sameColor(a: string, b: string): boolean {
  return colorOf(a) === colorOf(b);
}

function oppositeColor(a: string, b: string): boolean {
  return isPiece(a) && isPiece(b) && colorOf(a) !== colorOf(b);
}

function sameBoard(a: BoardSnapshot, b: BoardSnapshot): boolean {
  return SQUARES.every((name) => a[name] === b[name]);
}

function changedSquares(before: BoardSnapshot, after: BoardSnapshot): string[] {
  return SQUARES.filter((name) => before[name] !== after[name]);
}

function capturedAt(board: BoardSnapshot, name: string): string | null {
  const value = board[name];
  return isPiece(value) ? value : null;
}

function makePlan(
  after: BoardSnapshot,
  expected: BoardSnapshot,
  moves: AnimatedPiece[],
  captured: string[],
): BoardAnimation | null {
  return sameBoard(expected, after) ? { moves, captured } : null;
}

/**
 * Return an animation only when the complete board diff is explained by the
 * server's last move. Null means snap; this function never decides chess
 * legality, check, results, or visibility.
 */
export function planBoardAnimation(
  oldBoard: BoardSnapshot,
  newBoard: BoardSnapshot,
  lastMove: LastMove | null,
): BoardAnimation | null {
  if (lastMove === null || lastMove.from === lastMove.to) return null;
  const before = normalized(oldBoard);
  const after = normalized(newBoard);
  const { from, to } = lastMove;
  const changed = changedSquares(before, after);
  if (changed.some((name) => before[name] === null || after[name] === null)) return null;

  const moving = before[from];
  const destination = after[to];
  if (!isPiece(moving) || !isPiece(destination) || after[from] !== "blank") return null;

  const movingKind = kindOf(moving);
  const destinationKind = kindOf(destination);
  const fileDistance = Math.abs(fileOf(to) - fileOf(from));
  const rankDistance = Math.abs(rankOf(to) - rankOf(from));
  const oldDestination = capturedAt(before, to);

  if (
    movingKind === "king" &&
    moving === destination &&
    fileDistance === 2 &&
    rankDistance === 0 &&
    oldDestination === null &&
    changed.length === 4
  ) {
    const direction = Math.sign(fileOf(to) - fileOf(from));
    const rookFrom = direction > 0 ? square(7, rankOf(from)) : square(0, rankOf(from));
    const rookTo = direction > 0 ? square(fileOf(to) - 1, rankOf(from)) : square(fileOf(to) + 1, rankOf(from));
    const rook = before[rookFrom];
    if (!isPiece(rook) || kindOf(rook) !== "rook" || !sameColor(moving, rook) || after[rookFrom] !== "blank" || after[rookTo] !== rook) return null;
    const expected: BoardSnapshot = { ...before };
    expected[from] = "blank";
    expected[to] = moving;
    expected[rookFrom] = "blank";
    expected[rookTo] = rook;
    return makePlan(after, expected, [
      { from, to, piece: moving },
      { from: rookFrom, to: rookTo, piece: rook },
    ], []);
  }

  if (
    movingKind === "pawn" &&
    moving === destination &&
    fileDistance === 1 &&
    rankDistance === 1 &&
    oldDestination === null &&
    changed.length === 3
  ) {
    const capturedFrom = square(fileOf(to), rankOf(from));
    const captured = before[capturedFrom];
    if (
      capturedFrom !== from &&
      capturedFrom !== to &&
      isPiece(captured) &&
      kindOf(captured) === "pawn" &&
      oppositeColor(moving, captured) &&
      after[capturedFrom] === "blank"
    ) {
      const expected: BoardSnapshot = { ...before };
      expected[from] = "blank";
      expected[to] = moving;
      expected[capturedFrom] = "blank";
      return makePlan(after, expected, [{ from, to, piece: moving }], [capturedFrom]);
    }
  }

  if (changed.length !== 2 || !changed.includes(from) || !changed.includes(to)) return null;
  if (oldDestination !== null && !oppositeColor(moving, oldDestination)) return null;

  const promotionRank = colorOf(moving) === "white" ? 8 : 1;
  if (movingKind === "pawn" && destinationKind !== "pawn" && sameColor(moving, destination) && rankOf(to) === promotionRank) {
    const expected: BoardSnapshot = { ...before };
    expected[from] = "blank";
    expected[to] = destination;
    return makePlan(after, expected, [{ from, to, piece: moving, promotionTo: destination }], oldDestination === null ? [] : [to]);
  }

  if (moving === destination) {
    const expected: BoardSnapshot = { ...before };
    expected[from] = "blank";
    expected[to] = moving;
    return makePlan(after, expected, [{ from, to, piece: moving }], oldDestination === null ? [] : [to]);
  }
  return null;
}
