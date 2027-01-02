import { randomBytes } from "node:crypto";

import * as store from "./store.js";
import {
  isModuleError,
  resolveModule,
  type GameModule,
  type ModuleEvent,
  type MoveCmd,
  type Seat,
  type SeatOrNone,
} from "./games/index.js";
import { hidingFor, redactRows, type Hiding } from "./hiding.js";
// One constant from the chess side, and the platform's entire knowledge of FEN: it
// recognizes "this table starts where chess starts" by string comparison and stores
// `null` for that, never parsing a FEN. See the comment on that constant in
// `src/chess/fen.ts` for the separation this keeps.
import { STANDARD_START_FEN } from "./chess/fen.js";
import {
  decodeAnyCode,
  encodeCode,
  groupCode,
  hmacLookup,
  makeTableId,
  type CodeKind,
} from "./codes.js";
import { NotFound, SeqConflict, type EventRow } from "./store.js";

/**
 * One in-memory actor per table, and the only writer for that table's streams.
 *
 * Why an actor and not a lock: the alternative is holding a SQLite transaction
 * open across the ack, and a transaction held while a slow client is being
 * written to is a write lock held on somebody else's network latency (measured
 * here: a rival INSERT against an open transaction waited 4 136 ms and was
 * released only by rollback). The actor serializes in memory instead - a
 * promise chain, so a command runs only after the previous one has committed -
 * and the transaction it opens is as short as the inserts inside it.
 *
 * Two guards make the in-memory belief checked rather than trusted:
 * - every commit passes `expectedSeq`, which the store verifies against the row
 *   inside the transaction, so a process that guessed wrong gets `SeqConflict`
 *   instead of a silent double-write;
 * - on a conflict the actor discards its copy, so the next request rebuilds
 *   from the rows. One bad guess costs one refused command, not the table.
 *
 * The consequence for the race test: two racing commands never run at the same
 * time, so the loser is refused by the rules (`not_your_turn`) with no event
 * written - "one 200 and nineteen refusals, one child row" rather than
 * "nineteen 409s after the fact".
 *
 * Idle actors are evicted, so nothing has to survive in memory: everything the
 * next request needs is re-read from the rows and folded from the log.
 */

/** A transport whose unflushed buffer passes this is dropped, not buffered. The
 *  budget is the plan's 256-event allowance expressed in the unit a transport
 *  actually reports (`ws.bufferedAmount` / `res.writableLength`): a chess event
 *  frame is a few hundred bytes, so 128 KiB is the same allowance. */
export const WATCH_BUFFER_BYTES = Number(process.env.WATCH_BUFFER_BYTES ?? 128 * 1024);
/** A session that has seen no traffic for this long is dead. */
export const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_HOURS ?? 24) * 3_600_000;
/** Sliding table TTL, advanced only by a player action. */
export const TABLE_TTL_MS = Number(process.env.TABLE_TTL_DAYS ?? 30) * 86_400_000;
/** Tombstone lifetime: long enough that an old code answers "expired", not "unknown". */
export const TOMBSTONE_DAYS = Number(process.env.TOMBSTONE_DAYS ?? 90);
/** How long one seat may be absent before the other may claim the series. */
export const ABANDON_MS = Number(process.env.ABANDON_DAYS ?? 7) * 86_400_000;
/** How long one seat must wait before nudging the same person again. Read at call
 *  time (see `nudge`), because a knob a running process cannot pick up is a knob a
 *  deployment has to restart for. */
export const NUDGE_COOLDOWN_SECONDS = Number(process.env.NUDGE_COOLDOWN_SECONDS ?? 120);
export const PROPOSAL_TTL_MS = 60_000;
const IDLE_ACTOR_MS = 5 * 60_000;
const TICK_PERIOD_MS = 1_000;

/** A command the server refuses. `code` is the wire code; `src/api.ts` maps it to a status. */
export class CommandError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "CommandError";
  }
}

/**
 * One live transport (a WebSocket or one SSE response) attached to one stream.
 *
 * `queued` is the transport's own unflushed byte count (`ws.bufferedAmount` /
 * `res.writableLength`): the unit the transports actually report. The plan
 * states the drop budget in events (256); a chess event frame is a few hundred
 * bytes, so 128 KiB is the same budget in the unit this can enforce.
 *
 * `transient` marks something that is not a transport: an HTTP `hello` caller
 * gets its catch-up in the response body, so it supplies `streams`/`lastSeen`
 * for that computation but must never be registered, or every hello would leave
 * a phantom watcher in `subs` (nothing closes an HTTP response the way a socket
 * close detaches a subscriber) and collect a copy of every later event.
 */
export interface Subscriber {
  id: string;
  role: "player" | "watcher";
  seat: SeatOrNone;
  transient?: boolean;
  /** The streams this transport follows: `t:<id>` and/or `g:<id>-<n>`. A
   *  follower of the table stream is not sent every ply of the game, and a
   *  follower of one game is not sent the table's presence churn. One
   *  subscriber per *connection*, not per stream, is what keeps presence a
   *  count of connections rather than a count of subscriptions. */
  streams: Set<string>;
  /** What the client claims to have already seen, per stream. Drives the
   *  replay range: a reconnect says "I have the table stream through 41" and
   *  is sent 42..head, which is the whole resume story. */
  lastSeen: Record<string, number>;
  /** One already-serialized frame; false when the socket is gone. */
  send: (frame: string, seq: number) => boolean;
  /** Bytes accepted by the socket but not yet flushed. */
  queued: () => number;
}

/** A seat as the actor sees it. */
interface SeatState {
  displayName: string | null;
  generation: number;
  readyAt: number | null;
  /** When the seat was taken: the only floor for "away" when nothing else has
   *  been seen, so a seat with no recorded presence is not "away since 1970". */
  claimedAt: number | null;
}

/**
 * The series envelope: everything about a table that is not one game's state.
 * It lives in `tables.pending` and travels in the SAME transaction as the
 * table-stream rows it describes - `commitCommand` takes it as `opts.pending`
 * and writes it in the guarded UPDATE that advances the table counter, so an
 * appended `game.ended` and the `games` entry it produced cannot come apart in
 * a crash between two statements. `v` is here so an old shape is a loud parse
 * failure rather than a field that silently reads `undefined`.
 *
 * The one write that is NOT tied to a row is the organizer-authority record
 * below, which `enter` stamps when a code is spent: no event accompanies
 * spending a credential, and losing only that record costs a session its
 * permission to list the table until it re-enters through the organizer link.
 */
interface Envelope {
  v: 1;
  /** Seed for the colour draw: kept so a replay assigns the same colours. */
  colorSeed: string;
  /** Games created so far; also the open game's number while one is running. */
  gameNo: number;
  /** Finished games, in order, across every series this table has run. */
  games: { gameNo: number; reason: string; winnerSeat: SeatOrNone }[];
  /** Index into `games` where the current series started; a rematch moves it. */
  seriesOffset: number;
  /** Between games: both seats must press *Ready* before the next game opens. */
  intermission: boolean;
  /** Set once the series ends; null while it runs. */
  seriesResult: { reason: string; winnerSeat: SeatOrNone } | null;
  /** Table-level offer (the chess module owns the per-game draw offer). */
  offer: { id: string; kind: string; bySeat: Seat; openedAt: number } | null;
  /** When each seat's last player connection dropped; null while present. */
  absentSince: (number | null)[];
  /** The latest nudge on this table, retained for the existing projection field. */
  lastNudge: { to: Seat; from: Seat; at: number } | null;
  /** The latest nudge written by EACH seat, used for that seat's cooldown. */
  nudgesBySeat: { 0: number | null; 1: number | null };
  /** The session-token hashes this table admitted through an `organizer` code, newest
   *  last. Listing a table is the organizer authority's, and that authority arrives on
   *  a code, so the record of which sessions carried one has to outlive a restart -
   *  which means it lives here and not on the sessions row, which names no code kind.
   *  Bounded below, so a holder who rotates the organizer link and re-enters cannot
   *  grow the envelope without limit. */
  organizerTokens: string[];
}

function freshEnvelope(): Envelope {
  return {
    v: 1,
    colorSeed: "",
    gameNo: 0,
    games: [],
    seriesOffset: 0,
    intermission: false,
    seriesResult: null,
    offer: null,
    absentSince: [null, null],
    lastNudge: null,
    nudgesBySeat: { 0: null, 1: null },
    organizerTokens: [],
  };
}

function nowMs(): number {
  return Math.trunc(Date.now());
}

/** FNV-1a rendered as 7 base36 characters: a deterministic id from data the
 *  actor already has, so a replay mints the same proposal ids (the module has
 *  no RNG, and a proposal id is part of the log). */
function hashId(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h = ((h ^ s.charCodeAt(i)) * 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, "0").slice(-7);
}

/** A Prisma seat column is `number | null`; the platform's seats are 0 and 1. */
function asSeat(v: number | null): SeatOrNone {
  return v === 0 || v === 1 ? v : null;
}

/**
 * Seat 0's colour for one game, from the table's policy and its seed.
 *
 * Both non-trivial policies are pure functions of `(sides, seed, gameNo)`, which
 * is what makes them safe to recompute. A running game's colours are read out of
 * the state it was created with, but a NEW game's colours are derived here, and a
 * derivation that needed the previous game's answer would have to re-derive that
 * one too, so it would silently ignore history: the first version of this passed a
 * recomputed `previous` of `null`, which pinned every odd game to the same colour
 * and broke `alternate` at game 3. `random` hashes the seed with the game number;
 * `alternate` takes game 1's draw and flips it for every even game, so a rematch
 * starting at game 4 continues the alternation rather than restarting it. Never
 * `Math.random`: replaying the log must put the same colour behind the same seat.
 */
function colorsForGame(sides: string, gameNo: number, seed: string): Record<Seat, "white" | "black"> {
  const parity = (s: string): "white" | "black" =>
    Number.parseInt(hashId(s).slice(0, 6), 36) % 2 === 0 ? "white" : "black";
  let base: "white" | "black";
  if (sides === "fixed") {
    base = "white";
  } else if (sides === "random") {
    base = parity(`${seed}:${gameNo}`);
  } else {
    const first = parity(`${seed}:1`);
    base = gameNo % 2 === 1 ? first : first === "white" ? "black" : "white";
  }
  return { 0: base, 1: base === "white" ? "black" : "white" };
}

/** The series rules and the one per-seat display knob, in the table row and nowhere else. */
interface TableConfig {
  format: string;
  seriesLen: number;
  sides: string;
  /** The pace the table CONFIGURED: a bank (`wMs`/`bMs`, both or neither) and/or a
   *  per-move deadline. A correspondence table has a deadline and no bank, so the
   *  nulls here are a mode and not a missing value. */
  clock: { wMs: number | null; bMs: number | null; perMoveMs: number | null } | null;
  /** The normalized start position every game of this table's series opens from, or
   *  null for the standard start. The module validated it; the platform only ever
   *  stores and re-hands-over the string, which is how a table's games, its replay
   *  and its export can all be read off the same bytes. */
  start: string | null;
  /**
   * `hints[seat]` is whether that seat's legal-target dots are painted: `false` means
   * the seat plays sighted-blind, the handicap the owner asked for as "a per player
   * handicap option when setting up the table". It is a PAINT decision, not a legality
   * decision, and the reason it cannot be a redaction is the click path: a move is
   * accepted only if the pair the player clicked is in `legalTargets`, so clearing the
   * list would leave a sighted-blind player unable to move at all rather than unable to
   * be told where to move. The list therefore still travels to that seat (chess has no
   * hidden information to protect anyway), and what the flag governs is the client's
   * marker - which is why the flag itself is in the projection for both seats to see: a
   * handicap one player cannot see is not a handicap, it is a bug.
   */
  hints: [boolean, boolean];
}

/**
 * Both seats' knobs from whatever the row (or a create body) holds. Read leniently:
 * only an explicit `false` turns a seat's dots off - not a missing key (a row written
 * before this knob existed), not `null`, not the empty string a form might send - so
 * every shape that is not an opt-in keeps the behaviour this build shipped with.
 */
function hintsOf(v: unknown): [boolean, boolean] {
  const a = Array.isArray(v) ? v : [];
  const on = (x: unknown): boolean => x !== false && x !== "false";
  return [on(a[0]), on(a[1])];
}

/**
 * The envelope's nudge record, read defensively.
 *
 * Both seats must be real seats and `at` must be a number, because the envelope is a
 * JSON column that a hand-edit or an older build can leave in any shape, and a
 * cooldown computed from `{to:"0"}` would answer "you nudged them NaN s ago" instead
 * of refusing. Anything else reads as "no nudge yet", which is exactly what a table
 * whose row predates this field had.
 */
function nudgeOf(v: unknown): { to: Seat; from: Seat; at: number } | null {
  if (!v || typeof v !== "object") {
    return null;
  }
  const p = v as Record<string, unknown>;
  const to = asSeat(typeof p.to === "number" ? p.to : null);
  const from = asSeat(typeof p.from === "number" ? p.from : null);
  const at = Number(p.at);
  if (to === null || from === null || !Number.isFinite(at)) {
    return null;
  }
  return { to, from, at: Math.trunc(at) };
}

/**
 * Was this session admitted through an `organizer` code?
 *
 * The kind a session arrived on is not on the sessions row - that table names a role
 * and a seat, and both an organizer code and a resume code admit a `player` at seat 0
 * - so `enter` records the token hash in the envelope and this reads it back. A
 * session admitted before this field existed is therefore not an organizer session:
 * the authority arrives on a code, and a link that was never presented during this
 * build's life has not carried it.
 */
function isOrganizerSession(env: Envelope, tokenHash: string): boolean {
  return env.organizerTokens.includes(tokenHash);
}

/** How many organizer token hashes the envelope keeps. Bounded because the record
 *  lives in a JSON column every command rewrites: a holder who rotates the organizer
 *  link and re-enters would otherwise grow the row without limit, and a session that
 *  has been dead for its whole idle window is nobody's credential any more. The
 *  newest entries are the live ones, so the oldest go. */
const ORGANIZER_TOKENS_KEPT = 8;

function recordOrganizerToken(st: ActorState, tokenHash: string): void {
  const kept = st.env.organizerTokens.filter((t) => t !== tokenHash);
  kept.push(tokenHash);
  st.env.organizerTokens = kept.slice(-ORGANIZER_TOKENS_KEPT);
}

/**
 * The create path's one question to the module about a pasted start position.
 *
 * `undefined` (no field) and a field that is empty once trimmed both mean "the
 * standard start", so the value that lands in the row and in `table.created.start` is
 * `null` - the door, the export and the client each then need one null test instead of
 * an opinion about which FEN strings count as "the usual one". A position that
 * normalizes to exactly the standard start is also `null`, which is the platform's
 * entire knowledge of FEN: it compares the module's own canonical spelling and never
 * parses it. The constant exists so this file can make that comparison without
 * importing the rules.
 *
 * A module with no `normalizeStart` has no notion of a chosen start, so a body that
 * names one is refused rather than silently ignored: a create whose `start` did
 * nothing would tell the organizer their pasted position was playing a move earlier.
 */
function startOf(module: GameModule, text: string | undefined): string | null {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw === "") {
    return null;
  }
  const fn = module.normalizeStart;
  if (!fn) {
    throw new CommandError("bad_command", `this game has no start position to choose`);
  }
  const out = fn.call(module, raw);
  if (isModuleError(out)) {
    throw new CommandError(out.code, out.message);
  }
  return out.canonical === STANDARD_START_FEN ? null : out.canonical;
}

/**
 * The create path's one question to the module about a pace.
 *
 * `init` is asked, with the start position that was just approved, and its answer is
 * the verdict: a bank is both-or-neither, a deadline needs no bank, the range is
 * 1000..86400000, and "a clock needs a bank or a per-move budget" is its sentence, not
 * this file's. Probing `init` rather than restating the rules is what keeps the pace a
 * create body means one thing to: the game that will be played is built by the same
 * function that refused the body, from the same numbers.
 *
 * The numbers handed back are the ones the body carried, truncated - which is what the
 * module itself stores, and only safe to recompute because the module has just said
 * each one is a finite positive number. Reading them out of the state instead would
 * make this file a reader of chess's private field layout, which is the thing the
 * module contract exists to prevent.
 */
