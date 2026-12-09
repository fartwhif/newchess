import { initialGameState, inCheck, stateFromParts, type GameState, type Side } from "./rules.js";
import { SQUARES, isSquare, type Square } from "../constants.js";

/**
 * The FEN reader: the one place this server answers "what does this pasted
 * string mean?", and the only place in the tree that knows FEN letters at all.
 *
 * It exists because a position a player wants to play is something another site
 * hands them as text, and because the create call must refuse a position *before
 * anybody sits down*: a bad FEN that reached a game would be a board two players
 * then disagree about, and the server owns the board.
 *
 * The rule it enforces is the plan's, and it is the substance of the feature:
 * a FEN can *spell* positions chess cannot *be*, and every one of those is
 * refused with a sentence that names the field it got wrong. A position may be
 * unreachable from the standard start and still be a legal position; this reader
 * refuses none of those, because auditing a position's history is a different
 * question with a different cost, and the door says so.
 *
 * Pure and dependency-free like `rules.ts` (no Date, no DB, no transport), so
 * `test/rules.test.js` drives it directly and a vector suite pins it.
 */

/** What `create` sent, once this file has decided what it means. */
export interface NormalizedStart {
  /**
   * The canonical six-field FEN (`board turn castling ep halfmove fullmove`).
   *
   * Six fields always, even when the input omitted the counters: the normalized
   * string is what lands in the `table.created` row, and a row must state
   * everything a replay needs. `rules.ts`'s own repetition key drops the
   * counters because a repetition key does not care about them; a start position
   * does (the fifty-move rule and the move numbering both read them).
   *
   * The extra two fields a chess.com/PGN export sometimes carries (the ply
   * counter and the fullmove counter repeated) are accepted and dropped, since
   * nothing here can use them and refusing them would refuse the file the
   * player was handed.
   */
  normalized: string;
  /**
   * The structured position, in exactly the shape the chess module's `init`
   * already accepts as its `position` override. The module therefore does not
   * grow a second way to describe a board: this file turns text into the shape
   * the engine was already fed.
   */
  position: {
    board: Record<string, string>;
    turn: Side;
    castling: string;
    epTarget: string | null;
    halfmove: number;
    fullmove: number;
  };
}

/** The failure shape: the module's own `bad_config`, so one code covers every
 *  field this file refuses. */
export interface FenError {
  message: string;
}

export type FenResult = { ok: true; start: NormalizedStart } | { ok: false; message: string };

/** The create body's cap on this field, stated here because this file is the one
 *  that refuses it: 512 characters is far more FEN than any position needs (a
 *  full 8-row board with every square named is 101) and far less than anything a
 *  paste accident can produce that a human would want played. */
export const MAX_FEN_BYTES = 512;

/** FEN letters -> the wire piece names `constants.ts` owns. Declared above every use of
 *  it, including the constant below: `STANDARD_START_FEN` is computed at module load, and a
 *  `const` map that its calculator indexes has to be initialized before that line runs, not
 *  after it. A hoisted `function` would read fine either way, but this is a value, and the
 *  compiled file runs the statements in exactly this order. */
const PIECE_OF: Record<string, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

/** The WRITER's direction: the wire piece names `constants.ts` owns -> FEN letters. It is
 *  the inverse of `PIECE_OF` above and has to be a `const` of its own, declared here, for
 *  the same reason `PIECE_OF` is: `STANDARD_START_FEN` below calls `positionOf` at module
 *  load, and `positionOf` is the one function in this file that goes the other way. It
 *  turns a piece NAME into a letter, so reaching for `PIECE_OF` there reads a letter-keyed
 *  map with a name and gets `undefined` - which is what this map is for. `parseStart` and
 *  `reparse` read FEN, so they keep using `PIECE_OF`, and nothing else needs this half. */
const LETTER_OF: Record<string, string> = {
  pawn: "p",
  knight: "n",
  bishop: "b",
  rook: "r",
  queen: "q",
  king: "k",
};

/**
 * The standard start, in this file's own normalized spelling.
 *
 * Exported so the platform can recognize "this table starts where chess starts"
 * by string comparison and store `null` for it: that is the whole of the
 * platform's knowledge of FEN. It never parses this string, and it never parses
 * any FEN - which is the same separation `constants.ts` draws for piece names.
 */
export const STANDARD_START_FEN = positionOf(initialGameState(), 0, 1);

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];

