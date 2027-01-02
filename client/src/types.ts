// The shared wire shapes, plus the small accessors that get from a `Projection`
// to them.
//
// The shapes are transcribed from the server (`src/chess/module.ts` `view`,
// `src/actors.ts` `projection`, `Preview`, `Session`) rather than invented, and
// `unknown` is deliberate at the edges: the projection is a flat object the
// server builds field by field, so a field this file does not list is still in
// the payload, and pretending otherwise would be the client guessing at the
// protocol. The accessors at the bottom are the only place that guesswork is
// allowed to happen, which is why every panel uses them instead of reading
// `projection.table` directly.

export type Seat = 0 | 1;
export type SeatOrNone = Seat | null;
export type Role = "player" | "watcher";
export type Side = "white" | "black";

/** One entry of `projection.legalTargets`: the move a click may send. */
export interface LegalTarget {
  from: string;
  to: string;
  san: string | null;
  fide: string | null;
  uci: string;
  /**
   * Whether this target takes something. `null` is not `false`: a variant that hides
   * information answers `null` when the target square is one this viewer cannot see,
   * because a capture implies an occupant and the server will not guess at one. A
   * `null` has to be ranked as unknown - no bonus, no penalty - by anything that
   * prices a target, which is the honest handicap `client/src/personality.ts` states.
   */
  captures: boolean | null;
  ep: boolean;
  castle: boolean;
  promotes: boolean;
}

/** `projection.proposals`: the game module's own offers (a draw offer). */
export interface GameProposal {
  proposalId: string;
  kind: string;
  bySeat: Seat;
  byColor: Side;
  openedAt: number;
  lapsesAt: number;
  mine: boolean;
  /**
   * The offerer's own numbers, echoed back verbatim: `{plies}` for a takeback, `{ms}` for
   * an extension. An answerer has to be able to say what they consented to, so the amount
   * rides in the offer's sentence. Absent means the kind's own default, which is the
   * server's default and not a number this file gets to assume.
   */
  arg?: Record<string, unknown>;
}

/** `table.offer`: the one series-level offer, or null. */
export interface TableOffer {
  id: string;
  kind: string;
  bySeat: Seat;
  openedAt: number;
  mine: boolean;
  /** The offerer's numbers, as in `GameProposal.arg`; absent means the kind's default. */
  arg?: Record<string, unknown>;
}

/** `projection.result` and `table.seriesResult`. */
export interface SeriesResult {
  reason: string;
  winnerSeat: SeatOrNone;
  detail?: Record<string, unknown> | null;
}

/** A finished game on the scorecard. */
export interface FinishedGame {
  gameNo: number;
  reason: string;
  winnerSeat: SeatOrNone;
}
/**
 * `table.lastNudge`: the last time one seat asked another to come back, or null.
 *
 * Three fields and no read/unread bit: the only thing this client stores is its
 * session token, and there is nowhere honest to put an "I saw it" flag. The row's
 * AGE is the message - `4 min ago` says what a flag could not - and a nudge older
 * than the cooldown is history, not a notification.
 */
export interface NudgeInfo {
  /** The seat that was asked. */
  to: Seat;
  /** The seat that asked. */
  from: Seat;
  /** The server's instant the row was written. */
  at: number;
}
/**
 * A table's configured pace, in the one shape the server uses for it in both places it
 * appears (`table.clocks` and `preview.clocks`).
 *
 * Each field says "not configured" as `null` rather than by being absent or zero, so a
 * reader never has to guess whether 0 means no bank or an expired one; the whole object is
 * null when the table has no pace at all. `wMs`/`bMs` is the bank, `perMoveMs` the budget a
 * single move must fit inside.
 */
export interface PaceConfig {
  wMs: number | null;
  bMs: number | null;
  perMoveMs: number | null;
}


