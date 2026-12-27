import { DEFAULT_BOARD, SQUARES } from "../constants.js";

/**
 * The chess rules: the only place a board position is produced from another one.
 *
 * Dependency-free by contract - no DOM, no express, no prisma, no Date -
 * because `npm test` runs this file from plain Node and perft (depth 4 =
 * 197 281 positions) is what proves the generator. That contract is also why
 * the clocks live in the state but are never read here: a rule may not depend
 * on what time it is.
 *
 * Board representation, decided once: `board` is 64 wire names in file-major
 * order, `idx = fileIndex * 8 + (rank - 1)` - a1=0, a2=1, … a8=7, b1=8 … h8=63.
 * That is exactly constants.ts's `SQUARES` order, so a coordinate-keyed map
 * parses straight into the array with no transpose. The wire spellings are used
 * directly (no alias table): a piece's colour is its suffix, `blank` marks an
 * empty square, and white plays from ranks 1-2 toward rank 8, matching
 * `DEFAULT_BOARD`.
 */

export type Side = "white" | "black";

export interface GameState {
  board: string[];
  turn: Side;
  /** A subset of "KQkq", always in that order; "" when no rights remain. */
  castling: string;
  /** The square an en-passant capture may land on, or null. */
  epTarget: string | null;
  /** Plies since the last capture or pawn advance. */
  halfmove: number;
  /** 1-based move number; increments after black's move. */
  fullmove: number;
  /** Remaining milliseconds per side, or null when the game has no clocks. */
  clocks: { w: number; b: number } | null;
}

export interface MoveRec {
  from: string;
  to: string;
  /** The wire name that lands on `to` (for a promotion, the chosen piece). */
  type: string;
  /** "" | the ep-captured pawn's square | the castling rook's home square. */
  from2: string;
  /** "" | the castling rook's destination square. */
  to2: string;
  /** UCI coordinate form: "e2e4", "e7e8q", "e1g1", "e5d6". */
  uci: string;
  castle: boolean;
  ep: boolean;
  promotes: boolean;
  captures: boolean;
  /** A pawn two-square advance. Distinct from `ep`, which an en-passant CAPTURE
   *  sets: `double` is what sets `epTarget`; `ep` is what removes a pawn from a
   *  square the mover did not land on. */
  double: boolean;
}

export interface EndVerdict {
  kind: "mate" | "stalemate";
  winner: Side | "draw";
}

export const START_CASTLING = "KQkq";

const KNIGHT_OFFSETS = [
  [1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2],
];
const KING_OFFSETS = [
  [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1],
];
const ROOK_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const BISHOP_DIRS = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

/** The 64 squares as names, in board-array order (a1, a2, … a8, b1, … h8). */
const NAMES: string[] = SQUARES as unknown as string[];
const NAME_INDEX = new Map<string, number>();
for (let i = 0; i < 64; i++) {
  NAME_INDEX.set(NAMES[i], i);
}

/** FEN-style single letters, used only inside the repetition key: uppercase
 *  white, lowercase black, "." for empty. The board itself always holds wires. */
const SHORT: Record<string, string> = {
  "rook-white": "R", "knight-white": "N", "bishop-white": "B", "queen-white": "Q",
  "king-white": "K", "pawn-white": "P", blank: ".",
  "rook-black": "r", "knight-black": "n", "bishop-black": "b", "queen-black": "q",
  "king-black": "k", "pawn-black": "p",
};

function idxOf(square: string): number {
  const i = NAME_INDEX.get(square);
  return i === undefined ? -1 : i;
}

/** File index 0-7 of a board index; ranks are 1-based in the arithmetic below. */
function fileOf(idx: number): number {
  return idx >> 3;
}

function onBoard(file: number, rank: number): boolean {
  return file >= 0 && file < 8 && rank >= 1 && rank <= 8;
}

