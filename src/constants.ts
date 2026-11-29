// Ported verbatim from webchess2's dist/constants.php: same names, same values, same
// order. $TYPES' order is the order the old MySQL enum DDL declared and the order
// $TYPE_ORDINALS is keyed in, so the ordinal semantics in the 2024 dump keep meaning.
//
// The dashed spellings below ARE the wire format and, on SQLite, the stored values:
// the schema keeps the square columns as plain String because Prisma 6.19.3 cannot map
// an enum value to a name containing "-" and SQLite cannot carry the old
// enum('rook-white',...) type. This file is the single source of truth for that format;
// no other module may re-derive the square list or the piece vocabulary.

export type PieceTypeWire =
  | 'rook-white' | 'knight-white' | 'bishop-white' | 'queen-white' | 'king-white' | 'pawn-white'
  | 'rook-black' | 'knight-black' | 'bishop-black' | 'queen-black' | 'king-black' | 'pawn-black'
  | 'blank';

/** The 64 board coordinates in file-major order (a1..a8, b1..b8, ...): the order the
 *  old INSERTs listed its columns in and the order op=board's JSON keys go out in. */
export type Square =
  | 'a1' | 'a2' | 'a3' | 'a4' | 'a5' | 'a6' | 'a7' | 'a8'
  | 'b1' | 'b2' | 'b3' | 'b4' | 'b5' | 'b6' | 'b7' | 'b8'
  | 'c1' | 'c2' | 'c3' | 'c4' | 'c5' | 'c6' | 'c7' | 'c8'
  | 'd1' | 'd2' | 'd3' | 'd4' | 'd5' | 'd6' | 'd7' | 'd8'
  | 'e1' | 'e2' | 'e3' | 'e4' | 'e5' | 'e6' | 'e7' | 'e8'
  | 'f1' | 'f2' | 'f3' | 'f4' | 'f5' | 'f6' | 'f7' | 'f8'
  | 'g1' | 'g2' | 'g3' | 'g4' | 'g5' | 'g6' | 'g7' | 'g8'
  | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'h7' | 'h8';

export const COLUMNS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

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

/**
 * A verbatim port of $TYPE_ORDINALS. Documentation plus the 2024 dump importer's key,
 * not a runtime dependency of the server: MySQL stored enums by label, so mysqldump's
 * rows already carry the wire spelling and need no translation.
 */
export const TYPE_ORDINALS: Record<PieceTypeWire, number> = {
  'rook-white': 1,
  'knight-white': 2,
  'bishop-white': 3,
  'queen-white': 4,
  'king-white': 5,
  'pawn-white': 6,
  'rook-black': 7,
  'knight-black': 8,
  'bishop-black': 9,
  'queen-black': 10,
  'king-black': 11,
  'pawn-black': 12,
  'blank': 13,
};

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

export const VALID_ID_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const SQUARE_SET = new Set<string>(SQUARES);
const TYPE_SET = new Set<string>(TYPES);

/** Is `s` one of the 64 coordinates? */
export function isSquare(s: string): boolean {
  return SQUARE_SET.has(s);
}

/** Is `s` one of the 13 stored/wire piece names? */
export function isPieceWire(s: string): boolean {
  return TYPE_SET.has(s);
}

/** A 65-key row for prisma.board.create: the 64 squares plus stageId. */
export type BoardRow = Record<Square, string> & { stageId: string };

/** $DEFAULT_BOARD_SQL's VALUES block, decoded through TYPE_ORDINALS: the standard
 *  start position. Written down once; seeding and op=reset both use it. */
export const DEFAULT_BOARD: Record<Square, PieceTypeWire> = {
  a1  : "rook-white",
  a2  : "pawn-white",
  a3  : "blank",
  a4  : "blank",
  a5  : "blank",
  a6  : "blank",
  a7  : "pawn-black",
  a8  : "rook-black",
  b1  : "knight-white",
  b2  : "pawn-white",
  b3  : "blank",
  b4  : "blank",
  b5  : "blank",
  b6  : "blank",
  b7  : "pawn-black",
  b8  : "knight-black",
  c1  : "bishop-white",
  c2  : "pawn-white",
  c3  : "blank",
  c4  : "blank",
  c5  : "blank",
  c6  : "blank",
  c7  : "pawn-black",
  c8  : "bishop-black",
  d1  : "queen-white",
  d2  : "pawn-white",
  d3  : "blank",
  d4  : "blank",
  d5  : "blank",
  d6  : "blank",
  d7  : "pawn-black",
  d8  : "queen-black",
  e1  : "king-white",
  e2  : "pawn-white",
  e3  : "blank",
  e4  : "blank",
  e5  : "blank",
  e6  : "blank",
  e7  : "pawn-black",
  e8  : "king-black",
  f1  : "bishop-white",
  f2  : "pawn-white",
  f3  : "blank",
  f4  : "blank",
  f5  : "blank",
  f6  : "blank",
  f7  : "pawn-black",
  f8  : "bishop-black",
  g1  : "knight-white",
  g2  : "pawn-white",
  g3  : "blank",
  g4  : "blank",
  g5  : "blank",
  g6  : "blank",
  g7  : "pawn-black",
  g8  : "knight-black",
  h1  : "rook-white",
  h2  : "pawn-white",
  h3  : "blank",
  h4  : "blank",
  h5  : "blank",
  h6  : "blank",
  h7  : "pawn-black",
  h8  : "rook-black",
};

/** The start position under a given version id, ready to hand to prisma.board.create. */
export function defaultBoard(stageId: string): BoardRow {
  return { ...DEFAULT_BOARD, stageId };
}