function paceOf(
  module: GameModule,
  variant: string,
  clock: { wMs?: number; bMs?: number; perMoveMs?: number } | null,
  start: string | null,
): { wMs: number | null; bMs: number | null; perMoveMs: number | null } {
  if (clock === null) {
    return { wMs: null, bMs: null, perMoveMs: null };
  }
  const probe = module.init({
    variant,
    seatColor: { 0: "white", 1: "black" },
    clock,
    start,
    nowMs: nowMs(),
  });
  if (isModuleError(probe)) {
    throw new CommandError(probe.code, probe.message);
  }
  const num = (v: number | undefined): number | null =>
    v === undefined || v === null ? null : Math.trunc(Number(v));
  return { wMs: num(clock.wMs), bMs: num(clock.bMs), perMoveMs: num(clock.perMoveMs) };
}

function configOf(table: {
  config: string;
  format: string;
  seriesLen: number;
  sides: string;
  clockWMs: number | null;
  clockBMs: number | null;
  clockPMs: number | null;
}): TableConfig {
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(table.config);
  } catch {
    parsed = {};
  }
  const fromJson = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  // The bank is two columns or neither; the deadline is its own column, so a
  // correspondence table (a deadline and no bank) reads as a pace with null banks
  // rather than as no pace.
  const hasBank = table.clockWMs !== null && table.clockBMs !== null;
  return {
    format: String(fromJson.format ?? table.format),
    seriesLen: Number(fromJson.seriesLen ?? table.seriesLen) || 1,
    sides: String(fromJson.sides ?? table.sides),
    clock:
      hasBank || table.clockPMs !== null
        ? {
            wMs: hasBank ? table.clockWMs : null,
            bMs: hasBank ? table.clockBMs : null,
            perMoveMs: table.clockPMs,
          }
        : null,
    start: typeof fromJson.start === "string" && fromJson.start !== "" ? fromJson.start : null,
    // A row written before this knob existed has no `hints` key, and reads as both
    // seats sighted: the default IS the shipped behaviour, so an old table's board
    // must not change under a player who never asked for anything.
    hints: hintsOf(fromJson.hints),
  };
}

function winsOf(env: Envelope): { 0: number; 1: number } {
  const w = { 0: 0, 1: 0 };
  for (let i = env.seriesOffset; i < env.games.length; i++) {
    const g = env.games[i];
    if (g.winnerSeat === 0 || g.winnerSeat === 1) {
      w[g.winnerSeat] += 1;
    }
  }
  return w;
}

/**
 * Should the series end after this game?
 *
 * A best-of or play-N series ends on a majority, or once its nominal length is
 * played and somebody leads. Equal wins at the nominal length does NOT end it:
 * the committed default (plan §11.1) is to play on until somebody leads, and a
 * tie is declared only by an accepted `endSeries`. The `+ 8` is a stated safety
 * net so a series that cannot produce a leader still terminates.
 */
function shouldFinishSeries(env: Envelope, seriesLen: number): boolean {
  const played = env.games.length - env.seriesOffset;
  if (played === 0) {
    return false;
  }
  const w = winsOf(env);
  if (w[0] === w[1]) {
    return played >= seriesLen + 8;
  }
  const leader: Seat = w[0] > w[1] ? 0 : 1;
  const majority = Math.floor(seriesLen / 2) + 1;
  return seriesLen === 1 || w[leader] >= majority || played >= seriesLen;
}

function describeDecode(why: string): string {
  if (why === "check") {
    return "one character in that code is wrong, so it is a typo rather than a missing table";
  }
  if (why === "alphabet") {
    return "that code uses characters outside the code alphabet";
  }
  return "that is not the length of any code this server issues";
}

/** Decode a typed or pasted string. The failure code is the client's message key:
 *  `typo` means "one character is wrong", which is a different answer (and a
 *  different next action for the user) from `unknown`. */
function requireCode(input: unknown): string {
  if (typeof input !== "string") {
    throw new CommandError("bad_command", "a code is required");
  }
  const d = decodeAnyCode(input);
  if (!d.ok) {
    const code = d.why === "check" ? "typo" : d.why;
    throw new CommandError(code, describeDecode(d.why));
  }
  return d.canon;
}

/**
 * The code kind and the session role share a name except for one case: the code
 * is spelled `watch`, the role is `watcher`. Getting this wrong admits a watcher
 * as an unseated player, which reads fine until they ask for dots (a watcher
 * gets the side to move's, a player whose seat is idle gets none) or are refused
 * a move for the wrong reason.
 */
function asRole(v: string): "player" | "watcher" {
  return v === "watch" || v === "watcher" ? "watcher" : "player";
}

/**
 * Display names are labels, not identity: free text, per table, non-unique, and
 * escaped on output. This is the only length rule, and it is the SAME number
 * every name input in `public/index.html` carries as `maxlength` - an input that
 * lets you type 48 characters while the server silently eats the last 16 is a
 * promise the page makes and the server breaks, and nothing in the projection
 * ever tells you your name came back shorter. Control characters collapse to
 * spaces because a name is rendered into HTML and into a headline.
 */
const NAME_MAX = 48;