/** "pawn-white" -> { piece: "pawn", side: "white" }; "blank" or garbage -> null. */
function pieceAt(board: string[], idx: number): { piece: string; side: Side } | null {
  const name = board[idx];
  if (name === undefined || name === "blank") {
    return null;
  }
  const dash = name.lastIndexOf("-");
  const side = name.slice(dash + 1);
  if (side !== "white" && side !== "black") {
    return null;
  }
  return { piece: name.slice(0, dash), side };
}

function ownedBy(board: string[], idx: number, side: Side): boolean {
  const p = pieceAt(board, idx);
  return p !== null && p.side === side;
}
function occupied(board: string[], idx: number): boolean {
  const name = board[idx];
  return name !== undefined && name !== "blank";
}

export function other(side: Side): Side {
  return side === "white" ? "black" : "white";
}

/** A coordinate-keyed map (the shape the projection carries) as a board array. */
export function boardToArray(map: Record<string, string>): string[] {
  return NAMES.map((n) => (Object.prototype.hasOwnProperty.call(map, n) ? map[n] : "blank"));
}

export function arrayToBoardMap(board: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < 64; i++) {
    out[NAMES[i]] = board[i];
  }
  return out;
}

/** The standard start position: white to move, all four castling rights. */
export function initialGameState(): GameState {
  return stateFromParts({ board: DEFAULT_BOARD as unknown as Record<string, string>, turn: "white", castling: START_CASTLING });
}

/**
 * Build a position from parts. The rule fixtures in the test suite are written
 * this way rather than by parsing FEN, so a fixture cannot be misread by a
 * parser bug: if a test asserts a position, it names the squares.
 */
export function stateFromParts(parts: {
  board: Record<string, string> | string[];
  turn: Side;
  castling?: string;
  epTarget?: string | null;
  halfmove?: number;
  fullmove?: number;
  clocks?: { w: number; b: number } | null;
}): GameState {
  const board = Array.isArray(parts.board) ? [...parts.board] : boardToArray(parts.board);
  return {
    board,
    turn: parts.turn,
    castling: parts.castling ?? "",
    epTarget: parts.epTarget ?? null,
    halfmove: parts.halfmove ?? 0,
    fullmove: parts.fullmove ?? 1,
    clocks: parts.clocks ?? null,
  };
}

// ------------------------------------------------------------------- attacks

/**
 * Is `square` (name or board index) attacked by `by`?
 *
 * An explicit scanner on purpose. The previous deployment asked each piece class
 * "can you reach this square", which made legality a property of browser-side
 * piece objects; here the answer comes from offsets and ray scans that stop at
 * the first blocker, so pins and x-rays fall out of the geometry rather than
 * out of a special case.
 */
export function attackedBy(board: string[], square: string | number, by: Side): boolean {
  const target = typeof square === "number" ? square : idxOf(square);
  if (target < 0 || target > 63) {
    return false;
  }
  const tf = fileOf(target);
  const tr = (target & 7) + 1;

  for (const [df, dr] of KNIGHT_OFFSETS) {
    const f = tf + df;
    const r = tr + dr;
    if (!onBoard(f, r)) {
      continue;
    }
    const p = pieceAt(board, f * 8 + r - 1);
    if (p !== null && p.side === by && p.piece === "knight") {
      return true;
    }
  }

  // A pawn attacks diagonally forward FROM ITS OWN SIDE, so the attacker
  // direction comes from `by`, never from whose turn it is.
  const pawnDr = by === "white" ? -1 : 1;
  for (const df of [-1, 1]) {
    const f = tf + df;
    const r = tr + pawnDr;
    if (!onBoard(f, r)) {
      continue;
    }
    const p = pieceAt(board, f * 8 + r - 1);
    if (p !== null && p.side === by && p.piece === "pawn") {
      return true;
    }
  }

  for (const [df, dr] of KING_OFFSETS) {
    const f = tf + df;
    const r = tr + dr;
    if (!onBoard(f, r)) {
      continue;
    }
    const p = pieceAt(board, f * 8 + r - 1);
    if (p !== null && p.side === by && p.piece === "king") {
      return true;
    }
  }

  for (const [df, dr] of ROOK_DIRS) {
    let f = tf + df;
    let r = tr + dr;
    while (onBoard(f, r)) {
      const p = pieceAt(board, f * 8 + r - 1);
      if (p !== null) {
        if (p.side === by && (p.piece === "rook" || p.piece === "queen")) {
          return true;
        }
        break; // the first blocker stops the ray, friendly or enemy
      }
      f += df;
      r += dr;
    }
  }

  for (const [df, dr] of BISHOP_DIRS) {
    let f = tf + df;
    let r = tr + dr;
    while (onBoard(f, r)) {
      const p = pieceAt(board, f * 8 + r - 1);
      if (p !== null) {
        if (p.side === by && (p.piece === "bishop" || p.piece === "queen")) {
          return true;
        }
        break;
      }
      f += df;
      r += dr;
    }
  }

  return false;
}

