import { randomBytes } from "node:crypto";

import * as store from "./store";
import { isModuleError, resolveModule, type GameModule, type ModuleEvent, type MoveCmd, type Seat, type SeatOrNone } from "./games";
import {
  decodeAnyCode,
  encodeCode,
  groupCode,
  hmacLookup,
  makeTableId,
  familyOfLength,
  type CodeKind,
} from "./codes";
import { NotFound, SeqConflict, type EventRow } from "./store";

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
/** A proposal lapses here, or on the next move - whichever comes first. */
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
 * It lives in `tables.pending` and is written in the same transaction as the
 * table-stream events it describes, so a committed event never disagrees with
 * the row that renders it. `v` is here so an old shape is a loud parse failure
 * rather than a field that silently reads `undefined`.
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
  clock: { wMs: number; bMs: number } | null;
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

function configOf(table: {
  config: string;
  format: string;
  seriesLen: number;
  sides: string;
  clockWMs: number | null;
  clockBMs: number | null;
}): TableConfig {
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(table.config);
  } catch {
    parsed = {};
  }
  const fromJson = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  return {
    format: String(fromJson.format ?? table.format),
    seriesLen: Number(fromJson.seriesLen ?? table.seriesLen) || 1,
    sides: String(fromJson.sides ?? table.sides),
    clock:
      table.clockWMs !== null && table.clockBMs !== null
        ? { wMs: table.clockWMs, bMs: table.clockBMs }
        : null,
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
  return s.slice(0, NAME_MAX);
}

// ------------------------------------------------------------------- actors

const ACTORS = new Map<string, TableActor>();

/** One game as the actor holds it: the module's state, plus that stream's seq. */
interface GameSlot {
  state: unknown;
  /** The next-free seq on the game stream. */
  seq: number;
}