function clampName(v: unknown): string {
  const s = typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, " ").trim() : "";
  if (s.length <= NAME_MAX) {
    return s;
  }
  // slice() cuts at code units, which can split a surrogate pair in half and
  // store a lone surrogate (SQLite replaces it on read, so the stored name is
  // not what the client typed). Cut at a character boundary instead.
  let cut = s.slice(0, NAME_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

// ------------------------------------------------------------------- actors

const ACTORS = new Map<string, TableActor>();

/** One game as the actor holds it: the module's state, plus that stream's seq. */
interface GameSlot {
  state: unknown;
  /** The next-free seq on this stream. */
  seq: number;
}

interface ActorState {
  table: store.TableRow;
  cfg: TableConfig;
  module: GameModule;
  /** This table's hidden-information rules, built from its row and shared by every copy
   *  of its rows on the way out: the fan-out, a reconnect's tail, a command's ack and the
   *  projection all ask THIS object, so one table has one answer at one instant. */
  hiding: Hiding;
  env: Envelope;
  /** The table stream's next-free seq. */
  seq: number;
  seats: SeatState[];
  games: Map<number, GameSlot>;
}

export class TableActor {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private state: ActorState | null = null;
  readonly subs = new Map<string, Subscriber>();

  constructor(readonly tableId: string) {}

  // ------------------------------------------------------------- the queue

  /** Serialize onto this actor. The chain never rejects: a failure is the
   *  caller's answer, not a broken queue for everybody behind it. */
  private enqueue<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn);
    this.chain = result.catch((e: unknown) => {
      if (e instanceof SeqConflict) {
        console.warn(`actor ${this.tableId} (${label}): ${e.message}`);
      } else if (!(e instanceof CommandError)) {
        console.error(`actor ${this.tableId} (${label}): ${(e as Error).stack ?? String(e)}`);
      }
      return undefined;
    });
    return result;
  }

  /** Keep the actor resident while it is used, evict it when it is not. */
  touch(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      if (this.subs.size === 0) {
        this.state = null;
        ACTORS.delete(this.tableId);
      } else {
        this.touch();
      }
    }, IDLE_ACTOR_MS);
    this.timer.unref?.();
  }

  /** Drop the in-memory copy (the rows and the log stay); the next request rebuilds. */
  private invalidate(): void {
    this.state = null;
  }

  // -------------------------------------------------------------- the state

  /** Rebuild the actor's belief from the rows - the only way it is ever filled. */
  private async load(): Promise<ActorState> {
    if (this.state) {
      return this.state;
    }
    const { table, seats } = await store.loadTable(this.tableId);
    let env: Envelope;
    try {
      const parsed = JSON.parse(table.pending) as Partial<Envelope>;
      if (!parsed || parsed.v !== 1) {
        throw new Error("wrong version");
      }
      env = {
        v: 1,
        colorSeed: String(parsed.colorSeed ?? ""),
        gameNo: Number(parsed.gameNo) || 0,
        games: Array.isArray(parsed.games) ? parsed.games : [],
        seriesOffset: Number(parsed.seriesOffset) || 0,
        intermission: parsed.intermission === true,
        seriesResult: parsed.seriesResult ?? null,
        offer: parsed.offer ?? null,
        absentSince: Array.isArray(parsed.absentSince) ? parsed.absentSince : [null, null],
        // A row written before either field existed reads as "no nudge yet" and "no
        // organizer session yet", which is exactly what such a table had. Both are
        // read defensively because the envelope is a JSON column a hand-edit can
        // reach, and a wrong SHAPE here must not become a crash inside a command.
        lastNudge: nudgeOf(parsed.lastNudge),
        nudgesBySeat: await this.nudgesBySeatFromLog(parsed),
        organizerTokens: Array.isArray(parsed.organizerTokens)
          ? parsed.organizerTokens.filter((t): t is string => typeof t === "string")
          : [],
      };
    } catch {
      // A LIVE table with an unreadable envelope is a corrupt row, not an empty
      // table: refuse rather than silently start a fresh series on top of a live
      // one. A dead table is different - the sweep clears the envelope on purpose
      // when it tombstones the row (`cancel` has no series to lose either), so
      // refusing here answered `bad_state` where the only honest answer is
      // `expired`: every caller of `load` checks the status right after it, and
      // that check is the verdict the door has to render.
      if (table.status !== "expired" && table.status !== "cancelled") {
        throw new CommandError("bad_state", "this table's stored state is unreadable");
      }
      env = freshEnvelope();
    }
    const resolved = resolveModule(table.gameId, table.variant);
    if ("code" in resolved) {
      throw new CommandError("unknown_variant", resolved.message);
    }
    const st: ActorState = {
      table,
      cfg: configOf(table),
      module: resolved.module,
      hiding: hidingFor(table),
      env,
      seq: Number(table.seq),
      seats: [0, 1].map((i) => {
        const row = seats.find((s) => s.seat === i);
        return {
          displayName: row?.displayName ?? null,
          generation: Number(row?.generation ?? 1),
          readyAt: row?.readyAt ?? null,
          claimedAt: row?.claimedAt === null || row?.claimedAt === undefined ? null : Number(row.claimedAt),
        };
      }),
      games: new Map<number, GameSlot>(),
    };
    if (st.env.gameNo > 0) {
      const slot = await this.loadGame(st, st.env.gameNo);
      if (slot) {
        st.games.set(st.env.gameNo, slot);
      }
    }
    this.state = st;
    return st;
  }

  /** Rebuild cooldown timestamps from persisted rows for older envelopes. */
  private async nudgesBySeatFromLog(parsed: Partial<Envelope>): Promise<{ 0: number | null; 1: number | null }> {
    const fallback: { 0: number | null; 1: number | null } = { 0: null, 1: null };
    const legacyNudge = nudgeOf(parsed.lastNudge);
    for (const seat of [0, 1] as Seat[]) {
      const saved = parsed.nudgesBySeat?.[seat];
      if (typeof saved === "number" && Number.isFinite(saved)) {
        fallback[seat] = saved;
      } else if (legacyNudge?.from === seat) {
        fallback[seat] = legacyNudge.at;
      }
    }
    const saved = parsed.nudgesBySeat;
    const complete =
      (saved?.[0] === null || (typeof saved?.[0] === "number" && Number.isFinite(saved[0]))) &&
      (saved?.[1] === null || (typeof saved?.[1] === "number" && Number.isFinite(saved[1])));
    if (complete) {
      return fallback;
    }
    const rows = await store.readEventsFrom(store.tableStream(this.tableId), 1);
    for (const row of rows) {
      if (row.type !== "presence.nudged" || !row.payload || typeof row.payload !== "object") {
        continue;
      }
      const payload = row.payload as { bySeat?: unknown; seat?: unknown };
      const from = asSeat(typeof payload.bySeat === "number" ? payload.bySeat : null);
      if (from !== null) {
        fallback[from] = row.ts;
      }
    }
    return fallback;
  }

  /**
   * Read one game's stream: the series row's state is the head (it is stamped
   * with every commit), and a snapshot below the head is where a rebuild
   * starts, so the fold is at most `snapshotEvery` events long.
   */
  private async loadGame(st: ActorState, gameNo: number): Promise<GameSlot | null> {
    const streamId = store.gameStream(this.tableId, gameNo);
    let row: store.SeriesRow;
    try {
      row = await store.loadSeries(this.tableId, gameNo);
    } catch (e) {
      if (e instanceof NotFound) {
        return null;
      }
      throw e;
    }
    const head = Number(row.seq) - 1;
    const snap = await store.loadSnapshot(streamId, Math.max(1, head));
    let state: unknown;
    try {
      state = JSON.parse(snap ? snap.state : row.state);
    } catch {
      throw new CommandError("bad_state", `game ${gameNo}'s stored state is unreadable`);
    }
    if (snap) {
      for (const e of await store.readEvents(streamId, snap.seq + 1, head)) {
        state = foldOne(st.module, state, e);
      }
    }
    return { state, seq: Number(row.seq) };
  }

  private async slotFor(st: ActorState, gameNo: number): Promise<GameSlot> {
    const cached = st.games.get(gameNo);
    if (cached) {
      return cached;
    }
    const loaded = await this.loadGame(st, gameNo);
    if (!loaded) {
      throw new CommandError("bad_command", `this table has no game ${gameNo}`);
    }
    st.games.set(gameNo, loaded);
    return loaded;
  }

  private async gameHead(st: ActorState, gameNo: number): Promise<number> {
    const slot = st.games.get(gameNo);
    if (slot) {
      return slot.seq - 1;
    }
    try {
      return Number((await store.loadSeries(this.tableId, gameNo)).seq) - 1;
    } catch (e) {
      if (e instanceof NotFound) {
        throw new CommandError("bad_command", `this table has no game ${gameNo}`);
      }
      throw e;
    }
  }

  // --------------------------------------------------------------- lifecycle

  /** `create`: mint the table and its codes in one transaction, seat the creator. */
  async create(input: CreateInput): Promise<Session> {
    return this.enqueue("create", async () => {
      const resolved = resolveModule(input.game, input.variant);
      if ("code" in resolved) {
        throw new CommandError("unknown_variant", resolved.message);
      }
      const format = ["single", "bestOf", "playN"].includes(String(input.format)) ? String(input.format) : "single";
      // `seriesLen` lands in an Int column, so a length past the 64-bit signed
      // range makes Prisma refuse the row and the route answer an unhandled 500
      // (the clock bank carries the same ceiling, f5516c2). 2^53 - 1 is the
      // largest integer a JSON number states exactly - far past any real series.
      const SERIES_LEN_MAX = 2 ** 53 - 1;
      const seriesLenRaw = format === "single" ? 1 : Math.trunc(Number(input.seriesLen) || 1);
      const seriesLen = Math.min(SERIES_LEN_MAX, Math.max(1, seriesLenRaw));
      const sides = ["alternate", "random", "fixed"].includes(String(input.sides)) ? String(input.sides) : "alternate";
      // The pace and the start position are the two facts about a new table this file
      // deliberately does NOT interpret. `init` is the one place that says what a clock
      // means (the bank is both-or-neither, at least one of the three is required, the
      // deadline's range is 1 s..24 h) and `normalizeStart` is the one that says what a
      // FEN means; both are asked here, before a row exists, because both decide when a
      // game ends - a pace that only became real when the first game started would leave
      // a create body that meant one thing to the route and another to the module, and
      // the pair in the first chair would be playing a game nobody agreed to. The
      // refusal is the module's own code and sentence, so `bad_config` for a bad clock
      // reads the same here as it does when a test calls `init` directly.
      const start = startOf(resolved.module, input.start);
      const pace = paceOf(resolved.module, input.variant, input.clock ?? null, start);
      const myName = clampName(input.name);
      if (!myName) {
        throw new CommandError("bad_name", "set your player name - the table name is optional");
      }
      const tableName = clampName(input.tableName) || "Table";
      // Read with the same leniency the stored row gets: an absent or half-filled
      // body means "no handicap requested", never "play blind".
      const hints = hintsOf(input.hints);
      const colorSeed = encodeCode("invite");
      // Four codes, one per kind the two-seat table needs. The Invite is
      // single-use and the claimer is minted their own Resume, so the link that
      // stays in a group chat can never be the same credential as the one a
      // player bookmarks.
      const codes = [
        { kind: "watch" as CodeKind, canon: encodeCode("watch"), seat: null, maxUses: 0 },
        { kind: "invite" as CodeKind, canon: encodeCode("invite"), seat: 1, maxUses: 1 },
        { kind: "resume" as CodeKind, canon: encodeCode("resume"), seat: 0, maxUses: 0 },
        { kind: "organizer" as CodeKind, canon: encodeCode("organizer"), seat: 0, maxUses: 0 },
      ];
      const env = freshEnvelope();
      env.colorSeed = colorSeed;
      await store.createTable({
        id: this.tableId,
        name: tableName,
        gameId: input.game,
        variant: input.variant,
        config: { format, seriesLen, sides, hints, start },
        status: "lobby",
        format,
        seriesLen,
        sides,
        clockWMs: pace.wMs,
        clockBMs: pace.bMs,
        clockPMs: pace.perMoveMs,
        expiresAt: nowMs() + TABLE_TTL_MS,
        codes,
      });
      await store.claimSeat(this.tableId, 0, myName);
      const first = await store.commitCommand({
        tableId: this.tableId,
        streamId: store.tableStream(this.tableId),
        cmdId: null,
        expectedSeq: 1,
        // The envelope is stamped BY the `table.created` commit rather than beside it:
        // the row is created at seq 1, this command is seq 1's content, and what the
        // commit writes into `pending` is the envelope that says the table has no games
        // yet. One write, so a created table cannot have a log row and a stale `"[]"`.
        pending: env,
        ack: null,
        events: [
          {
            actor: "server",
            type: "table.created",
            payload: {
              tableId: this.tableId,
              name: tableName,
              game: input.game,
              variant: input.variant,
              format,
              seriesLen,
              sides,
              clocks: pace.wMs === null && pace.bMs === null && pace.perMoveMs === null
                ? null
                : { w: pace.wMs, b: pace.bMs, perMove: pace.perMoveMs },
              start,
              hints,
              seatNames: [myName, null],
              expiresAt: nowMs() + TABLE_TTL_MS,
            },
          },
        ],
      });
      await store.saveSnapshot(store.tableStream(this.tableId), first.seq, JSON.stringify(env));
      const st = await this.load();
      st.seq = first.seq + 1;
      st.seats[0].displayName = myName;
      await this.fanout(store.tableStream(this.tableId), first.events);
      // openSession, not issueSession: `create` is an entry, and a session with
      // no projection would leave the creator staring at an empty board. No
      // tableLastSeq either: a brand-new creator has seen nothing, so their tail
      // starts at 1 and the response carries the event they just caused - the
      // same rule as `enter`, and what keeps a client's log contiguous from the
      // first row instead of starting at seq 2.
      const myResume = codes.find((c) => c.kind === "resume");
      return await this.openSession(st, "player", 0, undefined, myResume ? myResume.canon : null);
    });
  }

  /** Side-effect-free preview: what a code points at, with no claim. */
  preview(codeInput: string): Promise<Preview> {
    return this.enqueue("preview", async () => {
      const canon = requireCode(codeInput);
      const row = await store.findCodeByHmac(hmacLookup(canon));
      if (!row || row.tableId !== this.tableId) {
        throw new CommandError("unknown", "no table has ever issued that code");
      }
      const st = await this.load();
      if (st.table.status === "expired" || st.table.status === "cancelled" || st.table.expiresAt <= nowMs()) {
        throw new CommandError("expired", "that table has expired");
      }
      const seat = asSeat(row.seat);
      // A revoked row is not a door at all, whatever its kind: answering 200 here
      // would tell a holder their old link still opens when the whole point of
      // rotating it was that it does not. `rotated` is distinct from `expired`,
      // which is the other thing a dead code can mean (the table it belonged to aged
      // out) and reads to a human as a different problem.
      if (row.revokedAt !== null) {
        const d = revokedOutcome(row);
        throw new CommandError(d.code, d.message);
      }
      const spendable = row.kind === "join" || row.kind === "invite";
      // maxUses 0 means "unbounded" everywhere else in this file (the reveal,
      // projection and revokedOutcome checks all read `maxUses === 0 || uses <
      // maxUses`), so the spendable check must agree: a bounded code is spent
      // only when `uses >= maxUses` with maxUses > 0.
      if (spendable && ((Number(row.maxUses) > 0 && Number(row.uses) >= Number(row.maxUses)) || (seat !== null && st.seats[seat].displayName !== null))) {
        throw new CommandError("claimed", "already claimed by somebody else");
      }
      return {
        kind: row.kind,
        tableId: st.table.id,
        name: st.table.name,
        status: st.table.status,
        game: st.table.gameId,
        variant: st.table.variant,
        format: st.cfg.format,
        seriesLen: st.cfg.seriesLen,
        sides: st.cfg.sides,
        clocks: st.cfg.clock,
        hints: st.cfg.hints,
        // Three facts a door must not guess at: whether this table opens from a pasted
        // position, whether its variant hides information, and whether somebody has put
        // it on the list anybody can browse. The second is the module's own answer
        // (`hides` is its verdict about the variant); inferring it from the variant NAME
        // would have the platform keeping its own list of which games mean fog. `listed`
        // is the column, so the door says exactly what the directory does.
        //
        // `start` is the hiding rule's answer rather than the column's. On a table that
        // hides information and has not yet played a game to its last word the opening
        // position IS the thing the board is withholding - the move rows name every square
        // they touch, so a reader holding the start and the log holds the whole game - and
        // the preview is the read a stranger gets before they are ever seated, before they
        // have earned the fog. The null here is the same null that row carries to them.
        start: (await st.hiding.startIsSecret(st.table.status)) ? null : st.cfg.start,
        hides: st.module.hidesInformation?.(st.table.variant) === true,
        listed: st.table.listed === true,
        seat,
        seatNames: st.seats.map((s) => s.displayName),
        myRole: row.kind === "watch" ? "watcher" : "player",
        expiresInDays: Math.max(0, Math.ceil((st.table.expiresAt - nowMs()) / 86_400_000)),
        headline: headlineFor(st),
      };
    });
  }
  /**
   * The door rule for `/w/<code>`: a retired link is not a door at all. The HTML
   * door gets this from `preview`; the log, view and SSE reads are the routes a
   * bookmarked URL keeps hitting, and serving them from a link somebody rotated
   * precisely so it would stop being read would make the rotation worthless.
   */
  assertDoor(codeInput: string): Promise<void> {
    return this.enqueue("door", async () => {
      const canon = requireCode(codeInput);
      const row = await store.findCodeByHmac(hmacLookup(canon));
      if (!row || row.tableId !== this.tableId) {
        throw new CommandError("unknown", "no table has ever issued that code");
      }
      if (row.revokedAt !== null) {
        const d = revokedOutcome(row);
        throw new CommandError(d.code, d.message);
      }
    });
  }

  /** Code in, session out: the only place a code is ever spent. */
  enter(input: { code: string; name?: string; lastSeq?: number }, sub?: Subscriber): Promise<Session> {
    return this.enqueue("enter", async () => {
      const canon = requireCode(input.code);
      const hmac = hmacLookup(canon);
      const row = await store.findCodeByHmac(hmac);
      if (!row || row.tableId !== this.tableId) {
        throw new CommandError("unknown", "no table has ever issued that code");
      }
      const st = await this.load();
      // The cached copy may predate the table's expiry (a resident actor whose
      // last request was before the TTL ran out). Read the column too, so an
      // expired table cannot slide its TTL forward by being entered.
      const fresh = await store.loadTable(this.tableId);
      if (
        st.table.status === "expired" ||
        st.table.status === "cancelled" ||
        fresh.table.status === "expired" ||
        fresh.table.status === "cancelled" ||
        st.table.expiresAt <= nowMs() ||
        fresh.table.expiresAt <= nowMs()
      ) {
        throw new CommandError("expired", "that table has expired");
      }
      const role = asRole(row.kind);
      const seat = asSeat(row.seat);
      // A revoked row is not a door, whatever its kind. Rotation is what retires a
      // credential, so a reusable kind that was rotated admits nobody: without
      // this check a thief - or a tab that predates the rotation - walks in through
      // the very link the holder rotated to shut them out, and mints a fresh session
      // under the seat's new generation. `revoked` and `rotated` are separate codes
      // because a spend-once code that was reissued never became a door for anybody
      // else, while a rotated Watch/Resume link is one its holder is looking at.
      if (row.revokedAt !== null) {
        const d = revokedOutcome(row);
        throw new CommandError(d.code, d.message);
      }
      // A Resume/organizer code onto an occupied seat is the same person coming
      // back (or taking over their own seat), never a collision; only the
      // spend-once kinds can be "already claimed" before the claim is attempted.
      const reusable = row.kind === "watch" || row.kind === "resume" || row.kind === "organizer";
      if (role === "player" && seat !== null && st.seats[seat].displayName !== null && !reusable) {
        throw new CommandError("claimed", "already claimed by somebody else");
      }
      // The name is validated BEFORE the code is spent. An Invite dies on claim,
      // so claiming one and then refusing it for a missing name burned a
      // single-use credential on a form error: "first claimer wins, everyone else
      // sees already claimed" became "the first person who forgot to type their
      // name destroyed the only invite", and the creator's only remedy was to
      // rotate a code they had not even shared yet. Nothing about the name
      // depends on the claim, so check it first and spend nothing on a refusal.
      // (A seat that is already named keeps its name, so a resume onto your own
      // seat needs no name at all - that is the `displayName === null` test.)
      const typed = clampName(input.name);
      if (role === "player" && seat !== null && !typed && st.seats[seat].displayName === null) {
        throw new CommandError("bad_name", "a player needs a name to sit down with");
      }
      if (!reusable && !(await store.claimCode(hmac))) {
        throw new CommandError("claimed", "already claimed by somebody else");
      }

      let reveal = reusable ? store.revealCode(row.sealedCode) : null;
      if (role === "player" && seat !== null) {
        // `typed` was read before the claim was attempted, because an Invite that
        // dies on claim must not be destroyed by a form error.
        const existing = st.seats[seat].displayName;
        const name = existing ?? typed;
        if (!name) {
          throw new CommandError("bad_name", "a player needs a name to sit down with");
        }
        if (existing === null) {
          const outcome = await store.claimSeat(this.tableId, seat, name);
          if (outcome === "taken") {
            throw new CommandError("claimed", "somebody else is sitting in that seat");
          }
          st.seats[seat].displayName = name;
          if (row.kind === "invite" || row.kind === "join") {
            const mine = encodeCode("resume");
            await store.insertCode({
              canon: mine,
              tableId: this.tableId,
              kind: "resume",
              seat,
              generation: st.seats[seat].generation,
              maxUses: 0,
            });
            reveal = mine;
          }
          await this.commitTable([{ actor: "server", type: "seat.claimed", payload: { seat, displayName: name } }]);
        }
        await store.markPlayerActive(this.tableId, TABLE_TTL_MS);
        st.table.expiresAt = nowMs() + TABLE_TTL_MS;
      }

      const session = await this.openSession(st, role, seat, sub, reveal, input.lastSeq, row.kind === "organizer");
      // The organizer authority ARRIVES ON A CODE, and this is the only place a code
      // is ever spent, so this is where the record of which sessions carried one gets
      // made. It has to be a record and not a seat test: seat 0's resume code and the
      // organizer code admit the same role at the same seat, and `setListed` must tell
      // them apart after the fact - which it cannot do from the sessions row, because
      // that table names a role and a seat and nothing about the kind of door the
      // bearer walked through. The record names the token this entry ISSUED; the
      // session that LIVES is a `hello` away (the client's socket opens the moment it
      // sits down), so `openSession` carries the same authority onto that fresh token
      // too - an authority recorded only against the enter token dies the instant the
      // UI takes over, and the organizer's own checkbox is refused by its own table.
      if (role === "player" && row.kind === "organizer") {
        recordOrganizerToken(st, hmacLookup(session.token));
        await store.setTablePending(this.tableId, st.env);
      }
      return session;
    });
  }

  /** Token in, session out: the resume path, which never names a code. */
  /**
   * Token in, session out: the resume path, which never names a code. That is
   * the point of it - a token that has travelled in a URL is already leaked.
   */
  hello(token: string, sub: Subscriber): Promise<Session> {
    return this.enqueue("hello", async () => {
      const session = await this.sessionFor(token);
      const st = await this.load();
      // The authority rides the TOKEN, and every hello mints a fresh one - so a
      // session resumed on a recorded token carries its authority onto the proof it
      // is issued now. Without this the socket handshake that follows every entry
      // retires the recorded token and the organizer's own checkbox is refused by
      // its own table; the chain only ever extends from a token already recorded.
      const carried =
        asRole(session.role) === "player" && isOrganizerSession(st.env, session.tokenHash);
      const out = await this.openSession(
        st,
        asRole(session.role),
        asSeat(session.seat),
        sub,
        null,
        undefined,
        carried,
      );
      if (carried) {
        await store.setTablePending(this.tableId, st.env);
      }
      return out;
    });
  }
  /**
   * `ping`: prove the credential still works and hand back the current head.
   *
   * `pingNow` is the single implementation. A socket frame arrives unwedged, so
   * it goes through `ping()`; `command()` is already the current link of the
   * chain and calls `pingNow` - a queued job that awaited the link it is itself
   * the current link of never resumes.
   */
  ping(token: string): Promise<Ack> {
    return this.enqueue("ping", () => this.pingNow(token));
  }

  private async pingNow(token: string): Promise<Ack> {
    const session = await this.sessionFor(token);
    const st = await this.load();
    return {
      seq: st.seq,
      events: [],
      projection: await this.projection(st, asRole(session.role), asSeat(session.seat)),
    };
  }

  /** Check a bearer token and refresh its idle window. */
  async sessionFor(token: string): Promise<store.SessionRow> {
    const session = await store.sessionFind(hmacLookup(token ?? ""));
    if (!session || session.tableId !== this.tableId) {
      throw new CommandError("unknown_token", "that session is not known at this table");
    }
    if (session.idleExpiresAt <= nowMs()) {
      throw new CommandError("expired_token", "that session has gone idle");
    }
    const st = await this.load();
    const seat = asSeat(session.seat);
    if (seat !== null && session.generation < st.seats[seat].generation) {
      // The rotation deleted no row, so this compare is the only thing that can
      // tell a dead session from a live one, and it names the cause.
      throw new CommandError("expired_token", "that seat's code has been rotated");
    }
    if (st.table.status === "expired" || st.table.expiresAt <= nowMs()) {
      throw new CommandError("expired", "that table has expired");
    }
    // The cached copy may predate the table's expiry (a resident actor whose
    // last request was before the TTL ran out). Read the column too, so an
    // expired table cannot keep serving its sessions.
    const fresh = await store.loadTable(this.tableId);
    if (fresh.table.status === "expired" || fresh.table.expiresAt <= nowMs()) {
      throw new CommandError("expired", "that table has expired");
    }
    await store.sessionTouch(session.tokenHash, nowMs() + SESSION_IDLE_MS);
    return session;
  }

  /**
   * Assemble the only shape entry ever returns.
   *
   * The catch-up is per stream, because that is what a reconnect needs: a
   * socket following the table stream *and* game 2 has two watermarks, and
   * `hello {lastSeq}` names both. The table stream's tail is duplicated into
   * `session.replay` so a plain HTTP caller (no socket at all) gets the
   * catch-up it asked for in the field it expects.
   */
  private async openSession(
    st: ActorState,
    role: "player" | "watcher",
    seat: SeatOrNone,
    sub: Subscriber | undefined,
    reveal: string | null,
    tableLastSeq?: number,
    carriesOrganizer = false,
  ): Promise<Session> {
    // Stamp the subscriber with the identity this session turned out to have,
    // then register it, both before anything is read. The transport cannot know
    // the role/seat before `enter` has resolved, and presence is counted from
    // `subs`, so an unstamped player socket would read as a watcher. Registering
    // first also means a write that lands while this job reads the tails cannot
    // slip past the client unseen: nothing re-reads a head for a subscriber that
    // is already registered. And registering synchronously, rather than through
    // `enqueue`, is what keeps this from deadlocking - a queued job that waits on
    // the chain it is itself the current link of never resumes. See `attach`.
    if (sub) {
      sub.role = role;
      sub.seat = seat;
      this.attach(sub);
    }
    await this.maybeStartGame(st);
    // `sub` is handed to `issueSession` because it is already registered here,
    // and the takeover notice below must not reach it: an arriving transport is
    // the one TAKING the seat, and telling it "your seat was taken" by its own
    // arrival also deletes it out of `subs`, which is what live fan-out reads.
    const session = await this.issueSession(st, role, seat, null, sub, carriesOrganizer);
    session.code = reveal;
    session.groupedCode = reveal ? groupCode(reveal) : null;
    const tableStreamId = store.tableStream(this.tableId);
    const streams = sub ? sub.streams : new Set([tableStreamId]);
    const seen = sub?.lastSeen ?? { [tableStreamId]: Math.trunc(Number(tableLastSeq) || 0) };
    for (const streamId of streams) {
      const head = await this.streamHead(st, streamId);
      const from = Math.max(1, Math.trunc(Number(seen[streamId]) || 0) + 1);
      // The catch-up copy of the log goes through the same rule as the live push it
      // resumes into: a reconnect that replayed a running dark game whole would be told
      // the whole position by the frames it was sent to catch up, and then shown the fog
      // from the next ply on.
      session.tails[streamId] = {
        seq: head,
        events: from > head ? [] : redactRows(await store.readEvents(streamId, from, head), await this.keysForStream(st, streamId)),
      };
    }
    const tableTail = session.tails[tableStreamId];
    session.seq = tableTail ? tableTail.seq + 1 : st.seq;
    session.replay = tableTail ? tableTail.events : [];
    session.projection = await this.projection(st, role, seat);
    return session;
  }

  /** The highest seq already written on one of this table's streams. */
  private async streamHead(st: ActorState, streamId: string): Promise<number> {
    const gameNo = store.parseStream(streamId).gameNo;
    return gameNo === null ? st.seq - 1 : await this.gameHead(st, gameNo);
  }

  private async issueSession(
    st: ActorState,
    role: "player" | "watcher",
    seat: SeatOrNone,
    revealKind: CodeKind | null,
    self?: Subscriber,
    carriesOrganizer = false,
  ): Promise<Session> {
    const token = randomBytes(32).toString("base64url");
    const generation = seat === null ? 1 : st.seats[seat].generation;
    // Takeover, per plan §11.3: a second device holding the same seat's code
    // takes the seat, and the older socket is told out loud rather than left
    // showing a board that has quietly stopped moving.
    if (role === "player" && seat !== null) {
      await store.sessionKillSeat(this.tableId, seat);
    }
    await store.sessionCreate({
      tokenHash: hmacLookup(token),
      tableId: this.tableId,
      role,
      seat,
      generation,
      idleExpiresAt: nowMs() + SESSION_IDLE_MS,
    });
    // An organizer entry's authority is recorded against the token it is ISSUED
    // with, not only the one that spent the code: the client's socket `hello`s right
    // after sitting down and mints a fresh token, and an authority that names only
    // the enter token dies with it. `openSession` passes the flag on every entry it
    // issues for an organizer spend, so the token that lives is the token listed.
    if (role === "player" && carriesOrganizer) {
      recordOrganizerToken(st, hmacLookup(token));
    }
    const out: Session = {
      token,
      role,
      seat,
      tableId: this.tableId,
      generation,
      seq: st.seq,
      projection: {},
      tails: {},
      replay: [],
      code: null,
      groupedCode: null,
    };
    if (revealKind !== null) {
      const mine = (await store.listCodes(this.tableId)).find(
        (r) =>
          r.kind === revealKind &&
          r.seat === seat &&
          r.revokedAt === null &&
          (r.maxUses === 0 || Number(r.uses) < Number(r.maxUses)),
      );
      out.code = mine ? store.revealCode(mine.sealedCode) : null;
      out.groupedCode = out.code ? groupCode(out.code) : null;
    }
    if (role === "player" && seat !== null) {
      for (const s of [...this.subs.values()]) {
        // The transport that just took the seat is itself a player subscriber on
        // that seat by now (`openSession` stamps and registers it first, so
        // presence counts it), so the displaced set must exclude it - otherwise
        // an entry announces a takeover to the client that caused it and
        // unregisters the very socket whose session is now the live one.
        if (s === self) {
          continue;
        }
        if (s.role === "player" && s.seat === seat) {
          this.subs.delete(s.id);
          s.send(JSON.stringify({ type: "session.taken", payload: { seat } }), 0);
        }
      }
    }
    return out;
  }

  // --------------------------------------------------------------- commands

  /** A player command: `type` is the wire verb and `body` follows plan §4.1. */
  command(token: string, type: string, body: Record<string, unknown>): Promise<Ack> {
    return this.enqueue("cmd", async () => {
      const session = await this.sessionFor(token);
      const st = await this.load();
      // `ping` is the one verb that needs no seat and writes nothing, so it is
      // answered before the seat gate: a watcher heartbeats too. It is answered
      // before the expiry refresh as well, on purpose - a spectator's ping must
      // not keep a table alive the way a player's activity does. HTTP ping needs
      // no cmdId; every other command below does.
      if (type === "ping") {
        return await this.pingNow(token);
      }
      const cmdId =
        typeof body.cmdId === "string" && /^[0-9A-Za-z_-]{8,64}$/.test(body.cmdId) ? body.cmdId : "";
      if (!cmdId) {
        throw new CommandError("bad_command", "every command needs a cmdId of 8-64 id characters");
      }
      // `setListed` is the one verb whose authority is a CREDENTIAL and not a seat, so
      // it is judged before the seat gate below. A session that came in through a watch
      // code holds no seat at all, and answering it "that session is not seated" would
      // describe the shape of the token instead of the reason the act was refused - and
      // it would be a different sentence from the one a seated player holding a resume
      // code hears for the same act. One door, one answer, wherever the bearer sits; the
      // seat the row NAMES (`seat 0`) is settled by the commit, never by this check.
      if (type === "setListed" && !isOrganizerSession(st.env, session.tokenHash)) {
        throw new CommandError("not_your_seat", "only the organizer code can list a table");
      }
      if (session.role !== "player") {
        throw new CommandError("not_your_seat", "a watcher cannot move pieces");
      }
      const seat = asSeat(session.seat);
      if (seat === null) {
        throw new CommandError("not_your_seat", "that session is not seated");
      }
      const replayed = await store.findCommand(this.tableId, cmdId);
      if (replayed) {
        // A retry of a committed command gets the stored ack and writes
        // nothing, so a client that lost the ack can resend safely. The record
        // holds the log's WHOLE rows plus the game number they were answered
        // against, and the rendering is computed now: the rows of a game that is
        // still secret are fog here exactly as they are to a read of the same
        // seqs on the log route, and whole once that game has had its last word.
        // Freezing whichever rendering was current when the command first landed
        // is what made a retry disagree with that read about one seq.
        const stored = eventsFromAck(replayed.ack);
        const projection = await this.projection(st, "player", seat);
        if (stored.rotated && (stored.rotated.kind === "watch" || stored.rotatedBy === seat)) {
          projection.rotated = stored.rotated;
        }
        return {
          ok: true,
          seq: replayed.seq,
          events: redactRows(stored.events as { payload: unknown }[], await this.ackKeys(st, stored.gameNo)),
          projection,
          replayed: true,
        };
      }
      await store.markPlayerActive(this.tableId, TABLE_TTL_MS);
      st.table.expiresAt = nowMs() + TABLE_TTL_MS;
      // An offer that has run out is resolved before anything else reads it, so
      // "answer the offer" and "the offer lapsed" cannot both be true.
      await this.lapseOffers(st);
      // `ping` was answered above, so every verb from here on has a seat.
      // A finished table refuses play, and three acts are not play: reissuing a
      // code (the holder's credential, still worth rotating after the game),
      // TAKING A FINISHED TABLE OFF the list (the commit that finishes a series
      // takes it off in its own transaction, so the directory can still carry a
      // row for a table whose commit died between the two writes - unlisting it
      // is the one directory act a finished table needs), and OFFERING A REMATCH
      // (the client shows *Rematch* exactly when `seriesResult !== null`, and
      // the rematch branch below is complete - refusing the offer here made the
      // button a dead end; docs/protocol.md §9.1 recorded it as unreachable).
      // Putting a table BACK on the list is still play-adjacent and refused.
      // The offer AND its answer: a rematch offer that the gate lets out must
      // also be answerable, or the run-back dies at the second half.
      const rematchOffer =
        (type === "propose" && body.kind === "rematch" && st.env.seriesResult !== null) ||
        (type === "respond" && st.env.offer?.kind === "rematch");
      if (
        type !== "rotateCode" &&
        !rematchOffer &&
        !(type === "setListed" && st.table.status === "finished" && body.on !== true && body.on !== "true") &&
        st.table.status === "finished"
      ) {
        throw new CommandError("game_over", `this table is finished (${st.env.seriesResult?.reason ?? "over"})`);
      }
      let ack: Ack;
      switch (type) {
        case "rotateCode":
          ack = await this.rotateCode(st, seat, body, cmdId);
          break;
        case "ready":
          ack = await this.ready(st, seat, cmdId);
          break;
        case "setListed":
          ack = await this.setListed(st, seat, body, cmdId);
          break;
        case "nudge":
          ack = await this.nudge(st, seat, cmdId);
          break;
        case "leave":
          ack = await this.leave(st, seat, cmdId);
          break;
        case "propose":
          ack = await this.propose(st, seat, body, cmdId);
          break;
        case "respond":
          ack = await this.respond(st, seat, body, cmdId);
          break;
        case "move":
        case "resign":
          ack = await this.gameCommand(st, seat, type, body, cmdId);
          break;
        default:
          throw new CommandError("unknown_command", `no command named "${type}"`);
      }
      // Every event this command was ANSWERED with is in the log now, so the
      // idempotency record is rewritten to say exactly that: a retry of a lost
      // ack gets the same seq and the same rows it would have got the first
      // time, not the first commit's partial view of a two-commit command. The
      // game number goes in beside them because the rendering of those rows is
      // a question about a GAME, and a retry must answer it as of the retry.
      await this.settle(cmdId, ack, st.env.gameNo);
      // This is where this reader's rendering of those rows is chosen - on the way
      // out, from the answer the hiding rule gives right now, exactly as the log
      // route chooses it for the same seqs. The rows themselves were committed
      // whole, because the log is the record and must stay one.
      return {
        ...ack,
        events: redactRows(ack.events as { payload: unknown }[], await this.ackKeys(st, st.env.gameNo)),
      };
    });
  }

  /** Run one game-level verb through the module and commit what it returns. */
  private async gameCommand(
    st: ActorState,
    seat: Seat,
    type: string,
    body: Record<string, unknown>,
    cmdId: string,
  ): Promise<Ack> {
    const gameNo = Math.trunc(Number(body.gameNo) || st.env.gameNo);
    if (gameNo !== st.env.gameNo || st.env.gameNo === 0) {
      throw new CommandError("bad_command", `this table has no game ${gameNo} in play`);
    }
    const g = await this.slotFor(st, gameNo);
    // The squares are passed through AS THEY ARRIVED, never `String(...)`ed:
    // `String(["e4"]) === "e4"`, so a stringified field would let a JSON array
    // (`to: ["e4"]`) play as the square name it contains - a 200 and a real
    // move for a body that is not a pair of square names. The module refuses a
    // non-string square with `illegal_move` on its own; this keeps it seeing
    // one. (`kind`/`proposalId` keep their `String()` only because the module
    // compares them as strings and a non-string simply matches nothing.)
    const cmd: MoveCmd =
      type === "move"
        ? {
            type: "move",
            from: body.from as string | undefined,
            to: body.to as string | undefined,
            promoteTo: body.promoteTo as string | undefined,
            san: body.san as string | undefined,
            fide: body.fide as string | undefined,
            uci: body.uci as string | undefined,
          }
        : type === "resign"
          ? { type: "resign" }
          : type === "propose"
            ? { type: "propose", kind: String(body.kind), arg: body.arg }
            : { type: "respond", proposalId: String(body.proposalId), accept: body.accept === true };

    // The module mutates the state object it is given, so it gets a copy: the
    // actor's cached state is replaced only once the events are committed, and
    // a refused command leaves the belief untouched.
    const candidate = structuredClone(g.state);
    const out = st.module.apply(candidate, seat, cmd, nowMs());
    if ("code" in out) {
      throw new CommandError(out.code, out.message);
    }
    const events = out as ModuleEvent[];
    const ended = events.find((e) => e.type === "game.ended");
    const committed = await this.commitGame(st, gameNo, g, seat, events, candidate, ended, cmdId);
    if (!ended) {
      // Only a MOVE withdraws an unanswered SERIES offer, and it says so on the table
      // stream. `docs/protocol.md` §5 and `docs/table-spec.md` §71 both make "the next
      // move" a lapse, and the module already does exactly this for its own game
      // offers; only the series offer used to survive one, so an `endSeries` that was
      // simply out-run by a move left its `proposal.opened` with nothing after it in
      // the log and took the offeree's Answer/Decline buttons away with no reason
      // rendered anywhere. A proposal or a decline is NOT a move, so the gate is on
      // the verb: this same code runs for the module's `draw` offers too, and refusing
      // one must leave a pending `endSeries` answerable. The row is the only place a
      // withdrawal can be recorded, because whether an offer existed is log truth.
      const dropped = type === "move" ? this.takeOfferEvent(st, "superseded by a move") : null;
      const rows = dropped ? await this.commitTable([dropped]) : null;
      return {
        seq: rows ? rows.seq : committed.seq,
        events: rows ? [...committed.events, ...rows.events] : committed.events,
        projection: await this.projection(st, "player", seat),
      };
    }
    return await this.afterGameEnd(st, seat, committed, ended);
  }

  private async commitGame(
    st: ActorState,
    gameNo: number,
    g: GameSlot,
    seat: Seat,
    events: ModuleEvent[],
    next: unknown,
    ended: ModuleEvent | undefined,
    cmdId: string,
  ): Promise<{ seq: number; events: EventRow[] }> {
    const streamId = store.gameStream(this.tableId, gameNo);
    let committed: store.CommitResult;
    try {
      committed = await store.commitCommand({
        tableId: this.tableId,
        streamId,
        cmdId,
        expectedSeq: g.seq,
        events: events.map((e) => ({ actor: `seat${seat}`, type: e.type, payload: e.payload })),
        ack: { ok: true, gameNo, events },
        game: {
          gameNo,
          state: JSON.stringify(next),
          endedAt: ended ? nowMs() : null,
          result: ended ? JSON.stringify(st.module.result(next)) : null,
        },
      });
    } catch (e) {
      if (e instanceof SeqConflict) {
        this.invalidate();
      }
      throw e;
    }
    g.state = next;
    g.seq = committed.seq + 1;
    // The commit IS the event that makes a finished game finished, and the hiding memo may
    // hold this game's answer from a ply ago, when it was `false`. Say so here, in the same
    // turn, or every reader this table serves afterwards - a reconnect's tail, a fresh
    // subscriber's catch-up - would be shown the rows of a game that has had its last word
    // as though it were still in play.
    if (ended) {
      st.hiding.recordGameEnd(gameNo);
    }
    // A replayed command wrote nothing, so it must fan out nothing either: the
    // sockets that saw the first commit would render that ply a second time.
    if (!committed.replayed) {
      await this.maybeSnapshot(st, gameNo, committed.seq, next);
      await this.fanout(streamId, committed.events);
    }
    // The rows leave UNRENDERED, and that is the whole point of returning them here
    // rather than a reader's copy of them: they are two things at once - the copy this
    // command's answer is built from, and the copy a `cmdId` retry will be answered from
    // for as long as this table's record stands - and a rendering chosen at this moment
    // would be frozen into the second of those, which outlives the game's hiding by as
    // long as you like. What a reader sees is decided on the way out (`command`), from the
    // answer the rule gives then; `docs/protocol.md` §5 is the promise that makes this
    // the right answer rather than merely a possible one.
    return { seq: committed.seq, events: committed.events };
  }

  /**
   * A game just ended: record it on the series, then either open an
   * intermission or finish the series. Both are table-stream events, so one log
   * read gives a client that joins mid-flight the whole picture.
   */
  private async afterGameEnd(
    st: ActorState,
    seat: Seat,
    committed: { seq: number; events: EventRow[] },
    ended: ModuleEvent,
  ): Promise<Ack> {
    const payload = ended.payload as { winnerSeat?: unknown; reason?: unknown };
    const winnerSeat = payload.winnerSeat === 0 || payload.winnerSeat === 1 ? payload.winnerSeat : null;
    st.env.games.push({ gameNo: st.env.gameNo, reason: String(payload.reason), winnerSeat });
    st.env.intermission = true;
    await store.clearSeatsReady(this.tableId);
    for (const s of st.seats) {
      s.readyAt = null;
    }
    const tail: { actor: string; type: string; payload: unknown }[] = [
      { actor: "server", type: "game.ended", payload: { gameNo: st.env.gameNo, ...payload } },
    ];
    // The withdrawal first, mirroring the module's own ordering for a game offer:
    // this game end supersedes an unanswered series offer, and a viewer is entitled
    // to find out from the log rather than from a button that stopped being drawn.
    const droppedOffer = this.takeOfferEvent(st, "the game ended");
    if (droppedOffer) {
      tail.unshift(droppedOffer);
    }
    if (shouldFinishSeries(st.env, st.cfg.seriesLen)) {
      return await this.finishSeries(st, tail);
    }
    tail.push({ actor: "server", type: "intermission.started", payload: { gameNo: st.env.gameNo } });
    const onTable = await this.commitTable(tail, null, null, "intermission");
    // The column moves with the row it describes, in the same guarded commit:
    // `intermission` is a phase the DIRECTORY can read, and a table whose column
    // still said `live` while its own log said `intermission.started` would read
    // as a game in play to every reader of `/api/live`. The actor's belief follows
    // the same guarded write.
    st.table.status = "intermission";
    return {
      seq: onTable.seq,
      events: [...committed.events, ...onTable.events],
      projection: await this.projection(st, "player", seat),
    };
  }

  /**
   * End the series. The reason defaults to what the game log already says -
   * `drawnSeries` when the wins are level, `seriesComplete` for the leader - and
   * a caller that ENDED it by decree (an accepted `endSeries`, an awarded
   * abandonment) names that outcome and who it was awarded to, because a result
   * derived from the games alone cannot tell "nobody leads" from "this seat was
   * handed the win".
   */
  private async finishSeries(
    st: ActorState,
    tail: { actor: string; type: string; payload: unknown }[],
    reason?: string,
    awardedTo?: Seat,
  ): Promise<Ack> {
    const w = winsOf(st.env);
    const leader: SeatOrNone = awardedTo ?? (w[0] === w[1] ? null : w[0] > w[1] ? 0 : 1);
    st.env.seriesResult = {
      reason: reason ?? (leader === null ? "drawnSeries" : "seriesComplete"),
      winnerSeat: leader,
    };
    st.env.intermission = false;
    // Reached directly too (an accepted `abandon`, a `leave` that ended the series),
    // where nobody else has cleared the offer yet. `takeOfferEvent` nulls as it
    // reads, so the path that came through `afterGameEnd` finds nothing to drop and
    // cannot log the withdrawal twice.
    const droppedOffer = this.takeOfferEvent(st, "the series ended");
    if (droppedOffer) {
      tail.unshift(droppedOffer);
    }
    tail.push({
      actor: "server",
      type: "table.finished",
      payload: { reason: st.env.seriesResult.reason, winnerSeat: leader, wins: w, games: st.env.games },
    });
    const res = await this.commitTable(tail, null, { on: false, at: nowMs() }, "finished");
    st.table.status = "finished";
    return { seq: res.seq, events: res.events, projection: await this.projection(st, "watcher", null) };
  }

  /** `ready`: leave the intermission. Both seats must press it, so neither can
   *  start a game the other is not in. */
  private async ready(st: ActorState, seat: Seat, cmdId: string): Promise<Ack> {
    if (!st.env.intermission) {
      throw new CommandError("bad_command", "there is no intermission to leave");
    }
    await store.markSeatReady(this.tableId, seat);
    st.seats[seat].readyAt = nowMs();
    const res = await this.commitTable([{ actor: `seat${seat}`, type: "seat.ready", payload: { seat } }], cmdId);
    if (!st.seats.every((s) => s.displayName !== null && s.readyAt !== null)) {
      return { seq: res.seq, events: res.events, projection: await this.projection(st, "player", seat) };
    }
    if (shouldFinishSeries(st.env, st.cfg.seriesLen)) {
      return await this.finishSeries(st, []);
    }
    await this.maybeStartGame(st);
    const later = await store.readEvents(store.tableStream(this.tableId), res.seq + 1, st.seq - 1);
    return {
      seq: st.seq - 1,
      events: [...res.events, ...later],
      projection: await this.projection(st, "player", seat),
    };
  }

  /** `leave`: vacate the seat, keep the table (its codes still open the door). */
  private async leave(st: ActorState, seat: Seat, cmdId: string): Promise<Ack> {
    await store.clearSeat(this.tableId, seat);
    await store.sessionKillSeat(this.tableId, seat);
    st.seats[seat] = { displayName: null, generation: st.seats[seat].generation, readyAt: null, claimedAt: null };
    for (const s of [...this.subs.values()]) {
      if (s.role === "player" && s.seat === seat) {
        this.subs.delete(s.id);
        s.send(JSON.stringify({ type: "session.taken", payload: { seat, left: true } }), 0);
      }
    }
    const res = await this.commitTable([{ actor: `seat${seat}`, type: "seat.left", payload: { seat } }], cmdId);
    return { seq: res.seq, events: res.events, projection: await this.projection(st, "watcher", null) };
  }

  /**
   * `propose`. The series-level kinds (endSeries, rematch, abandon) are the
   * table actor's business; `draw` and `takeback` belong to the module, because
   * what they do to a game is a game fact.
   */
  private async propose(
    st: ActorState,
    seat: Seat,
    body: Record<string, unknown>,
    cmdId: string,
  ): Promise<Ack> {
    const kind = String(body.kind);
    if (!["draw", "takeback", "extend", "shorten", "swapSides", "endSeries", "rematch", "abandon"].includes(kind)) {
      throw new CommandError("bad_command", `"${kind}" is not a kind of offer this server knows`);
    }
    const other: Seat = seat === 0 ? 1 : 0;
    // `draw`, `takeback`, `extend` and `shorten` are all game-scope: what they change
    // is this game's position or this game's clocks, both of which the module owns, so
    // all four go to the module and their offers land on the game stream. The pace pair
    // used to be refused here for the honest-but-thin reason that this file had nothing
    // to change; the amount is validated when the offer is MADE (inside the module), so
    // an answerer is never asked to consent to a number the module would refuse to
    // apply, and the number that travels in the row is the number that was checked.
    if (kind === "draw" || kind === "takeback" || kind === "extend" || kind === "shorten") {
      return await this.gameCommand(st, seat, "propose", body, cmdId);
    }
    if (kind === "abandon") {
      if (st.seats[other].displayName === null) {
        throw new CommandError("bad_command", "nobody is seated in the other chair to abandon");
      }
      if (st.env.gameNo === 0) {
        throw new CommandError("bad_command", "nothing has been played yet, so there is nothing to claim");
      }
      const since = await this.absentSinceFor(st, other);
      if (since === null) {
        throw new CommandError("bad_command", "that seat is connected right now");
      }
      const away = nowMs() - since;
      if (away < ABANDON_MS) {
        throw new CommandError(
          "bad_command",
          `that seat has been away for ${Math.floor(away / 3_600_000)} hours, and an abandonment needs ${Math.round(ABANDON_MS / 3_600_000)}`,
        );
      }
      const w = winsOf(st.env);
      if (w[seat] > w[other]) {
        throw new CommandError("bad_command", "you already lead this series, so there is nothing to claim");
      }
      // Only a game that is actually running is decided by the forfeit. Between
      // games (an intermission) the award lands on the series alone: pushing a
      // row for a game that already finished would put the same game number on
      // the scorecard twice, under two different reasons.
      const running = st.games.get(st.env.gameNo);
      if (running && st.module.result(running.state) === null) {
        st.env.games.push({ gameNo: st.env.gameNo, reason: "abandoned", winnerSeat: seat });
      }
      // The awarded game is the series' last word, so it must say who collected
      // it: `finishSeries` derives the winner from the game list and would
      // otherwise report a level series as drawn.
      return await this.finishSeries(st, [], "abandoned", seat);
    }
    if (st.env.offer) {
      throw new CommandError("bad_command", "an offer is already open");
    }
    if (kind === "rematch" && !st.env.seriesResult) {
      throw new CommandError("bad_command", "there is no finished series to run back");
    }
    if (kind === "endSeries" && st.env.gameNo === 0) {
      throw new CommandError("bad_command", "nothing has been played yet, so there is nothing to end");
    }
    // `swapSides` changes the derivation that makes replay deterministic: colours
    // come from the sides policy, colour seed, and game number, not from a mutable
    // per-series field. `extend`/`shorten` pass through to the module above.
    if (kind === "swapSides") {
      throw new CommandError(
        "bad_command",
        "swapSides would change the colour derivation used by replay; seat colours are derived from the table's sides policy, seed, and game number",
      );
    }
    st.env.offer = { id: hashId(`${cmdId}:${seat}:${kind}`), kind, bySeat: seat, openedAt: nowMs() };
    const res = await this.commitTable(
      [
        {
          actor: `seat${seat}`,
          type: "proposal.opened",
          payload: {
            proposalId: st.env.offer.id,
            kind,
            bySeat: seat,
            scope: "series",
            openedAt: st.env.offer.openedAt,
            lapsesAt: st.env.offer.openedAt + PROPOSAL_TTL_MS,
          },
        },
      ],
      cmdId,
    );
    return { seq: res.seq, events: res.events, projection: await this.projection(st, "player", seat) };
  }

  /**
   * `respond`: answer the open offer.
   *
   * Deliberately NO minimum age. The plan's proposal rule (§11.9) is "lapses at
   * 60 s or on the next move" - nothing about an earliest answer - so the
   * three-second "a human could not have read this yet" fuse was an invented
   * rule: it refused the honest fast accept, a bot's answer and any test, and it
   * made an accepted `endSeries` need 3 s + 3 s to land. A mis-tap is the
   * *Decline* button's job, not a server-side delay.
   */
  private async respond(
    st: ActorState,
    seat: Seat,
    body: Record<string, unknown>,
    cmdId: string,
  ): Promise<Ack> {
    const id = String(body.proposalId);
    const offer = st.env.offer;
    if (!offer || offer.id !== id) {
      // Not a series offer, so it is the module's to answer: a game's draw
      // offers live inside the game state, which only the module can see.
      return await this.gameCommand(st, seat, "respond", body, cmdId);
    }
    if (offer.bySeat === seat) {
      throw new CommandError("bad_command", "you cannot answer your own offer");
    }
    st.env.offer = null;
    const accept = body.accept === true;
    const res = await this.commitTable(
      [{ actor: `seat${seat}`, type: "proposal.resolved", payload: { proposalId: id, accept, scope: "series", kind: offer.kind } }],
      cmdId,
    );
    if (!accept) {
      return { seq: res.seq, events: res.events, projection: await this.projection(st, "player", seat) };
    }
    if (offer.kind === "rematch") {
      // Run it back in place: same seats, same codes, same table. The finished
      // games stay in the log - a restart moves the window `winsOf` counts from
      // rather than erasing history, because the log is the truth and a replay
      // must still be able to show what happened.
      st.env.seriesOffset = st.env.games.length;
      st.env.seriesResult = null;
      st.env.intermission = false;
      st.env.absentSince = [null, null];
      const second = await this.commitTable([
        { actor: "server", type: "series.restarted", payload: { fromGameNo: st.env.gameNo + 1, wins: winsOf(st.env) } },
      ], null, null, "live");
      st.table.status = "live";
      await this.maybeStartGame(st);
      const later = await store.readEvents(store.tableStream(this.tableId), second.seq + 1, st.seq - 1);
      return {
        seq: second.seq,
        events: [...res.events, ...second.events, ...later],
        projection: await this.projection(st, "player", seat),
      };
    }
    // A forced end names its own outcome: ahead is `seriesComplete` with the
    // leader, level is `drawnSeries` with nobody. `endSeries` is the command's
    // name, not a result, so it never appears in `seriesResult.reason`.
    const w = winsOf(st.env);
    const leader: SeatOrNone = w[0] === w[1] ? null : w[0] > w[1] ? 0 : 1;
    const reason = leader === null ? "drawnSeries" : "seriesComplete";
    st.env.seriesResult = { reason, winnerSeat: leader };
    st.env.intermission = false;
    const last = await this.commitTable(
      [{ actor: "server", type: "table.finished", payload: { reason, winnerSeat: leader, wins: w, games: st.env.games } }],
      null,
      { on: false, at: nowMs() },
      "finished",
    );
    st.table.status = "finished";
    return { seq: last.seq, events: last.events, projection: await this.projection(st, "player", seat) };
  }

  /** `rotateCode`: new code, new generation, and every older session dead. */
  private async rotateCode(
    st: ActorState,
    seat: Seat,
    body: Record<string, unknown>,
    cmdId: string,
  ): Promise<Ack> {
    const kind = String(body.kind) as CodeKind;
    if (!["watch", "invite", "resume", "organizer"].includes(kind)) {
      throw new CommandError("bad_command", `"${kind}" is not a kind of code`);
    }
    const rows = await store.listCodes(this.tableId);
    // Who may rotate what (Tournament Spec: "Entrant code stolen - the owner
    // rotates it", "Join code leaked - rotate the Join code", "reissue an
    // entrant's code"):
    //   watch     - the link is public, so either seated player may reprint it;
    //               what a rotation buys is a new URL for the old one's leaks.
    //   invite    - the sharer's to reissue. The row's `seat` is the seat up for
    //               claim, so the holder is the *other* seat - which is also why
    //               the claimer, who has already spent it, may not rotate it.
    //   resume    - its own holder's, and the seat it guards: the one rotation
    //               that kills a thief's session outright.
    // Revoked rows count for the invite check on purpose: "spent" and "rotated"
    // are exactly the states where the sharer wants a fresh link.
    const mayRotate =
      kind === "watch"
        ? true
        : kind === "invite"
          ? rows.some((r) => r.kind === kind && r.seat !== null && r.seat !== seat)
          : rows.some((r) => r.kind === kind && r.seat === seat);
    if (!mayRotate) {
      throw new CommandError(
        "not_your_seat",
        kind === "invite"
          ? "only the player who holds an invite code can reissue it"
          : `your seat does not hold a ${kind} code`,
      );
    }
    // Rotating a watch code does not kill watcher sessions: the credential at
    // risk is the link, and a token never travels in a URL, so a watcher already
    // through the old door keeps their seat-free view by design.
    // Which row is being replaced, and whose sessions die with the old code.
    // A rotation is scoped to the credential, not to the caller: an invite is a
    // door to the *other* seat, so reissuing it must neither retire the
    // sharer's own Resume nor rewrite the invite to point at their own seat.
    // Only a Resume/Organizer rotation is a theft response, and the only one
    // that kills sessions (the thief's included).
    const targetSeat =
      kind === "watch"
        ? null
        : kind === "invite"
          ? (rows.find((r) => r.kind === kind)?.seat ?? (seat === 0 ? 1 : 0))
          : seat;
    const killsSessions = kind === "resume" || kind === "organizer";
    const generation = killsSessions
      ? await store.bumpSeatGeneration(this.tableId, seat)
      : Math.max(1, ...rows.map((r) => Number(r.generation))) + 1;
    const canon = encodeCode(kind);
    await store.rotateCode(this.tableId, kind, targetSeat, canon, generation);
    if (killsSessions) {
      // Not `sessionKillGeneration`: deleting the rows would make a dead tab's
      // next request answer `unknown_token` ("I have never heard of you"), and the
      // generation compare in `sessionFor` exists precisely to answer the true
      // thing - your credential is dead because that code was rotated. Rows that
      // are dead by generation cost nothing but a row, and the idle sweep takes
      // them.
      st.seats[seat].generation = generation;
      // Sockets admitted under the old generation hold dead credentials now;
      // saying so is what stops a stale tab pretending it is still seated.
      for (const s of [...this.subs.values()]) {
        if (s.role === "player" && s.seat === seat) {
          this.subs.delete(s.id);
          s.send(JSON.stringify({ type: "session.taken", payload: { seat, rotated: true } }), 0);
        }
      }
    }
    const res = await this.commitTable(
      [
        {
          actor: `seat${seat}`,
          // `seat` is the row that was replaced, not the seat that pressed the
          // button: a replay has to be able to tell who a new invite is a door
          // to, and a rotated watch link is nobody's. `bySeat` names the presser.
          type: "code.rotated",
          payload: {
            kind,
            seat: targetSeat,
            bySeat: seat,
            generation,
            ...(kind === "watch" ? { grouped: groupCode(canon) } : {}),
          },
        },
      ],
      cmdId,
    );
    const projection = await this.projection(st, "player", seat);
    // The new code belongs to the caller, so the ack carries it: a rotation is
    // worth nothing if the holder cannot read the replacement.
    const withCode = { ...(projection as Record<string, unknown>), rotated: { kind, code: canon, grouped: groupCode(canon) } };
    return { seq: res.seq, events: res.events, projection: withCode };
  }

  /**
   * `setListed`: put this table on the live-now directory, or take it off.
   *
   * The authority is the ORGANIZER CODE, not the seat it happens to sit in, and
   * `command()` judges it BEFORE the seat gate for exactly that reason: a watch-code
   * session holds no seat at all, and answering it "that session is not seated" would
   * describe the shape of the token instead of the reason the act was refused - a
   * different sentence from the one a seated player holding a resume code hears for the
   * same act. `isOrganizerSession` reads the record `enter` keeps of which sessions
   * arrived through that code, so what is tested is the credential in this tab's hand
   * and not who is currently in chair A: a player who picked seat 0 up with an invite is
   * refused even though they are sitting exactly where the organizer row points. Listing
   * is an act ON THE TABLE, and the organizer code is the only credential this build
   * mints that means "this table's owner" (docs/spec-gap.md entry 18).
   *
   * The row and the two columns go down in one transaction
   * (`store.CommitOptions.listed`): the directory sorts on `listedAt` while a reader
   * of the log reads the row, and two separate writes make those two truths, one of
   * which survives a crash between them.
   */
  private async setListed(
    st: ActorState,
    seat: Seat,
    body: Record<string, unknown>,
    cmdId: string,
  ): Promise<Ack> {
    // Read strictly: anything that is not the literal true is false. A body that
    // omitted `on` then takes the table OFF the list - the same answer the checkbox
    // gave - rather than leaving the press and the directory disagreeing.
    const on = body.on === true || body.on === "true";
    const at = nowMs();
    const res = await this.commitTable(
      [{ actor: `seat${seat}`, type: "table.listed", payload: { on, bySeat: seat } }],
      cmdId,
      { on, at, include: on },
    );
    st.table.listed = on;
    st.table.listedAt = on ? at : null;
    st.table.includeInSet = on;
    return { seq: res.seq, events: res.events, projection: await this.projection(st, "player", seat) };
  }

  /**
   * `nudge`: ask the seat across the table to come back, as a log row.
   *
   * The row is the whole feature. A frame reaches the tab open at the instant of the
   * press; a row also reaches the seat that shut its laptop and resumes an hour later,
   * out of its own catch-up, with no push service in between - the same reason
   * `public/about.html` rules notifications out (a subscription outlives the tab; a
   * row asks nothing to outlive anything).
   *
   * The cooldown is per seat and judged from the row that seat already wrote
   * (`env.nudgesBySeat`), never from a per-IP counter: whoever holds the public watch link
   * must not be able to freeze a player out of their own game, which docs/protocol.md
   * §7 refuses outright. The request rate is already bounded by the `cmd` bucket, and
   * the two bound different things - the bucket bounds what a barrage costs, the
   * cooldown bounds the ask itself.
   */
  private async nudge(st: ActorState, seat: Seat, cmdId: string): Promise<Ack> {
    const other: Seat = seat === 0 ? 1 : 0;
    if (st.seats[other].displayName === null) {
      throw new CommandError("bad_command", "nobody is seated in the other chair to nudge");
    }
    const at = nowMs();
    const lastAt = st.env.nudgesBySeat[seat];
    if (lastAt !== null) {
      const waitMs = NUDGE_COOLDOWN_SECONDS * 1000;
      const spent = at - lastAt;
      if (spent < waitMs) {
        throw new CommandError(
          "bad_command",
          `you nudged them ${Math.floor(spent / 1000)} s ago - a new nudge waits ${Math.ceil((waitMs - spent) / 1000)} s`,
        );
      }
    }
    st.env.lastNudge = { to: other, from: seat, at };
    st.env.nudgesBySeat[seat] = at;
    const res = await this.commitTable(
      [{ actor: `seat${seat}`, type: "presence.nudged", payload: { seat: other, bySeat: seat } }],
      cmdId,
    );
    return { seq: res.seq, events: res.events, projection: await this.projection(st, "player", seat) };
  }

  // ---------------------------------------------------------- game lifecycle

  /**
   * Open the next game when the table has two seated players and is neither
   * playing nor finished. This is what makes *Sit down* the only verb a player
   * needs: the second seat's claim starts the game by itself.
   */
  private async maybeStartGame(st: ActorState): Promise<boolean> {
    if (st.env.seriesResult) {
      return false;
    }
    if (st.env.gameNo > 0 && !st.env.intermission) {
      // "In play" is not the same as "a game number exists". An accepted rematch
      // clears `seriesResult` with no intermission, so this is the only place
      // that can tell a running game from one that has ended - without the
      // result check a rematched table reads as busy forever and the next game
      // never starts.
      const slot = st.games.get(st.env.gameNo);
      if (!slot || st.module.result(slot.state) === null) {
        return false;
      }
    }
    if (!st.seats.every((s) => s.displayName !== null)) {
      return false;
    }
    if (st.env.intermission && !st.seats.every((s) => s.readyAt !== null)) {
      return false;
    }
    const gameNo = st.env.gameNo + 1;
    const colors = colorsForGame(st.cfg.sides, gameNo, st.env.colorSeed);
    const init = st.module.init({
      variant: st.table.variant,
      seatColor: { 0: colors[0], 1: colors[1] },
      clock: st.cfg.clock,
      // The table's own start position, handed over on EVERY game: `create` validated
      // one string and stored it, and this is the only place a game is built, so this
      // is the only place that string can become a board. Passing it here and nowhere
      // else is what makes "the start applies to every game of the series, a rematch
      // included" true by construction rather than by a rule somebody has to remember
      // at each call site.
      start: st.cfg.start,
      nowMs: nowMs(),
    });
    if (isModuleError(init)) {
      throw new CommandError(init.code, init.message);
    }
    const streamId = store.gameStream(this.tableId, gameNo);
    const started = await store.appendEvents(
      this.tableId,
      streamId,
      1,
      [{ actor: "server", type: "game.started", payload: { gameNo, seatColor: { 0: colors[0], 1: colors[1] } } }],
      { gameNo, state: JSON.stringify(init), startedAt: nowMs(), endedAt: null },
    );
    await store.saveSnapshot(streamId, started.seq, JSON.stringify(init));
    st.games.set(gameNo, { state: init, seq: started.seq + 1 });
    st.env.gameNo = gameNo;
    st.env.intermission = false;
    st.env.offer = null;
    await store.clearSeatsReady(this.tableId);
    for (const s of st.seats) {
      s.readyAt = null;
    }
    // The table stream's row, and the STATUS the table is in now: `live` whether
    // this came from a lobby or out of an intermission, written in the same guarded
    // commit as the row that says a game started. The old shape wrote the row
    // first and then a separate status update only when the status happened to be `lobby`,
    // so a table whose second game opened left its column saying `intermission`
    // after its own log said `game.started` - and the directory, which reads the
    // column and never the log, published that.
    const onTable = await this.commitTable(
      [{ actor: "server", type: "game.started", payload: { gameNo, seatColor: { 0: colors[0], 1: colors[1] } } }],
      null,
      null,
      "live",
    );
    await this.fanout(streamId, started.events);
    st.table.status = "live";
    void onTable;
    return true;
  }

  // -------------------------------------------------------------- presence

  /**
   * Register a transport as this table's subscriber, announcing the seat if this
   * made it present.
   *
   * NOT `enqueue`d, on purpose. `openSession` calls this from inside a queued job
   * (`enter`/`hello`), and a queued job that waits on the chain it is itself the
   * current link of never resumes: the chain is a promise sequence. That deadlock
   * looked like a slow server, because every later request to the table - commands
   * included - queues behind the link that is waiting for itself, and only a later
   * `enter` (a different job, admitted by the door before the chain clogs) releases
   * it. Presence still serializes with the table's other writes, because the write
   * IS queued; it is simply not something the arriving client has to wait for, and
   * its own session tails already carry the events up to the head.
   */
  attach(sub: Subscriber): void {
    if (sub.transient) {
      return;
    }
    const seat = asSeat(sub.seat);
    // Count the seat WITHOUT this socket, then register it. Registering first
    // (which the comment above this function explains: a client must not miss a
    // write that lands while its session is still being assembled) also means
    // the socket that answers "was this seat already represented?" is itself
    // the representation it is being asked about, and `presence.joined` never
    // reached the log for a player arriving over `enter` or `hello`.
    const wasHere = this.presentExcept(sub)[seat === null ? 0 : seat];
    this.subs.set(sub.id, sub);
    this.touch();
    if (sub.role !== "player" || seat === null || wasHere) {
      return;
    }
    void this.enqueue("presence", async () => {
      const st = await this.load();
      // Re-ask inside the queue: another socket on the same seat may have
      // arrived, and written the joined row, while this job waited its turn.
      if (!this.subs.has(sub.id) || this.presentExcept(sub)[seat]) {
        return;
      }
      st.env.absentSince[seat] = null;
      await this.commitTable([{ actor: `seat${seat}`, type: "presence.joined", payload: { seat } }]);
    });
  }

  /** Drop a subscriber, announcing the seat if it is now unrepresented. */
  detach(id: string): void {
    const sub = this.subs.get(id);
    this.subs.delete(id);
    this.touch();
    if (!sub) {
      return;
    }
    const seat = asSeat(sub.seat);
    if (sub.role !== "player" || seat === null) {
      return;
    }
    void this.enqueue("detach", async () => {
      const st = await this.load();
      if (this.present()[seat]) {
        return;
      }
      st.env.absentSince[seat] = nowMs();
      await this.commitTable([
        { actor: `seat${seat}`, type: "presence.left", payload: { seat, absentSince: st.env.absentSince[seat] } },
      ]);
    });
  }

  /**
   * Rewrite the committed command's idempotency record with the ack this
   * handler actually delivered. `store.settleAck` explains why what was written
   * inside the first commit is not the answer for a command that committed
   * twice. What is written here is the log's WHOLE rows plus the number of the game
   * they were answered against - never a rendering of them - because the record
   * outlives the window in which those rows were hidden, and a retry must be free to
   * answer them the way a read of the same seqs does today. A settle that fails on a
   * table the sweep has just taken away must not turn a landed command into a 500: the
   * events are already in the log, and a retry re-renders from `projection`, which is
   * the complete word.
   */
  private async settle(cmdId: string, ack: Ack, gameNo: number): Promise<void> {
    try {
      await store.settleAck(this.tableId, cmdId, ack.seq, {
        ok: true,
        seq: ack.seq,
        gameNo,
        events: ack.events,
        ...(ack.projection && typeof ack.projection === "object" && "rotated" in ack.projection
          ? { rotated: ack.projection.rotated }
          : {}),
      });
    } catch (e) {
      console.error(`settle ${this.tableId}/${cmdId}: ${(e as Error).message}`);
    }
  }

  private present(): boolean[] {
    const present = [false, false];
    for (const s of this.subs.values()) {
      const seat = asSeat(s.seat);
      if (s.role === "player" && seat !== null) {
        present[seat] = true;
      }
    }
    return present;
  }

  /** Presence counted as though `sub` had not arrived (or had already left). */
  private presentExcept(sub: Subscriber): boolean[] {
    const present = [false, false];
    for (const [id, s] of this.subs) {
      if (id === sub.id) {
        continue;
      }
      const at = asSeat(s.seat);
      if (s.role === "player" && at !== null) {
        present[at] = true;
      }
    }
    return present;
  }

  /**
   * When this seat went away, or null while it is here.
   *
   * Two sources and both are load-bearing. `env.absentSince` is written when a
   * socket drops - but the documented "client with no socket" path (`POST
   * /api/cmd` + `POST /api/hello`) never attaches a subscriber at all, so the
   * socket story alone reads an HTTP-only player as absent since the table was
   * made, and their opponent could claim a win against somebody who pressed a
   * move a minute ago. The session rows carry the other half: `sessionFor`
   * stamps `lastSeenAt` on every authenticated call, which is exactly "this
   * credential was used just now". The later of the two is the truth; a seat
   * with neither has no recorded presence, and `claimedAt` is the only floor.
   */
  private async absentSinceFor(st: ActorState, seat: Seat): Promise<number | null> {
    if (this.present()[seat]) {
      return null;
    }
    const goneAt = st.env.absentSince[seat];
    const seenAt = await store.lastSessionSeenAt(this.tableId, seat);
    if (goneAt === null && seenAt === null) {
      return st.seats[seat].claimedAt ?? nowMs();
    }
    return Math.max(goneAt ?? 0, seenAt ?? 0);
  }

  // ------------------------------------------------------------ projections

  /** The only read: a role-scoped projection assembled from the rows. An
   *  explicitly named game is loaded from its series row; an omitted one keeps
   *  the table's current-game projection. */
  async projectionFor(
    role: "player" | "watcher",
    seat: SeatOrNone,
    requestedGameNo?: number,
  ): Promise<Record<string, unknown>> {
    const st = await this.enqueue("projection", async () => {
      const s = await this.load();
      await this.maybeStartGame(s);
      return s;
    });
    return await this.projection(st, role, seat, requestedGameNo);
  }

  /**
   * The projection the client renders. The module's view sits at the top level
   * (`board`, `legalTargets`, `status`, `clocks`, `turn`), because that is the
   * shape the client contract names; everything the *platform* knows goes under
   * `table`, so the two never collide on a key and the module stays the only
   * source of game truth. Credentials appear only for the principal that holds
   * them, which is what makes "a watcher sees no code" a property of this
   * function rather than of the UI.
   */
  private async projection(
    st: ActorState,
    role: "player" | "watcher",
    seat: SeatOrNone,
    requestedGameNo?: number,
  ): Promise<Record<string, unknown>> {
    const selected = requestedGameNo !== undefined;
    const gameNo = selected ? requestedGameNo : st.env.gameNo;
    let slot = gameNo > 0 ? st.games.get(gameNo) : undefined;
    if (selected && gameNo > 0 && !slot) {
      // A replay link can name a finished game while the table is playing its
      // next one. Load that game's own series row instead of rendering the
      // current game under the requested game number.
      slot = (await this.loadGame(st, gameNo)) ?? undefined;
      if (slot) {
        st.games.set(gameNo, slot);
      }
    }
    const currentGame = !selected || gameNo === st.env.gameNo;
    const gameView = slot
      ? st.module.view(slot.state, role, !currentGame || st.env.intermission ? null : seat)
      : null;
    const present = this.present();
    // The same clock the *Claim the win* button is judged by, so a seat shown as
    // "away 3 hours" can never be refused for "away 0 hours".
    const away: (number | null)[] = [await this.absentSinceFor(st, 0), await this.absentSinceFor(st, 1)];
    const w = winsOf(st.env);
    return {
      ...(gameView ?? {}),
      // The envelope belongs to the table stream; `viewAt` replaces this with
      // the selected game's head when it answers a game replay.
      seq: st.seq,
      mySeat: seat,
      myRole: role,
      table: {
        tableId: this.tableId,
        name: st.table.name,
        game: st.table.gameId,
        variant: st.table.variant,
        status: st.table.status,
        format: st.cfg.format,
        seriesLen: st.cfg.seriesLen,
        sides: st.cfg.sides,
        clocks: st.cfg.clock,
        hints: st.cfg.hints,
        gameNo,
        games: st.env.games,
        wins: w,
        seriesResult: st.env.seriesResult,
        intermission: currentGame && st.env.intermission,
        offer: st.env.offer ? { ...st.env.offer, mine: seat !== null && st.env.offer.bySeat === seat } : null,
        seatNames: st.seats.map((s) => s.displayName),
        seatReady: st.seats.map((s) => s.readyAt !== null),
        seatPresent: present,
        steppedAway: st.seats.map((s, i) => s.displayName !== null && !present[i]),
        absentSince: away,
        abandonAfterMs: ABANDON_MS,
        expiresAt: st.table.expiresAt,
        expiresInDays: Math.max(0, Math.ceil((st.table.expiresAt - nowMs()) / 86_400_000)),
        serverTime: nowMs(),
        headline: currentGame
          ? headlineFor(st)
          : `${st.seats[0].displayName ?? "(waiting)"} vs ${st.seats[1].displayName ?? "(waiting)"} - game ${gameNo}`,
        // The nudge and the list flag, both read straight off the actor. The cooldown
        // sentence a refusal quotes and this pair must be the same fact, and a door or
        // a share panel that guessed from the rows instead would be a second answer to
        // the same question - and the one a tab would get wrong after a rotation.
        lastNudge: st.env.lastNudge,
        // The opening position, answered by the hiding rule rather than read off the
        // config: on a table that hides information it is null until one of its games has
        // had its last word, which is the same moment its log rows go whole. The client's
        // "from a position you pasted" line and the door's preview therefore flip together
        // instead of one of them getting the FEN early.
        start: (await st.hiding.startIsSecret(st.table.status)) ? null : st.cfg.start,
        listed: st.table.listed === true,
      },
      codes: await this.codesFor(role, seat),
    };
  }

  /**
   * A projection at a past seq: fold that far, then read it. Rewind and replay
   * are this, not a client-side undo stack, so what a scrub shows is what the
   * server believed at that point in the log.
   */
  async viewAt(
    seq: number,
    gameNo: number,
    role: "player" | "watcher",
    seat: SeatOrNone,
    selectedGame = true,
  ): Promise<{ seq: number; projection: Record<string, unknown> }> {
    return this.enqueue("viewAt", async () => {
      const st = await this.load();
      const head = await this.gameHead(st, gameNo);
      // `seq` is optional on this read exactly as `g` is, and an absent one means
      // NOW. The route hands 0 up as its sentinel for "the query said nothing", so
      // 0 (or anything not a positive number) is the head, not "the board before
      // white's first move": a reader who types `/w/<watch>/view?g=1` means the
      // position, and pinning ply 0 read as a game that had not started. A real
      // seq (>= 1) still clamps to the head and folds to it, which is the scrub.
      const asked = Math.trunc(Number(seq));
      const at = Number.isFinite(asked) && asked > 0 ? Math.max(1, Math.min(asked, head)) : head;
      // The stream's tail was folded to `gameNo`, so its head projection must
      // name that game too. An unqualified watch read keeps the table's current
      // game; an explicit `g` keeps the requested one even when it is finished.
      const full = await this.projection(st, role, seat, selectedGame ? gameNo : undefined);
      if (at === head) {
        return { seq: at, projection: { ...full, seq: at } };
      }
      const streamId = store.gameStream(this.tableId, gameNo);
      const snap = await store.loadSnapshot(streamId, at);
      if (!snap) {
        throw new CommandError("bad_command", "there is no checkpoint at or below that point");
      }
      let state: unknown;
      try {
        state = JSON.parse(snap.state);
      } catch {
        throw new CommandError("bad_state", "that game's stored state is unreadable");
      }
      for (const e of await store.readEvents(streamId, snap.seq + 1, at)) {
        state = foldOne(st.module, state, e);
      }
      const view = st.module.view(state, role, seat);
      // `myRole` is an actor-level fact, not a game fact, so the module's `view`
      // does not carry it - which used to make a folded point a DIFFERENT SHAPE
      // from the head it was scrubbed away from (`myRole: undefined`). The client
      // reads `myRole` to decide whether it is sitting in a chair at all
      // (`board.ts` gates clicks on it, `view.ts` paints the seat panel from it),
      // so a player's scrub lost the very identity the bearer was sent to
      // establish. A scrubbed projection and a live one must differ only in the
      // point in the log they describe.
      return { seq: at, projection: { ...view, myRole: role, table: (full.table as Record<string, unknown> | undefined) ?? null, seq: at } };
    });
  }

  /** The head seq of one of this table's streams. "Is this range below the
   *  head?" is the difference between an immutable cached response and one that
   *  must be revalidated, so the transports need this on its own. */
  async streamHeadOf(streamId: string): Promise<number> {
    return this.enqueue("streamHead", async () => {
      const st = await this.load();
      return await this.streamHead(st, streamId);
    });
  }

  /**
   * The whole-truth range read: every payload as it was committed. `?format=pgn`
   * renders through this and nothing else, because a file the server is willing to hand
   * over at all is a file it has already refused to fog (a hidden-information game's
   * export is refused until its game ends), and the renderer must never be shown a null
   * it would then write out as a move nobody can read.
   *
   * `readRows` is the reader's read; this is the truth behind it. Nothing that goes OUT
   * to a reader uses this method.
   */
  async eventsFrom(streamId: string, from: number, to: number | null): Promise<EventRow[]> {
    const read = await this.readRows(streamId, from, to);
    return read.rows;
  }

  /**
   * One stream's rows as a reader is entitled to see them, plus the two facts the route
   * needs in order to describe that answer honestly: the stream's head (which decides
   * whether the range it asked for is immutable) and whether anything was withheld (which
   * decides both the body's `redacted`/`note` and whether the response may be cached at
   * all). Answering them here rather than re-deriving them in the route is what keeps the
   * flag, the sentence and the bytes a product of ONE rule; a route that computes them
   * separately can say `redacted` about rows it withheld nothing from, and can pin a
   * range whose rendering is about to flip.
   *
   * `to` clamps to the head exactly as `eventsFrom` did; a range above the head is empty.
   */
  async readRows(
    streamId: string,
    from: number,
    to: number | null,
  ): Promise<{ rows: EventRow[]; head: number; withheld: boolean }> {
    return this.enqueue("events", async () => {
      const st = await this.load();
      const head = await this.streamHead(st, streamId);
      const end = to === null ? head : Math.min(to, head);
      const keys = await this.keysForStream(st, streamId);
      const raw = from > end ? [] : await store.readEvents(streamId, Math.max(1, from), end);
      return { rows: redactRows(raw, keys), head, withheld: keys !== null };
    });
  }

  /**
   * The perspective a `/w/<watch>/view` read is answered with.
   *
   * A scrub has always been folded as a watcher, because the link it travels on
   * is public. That is right for a spectator and wrong for the player doing the
   * scrubbing: the board's flip, the status sentence, whose legal-target dots
   * appear and which seat is "you" are all seat facts, so a player replaying
   * their own game watched it from the other side, read "spectator" while sitting
   * in the chair, and kept that borrowed orientation after the replay ended - the
   * projection they landed on was the watcher's, and the flip follows `myColor`.
   *
   * So the bearer on this route chooses the *perspective*, and nothing else. The
   * watch code is still the only door: nothing here requires a credential, the
   * response stays `no-cache`, and a session that does not resolve at this table
   * (`unknown_token`, `expired_token`) is answered as the watcher rather than as
   * a refusal - a take-over or a run-out idle window must not break the replay,
   * when the identical read already works for anybody holding the link. A token
   * from another table cannot borrow a seat here either: `sessionFor` is the
   * table's own, so the wrong table's credential buys the watcher's view.
   *
   * A live session IS refreshed by this read, the way every authenticated read
   * refreshes it (`sessionFor` stamps `lastSeenAt`, which is also the presence
   * evidence `absentSinceFor` reads). The table's sliding TTL is not touched:
   * only a command extends it, so a spectator cannot keep a table alive and a
   * player scrubbing their own log is present by definition.
   */
  async viewerFor(token: string): Promise<{ role: "player" | "watcher"; seat: SeatOrNone }> {
    if (!token) {
      return { role: "watcher", seat: null };
    }
    let session: store.SessionRow | null = null;
    try {
      session = await this.enqueue("viewer", () => this.sessionFor(token));
    } catch (e) {
      if (e instanceof CommandError && (e.code === "unknown_token" || e.code === "expired_token")) {
        return { role: "watcher", seat: null };
      }
      throw e;
    }
    return { role: asRole(session.role), seat: asSeat(session.seat) };
  }

  /**
   * `viewAt` with the game resolved: `g` is absent on a watch link, and the
   *  game a viewer means is the one being played now.
   */
  async viewAtRequested(
    seq: number,
    gameNo: number | null,
    who: { role: "player" | "watcher"; seat: SeatOrNone },
  ): Promise<{ seq: number; projection: Record<string, unknown> }> {
    const game =
      gameNo ?? (await this.enqueue("currentGame", async () => (await this.load()).env.gameNo));
    if (game === 0) {
      throw new CommandError("bad_command", "nothing has been played on this table yet");
    }
    return await this.viewAt(seq, game, who.role, who.seat, gameNo !== null);
  }

  /** Which codes this principal may see: never one they do not already hold. */
  private async codesFor(role: "player" | "watcher", seat: SeatOrNone) {
    const out: { kind: string; code: string; grouped: string; seat: number | null }[] = [];
    for (const r of await store.listCodes(this.tableId)) {
      if (r.revokedAt !== null) {
        continue;
      }
      if (r.maxUses > 0 && Number(r.uses) >= Number(r.maxUses)) {
        continue;
      }
      // The credential rule, in one place: `view` may only show a code the
      // principal already holds, which is what makes "a watcher sees no code" a
      // property of this function and not of the UI (§3 invariant 3). A `watch`
      // code is public by definition; `resume` and `organizer` belong to the
      // seat named on the row. An `invite` is the door to the *other* seat and
      // is carried by whoever shares it: the row's `seat` is the seat up for
      // claim, so it is visible to every seated player except that one - the
      // creator must be able to read the invite they are pasting into a group
      // chat, and the claimer never needs it again once it has spent itself.
      const mine =
        r.kind === "watch"
          ? true
          : role === "player" && seat !== null
            ? r.kind === "invite" || r.kind === "join"
              ? r.seat !== null && r.seat !== seat
              : r.seat === seat
            : false;
      if (!mine) {
        continue;
      }
      const canon = store.revealCode(r.sealedCode);
      if (!canon) {
        continue;
      }
      out.push({ kind: r.kind, code: canon, grouped: groupCode(canon), seat: r.seat });
    }
    return out;
  }

  // -------------------------------------------------------------- proposals

  /** Table-level offers that have run out (the module lapses its own in `tick`). */
  private async lapseOffers(st: ActorState): Promise<void> {
    const o = st.env.offer;
    if (!o || nowMs() - o.openedAt < PROPOSAL_TTL_MS) {
      return;
    }
    st.env.offer = null;
    await this.commitTable([
      {
        actor: "server",
        type: "proposal.resolved",
        payload: { proposalId: o.id, accept: false, reason: "expired", scope: "series", kind: o.kind },
      },
    ]);
  }

  /**
   * The table-stream row that withdraws an open series offer, or null when none is
   * open. A move, a game end and a series end all supersede an unanswered offer, and
   * the withdrawal has to be a LOG ROW rather than a field set to null: whether an
   * offer existed is a fact a client learns from the log, so clearing the field in
   * silence left a `proposal.opened` that nothing after it ever answered.
   *
   * Nulling on read is what makes the three call sites safe to chain - the first one
   * to take the offer owns the row, and the rest find nothing.
   */
  private takeOfferEvent(
    st: ActorState,
    reason: string,
  ): { actor: string; type: string; payload: unknown } | null {
    const offer = st.env.offer;
    if (!offer) {
      return null;
    }
    st.env.offer = null;
    return {
      actor: "server",
      type: "proposal.resolved",
      payload: { proposalId: offer.id, accept: false, reason, scope: "series", kind: offer.kind },
    };
  }

  // ---------------------------------------------------------------- commits

  /**
   * Append to the table stream, stamp the envelope, fan out.
   *
   * The fourth argument is the table's STATUS, written in the same guarded UPDATE
   * as the rows when a caller knows the commit changes it. `status` is a column a
   * directory reads (`listListed` filters on it) and a log row cannot answer for
   * itself without a per-row read of the stream's tail, so the write that KNOWS
   * (`afterGameEnd` writing `intermission`, `maybeStartGame` writing `live`) says
   * so here rather than through a separate status update - the same
   * reasoning `pending` and `listed` already ride on for. Null leaves the column
   * alone, which is every commit that decides nothing about it.
   */
  private async commitTable(
    events: { actor: string; type: string; payload: unknown }[],
    cmdId: string | null = null,
    listed: { on: boolean; at: number; include?: boolean | null } | null = null,
    status: string | null = null,
  ): Promise<{ seq: number; events: EventRow[] }> {
    const st = this.state;
    if (!st) {
      throw new CommandError("bad_state", "this table is not loaded");
    }
    let res: store.CommitResult;
    try {
      res = await store.commitCommand({
        tableId: this.tableId,
        streamId: store.tableStream(this.tableId),
        cmdId,
        expectedSeq: st.seq,
        events,
        ack: { ok: true, gameNo: st.env.gameNo, events },
        // The envelope rides in the same transaction as the rows it describes: every
        // caller mutates `st.env` before it gets here, so this is the same object the
        // separate write used to stamp, only written where a crash cannot leave the log
        // ahead of the row. A refused commit (SeqConflict) writes neither.
        pending: st.env,
        ...(listed ? { listed } : {}),
        ...(status === null ? {} : { status }),
      });
    } catch (e) {
      if (e instanceof SeqConflict) {
        // Another process (or a stale belief after a restart) wrote first: throw
        // away our copy so the next request rebuilds from the rows rather than
        // guessing a seq that would land on top of their event.
        this.invalidate();
      }
      throw e;
    }
    st.seq = res.seq + 1;
    await this.fanout(store.tableStream(this.tableId), res.events);
    // Whole rows, for the same reason `commitGame` returns them: this caller's ack is
    // also what a retry is answered from. The table stream is where a hiding variant's
    // one platform key lives (`start`, on `table.created`), and no ack carries that row
    // - the create response does - so nothing here changes shape; the render at the
    // boundary still asks `keysForGame`, and a table row carries no key either list names.
    return { seq: res.seq, events: res.events };
  }

  /**
   * Snapshots are a fold shortcut, never the truth: the series row's state is
   * always the head, so a snapshot only exists to make a rewind to a *past* seq
   * cheap. Written on the module's own cadence, plus seq 1 so even a two-move
   * game has a checkpoint to fold forward from.
   */
  private async maybeSnapshot(st: ActorState, gameNo: number, seq: number, state: unknown): Promise<void> {
    const every = st.module.snapshotEvery ?? 50;
    if (seq === 1 || seq % every === 0) {
      await store.saveSnapshot(store.gameStream(this.tableId, gameNo), seq, JSON.stringify(state));
    }
  }

  /**
   * The rows one stream should show, as a key set or null for "show them whole". Both the
   * fan-out and a catch-up tail ask here, so a stream's rendering has one answer; the
   * status is read from `st.table.status`, which every path that changes it updates in the
   * same turn it wrote the row.
   */
  private async keysForStream(st: ActorState, streamId: string): Promise<Set<string> | null> {
    if (!st.hiding.fields) {
      return null;
    }
    const gameNo = store.parseStream(streamId).gameNo;
    return gameNo === null
      ? await st.hiding.keysForTable(st.table.status)
      : await st.hiding.keysForGame(st.table.status, gameNo);
  }

  /**
   * The keys to render an ACK's rows with - the same question `keysForStream` answers for a
   * live push or a tail, asked of rows that no longer name the stream they came from.
   *
   * One answer for a whole ack rather than one per row, because an ack's rows cannot tell
   * two renderings apart: a game-stream row is the only kind carrying a key the module
   * names, and the table-stream rows that ride along with one (a superseded offer, an
   * `intermission.started`, a `table.finished`) carry none of those keys - so asking about
   * the game the command was answered against decides nothing about them. `start`, the one
   * key the TABLE stream hides, lives on `table.created`, which no ack carries.
   *
   * `gameNo` is the number stored in the ack record. Null means the record predates acks
   * naming a game, and this table's current game is the strictest answer it has: on a rule
   * about withholding, the safe reading of "I cannot tell which game" is the one that hides.
   */
  private async ackKeys(st: ActorState, gameNo: number | null): Promise<Set<string> | null> {
    if (!st.hiding.fields) {
      return null;
    }
    const target = gameNo === null ? st.env.gameNo : gameNo;
    return target > 0 ? await st.hiding.keysForGame(st.table.status, target) : null;
  }

  /**
   * One serialized payload per event to every subscriber of that stream: the
   * bytes are built once per event, not once per socket. A socket that cannot
   * keep up is dropped and resumes by seq, rather than costing memory (or the
   * actor's queue) for the rest of the game.
   *
   * The payload written is the RENDERED one, so a dark game's live frames carry the same
   * rows its log read does. The copy in the `event` table and in a stored ack is the whole
   * one - this nulls a copy of the payload, never the row it came from - which is what lets
   * the same rows answer whole the moment the game ends.
   */
  private async fanout(streamId: string, events: EventRow[]): Promise<void> {
    if (events.length === 0 || this.subs.size === 0) {
      return;
    }
    const st = this.state;
    if (!st) {
      return;
    }
    const gameNo = store.parseStream(streamId).gameNo;
    const label = gameNo === null ? "table" : `game:${gameNo}`;
    const shown = redactRows(events, await this.keysForStream(st, streamId));
    // Serialized once per event, not once per socket: eight watchers of one
    // board pay for one stringify per ply.
    const frames = shown.map((e) => ({
      seq: e.seq,
      json: JSON.stringify({
        seq: e.seq,
        ts: e.ts,
        actor: e.actor,
        type: e.type,
        payload: e.payload,
        stream: label,
      }),
    }));
    const tailSeq = events[events.length - 1].seq;
    for (const s of [...this.subs.values()]) {
      if (!s.streams.has(streamId)) {
        continue;
      }
      let alive = true;
      for (const f of frames) {
        alive = s.send(f.json, f.seq);
        if (!alive) {
          break;
        }
      }
      if (!alive) {
        this.subs.delete(s.id);
        continue;
      }
      // A subscriber that cannot drain is dropped with the seq it stopped at,
      // so its client resumes by seq (`Last-Event-ID` / `hello {lastSeq}`)
      // instead of costing memory and the actor's queue for the rest of the
      // game.
      if (s.queued() > WATCH_BUFFER_BYTES) {
        s.send(JSON.stringify({ type: "stream.dropped", payload: { seq: tailSeq } }), tailSeq);
        this.subs.delete(s.id);
      }
    }
  }

  // ------------------------------------------------------------------- tick

  /**
   * One clock and proposal pass. Returns nothing: the effect is the events it
   * commits. The actor is the only writer, so accruing a clock cannot race with
   * a move, and the module's `tick` derives accrual from `clockAtMs`, so a
   * throttled stream cannot lose time.
   */
  async tickOnce(): Promise<void> {
    try {
      const st = await this.load();
      const gameNo = st.env.gameNo;
      if (gameNo === 0 || st.env.seriesResult || st.table.status === "finished") {
        // A finished table has no clock to run: accruing one would append
        // `clock.tick` events after the `table.finished` that ended the series,
        // so the log's tail would contradict its own last word. The series offer
        // is still swept, or an unanswered offer stays answerable until the table
        // itself is.
        await this.lapseOffers(st);
        return;
      }
      const g = await this.slotFor(st, gameNo);
      const seatToMove = seatToMoveFrom(st.module, g.state);
      const events = st.module.tick ? st.module.tick(structuredClone(g.state), nowMs(), seatToMove) : [];
      if (events.length > 0) {
        const next = events.reduce<unknown>((acc, e) => foldOne(st.module, acc, e), g.state);
        const ended = events.find((e) => e.type === "game.ended");
        const streamId = store.gameStream(this.tableId, gameNo);
        const committed = await store.appendEvents(
          this.tableId,
          streamId,
          g.seq,
          events.map((e) => ({ actor: "server", type: e.type, payload: e.payload })),
          {
            gameNo,
            state: JSON.stringify(next),
            endedAt: ended ? nowMs() : null,
            result: ended ? JSON.stringify(st.module.result(next)) : null,
          },
        );
        g.state = next;
        g.seq = committed.seq + 1;
        // A clock that ran out IS the game's last word, and a server-awarded flag is not
        // something a seat can argue with by saying it could not see the board: the end
        // goes public on the game's own stream, in the row that names the flag. Record the
        // fact before the fan-out so the flagging ply's own row is not fogged by this
        // actor's own memo.
        if (ended) {
          st.hiding.recordGameEnd(gameNo);
        }
        await this.maybeSnapshot(st, gameNo, committed.seq, next);
        await this.fanout(streamId, committed.events);
        if (ended) {
          await this.afterGameEnd(st, seatToMove ?? 0, committed, ended);
        }
      }
      // The table-scope offer is swept on every tick, not only when the tick had
      // nothing else to say. It used to be reachable only on the quiet path, so a
      // table WITH clocks - the kind that has an offer worth lapsing - never ran
      // the sweep while its clocks ran, and an unanswered `endSeries` offer sat
      // open past its own `lapsesAt` until some other command showed up.
      await this.lapseOffers(st);
    } catch (e) {
      if (e instanceof SeqConflict) {
        this.invalidate();
      } else if (!(e instanceof NotFound) && !(e instanceof CommandError)) {
        console.error(`tick ${this.tableId}: ${(e as Error).message}`);
      }
    }
  }

  /** Tell every socket this table is gone, and stop being resident. */
  notifyExpired(): void {
    for (const s of [...this.subs.values()]) {
      this.subs.delete(s.id);
      s.send(JSON.stringify({ type: "table.expired", payload: { tableId: this.tableId } }), 0);
    }
    this.invalidate();
    ACTORS.delete(this.tableId);
  }
}

