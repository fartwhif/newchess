import {
  applyMove,
  classifyEnd,
  initialGameState,
  inCheck,
  legalMoves,
  perft,
  positionString,
  stateFromParts,
  arrayToBoardMap,
  type GameState,
  type EndVerdict,
  type MoveRec,
  type Side,
} from "./rules";
import { SQUARES, isPieceWire, isSquare } from "../constants";
import {
  moduleError,
  type GameModule,
  type GameStateLike,
  type ModuleEvent,
  type ModuleError,
  type MoveCmd,
  type Projection,
  type Seat,
  type SeatOrNone,
} from "../games";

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
 *
 * Module-pure: no `Date`, no DB, no transport. `tick` and `init` take `nowMs`
 * as data from the caller, which is what makes `test/module.test.js` able to
 * drive a 15 s clock flag without waiting 15 s.
 */

const VARIANT = "standard";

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
  /** Open proposals (only `draw` is a chess verdict in M1). */
  proposals: Proposal[];
  /** Set once the game is over; `null` while play continues. */
  result: { reason: string; winnerSeat: SeatOrNone; detail?: Record<string, unknown> } | null;
  /** The last committed move, so a projection can highlight it. */
  lastMove: { from: string; to: string; san: string; ply: number } | null;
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
 * | `variant` | must be `standard` |
 * | `seatColor` | `{"0":"white","1":"black"}` — the actor derives it from the table's `sides` policy and seed and passes it in, so a replay reproduces the same mapping |
 * | `clock` | `{wMs, bMs}` or absent/null for no clocks |
 * | `nowMs` | the ms at which the game starts (clocks and proposal expiry are measured from it) |
 * | `board`/`turn`/`castling`/`epTarget`/`halfmove`/`fullmove` | an optional non-standard start, used by save/load replay; each must name squares/piece wires or `bad_config` |
 */
