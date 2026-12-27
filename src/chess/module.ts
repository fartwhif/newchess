import {
  applyMove,
  arrayToBoardMap,
  classifyEnd,
  initialGameState,
  inCheck,
  legalMoves,
  litSquares,
  perft,
  positionString,
  stateFromParts,
  type EndVerdict,
  type GameState,
  type MoveRec,
  type Side,
} from "./rules.js";
import { positionOf, parseStart, reparse, STANDARD_START_FEN } from "./fen.js";
import { SQUARES, isPieceWire, isSquare, type Square } from "../constants.js";
import {
  moduleError,
  type ExportContext,
  type GameModule,
  type GameStateLike,
  type ModuleError,
  type ModuleEvent,
  type MoveCmd,
  type Projection,
  type Seat,
  type SeatOrNone,
} from "../games/index.js";
import {
  moveNotation,
  notationForMove,
  parseMoveText,
  type NotationMove,
} from "./notation.js";

/**
 * The chess module: `rules.ts` (which knows colours, squares and legality)
 * wrapped in the platform's seat-based contract (which knows neither).
 *
 * Two things live here that `rules.ts` deliberately does not know about:
 *
 * - **Seat-to-colour mapping.** The platform has seats 0 and 1; chess has white
 *   and black. The mapping is decided when the game is created (from the
 *   table's `sides` policy and its seed, both supplied by the actor in `init`'s
 *   config) and then carried in the state, so a re-fold of the log cannot put a
 *   different colour behind the same seat.
 * - **Verdicts about history.** `classifyEnd` sees one position. Resignation,
 *   an accepted draw, threefold repetition and the fifty-move rule are all facts
 *   about the sequence of positions, so the state carries the counters that make
 *   them decidable: `pos` (position key -> how many times it has occurred) and
 *   the halfmove clock `rules.ts` already maintains. The server awards them
 *   because the server owns the log.
 * - **What a seat may see.** `standard` hides nothing. `dark` hides nearly
 *   everything, and `rules.ts`'s `litSquares` is what decides it: the variant adds
 *   no state field and no fold case, because vision is a pure function of the board
 *   and the state already holds the whole board. `view` is where a variant's eyes
 *   are applied, and `hidesInformation`/`hiddenLogFields` are where the platform
 *   learns that a LOG read needs the same treatment `view` already gives a board.
 *
 * Module-pure: no `Date`, no DB, no transport. `tick` and `init` take `nowMs`
 * as data from the caller, which is what makes `test/module.test.js` able to
 * drive a 15 s clock flag without waiting 15 s.
 */

/** The two variants this module ships: `dark` is `standard`'s rules with vision. */
const VARIANT = "standard";
const DARK = "dark";
const VARIANTS: Record<string, string> = { [VARIANT]: "Standard", [DARK]: "Dark" };

/** How many times a position must occur before the repetition draw is offered
 *  (threefold: the third occurrence awards it immediately, per FIDE Art. 9.2.0.1
 *  the game is drawn on claim; here the claim is the mover's own move). */
const REPETITIONS_TO_DRAW = 3;
/** FIDE Art. 9.3.1: fifty plies by each side without capture or pawn advance. */
const FIFTY_MOVE_LIMIT = 100;
/** A proposal nobody answers is worth 60 s and no more. */
const PROPOSAL_TTL_MS = 60_000;
/** Clock events are a display cadence, not an accounting one: 1/s. */
const CLOCK_EVENT_MS = 1_000;
/** A takeback offers 1..8 plies; a pace change offers 1 s..24 h. A takeback also
 *  reads the ply history, which is kept to twice its deepest ask: a bound is what
 *  keeps a 200-ply game's snapshot the size of a board rather than the size of its
 *  whole record. All three are stated here because this file is the one that
 *  refuses outside them. */
const TAKEBACK_MAX_PLIES = 8;
const PAST_HISTORY_LIMIT = 2 * TAKEBACK_MAX_PLIES;
const PACE_MS_MIN = 1_000;
const PACE_MS_MAX = 86_400_000;
/** The bank's own ceiling. `clockWMs`/`clockBMs` are Int columns, so a bank
 *  past the 64-bit signed range makes Prisma refuse the row ("Unable to fit
 *  value") and the create route answer an unhandled 500. 2^53 - 1 is the
 *  largest integer a JSON number states exactly - far past any chess clock,
 *  and comfortably inside the column. */
const BANK_MS_MAX = 2 ** 53 - 1;

/** The fields a variant hides from a log read, in the order the spec lists them. */
const HIDDEN_LOG_FIELDS = [
  "piece",
  "san",
  "fide",
  "captures",
  "ep",
  "castle",
  "promotes",
  "double",
  "check",
  "mate",
  "stalemate",
  "posKey",
  "castling",
  "epTarget",
  // The two `game.undone` keys. A checkpoint row carries the whole position TWICE:
  // `restored` spells it as a board map, `pos` as the repetition map - and that map's
  // KEYS are full FEN strings, so nulling `restored` while `pos` survived would hand a
  // reader every position the game has passed through, each one named. Both are on the
  // list because both ARE the position; keeping either is keeping the whole truth.
  "restored",
  "pos",
];

type Color = Side;

interface Proposal {
  id: string;
  kind: string;
  bySeat: Seat;
  openedAt: number;
  arg?: unknown;
}

/**
 * The module's state. Versioned with `v` so a save file or an old snapshot
 * cannot be mistaken for a current shape, and self-describing with `seatColor`
 * for the same reason: every field here is derived only from the events that
 * wrote it.
 */
export interface ChessState {
  v: 1;
  variant: string;
  /** seat -> colour, fixed for the game. */
  seatColor: Record<Seat, Color>;
  st: GameState;
  /** Committed plies, which is the history panel's index. */
  ply: number;
  /** position key -> occurrences (the repetition counter; the log's truth). */
  pos: Record<string, number>;
  /** ms at which `st.clocks` were last true; accrual is measured from here. */
  clockAtMs: number;
  /** The budget one move must fit inside, or null when the table set no deadline.
   *  Set at `init` from the config and never changed: an accepted `extend` pushes
   *  `dueAtMs`, it does not re-budget a move. */
  perMove: number | null;
  /** The server's instant the side to move is due, or null with no deadline. Reset
   *  to `at + perMove` by every move - the unused part of a budget does NOT roll
   *  over, because a rollover is an increment and an increment is a different game. */
  dueAtMs: number | null;
  /** One entry per ply of the game, oldest first: the position the game was in
   *  BEFORE that ply, in the six-field spelling `fen.ts` writes, and the repetition
   *  key the ply added. A takeback reads these to state where the game returns to,
   *  and `fold` pushes the same entries from the rows it replays, so a reloaded
   *  table can take back exactly what the live one could. Cleared by a takeback,
   *  which erases the plies they describe. */
  past: { fen: string; key: string }[];
  /** Open proposals: `draw`, `takeback`, `extend` and `shorten` are chess verdicts. */
  proposals: Proposal[];
  /** Set once the game is over; `null` while play continues. */
  result: { reason: string; winnerSeat: SeatOrNone; detail?: Record<string, unknown> } | null;
  /** The last committed move, so a projection can highlight it. */
  lastMove: ({
    from: string;
    to: string;
    san: string | null;
    fide: string | null;
    uci: string;
    ply: number;
  }) | null;
}

const SEATS: Seat[] = [0, 1];

function sideOf(seat: Seat, state: ChessState): Color {
  return state.seatColor[seat];
}

function seatFor(color: Color, state: ChessState): Seat {
  return state.seatColor[0] === color ? 0 : 1;
}

/** Deterministic 4-char proposal id from the state's own bytes: the module has
 *  no RNG, so an id must be derivable from the event that created it. */
function proposalId(state: ChessState, kind: string, bySeat: Seat, openedAt: number): string {
  let h = 5381;
  const s = `${kind}|${bySeat}|${openedAt}|${state.ply}`;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) >>> 0;
  }
  return h.toString(36).padStart(7, "0").slice(0, 7);
}

// -------------------------------------------------------------------- init

/**
 * `config` keys this module understands (everything else is ignored, so a
 * caller may store more in the same object):
 *
 * | key | meaning |
 * |---|---|
 * | `variant` | `standard` or `dark` |
 * | `seatColor` | `{"0":"white","1":"black"}` — the actor derives it from the table's `sides` policy and seed and passes it in, so a replay reproduces the same mapping |
 * | `clock` | `{wMs, bMs, perMoveMs}` (each optional, the bank both-or-neither) or absent/null for no pace |
 * | `nowMs` | the ms at which the game starts (clocks, the first deadline and proposal expiry are measured from it) |
 * | `start` | the normalized six-field FEN this table's games start from — the string `normalizeStart` wrote, kept verbatim in the table's config and read back by `reparse` on every new game |
 * | `board`/`turn`/`castling`/`epTarget`/`halfmove`/`fullmove` | an optional non-standard start in its already-decoded shape, used by save/load replay; `start` wins if both are given. Each must name squares/piece wires or `bad_config` |
 */