/** The table half of the projection. */
export interface TableInfo {
  tableId: string;
  name: string;
  game: string;
  variant: string;
  status: string;
  format: string;
  seriesLen: number;
  sides: string;
  clocks: PaceConfig | null;
  gameNo: number;
  games: FinishedGame[];
  wins: { 0: number; 1: number };
  seriesResult: SeriesResult | null;
  intermission: boolean;
  offer: TableOffer | null;
  seatNames: (string | null)[];
  seatReady: boolean[];
  seatPresent: boolean[];
  steppedAway: boolean[];
  absentSince: (number | null)[];
  abandonAfterMs: number;
  expiresAt: number;
  expiresInDays: number;
  serverTime: number;
  headline: string;
  /**
   * Per-seat legal-target dots, `[seat 0, seat 1]`: `false` means that seat's board
   * paints none. A paint knob, not a legality knob - `legalTargets` arrives in full
   * whatever this says, because a move is accepted only if the pair clicked is IN
   * that list, so hiding the list from a seat would leave it unable to move at all.
   * Both seats can read it: a handicap neither player can see is not a handicap.
   * Absent on a projection written before the knob existed, which means on.
   */
  hints: boolean[];
  /**
   * The normalized FEN every game at this table starts from, or null for the standard
   * start. The server's own answer to "what position are we playing", so nothing here
   * compares it against a FEN to work out whether the start was pasted. Absent on a
   * projection written before the field existed, which means the standard start.
   */
  start: string | null;
  /**
   * The last nudge on this table, or null when nobody has nudged anybody. Absent on a
   * projection written before the nudge existed, which reads the same as null.
   */
  lastNudge: NudgeInfo | null;
  /**
   * Whether this table is on the live list anybody can browse. A table is listed
   * from the moment it is made, so this is true unless the organizer took it off;
   * absent on a projection written before the column existed, which reads as not
   * listed.
   */
  listed: boolean;
}

/** One code the server let this principal see, already filtered server-side. */
export interface CodeEntry {
  kind: string;
  code: string;
  grouped: string;
  seat: SeatOrNone;
}

/**
 * The projection. The game half sits at the top level because that is what the
 * server's `view()` emits; `table` and `codes` are added by the actor. `rotated`
 * appears only on a `rotateCode` ack.
 */
export interface Projection {
  game?: string;
  variant?: string;
  ply?: number;
  turn?: Side;
  /**
   * The board as the server drew it for THIS viewer. A variant that hides information
   * answers `null` at the keys it is not describing, which is why nothing may read a
   * null as a claim that the square is empty - see `boardOf`.
   */
  board?: Record<string, string | null>;
  /**
   * The squares this viewer can see, in a variant that hides information. ABSENT (not
   * empty, not `null`) for a variant that hides nothing, so a standard game ships the
   * bytes it always did and `Array.isArray` is the only hides-information test a client
   * needs - no list of variant names to keep up to date. The server names the lit
   * squares; anything outside that list is fog, and the board map carries `null` at
   * those keys rather than `"blank"`, because "no evidence anything is here" is a
   * different statement from "nothing is here".
   */
  lit?: string[];
  castling?: string;
  epTarget?: string | null;
  halfmove?: number;
  fullmove?: number;
  /**
   * Whether the side to move is in check. `null` means the server is not telling this
   * seat: in a hiding variant the verdict goes to the mover and to watchers only,
   * because telling a player that their OPPONENT is in check names where an attacker
   * stands. Never a quiet `false`.
   */
  check?: boolean | null;
  legalTargets?: LegalTarget[];
  clocks?: { w: number; b: number } | null;
  clockAtMs?: number;
  /** The per-move budget in ms; absent or null means the table set no deadline. */
  moveMs?: number | null;
  /** The server's own instant the side to move is due; absent or null means no deadline. */
  dueAtMs?: number | null;
  seatColor?: { 0: Side; 1: Side };
  mySeat?: SeatOrNone;
  myColor?: Side | null;
  status?: string;
  proposals?: GameProposal[];
  result?: SeriesResult | null;
  lastMove?: { from: string; to: string; san: string | null; fide: string | null; uci: string; ply: number } | null;
  seq?: number;
  myRole?: Role;
  table?: TableInfo;
  codes?: CodeEntry[];
  rotated?: { kind: string; code: string; grouped: string };
}