function kingIndex(board: string[], side: Side): number {
  const name = `king-${side}`;
  for (let i = 0; i < 64; i++) {
    if (board[i] === name) {
      return i;
    }
  }
  return -1;
}

export function inCheck(g: GameState, side: Side): boolean {
  const k = kingIndex(g.board, side);
  return k >= 0 && attackedBy(g.board, k, other(side));
}

/**
 * Which squares a colour can *see* - the geometry dark chess reads.
 *
 * A square is lit for `side` when it holds one of `side`'s pieces, or when it sits on
 * one of those pieces' movement rays, stopping AT the first occupied square (which is
 * included: the piece standing there is what you can see). Rays are the same offsets the
 * generator already uses for legality, so this is not a second move generator - only the
 * "does this ray stop here" read, run from each of `side`'s pieces instead of towards a
 * target square. A knight's and a king's ray is ONE step long, because one step is the
 * whole move they have: each square they name is seen, occupied or not, and there is
 * nothing further along that line to be blocked by.
 *
 * A pawn's rays are its two capture squares, occupied or not (its forward squares are
 * not rays: a piece sitting directly in front of a pawn is not visible to it, which is
 * the same answer as "you may not move there"). No cumulative memory: this is a pure
 * function of the board, which is why a redacting variant needs no new state field and
 * no change to replay determinism.
 *
 * Returns 64 flags in board-array order (a1, a2, ... a8, b1, ... h8).
 */
export function litSquares(board: string[], side: Side): boolean[] {
  const lit = new Array<boolean>(64).fill(false);
  const white = side === "white";
  for (let idx = 0; idx < 64; idx++) {
    const p = pieceAt(board, idx);
    if (p === null || p.side !== side) {
      continue;
    }
    lit[idx] = true;
    const f = fileOf(idx);
    const r = (idx & 7) + 1;
    if (p.piece === "pawn") {
      // Both capture squares, whether or not something stands on them: a pawn that
      // could take diagonally knows what is there, and the plan says so.
      const cr = r + (white ? 1 : -1);
      for (const df of [-1, 1]) {
        if (onBoard(f + df, cr)) {
          lit[(f + df) * 8 + cr - 1] = true;
        }
      }
      continue;
    }
    // Two geometries, because the pieces have two geometries. Sliders walk a direction
    // until something stands in it; a knight's offset and a king's offset ARE the move,
    // so each names exactly one square and the walk stops there by construction.
    if (p.piece === "knight" || p.piece === "king") {
      const hops = p.piece === "knight" ? KNIGHT_OFFSETS : KING_OFFSETS;
      for (const [df, dr] of hops) {
        if (onBoard(f + df, r + dr)) {
          lit[(f + df) * 8 + r + dr - 1] = true;
        }
      }
      continue;
    }
    const steps =
      p.piece === "rook" ? ROOK_DIRS :
      p.piece === "bishop" ? BISHOP_DIRS :
      p.piece === "queen" ? [...ROOK_DIRS, ...BISHOP_DIRS] : [];
    for (const [df, dr] of steps) {
      let nf = f + df;
      let nr = r + dr;
      while (onBoard(nf, nr)) {
        const to = nf * 8 + nr - 1;
        lit[to] = true;
        // The first occupied square is seen and then the ray ends, friend or foe.
        if (occupied(board, to)) {
          break;
        }
        nf += df;
        nr += dr;
      }
    }
  }
  return lit;
}