// ------------------------------------------------------------- module glue

/** Fold one logged event, with the module's fold if it has one. */
function foldOne(module: GameModule, state: unknown, e: { type: string; payload: unknown }): unknown {
  return module.fold ? module.fold(state, { type: e.type, payload: e.payload as Record<string, unknown> }) : state;
}

/**
 * Which seat is to move, read out of the module's own projection.
 *
 * The platform does not know colours, so it asks the module for the colour to
 * move and the seat-to-colour map it already publishes, and matches them.
 * Narrowed rather than cast: a module that omits either field yields `null`
 * (no clock accrual) instead of a wrong seat.
 */
function seatToMoveFrom(module: GameModule, state: unknown): SeatOrNone {
  const view = module.view(state, "watcher", null);
  const color = view.turn === "white" || view.turn === "black" ? view.turn : null;
  const map = view.seatColor;
  if (color === null || typeof map !== "object" || map === null || !("0" in map)) {
    return null;
  }
  const seatZero = map["0"];
  if (seatZero === color) {
    return 0;
  }
  return seatZero === (color === "white" ? "black" : "white") ? 1 : null;
}

/**
 * The ack body a committed command stored, read back for a retry: its rows, and the game
 * number they were answered against (`null` for a record written before an ack named one,
 * which `ackKeys` reads as "hide as much as this table currently hides").
 */