/** The `resolve` preview. */
export interface Preview {
  kind: string;
  tableId: string;
  name: string;
  status: string;
  game: string;
  variant: string;
  format: string;
  seriesLen: number;
  sides: string;
  clocks: PaceConfig | null;
  hints: boolean[];
  /**
   * The normalized FEN this table's games start from, or null for the standard start.
   * The server answers null rather than the standard FEN so "not the standard start"
   * is one null test and not a string comparison a client could get wrong about -
   * whose normalization decides whether `k/8/8/8/8/8/8/K w - - 0 1` and
   * `K6/8/8/8/8/8/8/1K w - - 0 1` are the same position is the server's business.
   */
  start: string | null;
  /**
   * Whether this table's variant hides information (dark chess). The module declares
   * it; the preview reports it, so the door never keeps its own list of which variant
   * names mean fog and never shows a dark table as though the player would see the
   * whole board.
   */
  hides: boolean;
  /**
   * Whether the table this code points at is on the live list anybody can browse.
   * The door reports it, so a preview says whether the table it is previewing can
   * already be found without this code - the same sentence the organizer's checkbox
   * uses in play, read here off `preview` because a door holds no session.
   */
  listed: boolean;
  seat: SeatOrNone;
  seatNames: (string | null)[];
  myRole: Role;
  expiresInDays: number;
  headline: string;
}

/**
 * One row of `GET /api/live`: the directory of tables somebody is listing.
 *
 * `line` is the directory's OWN headline for the row, and `watchers` is a live
 * subscriber count rather than a log row - both are stated by the server and
 * repeated by nobody here. Everything else the row carries is the table's own
 * facts, stated so a reader can CHOOSE rather than parse: the phase words
 * (`status`), which game of the series is in play (`gameNo`), the variant and
 * its fog flag, the pace, and the two instants that say whether the table is
 * still anyone's business. The strip paints `line` plus the watcher count; the
 * tables page sorts and filters on the rest.
 */
export interface LiveTable {
  /** The public watch code: without it the row is not a link. */
  watch: string;
  line: string;
  watchers: number;
  /** The organizer's label for the table. */
  name: string;
  /** `lobby` | `live` | `intermission`: the table's own phase words. */
  status: string;
  /** Which game of the series is in play; 0 for a lobby's first game. */
  gameNo: number;
  game: string;
  variant: string;
  /** The module's answer about the variant, never a name match. */
  hides: boolean;
  format: string;
  seriesLen: number;
  seatNames: (string | null)[];
  /** `{wMs, bMs, perMoveMs}`: null bank is "no bank", null deadline is none. */
  clocks: { wMs: number | null; bMs: number | null; perMoveMs: number | null } | null;
  listedAt: number;
  createdAt: number;
  lastPlayerAt: number;
  expiresInDays: number;
}

/**
 * One row of `GET /api/games`: a game whose log saw a `game.move` or
 * `game.undone` in the last 24 hours, in the server's activity order. Same
 * public facts as a `LiveTable` row, but the unit is the GAME: `gameNo` names
 * the game the activity belongs to (the link is `/w/<watch>?g=<gameNo>`), and
 * `lastActivityAt`/`completed` are the feed's own facts. `completed` is
 * informational - the server does not filter on it.
 */
export interface GameListRow {
  /** The public watch code: without it the row is not a link. */
  watch: string;
  tableId: string;
  line: string;
  watchers: number;
  /** The organizer's label for the table. */
  name: string;
  /** Which game of the series the activity belongs to. */
  gameNo: number;
  game: string;
  variant: string;
  /** The module's answer about the variant, never a name match. */
  hides: boolean;
  format: string;
  seriesLen: number;
  seatNames: (string | null)[];
  /** `{wMs, bMs, perMoveMs}`: null bank is "no bank", null deadline is none. */
  clocks: { wMs: number | null; bMs: number | null; perMoveMs: number | null } | null;
  /** Series wording for the row: "one game", "best of N" or "play N". */
  series: string;
  /** The newest qualifying move/undo ts of this game, epoch ms. */
  lastActivityAt: number;
  /** Whether the game has ended; informational only, never a filter. */
  completed: boolean;
  startedAt: number | null;
  endedAt: number | null;
  result: unknown;
  createdAt: number;
  lastPlayerAt: number;
  expiresInDays: number;
}

/** One row of an event stream, as SSE or a WS push delivers it. */
export interface StreamEvent {
  seq: number;
  ts: number;
  actor: string;
  type: string;
  payload: Record<string, unknown>;
  /** Which stream the row came from (`"table"` or `"game:<n>"`), when named. */
  stream?: string;
}