function init(config: Record<string, unknown>): GameStateLike | ModuleError {
  const variant = typeof config.variant === "string" ? config.variant : VARIANT;
  if (!(variant in VARIANTS)) {
    return moduleError("unknown_variant", `chess has no variant "${variant}"`);
  }
  const sc = config.seatColor as Record<string, unknown> | undefined;
  const map: Record<Seat, Color> = { 0: "white", 1: "black" };
  if (sc) {
    const c0 = sc["0"];
    const c1 = sc["1"];
    if (c0 !== "white" && c0 !== "black") {
      return moduleError("bad_config", 'seatColor."0" must be "white" or "black"');
    }
    if (c1 !== "white" && c1 !== "black") {
      return moduleError("bad_config", 'seatColor."1" must be "white" or "black"');
    }
    if (c0 === c1) {
      return moduleError("bad_config", "the two seats cannot both hold the same colour");
    }
    map[0] = c0;
    map[1] = c1;
  }

  let st: GameState;
  // The start position the table CHOSE, read back verbatim. `create` validated it
  // once through `normalizeStart`, so every string that reaches here is one this
  // server wrote and `reparse` accepts without editorialising: a second opinion on
  // a FEN is how a table's games and its file could disagree. It outranks the
  // `position` override because that override is a replay artifact, while this is
  // the organizer's own choice, and every game of the series must open from it.
  const startText = typeof config.start === "string" && config.start !== "" ? config.start : null;
  const overrides = config.position as Record<string, unknown> | undefined;
  if (startText !== null) {
    const chosen = reparse(startText);
    if (chosen === null) {
      return moduleError("bad_config", "the stored start position is not one this server wrote");
    }
    st = chosen;
  } else if (overrides) {
    const board = overrides.board as Record<string, string> | undefined;
    if (!board || typeof board !== "object") {
      return moduleError("bad_config", "position.board must name every square");
    }
    for (const sq of SQUARES) {
      const v = board[sq];
      if (typeof v !== "string" || !isPieceWire(v)) {
        return moduleError("bad_config", `position.board.${sq} is not a piece name`);
      }
    }
    const turn = overrides.turn === "black" ? "black" : "white";
    const castling = typeof overrides.castling === "string" ? overrides.castling : "";
    if (!/^[KQkq]*$/.test(castling)) {
      return moduleError("bad_config", `position.castling must be a subset of KQkq (got ${castling})`);
    }
    const ep = typeof overrides.epTarget === "string" ? overrides.epTarget : null;
    if (ep !== null && !isSquare(ep)) {
      return moduleError("bad_config", `position.epTarget "${ep}" is not a square`);
    }
    st = stateFromParts({
      board,
      turn,
      castling,
      epTarget: ep,
      halfmove: Number(overrides.halfmove) || 0,
      fullmove: Math.max(1, Number(overrides.fullmove) || 1),
    });
  } else {
    st = initialGameState();
  }

  // The pace. A bank is two numbers or none (a table with one clock and no clock
  // for the other seat is a typo, not a handicapped game), and a deadline needs
  // no bank at all: a "you must move every 30 s" table is a real thing, and it is
  // the case that makes the deadline the only clock a table has.
  const clock = config.clock as Record<string, unknown> | null | undefined;
  let perMove: number | null = null;
  if (clock) {
    const hasW = clock.wMs !== undefined && clock.wMs !== null;
    const hasB = clock.bMs !== undefined && clock.bMs !== null;
    if (hasW !== hasB) {
      return moduleError("bad_config", "clock.wMs and clock.bMs must both be set or both absent");
    }
    if (hasW) {
      const w = Number(clock.wMs);
      const b = Number(clock.bMs);
      if (!Number.isFinite(w) || !Number.isFinite(b) || w <= 0 || b <= 0) {
        return moduleError("bad_config", "clock.wMs and clock.bMs must both be positive numbers");
      }
      // A bank is stored truncated to whole ms, so ANY fractional bank is a
      // typo this server would silently re-write: 0.5 ms truncates to ZERO (a
      // table seated with clocks already at zero, flagged on the first tick)
      // and 60000.25 ms truncates to a bank that is not the one asked for.
      // Refuse fractions at the door instead of guessing at the truncation.
      if (!Number.isInteger(w) || !Number.isInteger(b)) {
        return moduleError("bad_config", "clock.wMs and clock.bMs must be whole numbers of ms");
      }
      // The bank lands in an Int column, so a value past the 64-bit signed
      // range makes Prisma refuse the row with "Unable to fit value" - which
      // the create route answers as an unhandled 500. The deadline already
      // carries its own ceiling; the bank gets one too, at the largest integer
      // a JSON number can state exactly (2^53 - 1), which is far past any
      // chess clock and comfortably inside the column.
      if (w > BANK_MS_MAX || b > BANK_MS_MAX) {
        return moduleError(
          "bad_config",
          `clock.wMs and clock.bMs must be at most ${BANK_MS_MAX} ms`,
        );
      }
      st.clocks = { w: Math.trunc(w), b: Math.trunc(b) };
    }
    if (clock.perMoveMs !== undefined && clock.perMoveMs !== null) {
      const pm = Number(clock.perMoveMs);
      if (!Number.isFinite(pm) || pm < PACE_MS_MIN || pm > PACE_MS_MAX) {
        return moduleError("bad_config", `clock.perMoveMs must be a whole number of ms from ${PACE_MS_MIN} to ${PACE_MS_MAX}`);
      }
      // The same rule the bank carries: a fractional budget is a typo this
      // server would silently re-write (1500.5 stored as 1500 is a budget the
      // table was never given), so it is refused, not truncated.
      if (!Number.isInteger(pm)) {
        return moduleError("bad_config", "clock.perMoveMs must be a whole number of ms");
      }
      perMove = Math.trunc(pm);
    }
    if (!hasW && perMove === null) {
      return moduleError("bad_config", "a clock needs a bank or a per-move budget");
    }
  }

  const nowMs = Math.trunc(Number(config.nowMs));
  const start: ChessState = {
    v: 1,
    variant,
    seatColor: map,
    st,
    ply: 0,
    pos: {},
    clockAtMs: Number.isFinite(nowMs) ? nowMs : 0,
    perMove,
    // The first deadline is one budget from the instant the game started. With no
    // `nowMs` (a bare call in a test) there is no instant to measure from, so
    // there is no deadline either rather than a deadline at the epoch.
    dueAtMs: perMove === null || !Number.isFinite(nowMs) ? null : nowMs + perMove,
    past: [],
    proposals: [],
    result: null,
    lastMove: null,
  };
  // The start position is the first occurrence of its key; without this the
  // counts lag one occurrence and threefold is never awarded.
  bumpPosition(start);
  return start;
}

/**
 * Count the position the state is in now and, when a `before` is given, push the
 * position it was in before that ply. `past` therefore ends with the board the
 * game stood on before its last ply, so taking N plies back is `past[len - N]` -
 * an index from the end, which survives the bound above and survives a fold that
 * started from a snapshot. Each entry carries the repetition key that ply added,
 * because an undo must step that counter back too. A reloaded table pushes the
 * same entries from the rows it replays, so it can take back exactly what the
 * live table could.
 */
function bumpPosition(s: ChessState, before?: GameState): void {
  const key = positionString(s.st);
  s.pos[key] = (s.pos[key] ?? 0) + 1;
  if (before) {
    s.past.push({ fen: positionOf(before, before.halfmove, before.fullmove), key });
    if (s.past.length > PAST_HISTORY_LIMIT) {
      s.past.splice(0, s.past.length - PAST_HISTORY_LIMIT);
    }
  }
}

function asState(v: GameStateLike): ChessState {
  const s = v as ChessState;
  if (!s || s.v !== 1 || !s.st || !s.seatColor) {
    throw new Error("chess module received state it did not make");
  }
  return s;
}

type MoveCommand = Extract<MoveCmd, { type: "move" }>;

function textValue(value: unknown): string {
  return typeof value === "string" && value !== "" && value !== "null" ? value : "";
}

function isCoordinateText(value: string): boolean {
  return /^[a-h][1-8][a-h][1-8][A-Za-z]?$/.test(value);
}

function storedNotation(p: { san?: unknown; fide?: unknown; uci?: unknown }): NotationMove | null {
  const san = textValue(p.san);
  const fide = textValue(p.fide);
  const uci = textValue(p.uci);
  if (san === "" || fide === "" || uci === "" || isCoordinateText(san)) {
    return null;
  }
  return { san, fide, uci };
}

function coordinateUci(p: Record<string, unknown>): string {
  const piece = String(p.piece ?? "").split("-")[0];
  const suffix = piece === "knight" ? "n" : piece === "queen" ? "q" : piece === "rook" ? "r" : piece === "bishop" ? "b" : "";
  return `${String(p.from ?? "")}${String(p.to ?? "")}${p.promotes === true ? suffix : ""}`;
}

function moveFromPayload(p: Record<string, unknown>): MoveRec {
  return {
    from: String(p.from),
    to: String(p.to),
    type: String(p.piece),
    from2: String(p.from2 ?? ""),
    to2: String(p.to2 ?? ""),
    uci: typeof p.uci === "string" ? p.uci : coordinateUci(p),
    castle: Boolean(p.castle),
    ep: Boolean(p.ep),
    promotes: Boolean(p.promotes),
    captures: Boolean(p.captures),
    double: Boolean(p.double),
  };
}

function notationFromPayload(
  before: GameState,
  p: Record<string, unknown>,
  move: MoveRec,
): NotationMove {
  return storedNotation(p) ?? notationForMove(before, move);
}

function legacyUci(last: NonNullable<ChessState["lastMove"]>): string {
  if (typeof last.uci === "string" && last.uci !== "") {
    return last.uci;
  }
  const coordinate = /^[a-h][1-8][a-h][1-8]([QRBNKqrbnk])?$/.exec(last.san ?? "");
  const letter = coordinate?.[1]?.toLowerCase();
  const suffix = letter === "k" ? "n" : letter === "q" || letter === "r" || letter === "b" || letter === "n" ? letter : "";
  return `${last.from}${last.to}${suffix}`;
}