function init(config: Record<string, unknown>): GameStateLike | ModuleError {
  const variant = typeof config.variant === "string" ? config.variant : VARIANT;
  if (variant !== VARIANT) {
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
  const overrides = config.position as Record<string, unknown> | undefined;
  if (overrides) {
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

  const clock = config.clock as Record<string, unknown> | null | undefined;
  if (clock) {
    const w = Number(clock.wMs);
    const b = Number(clock.bMs);
    if (!Number.isFinite(w) || !Number.isFinite(b) || w <= 0 || b <= 0) {
      return moduleError("bad_config", "clock.wMs and clock.bMs must both be positive numbers");
    }
    st.clocks = { w: Math.trunc(w), b: Math.trunc(b) };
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
    proposals: [],
    result: null,
    lastMove: null,
  };
  // The start position is the first occurrence of its key; without this the
  // counts lag one occurrence and threefold is never awarded.
  bumpPosition(start);
  return start;
}

function bumpPosition(s: ChessState): void {
  const key = positionString(s.st);
  s.pos[key] = (s.pos[key] ?? 0) + 1;
}

function asState(v: GameStateLike): ChessState {
  const s = v as ChessState;
  if (!s || s.v !== 1 || !s.st || !s.seatColor) {
    throw new Error("chess module received state it did not make");
  }
  return s;
}

// -------------------------------------------------------------------- apply

/**
 * Find the legal move a command names. `promoteTo` is required exactly when the
 * move is a one-to-many promotion, and it names the piece rather than trusting
 * the client's choice of wire name: a promotion is one ply and one version
 * because the choice arrives with the command, not in a second round-trip.
 */
function resolveMove(s: ChessState, cmd: { from: unknown; to: unknown; promoteTo?: unknown }):
  | { move: MoveRec }
  | ModuleError {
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
    return { move: matches[0] };
  }
  // More than one move with the same from/to: by the rules that is only ever a
  // promotion (4 pieces), so the command has to say which one.
  const want = typeof cmd.promoteTo === "string" ? cmd.promoteTo.toLowerCase() : "";
  if (!["q", "r", "b", "n"].includes(want)) {
    return moduleError("bad_promotion", "a promotion needs promoteTo of q, r, b or n");
  }
  const piece = { q: "queen", r: "rook", b: "bishop", n: "knight" }[want];
  const chosen = matches.find((m) => m.type.startsWith(`${piece}-`));
  if (!chosen) {
    return moduleError("bad_promotion", `${from}${to} cannot promote to ${piece}`);
  }
  return { move: chosen };
}

/**
 * The event body every viewer needs to render one ply without folding.
 *
 * `at` is the instant the payload's `clocks` were true, so a fold can set the
 * accrual base exactly as `apply` did: clocks alone say how much time is left but
 * not from when, and a fold that left `clockAtMs` at the snapshot's time would
 * charge the next `tick` the whole gap between the checkpoint and the last move a
 * second time. `mate`/`stalemate` come from the verdict this move produced, so a
 * move list can show the badge without a second pass over the position.
 */
function movePayload(
  s: ChessState,
  m: MoveRec,
  after: GameState,
  seat: Seat,
  at: number,
  end: EndVerdict | null,
): Record<string, unknown> {
  return {
    ply: s.ply + 1,
    seat,
    san: m.san,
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

/** Drop every open proposal: a resolved one, or one the next move supersedes. */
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
      const after = applyMove(s.st, m);
      const events: ModuleEvent[] = [];
      // A move supersedes every open proposal (FIDE's own claim rules need the
      // offer to be made and answered between moves).
      clearProposals(s, "superseded by a move", events);
      // The verdict first: the payload carries it, so a viewer renders the ply's
      // outcome from the event alone. `classifyEnd` is the expensive part of a
      // move (it enumerates the replies) and it runs exactly once per move.
      const end = classifyEnd(after);
      const payload = movePayload(s, m, after, seat, at, end);
      const ply = s.ply + 1;
      s.st = after;
      s.ply = ply;
      s.lastMove = { from: m.from, to: m.to, san: m.san, ply };
      bumpPosition(s);
      // Accrual rides on the move's own clocks, so the fold never needs a
      // separate clock event to reproduce a state after a move.
      s.clockAtMs = at;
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
      if (cmd.kind !== "draw") {
        return moduleError(
          "bad_command",
          `the chess module accepts only the "draw" proposal in this build`,
        );
      }
      if (s.proposals.some((p) => p.bySeat !== seat)) {
        return moduleError("bad_command", "the other seat has an offer open already");
      }
      const id = proposalId(s, cmd.kind, seat, at);
      if (s.proposals.some((p) => p.id === id)) {
        return moduleError("bad_command", "that offer is open already");
      }
      const p: Proposal = { id, kind: cmd.kind, bySeat: seat, openedAt: at, arg: cmd.arg };
      s.proposals = [...s.proposals.filter((x) => x.bySeat !== seat), p];
      return [{ type: "proposal.opened", payload: { proposalId: id, kind: p.kind, bySeat: seat, openedAt: at } }];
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
      if (cmd.accept) {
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
      }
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
      const m: MoveRec = {
        from: String(p.from),
        to: String(p.to),
        type: String(p.piece),
        from2: String(p.from2 ?? ""),
        to2: String(p.to2 ?? ""),
        san: String(p.san),
        castle: Boolean(p.castle),
        ep: Boolean(p.ep),
        promotes: Boolean(p.promotes),
        captures: Boolean(p.captures),
        double: Boolean(p.double),
      };
      const before = s.st;
      s.st = applyMove(before, m);
      s.ply = Number(p.ply) || s.ply + 1;
      s.lastMove = { from: m.from, to: m.to, san: m.san, ply: s.ply };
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
      }
      bumpPosition(s);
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
      if (c && typeof c.w === "number" && typeof c.b === "number") {
        s.st.clocks = { w: c.w, b: c.b };
        s.clockAtMs = Number(p.at) || s.clockAtMs;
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
  // state, and only this module can take it out.
  const due = s.proposals.filter((p) => nowMs - p.openedAt >= PROPOSAL_TTL_MS);
  const events: ModuleEvent[] = due.map((p) => ({
    type: "proposal.resolved",
    payload: { proposalId: p.id, accept: false, reason: "expired", bySeat: p.bySeat },
  }));
  s.proposals = s.proposals.filter((p) => nowMs - p.openedAt < PROPOSAL_TTL_MS);

  if (!s.st.clocks) {
    return events;
  }
  const elapsed = nowMs - s.clockAtMs;
  const mover: Color = s.st.turn;
  const clocks = { ...s.st.clocks };
  clocks[mover === "white" ? "w" : "b"] = Math.max(0, clocks[mover === "white" ? "w" : "b"] - elapsed);
  const flagged: Color | null = clocks.w <= 0 || clocks.b <= 0 ? (clocks.w <= 0 ? "white" : "black") : null;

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

function view(
  state: GameStateLike,
  role: "player" | "watcher",
  seat: SeatOrNone,
): Projection {
  const s = asState(state);
  const mover = s.st.turn;
  // Redaction: whose dots do you get? For chess (no hidden information) the
  // watcher sees the side to move's targets so the dots still render, and the
  // player whose seat is not to move sees none, because it is not their turn to
  // aim anything. The stub poker module is what tests that this field is real.
  const maySeeTargets =
    !s.result && (role === "watcher" ? true : seat !== null && sideOf(seat, s) === mover);
  const targets = maySeeTargets
    ? legalMoves(s.st, mover).map((m) => ({
        from: m.from,
        to: m.to,
        san: m.san,
        captures: m.captures,
        ep: m.ep,
        castle: m.castle,
        promotes: m.promotes,
      }))
    : [];

  return {
    game: "chess",
    variant: s.variant,
    ply: s.ply,
    turn: mover,
    board: arrayToBoardMap(s.st.board),
    castling: s.st.castling,
    epTarget: s.st.epTarget,
    halfmove: s.st.halfmove,
    fullmove: s.st.fullmove,
    check: inCheck(s.st, mover),
    legalTargets: targets,
    clocks: s.st.clocks,
    clockAtMs: s.clockAtMs,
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
      mine: seat !== null && p.bySeat === seat,
    })),
    result: s.result,
    lastMove: s.lastMove,
  };
}

function result(state: GameStateLike) {
  return asState(state).result;
}

/**
 * The module. `snapshotEvery` is the platform's checkpoint cadence (the log
 * stays the truth; a snapshot only makes a rewind cheap), and `perft` is
 * exported through the module so the test suite can prove a generator through
 * the same interface a real game runs on.
 */
export const chessModule: GameModule = {
  id: "chess",
  variants: { [VARIANT]: "Standard" },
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