/** Where this tab stands: a session, and the code it holds for sharing. */
export interface SessionInfo {
  token: string;
  tableId: string;
  role: Role;
  seat: SeatOrNone;
  /** The code this principal may bookmark (a resume code for a seated player). */
  code: string | null;
  /** The watch code, from `projection.codes`, which every principal is shown. */
  watchCode: string | null;
}

/** One command's answer, in the form every panel needs to branch on. */
export type CommandOutcome =
  | { ok: true; projection: Projection; replayed?: boolean }
  | { ok: false; code: string; message: string };

/**
 * The one interface a panel uses to talk to the page.
 *
 * Keeping it here rather than importing `main.ts` into every module is what lets
 * `door.ts`, `board.ts`, `share.ts`, `history.ts`, `watch.ts` and `bot.ts` be
 * built against the same contract, and it keeps the dependency one way:
 * `main.ts` implements this and nothing implements `main.ts`.
 *
 * `applyProjection` is how a panel says "render this" after fetching one itself
 * (a scrub, a rotate ack); its second argument says whether what was fetched is a
 * PAST point, which is what raises the scrub flag - so a panel that folds a log
 * range says `true` and a panel that adopts a command ack says nothing.
 * `scrubbing` is how the board knows a click must not become a move while a replay
 * is on screen; `markCopied` is how the share panel reports that the resume code is
 * safely in the clipboard.
 */
export interface Client {
  projection(): Projection | null;
  session(): SessionInfo | null;
  command(type: string, fields?: Record<string, unknown>): Promise<CommandOutcome>;
  applyProjection(p: Projection, pastPoint?: boolean): void;
  note(message: string, kind?: "error" | "info"): void;
  /** True while a panel renders a past point instead of the head. */
  scrubbing(): boolean;
  /** This tab's local legal-target dot preference, independent of the table's hints. */
  greenDotsShown(): boolean;
  markCopied(): void;
  /** Live head again after a scrub. */
  followHead(): void;
  /**
   * Sit back down with a code this tab already holds. A rotation of the seat's
   * own credential retires this tab's session with it, so the share panel calls
   * this with the replacement code the rotation acked: the press that broke the
   * session is also the press that hands back the way in.
   */
  reEnter(code: string): void;
}

// --------------------------------------------------------------- accessors
//
// A projection arrives as JSON, so every read is a narrowing read. These are the
// only places that do that narrowing, so a panel's code says what the protocol
// says and a field the server renamed shows up here, once.

/** `p.table`, with the one default a lobby-only table needs. */
export function tableOf(p: Projection): TableInfo {
  const t = p.table;
  if (t && typeof t === "object") {
    return t;
  }
  return {
    tableId: "",
    name: "Table",
    game: "chess",
    variant: "standard",
    status: "lobby",
    format: "single",
    seriesLen: 1,
    sides: "alternate",
    clocks: null,
    start: null,
    listed: true,
    lastNudge: null,
    gameNo: 0,
    games: [],
    wins: { 0: 0, 1: 0 },
    seriesResult: null,
    intermission: false,
    offer: null,
    seatNames: [null, null],
    seatReady: [false, false],
    seatPresent: [false, false],
    steppedAway: [false, false],
    absentSince: [null, null],
    // Both seats sighted: this stub stands for "the server said nothing about the
    // table", and the only sane reading of that is no handicap.
    hints: [true, true],
    abandonAfterMs: 7 * 86_400_000,
    expiresAt: 0,
    expiresInDays: 0,
    serverTime: Date.now(),
    headline: "Table",
  };
}

/**
 * The board map as the server drew it for THIS viewer.
 *
 * A variant that hides information leaves every key present and answers `null` at the
 * ones it is not describing: "I stopped telling you what stands here", not "nothing
 * stands here". Nothing may read a null as a claim about the square, which is why the
 * paint paths use `?? "blank"` (draw the absence, then dim it) and why a log fold skips
 * a move whose `piece` the file does not name instead of inventing one.
 */
export function boardOf(p: Projection): Record<string, string | null> {
  return typeof p.board === "object" && p.board !== null ? p.board : {};
}