// The two maps are one fact stated twice, and nothing else in this file asks whether they
// still agree: a reader that accepts a letter the writer never emits (or a writer that emits
// a letter no reader accepts) would show up as a stored start position that replays to a
// different board than the game recorded - three moves later, in a stranger's replay. This
// costs one parse at module load and rules that whole class out. `reparse` is a `function`,
// so it is hoisted and callable here even though it is written below.
{
  const roundTrip = reparse(STANDARD_START_FEN);
  if (roundTrip === null || positionOf(roundTrip, 0, 1) !== STANDARD_START_FEN) {
    throw new Error("the FEN reader and writer do not agree on the position they both call the start");
  }
}

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

/** A position in the six-field spelling, spelled the way a FEN spells it.
 *  Exported because the chess module writes the same spelling into its ply history,
 *  so a takeback's `restored` and a start position's row are one spelling and not two
 *  that a future edit could drift apart. */
export function positionOf(g: GameState, halfmove: number, fullmove: number): string {
  const rows: string[] = [];
  for (let rank = 8; rank >= 1; rank--) {
    let row = "";
    let run = 0;
    for (let file = 0; file < 8; file++) {
      // rules.ts's board array order is file-major: idx = file * 8 + (rank - 1).
      const name = g.board[file * 8 + rank - 1];
      if (name === undefined || name === "blank") {
        run++;
        continue;
      }
      if (run > 0) {
        row += String(run);
        run = 0;
      }
      const dash = name.lastIndexOf("-");
      const letter = LETTER_OF[name.slice(0, dash)];
      if (letter === undefined) {
        throw new Error(`the engine holds a piece named "${name}", which has no FEN letter`);
      }
      row += name.slice(dash + 1) === "white" ? letter.toUpperCase() : letter;
    }
    if (run > 0) {
      row += String(run);
    }
    rows.push(row);
  }
  const castling = g.castling || "-";
  const ep = g.epTarget ?? "-";
  return `${rows.join("/")} ${g.turn === "white" ? "w" : "b"} ${castling} ${ep} ${halfmove} ${fullmove}`;
}

function pawnOf(color: "white" | "black"): string {
  return `pawn-${color}`;
}

/**
 * Read a pasted start position.
 *
 * Field-by-field, in the order a FEN states them, and each refusal names the
 * field it is about: a player who pasted the wrong thing needs to know which
 * half of it was wrong. `rules.ts`'s own generator is what settles the questions
 * that need real chess (is the mover in check? could that pawn have just made
 * that ep target?), which is why this file imports it instead of re-deriving
 * attack geometry.
 */