// ----------------------------------------------------------------- generation

interface Pending {
  from: number;
  to: number;
  type: string;
  from2: number;
  to2: number;
  castle: boolean;
  ep: boolean;
  promotes: boolean;
  captures: boolean;
  double: boolean;
}

const PROMOTION_PIECES = ["queen", "rook", "bishop", "knight"];

function toMoveRec(p: Pending): MoveRec {
  const from = NAMES[p.from];
  const to = NAMES[p.to];
  return {
    from,
    to,
    type: p.type,
    from2: p.from2 >= 0 ? NAMES[p.from2] : "",
    to2: p.to2 >= 0 ? NAMES[p.to2] : "",
    uci: from + to + (p.promotes ? (p.type.startsWith("knight-") ? "n" : p.type.slice(0, 1).toLowerCase()) : ""),
    castle: p.castle,
    ep: p.ep,
    promotes: p.promotes,
    captures: p.captures,
    double: p.double,
  };
}

/**
 * Pseudo-legal moves: everything the pieces could physically make, ignoring
 * whether it leaves one's own king attacked. `legalMoves` filters these, and
 * keeping the two steps apart is what makes pins, double check, discovered
 * check from an ep capture and castling through check one rule instead of four
 * special cases.
 */
function pseudoMoves(g: GameState, side: Side): Pending[] {
  const out: Pending[] = [];
  const board = g.board;
  const white = side === "white";
  // Pawns start on rank 2 (white) / 7 (black); the double push is legal only
  // from there, which is not the back rank where the pieces sit.
  const startRank = white ? 2 : 7;
  const promoRank = white ? 8 : 1;
  const pushDr = white ? 1 : -1;

  for (let idx = 0; idx < 64; idx++) {
    const p = pieceAt(board, idx);
    if (p === null || p.side !== side) {
      continue;
    }
    const f = fileOf(idx);
    const r = (idx & 7) + 1;
    const wire = `${p.piece}-${side}`;

    if (p.piece === "pawn") {
      const oneRank = r + pushDr;
      if (onBoard(f, oneRank) && !occupied(board, f * 8 + oneRank - 1)) {
        const to = f * 8 + oneRank - 1;
        if (oneRank === promoRank) {
          for (const piece of PROMOTION_PIECES) {
            out.push({ from: idx, to, type: `${piece}-${side}`, from2: -1, to2: -1,
              castle: false, ep: false, promotes: true, captures: false, double: false });
          }
        } else {
          out.push({ from: idx, to, type: wire, from2: -1, to2: -1,
            castle: false, ep: false, promotes: false, captures: false, double: false });
          if (r === startRank) {
            const mid = f * 8 + (oneRank - 1);
            const far = f * 8 + (r + 2 * pushDr - 1);
            // Both squares ahead must be blank: a pawn cannot jump, so a blocked
            // second square kills the double push even when the first is clear.
            if (onBoard(f, r + 2 * pushDr) && !occupied(board, mid) && !occupied(board, far)) {
              out.push({ from: idx, to: far, type: wire, from2: -1, to2: -1,
                castle: false, ep: false, promotes: false, captures: false, double: true });
            }
          }
        }
      }
      for (const df of [-1, 1]) {
        const cf = f + df;
        const cr = r + pushDr;
        if (!onBoard(cf, cr)) {
          continue;
        }
        const to = cf * 8 + cr - 1;
        if (occupied(board, to) && !ownedBy(board, to, side)) {
          if (cr === promoRank) {
            for (const piece of PROMOTION_PIECES) {
              out.push({ from: idx, to, type: `${piece}-${side}`, from2: -1, to2: -1,
                castle: false, ep: false, promotes: true, captures: true, double: false });
            }
          } else {
            out.push({ from: idx, to, type: wire, from2: -1, to2: -1,
              castle: false, ep: false, promotes: false, captures: true, double: false });
          }
        }
        // The ep square sits directly behind the pawn that just advanced two
        // squares, which is what makes this diagonal square the capture square
        // and `from2` that pawn's home.
        if (g.epTarget !== null && NAMES[to] === g.epTarget) {
          out.push({ from: idx, to, type: wire, from2: cf * 8 + (r - 1), to2: -1,
            castle: false, ep: true, promotes: false, captures: true, double: false });
        }
      }
      continue;
    }

    if (p.piece === "knight") {
      for (const [df, dr] of KNIGHT_OFFSETS) {
        const nf = f + df;
        const nr = r + dr;
        if (!onBoard(nf, nr)) {
          continue;
        }
        const to = nf * 8 + nr - 1;
        if (ownedBy(board, to, side)) {
          continue;
        }
        out.push({ from: idx, to, type: wire, from2: -1, to2: -1,
          castle: false, ep: false, promotes: false, captures: occupied(board, to), double: false });
      }
      continue;
    }

    if (p.piece === "king") {
      for (const [df, dr] of KING_OFFSETS) {
        const nf = f + df;
        const nr = r + dr;
        if (!onBoard(nf, nr)) {
          continue;
        }
        const to = nf * 8 + nr - 1;
        if (ownedBy(board, to, side)) {
          continue;
        }
        out.push({ from: idx, to, type: wire, from2: -1, to2: -1,
          castle: false, ep: false, promotes: false, captures: occupied(board, to), double: false });
      }
      /* Castling. On a FILE-major board a step along a rank is +/- 8 and a step
       * up a rank is +/- 1, so these four cases are named by square rather than
       * computed by offset: confusing the two is the classic way to "castle" a
       * king onto e3, and a table cannot be off by an axis. The two tests FIDE
       * makes are DIFFERENT sets and the table spells both out:
       *   - `clear` is every square between the king and the rook, which must
       *     all be EMPTY. On the queenside that includes b1, which the king
       *     never steps on, so a table that only lists the king's path admits
       *     a queenside castle through a knight on b1.
       *   - `path` is the squares the king travels over and lands on, which
       *     must not be ATTACKED (and the mover must not already be in check,
       *     the guard below). b1 attacked is legal, the rook's own squares
       *     attacked is legal - only the king's path is restricted.
       * The destination is the last square of `path`, so no third test exists. */
      const kingHome = white ? "e1" : "e8";
      const castles = white
        ? [
            { right: "K", rookHome: "h1", kingTo: "g1", rookTo: "f1",
              clear: ["f1", "g1"], path: ["f1", "g1"] },
            { right: "Q", rookHome: "a1", kingTo: "c1", rookTo: "d1",
              clear: ["b1", "c1", "d1"], path: ["d1", "c1"] },
          ]
        : [
            { right: "k", rookHome: "h8", kingTo: "g8", rookTo: "f8",
              clear: ["f8", "g8"], path: ["f8", "g8"] },
            { right: "q", rookHome: "a8", kingTo: "c8", rookTo: "d8",
              clear: ["b8", "c8", "d8"], path: ["d8", "c8"] },
          ];
      if (NAMES[idx] === kingHome && !inCheck(g, side)) {
        for (const c of castles) {
          if (!g.castling.includes(c.right)) {
            continue;
          }
          const rookIdx = idxOf(c.rookHome);
          if (board[rookIdx] !== `rook-${side}`) {
            continue;
          }
          if (c.clear.some((s) => occupied(board, idxOf(s)))) {
            continue;
          }
          if (c.path.some((s) => attackedBy(board, idxOf(s), other(side)))) {
            continue;
          }
          out.push({ from: idx, to: idxOf(c.kingTo), type: `king-${side}`, from2: rookIdx,
            to2: idxOf(c.rookTo), castle: true, ep: false, promotes: false,
            captures: false, double: false });
        }
      }
      continue;
    }

    const dirs =
      p.piece === "rook" ? ROOK_DIRS : p.piece === "bishop" ? BISHOP_DIRS :
      p.piece === "queen" ? [...ROOK_DIRS, ...BISHOP_DIRS] : [];
    for (const [df, dr] of dirs) {
      let nf = f + df;
      let nr = r + dr;
      while (onBoard(nf, nr)) {
        const to = nf * 8 + nr - 1;
        if (ownedBy(board, to, side)) {
          break;
        }
        const isBlocker = occupied(board, to);
        out.push({ from: idx, to, type: wire, from2: -1, to2: -1,
          castle: false, ep: false, promotes: false, captures: isBlocker, double: false });
        if (isBlocker) {
          break;
        }
        nf += df;
        nr += dr;
      }
    }
  }

  return out;
}

