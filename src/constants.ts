// The board vocabulary: the same dashed spellings the retired store used as its
// column values, kept as the chess module's piece names. Nothing outside the
// chess module may re-derive the square list or the piece vocabulary, and
// nothing outside src/chess/ interprets these names (the platform carries them
// opaquely, which is what lets a second game module plug in).
//
// The old PHP/MySQL enum column types are gone: Prisma 6 on SQLite rejects
// @@map on an enum value containing "-" and cannot carry a native enum, so the
// board is JSON inside `series.state` and the 13 names are enforced by
// src/chess/rules.ts, which is the only code that reads them.

export type PieceTypeWire =
  | 'rook-white' | 'knight-white' | 'bishop-white' | 'queen-white' | 'king-white' | 'pawn-white'
  | 'rook-black' | 'knight-black' | 'bishop-black' | 'queen-black' | 'king-black' | 'pawn-black'
  | 'blank';

/** The 64 board coordinates in file-major order (a1..a8, b1..b8, ... h7, h8):
 *  the old store's column order, op=board's key order, and the chess module's
 *  `board` array order - idx = fileIndex * 8 + (rank - 1), so a1=0 and h8=63. */
export type Square =
  | 'a1' | 'a2' | 'a3' | 'a4' | 'a5' | 'a6' | 'a7' | 'a8'
  | 'b1' | 'b2' | 'b3' | 'b4' | 'b5' | 'b6' | 'b7' | 'b8'
  | 'c1' | 'c2' | 'c3' | 'c4' | 'c5' | 'c6' | 'c7' | 'c8'
  | 'd1' | 'd2' | 'd3' | 'd4' | 'd5' | 'd6' | 'd7' | 'd8'
  | 'e1' | 'e2' | 'e3' | 'e4' | 'e5' | 'e6' | 'e7' | 'e8'
  | 'f1' | 'f2' | 'f3' | 'f4' | 'f5' | 'f6' | 'f7' | 'f8'
  | 'g1' | 'g2' | 'g3' | 'g4' | 'g5' | 'g6' | 'g7' | 'g8'
  | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'h7' | 'h8';

export const TYPES: readonly PieceTypeWire[] = [
  'rook-white',
  'knight-white',
  'bishop-white',
  'queen-white',
  'king-white',
  'pawn-white',
  'rook-black',
  'knight-black',
  'bishop-black',
  'queen-black',
  'king-black',
  'pawn-black',
  'blank',
];

export const SQUARES: readonly Square[] = [
  'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8',
  'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8',
  'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8',
  'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8',
  'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8',
  'g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8',
];

const SQUARE_SET = new Set<string>(SQUARES);
const TYPE_SET = new Set<string>(TYPES);

/** Is `s` one of the 64 coordinates? */
export function isSquare(s: string): boolean {
  return SQUARE_SET.has(s);
}

/** Is `s` one of the 13 wire piece names? */
export function isPieceWire(s: string): boolean {
  return TYPE_SET.has(s);
}

/** The standard start position, keyed by coordinate. White plays ranks 1-2
 *  toward rank 8. */
export const DEFAULT_BOARD: Record<Square, PieceTypeWire> = {
  a1: "rook-white",
  a2: "pawn-white",
  a3: "blank",
  a4: "blank",
  a5: "blank",
  a6: "blank",
  a7: "pawn-black",
  a8: "rook-black",
  b1: "knight-white",
  b2: "pawn-white",
  b3: "blank",
  b4: "blank",
  b5: "blank",
  b6: "blank",
  b7: "pawn-black",
  b8: "knight-black",
  c1: "bishop-white",
  c2: "pawn-white",
  c3: "blank",
  c4: "blank",
  c5: "blank",
  c6: "blank",
  c7: "pawn-black",
  c8: "bishop-black",
  d1: "queen-white",
  d2: "pawn-white",
  d3: "blank",
  d4: "blank",
  d5: "blank",
  d6: "blank",
  d7: "pawn-black",
  d8: "queen-black",
  e1: "king-white",
  e2: "pawn-white",
  e3: "blank",
  e4: "blank",
  e5: "blank",
  e6: "blank",
  e7: "pawn-black",
  e8: "king-black",
  f1: "bishop-white",
  f2: "pawn-white",
  f3: "blank",
  f4: "blank",
  f5: "blank",
  f6: "blank",
  f7: "pawn-black",
  f8: "bishop-black",
  g1: "knight-white",
  g2: "pawn-white",
  g3: "blank",
  g4: "blank",
  g5: "blank",
  g6: "blank",
  g7: "pawn-black",
  g8: "knight-black",
  h1: "rook-white",
  h2: "pawn-white",
  h3: "blank",
  h4: "blank",
  h5: "blank",
  h6: "blank",
  h7: "pawn-black",
  h8: "rook-black",
};