export function parseStart(text: unknown): FenResult {
  if (typeof text !== "string") {
    return fail("start must be a FEN string");
  }
  const trimmed = text.trim();
  // Bytes, not code points: the cap is a cap on what the create envelope carries,
  // and a paste of non-ASCII squares would otherwise slip past a length check
  // measured in characters.
  if (new TextEncoder().encode(trimmed).length > MAX_FEN_BYTES) {
    return fail(`a start position is at most ${MAX_FEN_BYTES} characters`);
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length < 4) {
    return fail("a FEN needs four fields: the pieces, the side to move, castling rights and the ep target");
  }
  if (fields.length > 6) {
    return fail(`a FEN has at most six fields (got ${fields.length})`);
  }

  // ---- the placement field
  const rows = fields[0].split("/");
  if (rows.length !== 8) {
    return fail(`a FEN names 8 ranks (got ${rows.length})`);
  }
  const board: Record<string, string> = {};
  for (const sq of SQUARES) {
    board[sq] = "blank";
  }
  const counts = { white: { king: 0, pawn: 0, pieces: 0 }, black: { king: 0, pawn: 0, pieces: 0 } };
  for (let r = 0; r < 8; r++) {
    // FEN spells rank 8 first; the board here is keyed by square name.
    const rank = 8 - r;
    const row = rows[r];
    // The eight squares are COUNTED before one of them is written. A loop that
    // filled squares and stopped at the eighth made an overflowing rank silent:
    // `kkkkkkkkk` names nine squares, that loop accepts it, and the king census
    // afterwards reports "black has 8 kings" for a field that named nine - a
    // refusal with the wrong number in it, for a position that should have been
    // refused for what it is. So: every character first (an unknown letter is the
    // rank's own problem, and says so), then the count, then the placement -
    // which needs no overflow guard of its own, because a validated row whose
    // digits and letters sum to exactly 8 cannot pass file 7.
    let named = 0;
    for (const ch of row) {
      const code = ch.charCodeAt(0);
      if (code >= 49 && code <= 56) {
        named += code - 48;
      } else if (PIECE_OF[ch.toLowerCase()] === undefined) {
        return fail(`"${ch}" is not a piece in rank ${rank}`);
      } else {
        named++;
      }
    }
    if (named !== 8) {
      return fail(`rank ${rank} names ${named} squares, not 8`);
    }
    let file = 0;
    for (const ch of row) {
      const code = ch.charCodeAt(0);
      if (code >= 49 && code <= 56) {
        file += code - 48;
        continue;
      }
      const kind = PIECE_OF[ch.toLowerCase()];
      const color = code >= 97 ? "black" : "white";
      board[`${FILES[file]}${rank}`] = `${kind}-${color}`;
      counts[color].pieces++;
      if (kind === "king") {
        counts[color].king++;
      }
      if (kind === "pawn") {
        counts[color].pawn++;
      }
      file++;
    }
  }

  // ---- the pieces a position cannot contain
  for (const color of ["white", "black"] as const) {
    if (counts[color].king !== 1) {
      return fail(
        counts[color].king === 0
          ? `${color} has no king`
          : `${color} has ${counts[color].king} kings`,
      );
    }
  }
  for (const color of ["white", "black"] as const) {
    // A pawn on the back rank is a piece that already promoted and was left
    // standing there: the position says it exists and chess says it cannot.
    const rank = color === "white" ? 1 : 8;
    for (const f of FILES) {
      if (board[`${f}${rank}`] === pawnOf(color)) {
        return fail(`a ${color} pawn on ${f}${rank} cannot exist`);
      }
    }
  }

  // ---- the side to move
  const turnField = fields[1];
  if (turnField !== "w" && turnField !== "b") {
    return fail(`start.turn must be w or b (got "${turnField}")`);
  }
  const turn: Side = turnField === "w" ? "white" : "black";

  // ---- castling rights
  const castField = fields[2];
  if (castField !== "-" && !/^[KQkq]{1,4}$/.test(castField)) {
    return fail(`start.castling must be "-" or a subset of KQkq (got "${castField}")`);
  }
  // Canonical order, so two spellings of one position normalize to one string.
  let castling = "";
  for (const c of ["K", "Q", "k", "q"]) {
    if (castField.includes(c)) {
      castling += c;
    }
  }
  // A right is only a right when the pieces it names are where they must be: a
  // FEN that keeps `K` after the h1 rook was captured claims a move the position
  // cannot make, and the generator would then happily castle into it.
  const RIGHTS: Record<string, { king: string; rook: string; color: "white" | "black"; wing: string }> = {
    K: { king: "e1", rook: "h1", color: "white", wing: "kingside" },
    Q: { king: "e1", rook: "a1", color: "white", wing: "queenside" },
    k: { king: "e8", rook: "h8", color: "black", wing: "kingside" },
    q: { king: "e8", rook: "a8", color: "black", wing: "queenside" },
  };
  for (const c of castling) {
    const want = RIGHTS[c];
    if (board[want.king] !== `king-${want.color}`) {
      return fail(`${want.color} has ${want.wing} castling rights and no king on ${want.king}`);
    }
    if (board[want.rook] !== `rook-${want.color}`) {
      return fail(`${want.color} has ${want.wing} castling rights and no rook on ${want.rook}`);
    }
  }

  // ---- the ep target
  const epField = fields[3];
  if (epField !== "-") {
    if (!isSquare(epField)) {
      return fail(`start.epTarget "${epField}" is not a square`);
    }
    const ep = epField as Square;
    const rank = Number(ep[1]);
    const file = FILES.indexOf(ep[0]);
    // Whoever is to move is the side that could have CAPTURED, so the pawn that
    // made the two-square advance belongs to the OTHER side and sits two ranks
    // ahead of the target's own rank minus one.
    const moverRank = turn === "white" ? 6 : 3;
    const pawnRank = turn === "white" ? 5 : 4;
    const aboveRank = turn === "white" ? 7 : 2;
    const advanced = turn === "white" ? "black" : "white";
    if (rank !== moverRank) {
      return fail(`epTarget ${ep} cannot follow any last move (a ${turn} to move needs it on rank ${moverRank})`);
    }
    if (board[ep] !== "blank" || board[`${ep[0]}${aboveRank}`] !== "blank") {
      return fail(`epTarget ${ep} cannot follow any last move (the square it names, or the square the pawn stood on behind it, is occupied)`);
    }
    const madeBy =
      board[`${ep[0]}${pawnRank}`] === pawnOf(advanced) ||
      (file > 0 && board[`${FILES[file - 1]}${pawnRank}`] === pawnOf(advanced)) ||
      (file < 7 && board[`${FILES[file + 1]}${pawnRank}`] === pawnOf(advanced));
    if (!madeBy) {
      return fail(`epTarget ${ep} cannot follow any last move`);
    }
  }
  const epTarget = epField === "-" ? null : (epField as Square);

  // ---- the counters
  const halfmoveField = fields[4] ?? "0";
  const fullmoveField = fields[5] ?? "1";
  if (!/^\d{1,4}$/.test(halfmoveField) || !/^\d{1,4}$/.test(fullmoveField)) {
    return fail("start.halfmove and start.fullmove must be whole numbers");
  }
  const halfmove = Number(halfmoveField);
  const fullmove = Number(fullmoveField);
  if (halfmove > 99) {
    return fail(`halfmove ${halfmove} is a drawn game already`);
  }
  if (fullmove < 1) {
    return fail(`fullmove ${fullmove} is not a move number`);
  }

  const parts = { board, turn, castling, epTarget, halfmove, fullmove };
  const state: GameState = stateFromParts(parts);

  // ---- the one question only the generator can answer: is the mover already in
  // check? A position where the side to move is attacked is a position whose
  // last move was made by the mover's own opponent into check, i.e. a FEN that
  // skipped the move that got there.
  if (inCheck(state, turn)) {
    return fail(
      `${turn} is to move but is in check - the move that got it there has to be in the game, not in the position`,
    );
  }

  // Sanity: the normalized string must re-read to the same position, because the
  // row stores the STRING and a replay parses it again. A generator bug that made
  // the two disagree would otherwise show up as a recording that replays to a
  // different board than the game it recorded.
  const normalized = positionOf(state, halfmove, fullmove);
  const again = reparse(normalized);
  if (again === null || positionOf(again, halfmove, fullmove) !== normalized) {
    return fail("this server could not write back the position it read");
  }
  return { ok: true, start: { normalized, position: parts } };
}