/**
 * Which castling right each square carries. A right is tied to a SQUARE, not
 * to a colour, because every way a right dies names that square: the rook
 * moves, the rook is captured on its home, or that side's king moves. Keying
 * the update by square is what keeps an enemy move out of the opponent's
 * ledger - a black king leaving e8 must not cost WHITE the right to castle,
 * which is what happens when the code asks "what did the mover do to
 * e1/h1/a1?" instead. A rook captured on its home and a rook that moved away
 * remove the same right, so this one table covers both, and the result is
 * rebuilt in canonical "KQkq" order.
 */
const SQUARE_RIGHT: Record<string, string> = { h1: "K", a1: "Q", h8: "k", a8: "q" };

function updateCastling(castling: string, m: MoveRec, moverIsWhite: boolean): string {
  const rights = new Set(castling.split(""));
  // A king's home square carries BOTH of that side's rights. `m.to` is tested
  // too, so a king that captures its own rook on a1/h1/a8/h8 loses both.
  const kingHome = moverIsWhite ? "e1" : "e8";
  if (m.type.startsWith("king-") || m.from === kingHome || m.to === kingHome) {
    rights.delete(moverIsWhite ? "K" : "k");
    rights.delete(moverIsWhite ? "Q" : "q");
  }
  // Every square the move touches, including the castling rook's pair. An en
  // passant move's `from2` names a rank-4/5 square, never a rook home, so
  // including it costs nothing and leaves this as the only square ledger.
  for (const sq of [m.from, m.to, m.from2, m.to2]) {
    const right = SQUARE_RIGHT[sq];
    if (right) {
      rights.delete(right);
    }
  }
  return ["K", "Q", "k", "q"].filter((c) => rights.has(c)).join("");
}