interface ActorState {
  table: store.TableRow;
  cfg: TableConfig;
  module: GameModule;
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
      const seriesLen = format === "single" ? 1 : Math.max(1, Math.trunc(Number(input.seriesLen) || 1));
      const sides = ["alternate", "random", "fixed"].includes(String(input.sides)) ? String(input.sides) : "alternate";
      const clock = input.clock ?? null;
      if (clock) {
        const w = Number(clock.wMs);
        const b = Number(clock.bMs);
        if (!Number.isFinite(w) || !Number.isFinite(b) || w <= 0 || b <= 0) {
          throw new CommandError("bad_command", "clock.wMs and clock.bMs must both be positive numbers");
        }
      }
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
        config: { format, seriesLen, sides, hints },
        status: "lobby",
        format,
        seriesLen,
        sides,
        clockWMs: clock ? Math.trunc(clock.wMs) : null,
        clockBMs: clock ? Math.trunc(clock.bMs) : null,
        expiresAt: nowMs() + TABLE_TTL_MS,
        codes,
      });
      await store.claimSeat(this.tableId, 0, myName);
      await store.setTablePending(this.tableId, env);
      const first = await store.appendEvents(this.tableId, store.tableStream(this.tableId), 1, [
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
            clocks: clock ? { w: Math.trunc(clock.wMs), b: Math.trunc(clock.bMs) } : null,
            hints,
            seatNames: [myName, null],
            expiresAt: nowMs() + TABLE_TTL_MS,
          },
        },
      ]);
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
      if (spendable && (Number(row.uses) >= Number(row.maxUses) || (seat !== null && st.seats[seat].displayName !== null))) {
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
      if (st.table.status === "expired" || st.table.status === "cancelled" || st.table.expiresAt <= nowMs()) {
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

      return await this.openSession(st, role, seat, sub, reveal, input.lastSeq);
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
      return await this.openSession(st, asRole(session.role), asSeat(session.seat), sub, null);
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
    if (st.table.status === "expired") {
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
    const session = await this.issueSession(st, role, seat, null, sub);
    session.code = reveal;
    session.groupedCode = reveal ? groupCode(reveal) : null;
    const tableStreamId = store.tableStream(this.tableId);
    const streams = sub ? sub.streams : new Set([tableStreamId]);
    const seen = sub?.lastSeen ?? { [tableStreamId]: Math.trunc(Number(tableLastSeq) || 0) };
    for (const streamId of streams) {
      const head = await this.streamHead(st, streamId);
      const from = Math.max(1, Math.trunc(Number(seen[streamId]) || 0) + 1);
      session.tails[streamId] = {
        seq: head,
        events: from > head ? [] : await store.readEvents(streamId, from, head),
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
      const cmdId =
        typeof body.cmdId === "string" && /^[0-9A-Za-z_-]{8,64}$/.test(body.cmdId) ? body.cmdId : "";
      if (!cmdId) {
        throw new CommandError("bad_command", "every command needs a cmdId of 8-64 id characters");
      }
      // `ping` is the one verb that needs no seat and writes nothing, so it is
      // answered before the seat gate: a watcher heartbeats too. It is answered
      // before the expiry refresh as well, on purpose - a spectator's ping must
      // not keep a table alive the way a player's activity does.
      if (type === "ping") {
        return await this.pingNow(token);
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
        // nothing, so a client that lost the ack can resend safely.
        return {
          ok: true,
          seq: replayed.seq,
          events: eventsFromAck(replayed.ack),
          projection: await this.projection(st, "player", seat),
          replayed: true,
        };
      }
      await store.markPlayerActive(this.tableId, TABLE_TTL_MS);
      st.table.expiresAt = nowMs() + TABLE_TTL_MS;
      // An offer that has run out is resolved before anything else reads it, so
      // "answer the offer" and "the offer lapsed" cannot both be true.
      await this.lapseOffers(st);
      // `ping` was answered above, so every verb from here on has a seat.
      if (type !== "rotateCode" && st.table.status === "finished") {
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
      // time, not the first commit's partial view of a two-commit command.
      await this.settle(cmdId, ack);
      return ack;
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
    const cmd: MoveCmd =
      type === "move"
        ? { type: "move", from: String(body.from), to: String(body.to), promoteTo: body.promoteTo as string | undefined }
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
  ): Promise<store.CommitResult> {
    const streamId = store.gameStream(this.tableId, gameNo);
    let committed: store.CommitResult;
    try {
      committed = await store.commitCommand({
        tableId: this.tableId,
        streamId,
        cmdId,
        expectedSeq: g.seq,
        events: events.map((e) => ({ actor: `seat${seat}`, type: e.type, payload: e.payload })),
        ack: { ok: true, events },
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
    // A replayed command wrote nothing, so it must fan out nothing either: the
    // sockets that saw the first commit would render that ply a second time.
    if (!committed.replayed) {
      await this.maybeSnapshot(st, gameNo, committed.seq, next);
      await this.fanout(streamId, committed.events);
    }
    return committed;
  }

  /**
   * A game just ended: record it on the series, then either open an
   * intermission or finish the series. Both are table-stream events, so one log
   * read gives a client that joins mid-flight the whole picture.
   */
  private async afterGameEnd(
    st: ActorState,
    seat: Seat,
    committed: store.CommitResult,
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
    const onTable = await this.commitTable(tail);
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
    const res = await this.commitTable(tail);
    await store.setTableStatus(this.tableId, "finished");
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
    if (kind === "draw" || kind === "takeback") {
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
    if (kind === "extend" || kind === "shorten" || kind === "swapSides") {
      throw new CommandError("bad_command", `"${kind}" is not available in this build`);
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
      ]);
      await store.setTableStatus(this.tableId, "live");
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
    const last = await this.commitTable([
      { actor: "server", type: "table.finished", payload: { reason, winnerSeat: leader, wins: w, games: st.env.games } },
    ]);
    await store.setTableStatus(this.tableId, "finished");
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
          payload: { kind, seat: targetSeat, bySeat: seat, generation, grouped: groupCode(canon) },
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
    const onTable = await this.commitTable([
      { actor: "server", type: "game.started", payload: { gameNo, seatColor: { 0: colors[0], 1: colors[1] } } },
    ]);
    await this.fanout(streamId, started.events);
    if (st.table.status === "lobby") {
      await store.setTableStatus(this.tableId, "live");
      st.table.status = "live";
    }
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
   * twice. A settle that fails on a table the sweep has just taken away must
   * not turn a landed command into a 500: the events are already in the log,
   * and a retry re-renders from `projection`, which is the complete word.
   */
  private async settle(cmdId: string, ack: Ack): Promise<void> {
    try {
      await store.settleAck(this.tableId, cmdId, ack.seq, {
        ok: true,
        seq: ack.seq,
        events: ack.events,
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

  /** The only read: a role-scoped projection assembled from the rows. */
  async projectionFor(role: "player" | "watcher", seat: SeatOrNone): Promise<Record<string, unknown>> {
    const st = await this.enqueue("projection", async () => {
      const s = await this.load();
      await this.maybeStartGame(s);
      return s;
    });
    return await this.projection(st, role, seat);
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
  ): Promise<Record<string, unknown>> {
    const gameNo = st.env.gameNo;
    const slot = gameNo > 0 ? st.games.get(gameNo) : undefined;
    const gameView = slot
      ? st.module.view(slot.state, role, st.env.intermission ? null : seat)
      : null;
    const present = this.present();
    // The same clock the *Claim the win* button is judged by, so a seat shown as
    // "away 3 hours" can never be refused for "away 0 hours".
    const away: (number | null)[] = [await this.absentSinceFor(st, 0), await this.absentSinceFor(st, 1)];
    const w = winsOf(st.env);
    return {
      ...(gameView ?? {}),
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
        intermission: st.env.intermission,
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
        headline: headlineFor(st),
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
  ): Promise<{ seq: number; projection: Record<string, unknown> }> {
    return this.enqueue("viewAt", async () => {
      const st = await this.load();
      const head = await this.gameHead(st, gameNo);
      const at = Math.max(1, Math.min(Math.trunc(Number(seq) || 1), head));
      const full = await this.projection(st, role, seat);
      if (at === head) {
        return { seq: at, projection: full };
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

  /** Events for one stream, as a range read (the immutable-below-head story). */
  async eventsFrom(streamId: string, from: number, to: number | null): Promise<EventRow[]> {
    return this.enqueue("events", async () => {
      const st = await this.load();
      const head = await this.streamHead(st, streamId);
      const end = to === null ? head : Math.min(to, head);
      if (from > end) {
        return [];
      }
      return await store.readEvents(streamId, Math.max(1, from), end);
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
    return await this.viewAt(seq, game, who.role, who.seat);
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

  /** Append to the table stream, stamp the envelope, fan out. */
  private async commitTable(
    events: { actor: string; type: string; payload: unknown }[],
    cmdId: string | null = null,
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
        ack: { ok: true, events },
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
    await store.setTablePending(this.tableId, st.env);
    await this.fanout(store.tableStream(this.tableId), res.events);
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
   * One serialized payload per event to every subscriber of that stream: the
   * bytes are built once per event, not once per socket. A socket that cannot
   * keep up is dropped and resumes by seq, rather than costing memory (or the
   * actor's queue) for the rest of the game.
   */
  private async fanout(streamId: string, events: EventRow[]): Promise<void> {
    if (events.length === 0 || this.subs.size === 0) {
      return;
    }
    const gameNo = store.parseStream(streamId).gameNo;
    const label = gameNo === null ? "table" : `game:${gameNo}`;
    // Serialized once per event, not once per socket: eight watchers of one
    // board pay for one stringify per ply.
    const frames = events.map((e) => ({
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

/** The ack body a committed command stored, read back for a retry. */
function eventsFromAck(ack: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(ack);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !("events" in parsed)) {
    return [];
  }
  const events = parsed.events;
  return Array.isArray(events) ? events : [];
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
  clocks: { wMs: number; bMs: number } | null;
  /** Per-seat target-dot display, so the door can say what a table plays like. */
  hints: [boolean, boolean];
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
  clock?: { wMs: number; bMs: number } | null;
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
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** The clock driver (1 s) and the expiry sweep (60 s), on this process's clock. */
export function startHeartbeat(periodMs = TICK_PERIOD_MS): void {
  if (tickTimer) {
    return;
  }
  tickTimer = setInterval(() => {
    for (const actor of [...ACTORS.values()]) {
      void actor.tickOnce();
    }
  }, periodMs);
  tickTimer.unref?.();
  sweepTimer = setInterval(() => {
    void sweep();
  }, 60_000);
  sweepTimer.unref?.();
}

export function stopHeartbeat(): void {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (sweepTimer !== null) {
    clearInterval(sweepTimer);
    sweepTimer = null;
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

export function resetActors(): void {
  stopHeartbeat();
  ACTORS.clear();
}