function eventsFromAck(
  ack: string,
): {
  events: unknown[];
  gameNo: number | null;
  rotated?: { kind: string; code: string; grouped: string };
  rotatedBy?: Seat;
} {
  const none: { events: unknown[]; gameNo: number | null; rotatedBy?: Seat } = { events: [], gameNo: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(ack);
  } catch {
    return none;
  }
  if (!parsed || typeof parsed !== "object") {
    return none;
  }
  const rec = parsed as Record<string, unknown>;
  const at = typeof rec.gameNo === "number" && Number.isFinite(rec.gameNo) ? Math.trunc(rec.gameNo) : null;
  const events = rec.events;
  const rotated = rec.rotated;
  const validRotated = rotated && typeof rotated === "object" &&
    typeof (rotated as Record<string, unknown>).kind === "string" &&
    typeof (rotated as Record<string, unknown>).code === "string" &&
    typeof (rotated as Record<string, unknown>).grouped === "string"
    ? rotated as { kind: string; code: string; grouped: string }
    : undefined;
  const rows = Array.isArray(events) ? events : [];
  let rotatedBy: Seat | undefined;
  if (validRotated) {
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const event = row as { type?: unknown; payload?: unknown };
      if (event.type !== "code.rotated" || !event.payload || typeof event.payload !== "object") continue;
      const payload = event.payload as Record<string, unknown>;
      if (payload.kind === validRotated.kind && (payload.bySeat === 0 || payload.bySeat === 1)) {
        rotatedBy = payload.bySeat;
        break;
      }
    }
  }
  return { events: rows, gameNo: at === null || at < 1 ? null : at, rotated: validRotated, rotatedBy };
 }