/**
 * Read a string this file already wrote, with none of the editorialising.
 *
 * `create` runs the refusal list once; every later read (`init` for each game of
 * the series, a replay of the log row) sees only a normalized string that
 * survived it. This is that second read: the placement field plus the four
 * fields after it, no king census, no check test. A position that a refusal list
 * accepted cannot become illegal between the accept and the play, so what this
 * function is for is turning the row back into a board, and nothing else.
 *
 * Null means "this is not a string this file wrote", and the caller treats it as
 * `bad_config`: the only way it happens is a hand-edited row.
 */
export function reparse(normalized: string): GameState | null {
  const fields = normalized.trim().split(/\s+/);
  if (fields.length < 4 || fields.length > 6) {
    return null;
  }
  const rows = fields[0].split("/");
  if (rows.length !== 8) {
    return null;
  }
  const board: Record<string, string> = {};
  for (const sq of SQUARES) {
    board[sq] = "blank";
  }
  for (let r = 0; r < 8; r++) {
    const rank = 8 - r;
    let file = 0;
    for (const ch of rows[r]) {
      const code = ch.charCodeAt(0);
      if (code >= 49 && code <= 56) {
        file += code - 48;
        continue;
      }
      const kind = PIECE_OF[ch.toLowerCase()];
      if (kind === undefined || file > 7) {
        return null;
      }
      board[`${FILES[file++]}${rank}`] = `${kind}-${ch.charCodeAt(0) >= 97 ? "black" : "white"}`;
    }
    if (file !== 8) {
      return null;
    }
  }
  if (fields[1] !== "w" && fields[1] !== "b") {
    return null;
  }
  const castField = fields[2];
  if (castField !== "-" && !/^[KQkq]{1,4}$/.test(castField)) {
    return null;
  }
  let castling = "";
  for (const c of ["K", "Q", "k", "q"]) {
    if (castField.includes(c)) {
      castling += c;
    }
  }
  const epTarget = fields[3] === "-" ? null : isSquare(fields[3]) ? (fields[3] as Square) : null;
  if (fields[3] !== "-" && !isSquare(fields[3])) {
    return null;
  }
  const halfmove = fields[4] === undefined ? 0 : Number(fields[4]);
  const fullmove = fields[5] === undefined ? 1 : Number(fields[5]);
  if (!Number.isInteger(halfmove) || !Number.isInteger(fullmove) || halfmove < 0 || fullmove < 1) {
    return null;
  }
  return stateFromParts({
    board,
    turn: fields[1] === "w" ? "white" : "black",
    castling,
    epTarget,
    halfmove,
    fullmove,
  });
}