/**
 * The lit squares as a set, or null when nothing is hidden.
 *
 * `null` means "paint every square normally", which is a different instruction from "no
 * square is lit", so a caller can tell an ordinary game from a foggy one without naming
 * a variant. The list is the server's own: this client never works out visibility from
 * the board, because that is a rules question and the rules live on the server.
 */
export function litOf(p: Projection): Set<string> | null {
  return Array.isArray(p.lit) ? new Set(p.lit.map((s) => String(s))) : null;
}

/** The mover's own legality list, with `captures: null` where the target is unlit. */
export function targetsOf(p: Projection): LegalTarget[] {
  return Array.isArray(p.legalTargets) ? p.legalTargets : [];
}

export function codesOf(p: Projection): CodeEntry[] {
  return Array.isArray(p.codes) ? p.codes : [];
}

export function seatOf(p: Projection): SeatOrNone {
  return p.mySeat === 0 || p.mySeat === 1 ? p.mySeat : null;
}

export function isSeated(p: Projection): boolean {
  return seatOf(p) !== null && p.myRole === "player";
}

/** Whether this tab is in a game that is still being played. */
export function gameInPlay(p: Projection): boolean {
  const table = tableOf(p);
  return isSeated(p)
    && table.status === "live"
    && !table.intermission
    && table.seriesResult === null
    && p.result == null;
}

/** The seat that has no name yet, or null when both chairs are taken. */
export function freeSeatOf(p: Projection): SeatOrNone {
  const names = tableOf(p).seatNames;
  return names[0] === null ? 0 : names[1] === null ? 1 : null;
}
/**
 * Whether the table this projection describes is on the live list. An absent
 * `listed` (a projection from before the column existed, or a log folded to a
 * point before it) reads as NOT listed: a table the server never spoke about is
 * not a table the checkbox may claim is on the list.
 */
export function listedOf(p: Projection): boolean {
  return tableOf(p).listed === true;
}

/** The clock still running, in ms left, or null when no clock is running. */
export function runningClock(
  p: Projection,
  nowMs: number,
): { side: Side; ms: number; w: number; b: number } | null {
  const clocks = p.clocks;
  const at = Number(p.clockAtMs) || 0;
  const turn = p.turn;
  if (!clocks || !at || !turn || p.result) {
    return null;
  }
  const elapsed = Math.max(0, nowMs - at);
  const w = clocks.w - (turn === "white" ? elapsed : 0);
  const b = clocks.b - (turn === "black" ? elapsed : 0);
  return { side: turn, ms: Math.max(0, turn === "white" ? w : b), w: Math.max(0, w), b: Math.max(0, b) };
}

/**
 * The one sentence either screen says about a table's pace, spelled from the server's own
 * configured numbers. Exported because the door preview and the table screen describe the
 * same setup to the same two people, and a paraphrase in either one is a second opinion
 * about what the table means: `no clock`, `10 minutes each`, `a move every 5 min`, or both
 * clauses when the table set both.
 */
export function describePace(clocks: PaceConfig | null): string {
  if (clocks === null) {
    return "no clock";
  }
  const bank =
    typeof clocks.wMs === "number" && typeof clocks.bMs === "number"
      ? `${Math.max(1, Math.round(clocks.wMs / 60_000))} minutes each`
      : null;
  const due =
    typeof clocks.perMoveMs === "number"
      ? `a move every ${Math.max(1, Math.round(clocks.perMoveMs / 60_000))} min`
      : null;
  if (bank !== null && due !== null) {
    return `${bank} - ${due} to play`;
  }
  return bank ?? due ?? "no clock";
}

/** The colour a seat is playing in the current game, or null. */
export function colorOfSeat(p: Projection, seat: Seat): Side | null {
  const map = p.seatColor;
  if (!map || typeof map !== "object") {
    return null;
  }
  const c = (map as Record<string, unknown>)[String(seat)];
  return c === "white" || c === "black" ? c : null;
}
/**
 * Whether `seat`'s legal-target dots are painted at this table.
 *
 * The read is lenient on purpose: only an explicit `false` turns a seat's dots off.
 * A projection with no `hints` key (one folded from a log written before the knob
 * existed) reads as on, which is the behaviour every table in the library was built
 * with. This is the client's mirror of `hintsOf` in `src/actors.ts`.
 */