/**
 * `revokedAt` is one write with two meanings, and a holder needs the right one:
 * a spend-once row that has used its single claim was CLAIMED (somebody is
 * sitting in that chair), while any other retired row was ROTATED (the link its
 * holder printed, leaked, and reprinted). Collapsing them makes a reuse of a
 * spent invite read as somebody else's rotation, which is advice for a problem
 * the reader does not have.
 */
function revokedOutcome(row: store.CodeRow): { code: string; message: string } {
  // "It used up its one claim" is the whole test, and it is kind-independent:
  // `store.claimCode` closes any bounded row on its last use, so a reissued
  // (rotated) Invite and a spent one are told apart by `uses`, not by `kind`.
  if (Number(row.maxUses) > 0 && Number(row.uses) >= Number(row.maxUses)) {
    return { code: "claimed", message: "already claimed by somebody else" };
  }
  return row.kind === "join" || row.kind === "invite"
    ? { code: "revoked", message: "that join code has been rotated" }
    : { code: "rotated", message: "that code has been rotated - a new link was issued for it" };
}

/** The unfurl line: who is playing, and what stage the match is at. */
function headlineFor(st: ActorState): string {
  const names = st.seats.map((s) => s.displayName);
  const w = winsOf(st.env);
  const score = w[0] || w[1] ? ` (${w[0]}-${w[1]})` : "";
  if (st.env.seriesResult) {
    const won = st.env.seriesResult.winnerSeat;
    const tail = won === null ? "series drawn" : `${names[won] ?? "?"} wins`;
    return `${names[0] ?? "?"} vs ${names[1] ?? "(waiting)"} - ${tail}${score}`;
  }
  if (names.some((n) => n === null)) {
    const format = st.cfg.format === "single" ? "one game" : `${st.cfg.format} ${st.cfg.seriesLen}`;
    return `${names[0] ?? "?"} vs (waiting) - ${format}`;
  }
  return `${names[0]} vs ${names[1]} - game ${Math.max(1, st.env.gameNo)}${score}`;
}