/** Upgrade the old v1 lastMove shape when the position before that ply is available. */
function completeLastMove(s: ChessState): ChessState["lastMove"] {
  const last = s.lastMove;
  if (last === null) {
    return null;
  }
  const stored = storedNotation(last);
  if (stored !== null) {
    return { ...last, ...stored };
  }
  const fallback = {
    ...last,
    san: typeof last.san === "string" ? last.san : null,
    fide: typeof last.fide === "string" ? last.fide : null,
    uci: legacyUci(last),
  };
  const previous = s.past[s.past.length - 1];
  if (!previous) {
    return fallback;
  }
  const before = reparse(previous.fen);
  if (!before) {
    return fallback;
  }
  const candidates = legalMoves(before, before.turn).filter((move) => move.from === last.from && move.to === last.to);
  if (candidates.length === 0) {
    return fallback;
  }
  let move = candidates[0];
  if (candidates.length > 1) {
    if (typeof last.san !== "string") {
      return fallback;
    }
    const parsed = parseMoveText(before, last.san, "auto");
    if (!("move" in parsed) || !candidates.some((candidate) =>
      candidate.from === parsed.move.from && candidate.to === parsed.move.to && candidate.type === parsed.move.type
    )) {
      return fallback;
    }
    move = parsed.move;
  }
  const notation = notationForMove(before, move);
  return { ...last, san: notation.san, fide: notation.fide, uci: notation.uci };
}

function legacySanToSan(legacy: string, p: Record<string, unknown>): string {
  let base = legacy;
  if (p.castle === true) {
    base = String(p.to) === "g1" || String(p.to) === "g8" ? "O-O" : "O-O-O";
  }
  if (base === "undefined" || base === "") {
    base = `${String(p.from ?? "")}${String(p.to ?? "")}`;
  }
  if (p.mate === true) {
    return `${base}#`;
  }
  return p.check === true ? `${base}+` : base;
}

// -------------------------------------------------------------------- apply

/** Resolve square commands and textual SAN/FIDE/UCI commands against one legal list. */
function resolveMove(s: ChessState, cmd: MoveCommand):
  | { move: MoveRec; notation: NotationMove }
  | ModuleError {
  const textFields = [cmd.san, cmd.fide, cmd.uci].filter((value) => value !== undefined);
  const hasSquares = cmd.from !== undefined || cmd.to !== undefined;
  if (textFields.length > 1 || (textFields.length === 1 && (hasSquares || cmd.promoteTo !== undefined))) {
    return moduleError("bad_command", "a move needs exactly one of from/to, san, fide, or uci");
  }
  if (textFields.length === 1) {
    const format = cmd.san !== undefined ? "san" : cmd.fide !== undefined ? "fide" : "uci";
    const parsed = parseMoveText(s.st, textFields[0], format);
    if ("error" in parsed) {
      return moduleError(parsed.code, parsed.error);
    }
    return parsed;
  }
  const hasSquarePair = cmd.from !== undefined && cmd.to !== undefined;
  if (!hasSquarePair) {
    return moduleError("bad_command", "a move needs exactly one of from/to, san, fide, or uci");
  }
  const from = cmd.from;
  const to = cmd.to;
  if (typeof from !== "string" || typeof to !== "string") {
    return moduleError("illegal_move", "from and to must be square names");
  }
  if (!isSquare(from) || !isSquare(to)) {
    return moduleError("illegal_move", `${from}${to} is not a pair of squares`);
  }
  const legal = legalMoves(s.st, s.st.turn);
  const matches = legal.filter((m) => m.from === from && m.to === to);
  if (matches.length === 0) {
    return moduleError("illegal_move", `${from} to ${to} is not a legal target`);
  }
  if (matches.length === 1) {
    if (cmd.promoteTo !== undefined && cmd.promoteTo !== null && cmd.promoteTo !== "") {
      return moduleError("bad_promotion", `${from}${to} is not a promotion, so promoteTo is wrong`);
    }
    return { move: matches[0], notation: moveNotation(s.st, legal, matches[0]) };
  }
  const want = typeof cmd.promoteTo === "string" ? cmd.promoteTo.toLowerCase() : "";
  if (!["q", "r", "b", "n"].includes(want)) {
    return moduleError("bad_promotion", "a promotion needs promoteTo of q, r, b or n");
  }
  const piece = { q: "queen", r: "rook", b: "bishop", n: "knight" }[want];
  const chosen = matches.find((m) => m.type.startsWith(`${piece}-`));
  if (!chosen) {
    return moduleError("bad_promotion", `${from}${to} cannot promote to ${piece}`);
  }
  return { move: chosen, notation: moveNotation(s.st, legal, chosen) };
}

/** Build the complete event payload for a committed ply. */
function movePayload(
  s: ChessState,
  m: MoveRec,
  notation: NotationMove,
  after: GameState,
  seat: Seat,
  at: number,
  end: EndVerdict | null,
): Record<string, unknown> {
  return {
    ply: s.ply + 1,
    seat,
    san: notation.san,
    fide: notation.fide,
    uci: notation.uci,
    from: m.from,
    to: m.to,
    from2: m.from2,
    to2: m.to2,
    piece: m.type,
    captures: m.captures,
    ep: m.ep,
    castle: m.castle,
    promotes: m.promotes,
    double: m.double,
    check: inCheck(after, after.turn),
    mate: end?.kind === "mate",
    stalemate: end?.kind === "stalemate",
    at,
    halfmove: after.halfmove,
    fullmove: after.fullmove,
    clocks: after.clocks,
    castling: after.castling,
    epTarget: after.epTarget,
    posKey: positionString(after),
  };
}

function clearProposals(s: ChessState, reason: string, events: ModuleEvent[]): void {
  for (const p of s.proposals) {
    events.push({
      type: "proposal.resolved",
      payload: { proposalId: p.id, accept: false, reason },
    });
  }
  s.proposals = [];
}

function endGame(
  s: ChessState,
  reason: string,
  winnerSeat: SeatOrNone,
  detail?: Record<string, unknown>,
): void {
  s.result = { reason, winnerSeat, detail };
  s.proposals = [];
}

/**
 * `result.detail` rebuilt from a logged `game.ended` payload.
 *
 * The payload is the flat form of the same verdict, so a fold must be able to
 * reconstruct the detail from it: the status line reads `detail.flagged` and
 * `detail.by`, and a reloaded table whose fold lost them read "a player flags
 * on time" where the live table said which side. Every field the live path
 * puts in `detail` is therefore also put in the payload by `apply`/`tick`, and
 * this picks them back out by name. An unknown reason (a future game module's)
 * keeps whatever the payload carried rather than inventing a key.
 */
function endDetailFrom(p: Record<string, unknown>): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  for (const k of [
    "winner",
    "by",
    "flagged",
    "acceptedBy",
    "proposedBy",
    "posKey",
    "count",
    "halfmove",
  ]) {
    if (p[k] !== undefined) {
      detail[k] = p[k];
    }
  }
  return detail;
}

// ------------------------------------------------------------ offers, undo, pace

/** The four offers a chess game accepts, and the one amount each names: `draw`
 *  names none, `takeback` names plies, `extend`/`shorten` name milliseconds. */
const OFFER_KINDS = ["draw", "takeback", "extend", "shorten"];

/** Charge the side to move for everything that has run since the stored clocks were
 *  true, exactly as a move or a tick would, and return the banks that leaves (null
 *  when the table set no bank at all). A takeback and a pace change each write a row
 *  that says "the clocks are THESE, true at THIS instant", so both must first charge
 *  what has already been spent: a row that skipped the gap would hand a fold time the
 *  live state had already charged, which is a refund measured in ms. */
function accruedClocks(s: ChessState, at: number): { w: number; b: number } | null {
  if (!s.st.clocks) {
    return null;
  }
  const elapsed = Math.max(0, at - s.clockAtMs);
  const clocks = { ...s.st.clocks };
  const key = s.st.turn === "white" ? "w" : "b";
  clocks[key] = Math.max(0, clocks[key] - elapsed);
  return clocks;
}

/**
 * What the banks and the deadline look like after `ms` is granted to (or taken
 *  from) both seats, and the refusal that says why nobody would agree to it.
 *
 * A `shorten` is refused when it would flag somebody on the spot: a bank at zero is
 *  a flag, and a deadline already in the past is a flag, so the offer that would put
 *  either there is not an offer, it is a result one player decided for the other.
 *  The sentence names the colour and the number of seconds on the wrong side of
 *  zero, which is the whole fact the offerer needs.
 *
 * An `extend` is never refused for being generous, and an extension that reaches
 *  past the bank only extends the bank: a deadline nobody can be charged past their
 *  total is already the honest reading of "the clock", so there is no special case.
 */
function paceCheck(
  s: ChessState,
  ms: number,
  shorten: boolean,
  at: number,
): { clocks: { w: number; b: number } | null; dueAtMs: number | null; payload: Record<string, unknown> } | ModuleError {
  if (s.st.clocks === null && s.dueAtMs === null) {
    return moduleError("bad_command", `that table has no clock to ${shorten ? "shorten" : "extend"}`);
  }
  const delta = shorten ? -ms : ms;
  const banks = accruedClocks(s, at);
  const clocks = banks === null ? null : { w: banks.w + delta, b: banks.b + delta };
  const dueAtMs = s.dueAtMs === null ? null : s.dueAtMs + delta;
  if (clocks) {
    for (const colour of ["white", "black"] as const) {
      const left = colour === "white" ? clocks.w : clocks.b;
      if (left <= 0) {
        return moduleError("bad_command", `that would leave ${colour} with ${Math.trunc(left / 1000)} s`);
      }
    }
  }
  // The deadline belongs to whoever is to move, so it is that colour a shorten can
  // strand: the sentence is the same one, because "40 s on the wrong side of zero"
  // is the same fact about a bank and about a deadline.
  if (dueAtMs !== null && dueAtMs <= at) {
    return moduleError(
      "bad_command",
      `that would leave ${s.st.turn} with ${Math.trunc((dueAtMs - at) / 1000)} s`,
    );
  }
  // `dueAtMs` rides the row only when the table has a deadline: it is what tells a
  // fold to ASSIGN the deadline instead of leaving it alone, and an ordinary tick
  // row carries no such key for exactly that reason.
  const payload: Record<string, unknown> = { clocks, at };
  if (dueAtMs !== null) {
    payload.dueAtMs = dueAtMs;
  }
  return { clocks, dueAtMs, payload };
}