export function hintsForSeat(p: Projection, seat: Seat): boolean {
  const hints = tableOf(p).hints;
  return !Array.isArray(hints) || hints[seat] !== false;
}

/**
 * Whether the board this tab is rendering should paint legal-target dots.
 *
 * A spectator has no seat, so they keep seeing the mover's dots exactly as before:
 * the knob is about who is handicapped, not about what a replay shows. A seated
 * player gets their own seat's flag.
 */
export function hintsShownFor(p: Projection): boolean {
  const seat = seatOf(p);
  if (seat === null || p.myRole !== "player") {
    return true;
  }
  return hintsForSeat(p, seat);
}

/** The square holding the side to move's king, for the check highlight. */
export function checkedKingSquare(p: Projection): string | null {
  if (p.check !== true || !p.turn) {
    return null;
  }
  const board = boardOf(p);
  const wire = `king-${p.turn}`;
  for (const name of Object.keys(board)) {
    if (board[name] === wire) {
      return name;
    }
  }
  return null;
}
/**
 * The rows of a `GET /api/live` answer, in the order the server sent them: the
 * directory sorts itself newest-`listedAt` first and this client does not answer
 * that question a second time. `null` means the answer is not a directory at all,
 * which is a different sentence from "the list is empty" - the first says the
 * server and this page disagree about the route, the second says nobody opted in.
 *
 * `line` is used verbatim when the row carries it. The fallback spells only the
 * two seats (with `(waiting)` for an empty chair, which is what `view.ts` and the
 * server's own headline already say) rather than inventing the directory's status
 * words: a fallback that also guessed at `game 2 (1-0)` would be a second answer
 * about what stage a series is at, and this client has no stage to answer from.
 */
export function liveTablesOf(res: unknown): LiveTable[] | null {
  if (res === null || typeof res !== "object" || Array.isArray(res)) {
    return null;
  }
  const raw = (res as Record<string, unknown>).tables;
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: LiveTable[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const r = item as Record<string, unknown>;
    // A row with no watch code has nothing to open, so it is not a row: a listing
    // you cannot click is a paragraph.
    if (typeof r.watch !== "string" || r.watch === "") {
      continue;
    }
    const names = Array.isArray(r.seatNames) ? r.seatNames : [];
    const seats =
      `${typeof names[0] === "string" ? names[0] : "(waiting)"} vs ` +
      `${typeof names[1] === "string" ? names[1] : "(waiting)"}`;
    const clocksRaw = (r.clocks ?? null) as Record<string, unknown> | null;
    out.push({
      watch: r.watch,
      line: typeof r.line === "string" && r.line !== "" ? r.line : seats,
      watchers: Number(r.watchers) > 0 ? Math.trunc(Number(r.watchers)) : 0,
      name: typeof r.name === "string" ? r.name : "",
      status: typeof r.status === "string" ? r.status : "",
      gameNo: Number.isFinite(Number(r.gameNo)) ? Math.trunc(Number(r.gameNo)) : 0,
      game: typeof r.game === "string" ? r.game : "",
      variant: typeof r.variant === "string" ? r.variant : "",
      hides: r.hides === true,
      format: typeof r.format === "string" ? r.format : "",
      seriesLen: Number.isFinite(Number(r.seriesLen)) ? Math.trunc(Number(r.seriesLen)) : 1,
      seatNames: [
        typeof names[0] === "string" ? names[0] : null,
        typeof names[1] === "string" ? names[1] : null,
      ],
      clocks:
        clocksRaw !== null && typeof clocksRaw === "object"
          ? {
              // `Number(null)` is 0, so the finite test alone reads "no bank" as
              // "a bank of zero milliseconds" - and a zero bank then paints as
              // "1 min each" on every row of a directory where no table set a
              // clock. Null is tested for null, first.
              wMs: typeof clocksRaw.wMs === "number" && Number.isFinite(clocksRaw.wMs) ? clocksRaw.wMs : null,
              bMs: typeof clocksRaw.bMs === "number" && Number.isFinite(clocksRaw.bMs) ? clocksRaw.bMs : null,
              perMoveMs:
                typeof clocksRaw.perMoveMs === "number" && Number.isFinite(clocksRaw.perMoveMs)
                  ? clocksRaw.perMoveMs
                  : null,
            }
          : null,
      listedAt: Number.isFinite(Number(r.listedAt)) ? Number(r.listedAt) : 0,
      createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : 0,
      lastPlayerAt: Number.isFinite(Number(r.lastPlayerAt)) ? Number(r.lastPlayerAt) : 0,
      expiresInDays: Number.isFinite(Number(r.expiresInDays)) ? Number(r.expiresInDays) : 0,
    });
  }
  return out;
}