/**
 * Apply one move to a COPY of `g`. The one place castling, en passant,
 * `castling` / `epTarget` / `halfmove` / `fullmove` / `turn` are updated, so
 * nothing downstream re-derives any of it - and the reason the legality filter
 * can be "apply it, then look at the king" instead of a pile of exceptions.
 * Clocks are carried through untouched: accrual is `tick`'s business, not a
 * rule's.
 */
export function applyMove(g: GameState, m: MoveRec): GameState {
  const board = [...g.board];
  const fromIdx = idxOf(m.from);
  const toIdx = idxOf(m.to);
  const moverIsWhite = g.turn === "white";

  board[toIdx] = m.type;
  board[fromIdx] = "blank";
  if (m.to2) {
    // Castling moves the rook too, and `type` names only the king, so the
    // rook's wire name is read off the square it is leaving - which means it
    // has to be read BEFORE that square is cleared, or the rook evaporates
    // instead of landing on f1/c1.
    const rookFrom = idxOf(m.from2);
    board[idxOf(m.to2)] = board[rookFrom];
    board[rookFrom] = "blank";
  } else if (m.from2) {
    board[idxOf(m.from2)] = "blank"; // the pawn an en passant capture removes
  }

  return {
    board,
    turn: other(g.turn),
    castling: updateCastling(g.castling, m, moverIsWhite),
    epTarget: m.double ? NAMES[fromIdx + (moverIsWhite ? 1 : -1)] : null,
    halfmove: m.captures || m.type.startsWith("pawn-") ? 0 : g.halfmove + 1,
    fullmove: moverIsWhite ? g.fullmove : g.fullmove + 1,
    clocks: g.clocks === null ? null : { ...g.clocks },
  };
}