/**
 * Make the live state say what the accepted offer's row says, with the SAME
 *  assignment `fold` makes for a `clock.tick`. `paceCheck` only judges and
 *  computes; the actor persists whatever the state object holds when the rows
 *  commit, so an offer that changed the pace without this wrote a row the
 *  stored state disagreed with - the deadline kept moving on the OLD interval
 *  until somebody reloaded the table and the fold quietly corrected it. The
 *  two rules below are fold's, not a second opinion: banks and their instant
 *  only when the table has banks (a deadline-only table charges nobody, so
 *  `clockAtMs` must not move), and the deadline only when the row names one.
 */
function paceAssign(
  s: ChessState,
  checked: { clocks: { w: number; b: number } | null; dueAtMs: number | null },
  at: number,
): void {
  if (checked.clocks !== null) {
    s.st = { ...s.st, clocks: checked.clocks };
    s.clockAtMs = at || s.clockAtMs;
  }
  if (checked.dueAtMs !== null) {
    s.dueAtMs = checked.dueAtMs;
  }
}

/** The milliseconds a pace offer named. `propose` validated the number before the
 *  row was written, so an offer's own `arg` holds a whole number in range. */
function offerMs(p: Proposal): number {
  const a = p.arg as { ms?: unknown } | undefined;
  return typeof a?.ms === "number" ? a.ms : 0;
}

/**
 * How deep a takeback is, judged against the game as it is RIGHT NOW.
 *
 * `propose` runs it so the offerer learns at once that its number is out of range,
 *  and `respond` runs it again on the answer because the game moved in between: an
 *  offer of 8 plies that outlived 6 of its plies names a rewind that no longer
 *  exists, and nothing was written, so the row the answer would have written is
 *  never a lie about a position nobody restored.
 */
function takebackDepth(s: ChessState, arg: unknown): number | ModuleError {
  if (s.ply === 0) {
    return moduleError("bad_command", "the game has not started, so there is nothing to take back");
  }
  const a = (arg && typeof arg === "object" ? arg : {}) as Record<string, unknown>;
  const given = a.plies === undefined || a.plies === null ? 2 : a.plies;
  // A NUMBER THE WIRE DELIVERED AS A STRING IS A CLIENT BUG, NOT AN AMOUNT: the row
  // must hold exactly the number that was checked, because a fold replays the row
  // and `Number("2")` in one place and `"2"` in another is how a reloaded table
  // ends up with a different depth than the game played.
  if (typeof given !== "number" || !Number.isInteger(given) || given < 1 || given > TAKEBACK_MAX_PLIES) {
    // The refusal QUOTES a non-number, so the number 2 and the string "2" are told
    // apart by the sentence and not by the type alone.
    return moduleError("bad_command", `a takeback undoes 1 to ${TAKEBACK_MAX_PLIES} plies (got ${typeof given === "number" ? String(given) : JSON.stringify(given)})`);
  }
  const plies = given;
  if (plies > s.ply) {
    return moduleError("bad_command", `that would undo ${plies} plies and only ${s.ply} have been played`);
  }
  return plies;
}

/** The amount a pace offer names, and the row that applying it would write. */
function paceOffer(
  s: ChessState,
  arg: unknown,
  shorten: boolean,
  at: number,
): { ms: number; payload: Record<string, unknown> } | ModuleError {
  const a = (arg && typeof arg === "object" ? arg : {}) as Record<string, unknown>;
  // The string-is-not-a-number rule, stated once per offer kind because both rows
  // are re-applied by a fold: see `takebackDepth`.
  const given = a.ms;
  if (typeof given !== "number" || !Number.isInteger(given) || given < PACE_MS_MIN || given > PACE_MS_MAX) {
    return moduleError("bad_command", `ms must be between ${PACE_MS_MIN} and ${PACE_MS_MAX}`);
  }
  const ms = given;
  const checked = paceCheck(s, ms, shorten, at);
  if ("code" in checked) {
    return checked;
  }
  return { ms, payload: checked.payload };
}

/**
 * Put the state back where the row says it was: board, turn, castling rights, the
 *  en-passant square, both counters, the ply counter, the repetition map and the
 *  truncated history. `apply` runs this and writes the row, and `fold` runs the
 *  same assignment off the same numbers, so a reloaded table and a live one hold
 *  the same position after a takeback - the whole point of a checkpoint row.
 */
function undoneAssign(
  s: ChessState,
  taken: number,
  restored: GameState,
  pos: Record<string, number>,
  clocks: { w: number; b: number } | null,
  at: number,
): void {
  s.st = { ...restored, clocks };
  s.pos = pos;
  s.ply = Math.max(0, s.ply - taken);
  s.past = s.past.slice(0, Math.max(0, s.past.length - taken));
  // The undone plies get no time back and no time forward: the banks are the ones
  // the game had, charged for what has run since the last row, and the deadline
  // stays the wall-clock instant it was - an undo changes whose move it is, not
  // when that move is due.
  s.clockAtMs = at;
  s.lastMove = null;
  s.result = null;
}

/**
 * The `game.undone` row: the position the game returned to, in exactly the shape
 *  `init`'s `position` override takes (which makes the row also a start position a
 *  recording can be re-read from), the repetition map with the undone plies'
 *  occurrences stepped back, and the clocks the state already had.
 *
 * `pos` is decremented once per undone ply, by the key each of those plies added.
 *  That is the whole rule, and it lands the right answer for free: when the
 *  position being returned to also occurred inside the window being erased, its own
 *  key is one of the keys being stepped back, so the restored position comes out
 *  with the count it had before those plies and the next move into it cannot
 *  re-award threefold. A key that reaches zero is deleted, so the map never grows
 *  an entry that says "seen zero times".
 */
function undonePayload(
  s: ChessState,
  taken: number,
  restored: GameState,
  at: number,
  bySeat: Seat,
): { payload: Record<string, unknown>; pos: Record<string, number> } {
  const pos: Record<string, number> = { ...s.pos };
  for (const entry of s.past.slice(s.past.length - taken)) {
    const left = (pos[entry.key] ?? 0) - 1;
    if (left <= 0) {
      delete pos[entry.key];
    } else {
      pos[entry.key] = left;
    }
  }
  return {
    pos,
    payload: {
      ply: s.ply - taken,
      taken,
      restored: {
        board: arrayToBoardMap(restored.board),
        turn: restored.turn,
        castling: restored.castling,
        epTarget: restored.epTarget,
        halfmove: restored.halfmove,
        fullmove: restored.fullmove,
      },
      pos,
      clocks: accruedClocks(s, at),
      clockAtMs: at,
      bySeat,
    },
  };
}