/**
 * The rows of a `GET /api/games` answer, in the order the server sent them:
 * newest move/undo activity first, and this client does not re-sort. `null`
 * means the answer is not a game feed at all, which is a different sentence
 * from "the list is empty" - the first says the server and this page disagree
 * about the route, the second says no game has moved recently.
 *
 * `line` is used verbatim when the row carries it, with the same seats-only
 * fallback as `liveTablesOf`. `series` is the server's wording when it sends
 * one; otherwise it is spelled from the row's own format and series length,
 * never guessed from the game number.
 */
export function liveGamesOf(res: unknown): GameListRow[] | null {
  if (res === null || typeof res !== "object" || Array.isArray(res)) {
    return null;
  }
  const raw = (res as Record<string, unknown>).games;
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: GameListRow[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const r = item as Record<string, unknown>;
    // A row with no watch code has nothing to open, so it is not a row.
    if (typeof r.watch !== "string" || r.watch === "") {
      continue;
    }
    const names = Array.isArray(r.seatNames) ? r.seatNames : [];
    const seats =
      `${typeof names[0] === "string" ? names[0] : "(waiting)"} vs ` +
      `${typeof names[1] === "string" ? names[1] : "(waiting)"}`;
    const clocksRaw = (r.clocks ?? null) as Record<string, unknown> | null;
    const format = typeof r.format === "string" ? r.format : "";
    const seriesLen = Number.isFinite(Number(r.seriesLen)) ? Math.trunc(Number(r.seriesLen)) : 1;
    const series =
      typeof r.series === "string" && r.series !== ""
        ? r.series
        : format === "single"
          ? "one game"
          : `${format === "bestOf" ? "best of" : "play"} ${seriesLen}`;
    out.push({
      watch: r.watch,
      tableId: typeof r.tableId === "string" ? r.tableId : "",
      line: typeof r.line === "string" && r.line !== "" ? r.line : seats,
      watchers: Number(r.watchers) > 0 ? Math.trunc(Number(r.watchers)) : 0,
      name: typeof r.name === "string" ? r.name : "",
      gameNo: Number.isFinite(Number(r.gameNo)) ? Math.trunc(Number(r.gameNo)) : 0,
      game: typeof r.game === "string" ? r.game : "",
      variant: typeof r.variant === "string" ? r.variant : "",
      hides: r.hides === true,
      format,
      seriesLen,
      seatNames: [
        typeof names[0] === "string" ? names[0] : null,
        typeof names[1] === "string" ? names[1] : null,
      ],
      clocks:
        clocksRaw !== null && typeof clocksRaw === "object"
          ? {
              // `Number(null)` is 0, so the finite test alone reads "no bank" as
              // "a bank of zero milliseconds". Null is tested for null, first.
              wMs: typeof clocksRaw.wMs === "number" && Number.isFinite(clocksRaw.wMs) ? clocksRaw.wMs : null,
              bMs: typeof clocksRaw.bMs === "number" && Number.isFinite(clocksRaw.bMs) ? clocksRaw.bMs : null,
              perMoveMs:
                typeof clocksRaw.perMoveMs === "number" && Number.isFinite(clocksRaw.perMoveMs)
                  ? clocksRaw.perMoveMs
                  : null,
            }
          : null,
      series,
      lastActivityAt: Number.isFinite(Number(r.lastActivityAt)) ? Number(r.lastActivityAt) : 0,
      completed: r.completed === true,
      startedAt: typeof r.startedAt === "number" && Number.isFinite(r.startedAt) ? r.startedAt : null,
      endedAt: typeof r.endedAt === "number" && Number.isFinite(r.endedAt) ? r.endedAt : null,
      result: r.result ?? null,
      createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : 0,
      lastPlayerAt: Number.isFinite(Number(r.lastPlayerAt)) ? Number(r.lastPlayerAt) : 0,
      expiresInDays: Number.isFinite(Number(r.expiresInDays)) ? Number(r.expiresInDays) : 0,
    });
  }
  return out;
}