/** Every fully legal move for `side`: pseudo-legal, applied, own king safe. */
export function legalMoves(g: GameState, side: Side): MoveRec[] {
  const out: MoveRec[] = [];
  for (const p of pseudoMoves(g, side)) {
    const rec = toMoveRec(p);
    if (!inCheck(applyMove(g, rec), side)) {
      out.push(rec);
    }
  }
  return out;
}

/** The legal moves from one square - what drives the client's dots. */
export function legalTargets(g: GameState, from: string): MoveRec[] {
  return legalMoves(g, g.turn).filter((m) => m.from === from);
}

export function isLegal(g: GameState, m: MoveRec): boolean {
  return legalMoves(g, g.turn).some(
    (x) => x.from === m.from && x.to === m.to && (!m.promotes || x.type === m.type),
  );
}

/**
 * The repetition key: 8 rank-strings joined by "/" (rank 8 first, a-file left),
 * then turn, castling rights, then the ep square or "-". Turn and castling are
 * in the key because each changes the set of legal moves; so does an ep right,
 * which is why the ep square is in it too. Two move orders that reach the same
 * key ARE the same position, which is what threefold repetition means.
 */
export function positionString(g: GameState): string {
  const ranks: string[] = [];
  for (let rank = 8; rank >= 1; rank--) {
    let row = "";
    for (let file = 0; file < 8; file++) {
      row += SHORT[g.board[file * 8 + rank - 1]] ?? "?";
    }
    ranks.push(row);
  }
  return `${ranks.join("/")} ${g.turn === "white" ? "w" : "b"} ${g.castling || "-"} ${g.epTarget ?? "-"}`;
}

/**
 * Terminal verdict, or null when play continues. Deliberately knows nothing
 * about agreement, resignation, repetition, the fifty-move rule or clocks: those
 * are verdicts about the HISTORY of a game and this function sees only its
 * position. The module owns the history.
 */
export function classifyEnd(g: GameState): EndVerdict | null {
  if (legalMoves(g, g.turn).length > 0) {
    return null;
  }
  return inCheck(g, g.turn)
    ? { kind: "mate", winner: other(g.turn) }
    : { kind: "stalemate", winner: "draw" };
}

/**
 * perft: the number of positions reachable in exactly `depth` plies of legal
 * play. The opening-position counts (depth 1-4 = 20, 400, 8 902, 197 281) are
 * published engine-community results, so one wrong rule - a missing castling
 * condition, a double push past a blocked square, an unpinned pawn - changes
 * one of them. This is the cheapest proof a move generator has of being right.
 */
export function perft(g: GameState, depth: number): number {
  if (depth <= 0) {
    return 1;
  }
  const moves = legalMoves(g, g.turn);
  if (depth === 1) {
    return moves.length;
  }
  let total = 0;
  for (const m of moves) {
    total += perft(applyMove(g, m), depth - 1);
  }
  return total;
}