function apply(
  state: GameStateLike,
  seat: SeatOrNone,
  cmd: MoveCmd,
  nowMsInput?: number,
): ModuleEvent[] | ModuleError {
  const s = asState(state);
  // The instant the table actor says it is, not the state's last-known one.
  // `GameModule.apply` names this argument for exactly one reason (see
  // `src/games/index.ts`): proposal ids and clock accrual are server facts, and
  // the actor owns the wall clock. A bare call in a test, or one where the
  // argument is absent, falls back to the state's own instant - which is what
  // makes `applyAt` and `apply` the same function.
  const nowMs = Math.trunc(Number(nowMsInput));
  const at = Number.isFinite(nowMs) ? nowMs : s.clockAtMs;

  if (cmd.type === "move" || cmd.type === "resign" || cmd.type === "propose" || cmd.type === "respond") {
    if (s.result) {
      return moduleError("game_over", `this game is over (${s.result.reason})`);
    }
  }

  switch (cmd.type) {
    case "move": {
      if (seat === null) {
        return moduleError("not_your_seat", "this seat is not claimed, so nobody may move");
      }
      if (sideOf(seat, s) !== s.st.turn) {
        return moduleError(
          "not_your_turn",
          `${sideOf(seat, s)} is seated here and it is ${s.st.turn} to move`,
        );
      }
      const resolved = resolveMove(s, cmd);
      if ("code" in resolved) {
        return resolved;
      }
      const m = resolved.move;
      const before = s.st;
      const after = applyMove(before, m);
      const events: ModuleEvent[] = [];
      // A move supersedes every open proposal (FIDE's own claim rules need the
      // offer to be made and answered between moves). A takeback offer is
      // superseded here too, which is what the spec asks for: an unanswered
      // request to rewind is a request the offerer's own next move withdrew.
      clearProposals(s, "superseded by a move", events);
      // The verdict first: the payload carries it, so a viewer renders the ply's
      // outcome from the event alone. `classifyEnd` is the expensive part of a
      // move (it enumerates the replies) and it runs exactly once per move.
      const end = classifyEnd(after);
      const notation = resolved.notation;
      const payload = movePayload(s, m, notation, after, seat, at, end);
      const ply = s.ply + 1;
      s.st = after;
      s.ply = ply;
      s.lastMove = { from: m.from, to: m.to, san: notation.san, fide: notation.fide, uci: notation.uci, ply };
      bumpPosition(s, before);
      // Accrual rides on the move's own clocks, so the fold never needs a
      // separate clock event to reproduce a state after a move.
      s.clockAtMs = at;
      // The deadline is one whole budget from the instant this move landed. The
      // spare of the budget this move used does NOT ride along: `at + perMove`
      // and not `dueAtMs + perMove` is the no-rollover rule, and the fold assigns
      // the same value from the row's own `at`.
      if (s.perMove !== null) {
        s.dueAtMs = at + s.perMove;
      }
      events.unshift({ type: "game.move", payload });

      if (end) {
        const winnerSeat = end.winner === "draw" ? null : seatFor(end.winner, s);
        endGame(s, end.kind, winnerSeat, { winner: end.winner });
        events.push({
          type: "game.ended",
          payload: { reason: end.kind, winnerSeat, winner: end.winner, ply },
        });
        return events;
      }
      // Position-derived draws are awarded on the move that causes them, which
      // is also when the mover can claim them.
      if ((s.pos[payload.posKey as string] ?? 0) >= REPETITIONS_TO_DRAW) {
        endGame(s, "threefold", null, { posKey: payload.posKey, count: s.pos[payload.posKey as string] });
        events.push({
          type: "game.ended",
          payload: {
            reason: "threefold",
            winnerSeat: null,
            ply,
            posKey: payload.posKey,
            count: s.pos[payload.posKey as string],
          },
        });
        return events;
      }
      if (after.halfmove >= FIFTY_MOVE_LIMIT) {
        endGame(s, "fiftyMove", null, { halfmove: after.halfmove });
        events.push({
          type: "game.ended",
          payload: { reason: "fiftyMove", winnerSeat: null, ply, halfmove: after.halfmove },
        });
        return events;
      }
      return events;
    }

    case "resign": {
      if (seat === null) {
        return moduleError("not_your_seat", "an unclaimed seat cannot resign");
      }
      const events: ModuleEvent[] = [];
      clearProposals(s, "the game ended", events);
      endGame(s, "resign", seat === 0 ? 1 : 0, { by: sideOf(seat, s) });
      events.push({
        type: "game.ended",
        payload: { reason: "resign", winnerSeat: seat === 0 ? 1 : 0, by: sideOf(seat, s), ply: s.ply },
      });
      return events;
    }

    case "propose": {
      if (seat === null) {
        return moduleError("not_your_seat", "an unclaimed seat cannot make an offer");
      }
      if (!OFFER_KINDS.includes(cmd.kind)) {
        return moduleError(
          "bad_command",
          `the chess module accepts ${OFFER_KINDS.join(", ")} proposals in this build`,
        );
      }
      if (s.proposals.some((p) => p.bySeat !== seat)) {
        return moduleError("bad_command", "the other seat has an offer open already");
      }
      // The amount is validated when the offer is MADE, so an answerer is never
      // asked to consent to something the module would refuse to apply, and the
      // number that travels in the row is the number that was checked.
      let offered: Record<string, number> | undefined;
      if (cmd.kind === "takeback") {
        const depth = takebackDepth(s, cmd.arg);
        if (typeof depth !== "number") {
          return depth;
        }
        offered = { plies: depth };
      } else if (cmd.kind === "extend" || cmd.kind === "shorten") {
        const pace = paceOffer(s, cmd.arg, cmd.kind === "shorten", at);
        if ("code" in pace) {
          return pace;
        }
        offered = { ms: pace.ms };
      }
      const id = proposalId(s, cmd.kind, seat, at);
      if (s.proposals.some((p) => p.id === id)) {
        return moduleError("bad_command", "that offer is open already");
      }
      const p: Proposal = { id, kind: cmd.kind, bySeat: seat, openedAt: at, arg: offered };
      s.proposals = [...s.proposals.filter((x) => x.bySeat !== seat), p];
      // `arg` rides the row: an answerer consents to an amount, and after a
      // reconnect the offer's own row is the only place that amount can still be
      // read. Table-scope offers already carry it, so a game-scope one does too.
      return [{ type: "proposal.opened", payload: { proposalId: id, kind: p.kind, bySeat: seat, openedAt: at, arg: offered } }];
    }

    case "respond": {
      if (seat === null) {
        return moduleError("not_your_seat", "an unclaimed seat cannot answer an offer");
      }
      const p = s.proposals.find((x) => x.id === cmd.proposalId);
      if (!p) {
        return moduleError("bad_command", "no such proposal (it expired or was already answered)");
      }
      // The deadline is enforced here as well as from `tick`, because `tick` runs on
      // the actor's heartbeat and there is therefore always a window - up to one tick
      // - between the instant an offer ran out and the instant its `proposal.resolved`
      // row exists. Answering inside that window must be a refusal: the client has
      // already been told (by `lapsesAt`, and by the answer's own `projection`) that
      // the offer is over, and a game cannot end by agreement on an offer that the
      // log is about to record as having run out.
      if (at - p.openedAt >= PROPOSAL_TTL_MS) {
        return moduleError(
          "bad_command",
          `that offer ran out ${Math.ceil((at - p.openedAt - PROPOSAL_TTL_MS) / 1000)} s ago (an offer lapses 60 s after it is made)`,
        );
      }
      if (p.bySeat === seat) {
        return moduleError("bad_command", "you cannot answer your own offer");
      }
      const events: ModuleEvent[] = [];
      s.proposals = s.proposals.filter((x) => x.id !== p.id);
      events.push({
        type: "proposal.resolved",
        payload: { proposalId: p.id, accept: cmd.accept, bySeat: seat },
      });
      if (!cmd.accept) {
        return events;
      }
      // A pace change is the one accepted offer that changes the game without
      // ending it, and it writes itself as a `clock.tick` row that ASSIGNS the new
      // banks and (when the table has a deadline) the new deadline. It is the same
      // row type an ordinary second-tick writes, because it makes the same
      // statement - "the clocks are THESE, true at THIS instant" - and `dueAtMs` is
      // the one key that adds "and the deadline is now THIS", which no ordinary
      // tick carries, so a fold never mistakes a display tick for a pace change.
      if (p.kind === "extend" || p.kind === "shorten") {
        const checked = paceCheck(s, offerMs(p), p.kind === "shorten", at);
        if ("code" in checked) {
          return checked;
        }
        paceAssign(s, checked, at);
        return [...events, { type: "clock.tick", payload: checked.payload }];
      }
      if (p.kind === "takeback") {
        const taken = takebackDepth(s, p.arg);
        if (typeof taken !== "number") {
          return taken;
        }
        const entry = s.past[s.past.length - taken];
        const restored = reparse(entry.fen);
        if (restored === null) {
          return moduleError("bad_config", "the stored start position is not one this server wrote");
        }
        const { payload, pos } = undonePayload(s, taken, restored, at, seat);
        undoneAssign(s, taken, restored, pos, (payload.clocks as { w: number; b: number } | null) ?? null, at);
        return [...events, { type: "game.undone", payload }];
      }
      endGame(s, "agreement", null, { acceptedBy: sideOf(seat, s), proposedBy: sideOf(p.bySeat, s) });
      events.push({
        type: "game.ended",
        payload: {
          reason: "agreement",
          winnerSeat: null,
          ply: s.ply,
          acceptedBy: sideOf(seat, s),
          proposedBy: sideOf(p.bySeat, s),
        },
      });
      return events;
    }

    case "ready":
    case "leave":
      // Seat bookkeeping is the table actor's business: it needs the seats
      // table and the series row, which a game module must not reach for.
      return moduleError("unknown_command", `${cmd.type} is a table command, not a game command`);

    default: {
      const seen = cmd as unknown as { type: string };
      return moduleError("unknown_command", `the chess module does not implement "${seen.type}"`);
    }
  }
}

// --------------------------------------------------------------------- fold

/**
 * Rebuild state by replaying committed events. This is what a snapshot
 * hydration and a rewind both use, so it must reproduce `apply`'s result
 * exactly from event payloads alone - the test suite asserts that equivalence,
 * because a fold that drifts turns a reconnect into a different board.
 */