// ------------------------------------------------------------------ shapes

export interface StreamTail {
  /** The stream's head seq at the moment its tail was read. */
  seq: number;
  events: EventRow[];
}

export interface Session {
  token: string;
  role: "player" | "watcher";
  seat: SeatOrNone;
  tableId: string;
  generation: number;
  /** The table stream's head + 1: where this principal's next event lands. */
  seq: number;
  projection: Record<string, unknown>;
  /** Catch-up per stream followed (`t:<id>`, `g:<id>-<n>`). */
  tails: Record<string, StreamTail>;
  /** The table stream's tail - the events a socket follower is handed. */
  replay: EventRow[];
  /** The code this principal may now bookmark (null when they hold none). */
  code: string | null;
  groupedCode: string | null;
}

export interface Ack {
  ok?: true;
  seq: number;
  events: unknown[];
  projection: Record<string, unknown>;
  /** True when this ack was read back out of `commands` and nothing was written. */
  replayed?: boolean;
}

export interface Preview {
  /** The `codes.kind` column: what the front door names the box after. */
  kind: string;
  tableId: string;
  name: string;
  status: string;
  game: string;
  variant: string;
  format: string;
  seriesLen: number;
  sides: string;
  clocks: { wMs: number | null; bMs: number | null; perMoveMs: number | null } | null;
  /** Per-seat target-dot display, so the door can say what a table plays like. */
  hints: [boolean, boolean];
  /**
   * The normalized FEN this table's games open from, or null for the standard start.
   * Null rather than the standard FEN spelled out, so "somebody pasted a position" is
   * one null test for the door instead of a string comparison the door could get wrong
   * about whose normalization decides what counts as the standard start.
   */
  start: string | null;
  /** Whether this table's VARIANT hides information. The module declares it and the
   *  preview reports it, so the door never keeps its own list of which variant names
   *  mean fog and never shows a dark table as though a player saw the whole board. */
  hides: boolean;
  /** Whether this table is on the live list anybody can browse: the door says so,
   *  because a preview should admit that the table it is previewing can already be
   *  found without this code. */
  listed: boolean;
  seat: SeatOrNone;
  seatNames: (string | null)[];
  myRole: "player" | "watcher";
  expiresInDays: number;
  headline: string;
}