/** The stream a table's own log is called, in the server's spelling. */
export function tableStreamId(tableId: string): string {
  return `t:${tableId}`;
}

/** One game's log. `null` gameNo means the table stream. */
export function streamIdFor(tableId: string, gameNo: number | null): string {
  return gameNo && gameNo > 0 ? `g:${tableId}-${gameNo}` : tableStreamId(tableId);
}

/** A stream's id, from the `"table"` / `"game:<n>"` label a frame carries. */
export function streamIdFromLabel(tableId: string, label: string | undefined, fallbackGameNo: number): string {
  if (label === "table" || label === undefined) {
    return tableStreamId(tableId);
  }
  const n = Number(label.replace("game:", ""));
  return streamIdFor(tableId, Number.isFinite(n) && n > 0 ? n : fallbackGameNo);
}

/**
 * What an `enter`/`hello`/`create` response carries. The server spreads the
 * session object into the response body, so these fields sit beside `ok`.
 */
export interface SessionPayload {
  token: string;
  role: Role;
  seat: SeatOrNone;
  tableId: string;
  generation: number;
  /** The table stream's head + 1: where this principal's next event lands. */
  seq: number;
  projection: Projection;
  /** The code this principal may now bookmark (null when they hold none). */
  code: string | null;
  groupedCode: string | null;
  /** Catch-up per stream followed. */
  tails: Record<string, { seq: number; events: StreamEvent[] }>;
  /** The table stream's tail, which is also `tails[t:<id>].events`. */
  replay: StreamEvent[];
}

function num(v: unknown, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function evList(v: unknown): StreamEvent[] {
  if (!Array.isArray(v)) {
    return [];
  }
  const out: StreamEvent[] = [];
  for (const raw of v) {
    if (raw === null || typeof raw !== "object") {
      continue;
    }
    const e = raw as Record<string, unknown>;
    out.push({
      seq: num(e.seq, 0),
      ts: num(e.ts, 0),
      actor: typeof e.actor === "string" ? e.actor : "",
      type: typeof e.type === "string" ? e.type : "",
      payload: (e.payload ?? {}) as Record<string, unknown>,
      stream: typeof e.stream === "string" ? e.stream : undefined,
    });
  }
  return out;
}

/**
 * Read a session response, or null when it is not one (a refusal, a ping, an ack).
 *
 * `unknown` on purpose: every entry point - `enter`, `hello`, `create`, a WS
 * `session` frame - answers with a JSON object whose shape this function decides,
 * and callers include a refusal, which is why the return type is nullable rather
 * than the input type being a promise about shape.
 */
export function decodeSession(res: unknown): SessionPayload | null {
  if (res === null || typeof res !== "object" || Array.isArray(res)) {
    return null;
  }
  const obj = res as Record<string, unknown>;
  if (typeof obj.token !== "string" || typeof obj.tableId !== "string") {
    return null;
  }
  const tails: SessionPayload["tails"] = {};
  const rawTails = obj.tails;
  if (rawTails && typeof rawTails === "object") {
    for (const [streamId, value] of Object.entries(rawTails as Record<string, unknown>)) {
      if (value === null || typeof value !== "object") {
        continue;
      }
      const tail = value as Record<string, unknown>;
      tails[streamId] = { seq: num(tail.seq, 0), events: evList(tail.events) };
    }
  }
  const replay = evList(obj.replay);
  const tableTail = tails[tableStreamId(obj.tableId)]?.events;
  return {
    token: obj.token,
    role: obj.role === "player" ? "player" : "watcher",
    seat: obj.seat === 0 || obj.seat === 1 ? obj.seat : null,
    tableId: obj.tableId,
    generation: num(obj.generation, 1),
    seq: num(obj.seq, 1),
    projection: (obj.projection ?? {}) as Projection,
    code: typeof obj.code === "string" ? obj.code : null,
    groupedCode: typeof obj.groupedCode === "string" ? obj.groupedCode : null,
    tails,
    replay: replay.length > 0 ? replay : (tableTail ?? []),
  };
}