function fold(state: GameStateLike, ev: ModuleEvent): GameStateLike {
  const s = asState(state);
  const p = (ev.payload ?? {}) as Record<string, unknown>;
  switch (ev.type) {
    case "game.move": {
      // The payload carries everything needed to re-derive the position, so a
      // fold never re-runs legality: it replays the move the server already
      // judged. `piece` is the wire name that lands on `to`.
      const m = moveFromPayload(p);
      const before = s.st;
      const notation = notationFromPayload(before, p, m);
      s.st = applyMove(before, m);
      s.ply = Number(p.ply) || s.ply + 1;
      s.lastMove = {
        from: m.from,
        to: m.to,
        san: notation.san,
        fide: notation.fide,
        uci: notation.uci,
        ply: s.ply,
      };
      s.proposals = [];
      // A committed clock accrual is absolute (ms left, plus the ms it was true
      // at), so replaying it cannot drift with wall-clock gaps between events -
      // provided the fold takes the base from the payload, which it does.
      if (p.clocks && typeof p.clocks === "object") {
        const c = p.clocks as { w?: number; b?: number };
        s.st.clocks = typeof c.w === "number" && typeof c.b === "number" ? { w: c.w, b: c.b } : null;
      }
      if (typeof p.at === "number") {
        s.clockAtMs = p.at;
        // The deadline is a function of the move's own instant, so a fold that
        // knows the instant can rebuild the deadline without being told it: the
        // same `at + perMove` the live path assigned, from the same two numbers.
        if (s.perMove !== null) {
          s.dueAtMs = p.at + s.perMove;
        }
      }
      bumpPosition(s, before);
      return s;
    }
    case "game.undone": {
      // The checkpoint case, and the reason a takeback cannot drift: the row states
      // the position, the repetition map and the clocks as of the takeback, so a
      // fold assigns them instead of re-deriving them from the plies it removed -
      // which would mean re-running the legality the log already judged. A row that
      // states no board (a log read of a game that hides information while it is
      // still running nulls `restored` on purpose) states nothing about the
      // position, so it changes nothing about it.
      const restored = p.restored as Record<string, unknown> | null;
      if (!restored || typeof restored !== "object") {
        return s;
      }
      const taken = Math.max(0, Number(p.taken) || 0);
      const clocks = p.clocks as { w?: number; b?: number } | null;
      undoneAssign(
        s,
        taken,
        stateFromParts({
          board: restored.board as Record<string, string>,
          turn: restored.turn === "black" ? "black" : "white",
          castling: typeof restored.castling === "string" ? restored.castling : "",
          epTarget:
            restored.epTarget === undefined || restored.epTarget === null
              ? null
              : (String(restored.epTarget) as Square),
          halfmove: Number(restored.halfmove) || 0,
          fullmove: Math.max(1, Number(restored.fullmove) || 1),
        }),
        (p.pos as Record<string, number>) ?? {},
        clocks && typeof clocks.w === "number" && typeof clocks.b === "number" ? { w: clocks.w, b: clocks.b } : null,
        Number(p.clockAtMs) || s.clockAtMs,
      );
      // `ply` comes from the row, not from the arithmetic above: the row is the
      // counter's truth, and a fold that recomputed it could disagree with the
      // table that wrote the row.
      if (typeof p.ply === "number") {
        s.ply = p.ply;
      }
      return s;
    }
    case "game.ended": {
      const winnerSeat = p.winnerSeat;
      s.result = {
        reason: String(p.reason),
        winnerSeat: winnerSeat === 0 || winnerSeat === 1 ? winnerSeat : null,
        detail: (p.detail as Record<string, unknown>) ?? endDetailFrom(p),
      };
      s.proposals = [];
      return s;
    }
    case "proposal.opened": {
      s.proposals = [
        ...s.proposals.filter((x) => x.bySeat !== Number(p.bySeat)),
        {
          id: String(p.proposalId),
          kind: String(p.kind),
          bySeat: Number(p.bySeat) as Seat,
          openedAt: Number(p.openedAt) || 0,
          // The amount travels with the offer, so a rejoined seat is still told
          // what its answer would be consenting to.
          arg: p.arg,
        },
      ];
      return s;
    }
    case "proposal.resolved": {
      s.proposals = s.proposals.filter((x) => x.id !== String(p.proposalId));
      return s;
    }
    case "clock.tick": {
      const c = p.clocks as { w?: number; b?: number };
      // Banks are a property of the TABLE, not of the row: `paceAssign` states
      // the rule for the live path ("banks and their instant only when the
      // table has banks"), and the fold must state the same one. Checking the
      // row alone would let a clocks-carrying row fold onto a no-bank state
      // and CREATE banks there - the fold diverging from the state it is
      // supposed to reproduce, and `tickOnce` persisting the divergence.
      if (s.st.clocks !== null && c && typeof c.w === "number" && typeof c.b === "number") {
        s.st.clocks = { w: c.w, b: c.b };
        s.clockAtMs = Number(p.at) || s.clockAtMs;
      }
      // A tick that names a deadline is a pace change, and only one: an accepted
      // `extend`/`shorten` writes the new deadline beside the new banks, and the
      // deadline belongs to whoever is to move, so the fold assigns the row's
      // instant. An ordinary tick names no `dueAtMs` and must not clear one.
      if (typeof p.dueAtMs === "number") {
        s.dueAtMs = p.dueAtMs;
      }
      return s;
    }
    default:
      // Table-level events (seat.claimed, presence, intermission) carry no
      // chess state, and a fold must not stop at them: the log is interleaved.
      return s;
  }
}

// --------------------------------------------------------------------- tick

/**
 * Clocks: the server is the only clock, so accrual is computed from
 * `clockAtMs` (the ms at which the stored ms-left were true) to `nowMs`. The
 * event is a display cadence (at most one a second) but the accrual is exact,
 * because every event carries the absolute ms-left and the ms it was true at -
 * so folding any subset of them reproduces the same clocks, and a throttled
 * stream cannot lose time.
 *
 * A table may run on a bank, on a per-move deadline, or on both, and either one
 * ending is the same verdict: `timeout`, with `flagged` naming the colour. No new
 * reason and no new event exist for a deadline, so a client, a recording and the
 * series bookkeeping all read a deadline flag exactly as they read a bank flag.
 * The deadline is checked against `dueAtMs` - the state's own instant - which is
 * why a move resetting it is what makes "you must move every 30 s" mean every 30
 * s and not "30 s from when the game started".
 */
function tick(state: GameStateLike, nowMsInput: number, seat: SeatOrNone): ModuleEvent[] {
  void seat;
  const s = asState(state);
  if (s.result) {
    return [];
  }
  const nowMs = Math.trunc(Number(nowMsInput));
  if (!Number.isFinite(nowMs) || nowMs <= s.clockAtMs) {
    return [];
  }
  // Offers first, and on the same instant the clocks are read at. The module's
  // `view` has advertised `lapsesAt` for every open offer since this build
  // shipped, but nothing ever lapsed a game-scope one from time: `tick` was the
  // only caller with a `nowMs`, and it returned as soon as it decided there was
  // no clock to accrue - so a table with no clocks kept a draw offer in
  // `projection.proposals` past its own `lapsesAt`, answerable forever, while
  // the projection said it had run out. Lapsing here (rather than from the
  // table actor) is what makes the rule one rule: the offer lives in the game
  // state, and only this module can take it out. It is also the only thing a
  // deadline-only table has to do on a tick, so nothing below may run before it.
  const due = s.proposals.filter((p) => nowMs - p.openedAt >= PROPOSAL_TTL_MS);
  const events: ModuleEvent[] = due.map((p) => ({
    type: "proposal.resolved",
    payload: { proposalId: p.id, accept: false, reason: "expired", bySeat: p.bySeat },
  }));
  s.proposals = s.proposals.filter((p) => nowMs - p.openedAt < PROPOSAL_TTL_MS);

  const mover: Color = s.st.turn;
  const outOfBudget = s.dueAtMs !== null && nowMs >= s.dueAtMs;
  if (!s.st.clocks) {
    // No bank: there is nothing to accrue and no `clock.tick` worth writing, so a
    // deadline-only table says nothing until its deadline arrives. `clockAtMs`
    // stays where it is, because no time was charged to anybody - the fold of
    // these events has to land on the same instant for the same reason.
    if (!outOfBudget) {
      return events;
    }
    const flaggedSeat = seatFor(mover, s);
    endGame(s, "timeout", flaggedSeat === 0 ? 1 : 0, { flagged: mover });
    return [
      ...events,
      {
        type: "game.ended",
        payload: { reason: "timeout", winnerSeat: flaggedSeat === 0 ? 1 : 0, flagged: mover, ply: s.ply },
      },
    ];
  }
  const elapsed = nowMs - s.clockAtMs;
  const clocks = { ...s.st.clocks };
  clocks[mover === "white" ? "w" : "b"] = Math.max(0, clocks[mover === "white" ? "w" : "b"] - elapsed);
  const flagged: Color | null = outOfBudget
    ? mover
    : clocks.w <= 0 || clocks.b <= 0
      ? clocks.w <= 0
        ? "white"
        : "black"
      : null;

  if (!flagged) {
    if (elapsed < CLOCK_EVENT_MS) {
      return events;
    }
    s.st = { ...s.st, clocks };
    s.clockAtMs = nowMs;
    return [...events, { type: "clock.tick", payload: { clocks, at: nowMs } }];
  }

  const flaggedSeat = seatFor(flagged, s);
  // The flag writes its own clocks back, as the non-flag branch above does. It
  // used to compute them, emit them and throw them away: the state the actor
  // persists is built by folding those events, so a reloaded table showed a
  // flagged clock still holding its full time while its own status line named
  // which side flagged - the fold of one commit disagreed with the state that
  // commit produced. (The actor hands `tick` a clone, so this mutation cannot
  // double-charge anyone.)
  s.st = { ...s.st, clocks };
  s.clockAtMs = nowMs;
  endGame(s, "timeout", flaggedSeat === 0 ? 1 : 0, { flagged });
  return [
    ...events,
    { type: "clock.tick", payload: { clocks, at: nowMs } },
    {
      type: "game.ended",
      payload: { reason: "timeout", winnerSeat: flaggedSeat === 0 ? 1 : 0, flagged, ply: s.ply },
    },
  ];
}

// --------------------------------------------------------------------- view

/** The status line, verbatim from the string list the plan carried over. ASCII
 *  only, so nothing downstream has to care about encoding. */
export function statusText(
  s: ChessState,
  role: "player" | "watcher",
  seat: SeatOrNone,
): string {
  const turnName = s.st.turn === "white" ? "white" : "black";
  if (s.result) {
    switch (s.result.reason) {
      case "mate":
        return `checkmate - ${s.result.winnerSeat === 0 ? sideOf(0, s) : sideOf(1, s)} wins`;
      case "stalemate":
        return "stalemate - draw";
      case "agreement":
        return "draw by agreement";
      case "threefold":
        return "draw by threefold repetition";
      case "fiftyMove":
        return "draw by the fifty-move rule";
      case "resign":
        return `${(s.result.detail?.by as string) ?? "a player"} resigns`;
      case "timeout":
        return `${(s.result.detail?.flagged as string) ?? "a player"} flags on time`;
      case "abandoned":
        return "series claimed by the present seat";
      default:
        return `game over - ${s.result.reason}`;
    }
  }
  if (role === "watcher" || seat === null) {
    return role === "watcher" ? "spectator" : `${turnName} to move`;
  }
  const mine = sideOf(seat, s);
  if (mine !== s.st.turn) {
    return `${turnName} to move`;
  }
  return inCheck(s.st, s.st.turn) ? `${turnName} to move - in check` : `${turnName} to move`;
}

/** Which colour's eyes a viewer gets: a seat sees its own colour, a watcher (or an
 *  unclaimed seat) sees the side to move's. One table viewpoint, so a watcher never
 *  knows more than whichever player is thinking. */