export interface CreateInput {
  game: string;
  variant: string;
  format?: string;
  seriesLen?: number;
  sides?: string;
  clock?: { wMs?: number; bMs?: number; perMoveMs?: number } | null;
  /** A FEN string the organizer pasted, already read as a string or absent; the game
   *  module validates it, this file only stores what the module approved. */
  start?: string;
  name?: string;
  tableName?: string;
  /** Per-seat display handicap, `[this seat, the other seat]`; anything but `false` leaves the dots on. */
  hints?: unknown;
}

// ---------------------------------------------------------------- registry

/** A request that names a tableId: the row decides whether it exists. */
export async function actorForTable(tableId: string): Promise<TableActor> {
  if (typeof tableId !== "string" || !/^[0-9A-Z]{8}$/.test(tableId)) {
    throw new CommandError("unknown_table", "no such table");
  }
  const existing = ACTORS.get(tableId);
  if (existing) {
    existing.touch();
    return existing;
  }
  try {
    await store.loadTable(tableId);
  } catch (e) {
    if (e instanceof NotFound) {
      throw new CommandError("unknown_table", "no such table");
    }
    throw e;
  }
  const actor = new TableActor(tableId);
  ACTORS.set(tableId, actor);
  actor.touch();
  return actor;
}

/** A typed code is the only routing information `enter` and `resolve` have. */
export async function actorForCode(canon: string): Promise<TableActor> {
  const row = await store.findCodeByHmac(hmacLookup(canon));
  if (!row) {
    throw new CommandError("unknown", "no table has ever issued that code");
  }
  const existing = ACTORS.get(row.tableId);
  if (existing) {
    existing.touch();
    return existing;
  }
  try {
    await store.loadTable(row.tableId);
  } catch (e) {
    if (e instanceof NotFound) {
      throw new CommandError("expired", "that table is gone");
    }
    throw e;
  }
  const actor = new TableActor(row.tableId);
  ACTORS.set(row.tableId, actor);
  actor.touch();
  return actor;
}

/** `create`: the caller does not know a tableId yet, so mint one. */
export async function createActor(input: CreateInput): Promise<{ actor: TableActor; session: Session }> {
  const actor = new TableActor(makeTableId());
  ACTORS.set(actor.tableId, actor);
  actor.touch();
  const session = await actor.create(input);
  return { actor, session };
}

// -------------------------------------------------------------- housekeeping

let tickTimer: ReturnType<typeof setInterval> | null = null;

/** The clock driver (1 s), on this process's clock. The expiry sweep belongs to createApp. */
export function startHeartbeat(periodMs = TICK_PERIOD_MS): void {
  if (tickTimer) {
    return;
  }
  tickTimer = setInterval(() => {
    for (const actor of [...ACTORS.values()]) {
      void actor.tickOnce();
    }
    // The quick-match pool's backstop pass: age out idle waiters and break
    // ready-check windows the pair timer somehow missed. Imported lazily so
    // this module keeps no import-time dependency on the pool (the pool
    // imports `createActor` from here; a top-level cycle would make one of
    // the two observe the other half-initialized).
    void import("./lobby.js").then((m) => m.tickLobby()).catch(() => undefined);
  }, periodMs);
  tickTimer.unref?.();
}

export function stopHeartbeat(): void {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/** Expire tables whose sliding TTL has run out; tombstones answer "expired". */
export async function sweep(): Promise<void> {
  try {
    // A token nobody refreshed inside its window is dead whether or not anyone
    // asks, so the rows go as well as the verdict; the sweep is what keeps
    // `sessionFor` honest about a tab that closed without saying goodbye.
    const idle = await store.sweepIdleSessions();
    const res = await store.sweepExpired(TOMBSTONE_DAYS);
    for (const id of res.expired) {
      ACTORS.get(id)?.notifyExpired();
    }
    // A dropped tombstone's rows are gone, so a resident actor for it would
    // serve a state that no longer exists in the database. Evict it too.
    for (const id of res.dropped) {
      ACTORS.get(id)?.notifyExpired();
    }
    if (idle || res.expired.length || res.dropped.length) {
      console.log(`sweep: ${idle} idle session(s), expired ${res.expired.length}, dropped ${res.dropped.length}`);
    }
  } catch (e) {
    console.error(`sweep: ${(e as Error).message}`);
  }
}

/** For the test suite: what is resident, and a way to start clean. */
export function actorCount(): number {
  return ACTORS.size;
}

/**
 * How many transports this table has in this process right now, which is what
 * `/api/live` reports as `watchers`. Ephemeral by nature: the answer changes the
 * moment a tab opens, and it is deliberately 0 (not null) for a listed table with no
 * actor resident - the process genuinely holds nobody, which is a fact about the
 * table and not a failed read. Transient subscribers (an HTTP `hello` borrowing the
 * catch-up computation, which no socket close ever detaches) are excluded: they are
 * not a viewer, and counting them would make the directory's number depend on how
 * many people happened to ask.
 */
export function residentSubCount(tableId: string): number {
  const actor = ACTORS.get(tableId);
  if (!actor) return 0;
  let n = 0;
  for (const s of actor.subs.values()) {
    if (!s.transient) n += 1;
  }
  return n;
}

export function resetActors(): void {
  stopHeartbeat();
  ACTORS.clear();
}