function eyesOf(s: ChessState, role: "player" | "watcher", seat: SeatOrNone): Color {
  return role === "watcher" || seat === null ? s.st.turn : sideOf(seat, s);
}

function view(
  state: GameStateLike,
  role: "player" | "watcher",
  seat: SeatOrNone,
): Projection {
  const s = asState(state);
  const mover = s.st.turn;
  const previousMover = mover === "white" ? "black" : "white";
  const hidden = hidesInformation(s.variant);
  const eyes = eyesOf(s, role, seat);
  const lit = hidden ? litSquares(s.st.board, eyes) : null;
  // Redaction: whose dots do you get? For chess:standard the watcher sees the side to
  // move's targets so the dots still render, and the player whose seat is not to move
  // sees none, because it is not their turn to aim anything. In dark the same rule
  // gives the watcher the mover's eyes, which is what makes the promise provable: a
  // spectator sees exactly what the player to move sees, never the union of both.
  const maySeeTargets =
    !s.result && (role === "watcher" ? true : seat !== null && sideOf(seat, s) === mover);
  const legal = maySeeTargets ? legalMoves(s.st, mover) : [];
  const targets = legal.map((m) => {
    const notation = moveNotation(s.st, legal, m);
    const revealText = !hidden || eyes === mover;
    return {
      from: m.from,
      to: m.to,
      san: revealText ? notation.san : null,
      fide: revealText ? notation.fide : null,
      uci: notation.uci,
      // A capture claims an occupant, and an unlit square is one the viewer has no
      // evidence about: the answer there is "the server is not telling you", not
      // `false`. `promotes` and `castle` stay - they name the mover's own pieces,
      // which the mover always knows where they stand.
      captures: lit && !lit[SQUARES.indexOf(m.to as Square)] ? null : m.captures,
      ep: m.ep,
      castle: m.castle,
      promotes: m.promotes,
    };
  });

  return {
    game: "chess",
    variant: s.variant,
    ply: s.ply,
    turn: mover,
    // Dark chess's board: the piece wire at every square the viewer can see, and
    // `null` - never an omitted key, never `blank` - at the ones it cannot. A piece
    // that walks into an unlit square leaves the viewer's map, because the viewer has
    // no evidence it is anywhere at all.
    board:
      lit === null
        ? arrayToBoardMap(s.st.board)
        : Object.fromEntries(
            SQUARES.map((name, i) => [name, lit[i] ? s.st.board[i] : null] as [string, string | null]),
          ),
    // ABSENT (not empty, not null) when nothing is hidden, which is what lets
    // chess:standard ship the bytes it always did and lets any client ask "is this
    // game foggy?" with one `Array.isArray` test instead of a list of variant names.
    ...(lit === null ? {} : { lit: SQUARES.filter((_, i) => lit[i]) }),
    castling: s.st.castling,
    epTarget: s.st.epTarget,
    halfmove: s.st.halfmove,
    fullmove: s.st.fullmove,
    // Whether the mover is in check is a fact about the mover's position, so it is
    // told to the mover and to watchers only: a player told their OPPONENT is in
    // check has been told where an attacker stands, which dark chess is the game of
    // not telling them. `null` is the vocabulary for that, never a quiet `false`.
    check: !hidden || eyes === mover ? inCheck(s.st, mover) : null,
    legalTargets: targets,
    clocks: s.st.clocks,
    clockAtMs: s.clockAtMs,
    // The deadline travels as the server's own two numbers - the budget, and the
    // instant the side to move is due - because a client that summed `at + perMove`
    // would be a second answer about when a move is due, and only one of the two can
    // be right after an accepted `extend`. Absent when the table set no deadline, so
    // a bank-only table's projection is the bytes it always was.
    ...(s.perMove === null
      ? {}
      : { moveMs: s.perMove, dueAtMs: s.dueAtMs }),
    seatColor: { 0: s.seatColor[0], 1: s.seatColor[1] },
    mySeat: seat,
    myColor: seat === null ? null : sideOf(seat, s),
    status: statusText(s, role, seat),
    proposals: s.proposals.map((p) => ({
      proposalId: p.id,
      kind: p.kind,
      bySeat: p.bySeat,
      byColor: sideOf(p.bySeat, s),
      openedAt: p.openedAt,
      lapsesAt: p.openedAt + PROPOSAL_TTL_MS,
      // The amount rides into the projection for the same reason it rides in the
      // row: the answerer has to see the number they are consenting to before they
      // answer, and after a reconnect the projection is the only copy still live.
      // A draw has no amount, so it gets no `arg` key at all.
      ...(p.arg === undefined ? {} : { arg: p.arg }),
      mine: seat !== null && p.bySeat === seat,
    })),
    result: s.result,
    lastMove: (() => {
      const last = completeLastMove(s);
      return last === null
        ? null
        : {
            ...last,
            ...(hidden && eyes !== previousMover ? { san: null, fide: null } : {}),
          };
    })(),
  };
}

// ------------------------------------------------- the platform's four questions

/** `dark` is the variant with hidden information; `standard` has none, and a flag
 *  on the module would redact the log of a game that hides nothing. */
function hidesInformation(variant: string): boolean {
  return variant === DARK;
}

/**
 * The keys a running dark game answers `null` at, named by the file that wrote them.
 *
 * The kept set is a move's skeleton (`ply`, `at`, `from`, `to`, `from2`, `to2`,
 * `halfmove`, `fullmove`, `clocks`) plus the ply counter: enough to follow a game,
 * never enough to reconstruct a board. Everything here either names a piece, states
 * whether something was taken, or lets a spectator compute repetition and check from
 * the truth. SAN and FIDE name the moving piece; UCI retains only coordinates and the
 * promotion piece, so it remains public.
 */
function hiddenLogFields(variant: string): string[] {
  return hidesInformation(variant) ? [...HIDDEN_LOG_FIELDS] : [];
}

/**
 * Validate a pasted start position and return its canonical spelling.
 *
 * The refusal list is `fen.ts`'s - the one place this server answers "what does this
 * pasted string mean" - and this is the contract-shaped wrapper around it, so the
 * platform stores a string it never parsed and refuses with the code the protocol
 * already carries.
 */
function normalizeStart(text: unknown): { canonical: string } | ModuleError {
  const out = parseStart(text);
  if (!out.ok) {
    return moduleError("bad_config", out.message);
  }
  return { canonical: out.start.normalized };
}

/** `[Date]`/`[UTCDate]`, spelled the way a PGN spells them, from the game's own
 *  first row: `game.started` is that stream's row 1, so a per-game file is dated by
 *  the instant that game began. */
function dateHeaders(ts: number): string[] | ModuleError {
  // Every ts this server writes is `Date.now()`, so a row outside `Date`'s own
  // bound (±8.64e15 ms) is a row this process could not have written - and
  // `new Date` outside the bound is an Invalid Date whose fields are NaN and
  // whose `toISOString()` THROWS, which would surface as an unhandled 500 on a
  // read, or as a file dated `NaN.NaN.NaN` if the throw were caught. The
  // refusal is the module's own `bad_config`: the file is the log's rendering,
  // and a log the renderer cannot date is a log it must not render.
  if (!Number.isFinite(ts) || Math.abs(ts) > 8.64e15) {
    return moduleError("bad_config", "this game's first row carries an instant no date can be spelled from");
  }
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())}`;
  return [`[Date "${ymd}"]`, `[UTCDate "${d.toISOString().slice(0, 10)}"]`];
}

/** `[Result]`, mapped from the row rather than re-judged: a lazy export that
 *  invented its own verdict is a file that disagrees with the log it renders. */
function resultOf(p: Record<string, unknown> | null): string {
  if (!p) {
    return "*";
  }
  const reason = String(p.reason);
  if (reason === "mate" || reason === "resign" || reason === "timeout") {
    return p.winnerSeat === 0 ? "1-0" : p.winnerSeat === 1 ? "0-1" : "*";
  }
  if (reason === "stalemate" || reason === "threefold" || reason === "fiftyMove" || reason === "agreement") {
    return "1/2-1/2";
  }
  return "*";
}

/**
 * One move's text, spelled from the row's own fields.
 *
 * Castling is named from `castle` and the KING's own landing square rather than from
 * the `san` string because the flags are in the row and the file should read like
 * chess: `O-O` is what a stranger's PGN reader expects and `e1g1` is the UCI form.
 * The king's destination is the square the two
 * notations actually distinguish - `g1`/`g8` is the kingside, `c1`/`c8` the queenside
 * - while `to2` names the ROOK's hop (`f1` on a kingside castle, `d1` on a queenside
 * one), so keying the name off `to2` spells BOTH castles `O-O-O`: that is what the
 * first cut did, and `verify.sh` §13 now measures a castle in each direction so the
 * two spellings cannot be swapped again by an edit that reads plausible.
 *
 * New rows already carry the same check/mate suffix in `san`. If replay cannot
 * reconstruct a legacy row, its stored coordinate text is retained and decorated
 * only with the row's `check`/`mate` flags; no SAN is invented without context.
 */
function moveText(p: Record<string, unknown>, notation?: NotationMove): string {
  if (notation) {
    return notation.san;
  }
  const san = textValue(p.san);
  const fide = textValue(p.fide);
  const uci = textValue(p.uci);
  if (san !== "" && !isCoordinateText(san)) {
    return san;
  }
  if (fide !== "") {
    return fide;
  }
  if (san !== "") {
    return legacySanToSan(san, p);
  }
  if (uci !== "") {
    return uci;
  }
  return legacySanToSan("", p);
}

/**
 * Render one game's rows as a file a stranger can open.
 *
 * A rendering of the log and nothing else: every byte comes from a row or from the
 * table facts handed in, and the move text is canonical SAN. Old coordinate rows are
 * reconstructed from the replay position when possible; without that context,
 * legacy stored text is retained with its check/mate decoration.
 * An undone ply is simply not in the move text - the rows a takeback erased are not
 * in the stream, and the log grows, it never shrinks - so the text is the move list
 * that remains, with the undo rendered as a comment naming how many plies went back.
 */

/**
 * One identifier-section value, escaped the way PGN's standard says: a quote
 * and a brace are written with a backslash, because the value sits inside
 * `"..."` and a raw quote ends the value early (`[Event "Tab"le"]` parses as
 * an ENDED header), and a raw brace opens a comment the rest of the line never
 * closes. The table name and the seat names are user-typed text, so this is
 * the renderer's job, not the name rule's.
 */
function pgnValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/[{}]/g, (c) => "\\" + c);
}

function exportFile(ctx: ExportContext): { text: string; mediaType: string } | ModuleError {
  const rows = ctx.events;
  if (hidesInformation(ctx.variant) && !rows.some((e) => e.type === "game.ended")) {
    return moduleError("bad_command", "that game is still hidden - the file would say more than the board is telling you");
  }
  const ended = rows.find((e) => e.type === "game.ended");
  const endPayload = ended ? (ended.payload as Record<string, unknown>) : null;
  const dated = dateHeaders(rows.length > 0 ? rows[0].ts : 0);
  if ("code" in dated) {
    return dated;
  }
  const headers = [
    `[Event "${pgnValue(ctx.tableName)}"]`,
    `[Site "${pgnValue(ctx.site)}"]`,
    ...dated,
    `[Round "${ctx.gameNo}"]`,
    `[White "${pgnValue(ctx.whiteName ?? "?")}"]`,
    `[Black "${pgnValue(ctx.blackName ?? "?")}"]`,
    `[Result "${resultOf(endPayload)}"]`,
    // A bank is the seconds each side starts with; a deadline-only table's pace is
    // the seconds one move must fit inside; no pace at all is PGN's `-`. A table
    // with both is written as its bank, because a PGN `[TimeControl]` has one number
    // and a deadline that outruns a bank never charges anybody past it anyway.
    `[TimeControl "${
      ctx.clock?.bMs != null
        ? String(Math.round(ctx.clock.bMs / 1000))
        : ctx.clock?.perMoveMs != null
          ? String(Math.round(ctx.clock.perMoveMs / 1000))
          : "-"
    }"]`,
  ];
  if (ctx.start !== null && ctx.start !== STANDARD_START_FEN) {
    headers.push('[SetUp "1"]', `[FEN "${ctx.start}"]`);
  }

  // The move text, in the order the rows were written. Numbering is DERIVED, not
  // read off `fullmove`: FEN convention says `fullmove` is the move number of the
  // move WHITE is about to play, so after white's move the counter stands still
  // and black's own row therefore carries the NEXT number (black's reply to move
  // 2 is written after a position whose `fullmove` is already 3). Naming a line
  // from the raw field decorated every ply with its own number - `1.f3 2.e5` -
  // which is not PGN and not what the numbered ply counter means.
  //
  // Whose ply a row is comes from `ply` and the start position's own side to move:
  // the two alternate, and a takeback resets both together (its row states the
  // checkpoint's `ply` and the checkpoint's turn), so parity cannot drift.
  // A `game.undone` row is a checkpoint, so the move text renders the position list it leaves
  // standing: the undone plies are simply not in the file, and the undo itself is a comment at the
  // point in the surviving list where it happened. The JSON export of the same rows keeps every
  // row, which is the split the spec asks for - the log is the history, this file is the outcome.
  // Dropping the plies here rather than letting them stay is what keeps the file playable: PGN
  // readers replay the move text, and a replay of `1.e4 e5 2.g4 {takeback...}` lands on a
  // board the server no longer has.
  // Which side a given ply belongs to comes from the start position, not from a rule: a game from a
  // position whose side-to-move is black alternates the other way, and `ply` counts from that
  // position. `start` is null for the standard start, where white does move first.
  const whiteMovesFirst = !String(ctx.start ?? "").split(/\s+/)[1]?.startsWith("b");

  const played: { ply: number; moveNo: number; text: string }[] = [];
  const marks: { after: number; text: string }[] = [];
  let replay = reparse(ctx.start ?? STANDARD_START_FEN);
  for (const e of rows) {
    if (e.type === "game.undone") {
      const p = e.payload as Record<string, unknown>;
      // The checkpoint's own `ply` is the count that stands, so every ply already collected above
      // it was taken back. `taken` is what the comment names, because the row states it and this
      // renderer has no reason to re-derive a number the log already has.
      const standing = Math.max(0, Number(p.ply) || 0);
      while (played.length > 0 && played[played.length - 1].ply > standing) played.pop();
      marks.push({ after: standing, text: `{takeback: ${Number(p.taken) || 0} plies taken back}` });
      const restored = p.restored as Record<string, unknown> | null;
      replay = null;
      if (restored && typeof restored === "object") {
        replay = stateFromParts({
          board: restored.board as Record<string, string>,
          turn: restored.turn === "black" ? "black" : "white",
          castling: typeof restored.castling === "string" ? restored.castling : "",
          epTarget: restored.epTarget === null || restored.epTarget === undefined ? null : String(restored.epTarget) as Square,
          halfmove: Number(restored.halfmove) || 0,
          fullmove: Math.max(1, Number(restored.fullmove) || 1),
        });
      }
      continue;
    }
    if (e.type !== "game.move") {
      continue;
    }
    const p = e.payload as Record<string, unknown>;
    const ply = Math.max(1, Number(p.ply) || 1);
    const fullmove = Math.max(1, Number(p.fullmove) || 1);
    const byWhite = (ply % 2 === 1) === whiteMovesFirst;
    // A game numbered from its own position: white's ply N of move M leaves
    // `fullmove` at M, black's leaves it at M+1, so black's line is one lower.
    const moveNo = Math.max(1, byWhite ? fullmove : fullmove - 1);
    let notation = storedNotation(p) ?? undefined;
    if (replay) {
      const move = moveFromPayload(p);
      if (notation === undefined || isCoordinateText(textValue(p.san))) {
        notation = notationForMove(replay, move);
      }
      replay = applyMove(replay, move);
    }
    played.push({ ply, moveNo, text: moveText(p, notation) });
  }
  const moves: string[] = [];
  let line: string[] = [];
  let lineNo = 0;
  let mi = 0;
  const flush = () => {
    if (line.length > 0) {
      moves.push(`${lineNo}.${line.join(" ")}`);
      line = [];
    }
  };
  // A comment belongs to the position its checkpoint restored, so it joins the move pair that was
  // standing there - which is exactly where PGN lets a comment sit (`1.e4 {note} e5`), and why the
  // comment is pushed into the current line rather than starting a new numbered one. Pending
  // comments come out in the order the rows were written, i.e. the order the undos happened; a
  // comment whose anchor ply no longer survives lands at the end of what does survive, and one at
  // the head of a fresh line stands as its own token rather than becoming `0.{...}`.
  const putComment = (t: string) => {
    if (line.length === 0) moves.push(t);
    else line.push(t);
  };
  for (const mv of played) {
    while (mi < marks.length && marks[mi].after < mv.ply) putComment(marks[mi++].text);
    if (mv.moveNo !== lineNo) {
      flush();
      lineNo = mv.moveNo;
      line = [];
    }
    line.push(mv.text);
  }
  while (mi < marks.length) putComment(marks[mi++].text);
  flush();
  // A game that never moved has no move text, and a PGN with no moves still needs a
  // result token after the headers, which is what `*` or the mapped verdict is for.
  const body = [
    ...headers,
    "",
    "{move text is Standard Algebraic Notation (SAN); the JSON export carries the authoritative fields}",
    ...(moves.length > 0 ? [moves.join(" "), resultOf(endPayload)] : [resultOf(endPayload)]),
    "",
  ];
  return { text: body.join("\n"), mediaType: "text/plain; charset=utf-8" };
}

function result(state: GameStateLike) {
  return asState(state).result;
}

/**
 * The module. `snapshotEvery` is the platform's checkpoint cadence (the log
 * stays the truth; a snapshot only makes a rewind cheap), and `perft` is
 * exported through the module so the test suite can prove a generator through
 * the same interface a real game runs on.
 *
 * The four optional fields are the platform's four questions, each answered by
 * the only thing that can answer it: does this variant hide information, which of
 * its own payload keys does that hide, what is a legal start position, and what
 * does one of its games look like as a file.
 */
export const chessModule: GameModule = {
  id: "chess",
  variants: VARIANTS,
  init,
  // The fourth argument is forwarded: the actor supplies the server's instant,
  // and dropping it here is what made every command in a live game be judged at
  // the state's own last-known time. `applyAt` was the only path that honoured
  // it, and it is not the path a real game runs on.
  apply: (state, seat, cmd, nowMs) => apply(state, seat, cmd, nowMs),
  view,
  result,
  fold,
  tick,
  hidesInformation,
  hiddenLogFields,
  normalizeStart,
  exportFile,
  snapshotEvery: 50,
};

/** `apply` with an explicit "now", which is how the clock tests avoid a timer. */
export function applyAt(
  state: GameStateLike,
  seat: SeatOrNone,
  cmd: MoveCmd,
  nowMs: number,
): ModuleEvent[] | ModuleError {
  return apply(state, seat, cmd, nowMs);
}

export { perft };
export const CONSTANTS_FOR_TEST = {
  PROPOSAL_TTL_MS,
  REPETITIONS_TO_DRAW,
  FIFTY_MOVE_LIMIT,
  CLOCK_EVENT_MS,
};
