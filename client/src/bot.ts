// The `auto` button, which is the interesting question the old client raised.
//
// In the 2023 build, `auto` meant the browser drove the game: a private move
// generator, a retry loop over all 64 squares, and a poll protocol that let the
// page write a board. None of that survives, because the server now owns the
// rules. What is left is better: a bot is *just another client*. It claims the
// empty chair with the invite code, exactly as a human arriving from a share link
// does; it asks the server for its seat's legal targets; it picks one at random;
// it sends it through the same idempotent command path a human click uses. The
// server's legality is what makes its moves legal, so two browsers with one bot
// each is a real game, and this file never contains a chess rule.
//
// The random choice is a seeded PRNG rather than `Math.random`: with the same seed
// and the same server, the same game comes out, which is what makes a bug report
// about "the bot did something odd" reproducible instead of a coin flip.
//
// It holds its own session on its own socket. The human's tab does not lend it a
// projection and does not care about its token; the bot's `mySeat`, its colour and
// its `legalTargets` all come from the projection its own handshake and its own
// `ping` answers with, because those fields are seat-scoped and the server redacts
// them per principal.

import { newCmdId } from "./cmd.js";
import { codesOf, colorOfSeat, decodeSession, tableOf, targetsOf, type Projection, type SeatOrNone, type Side } from "./types.js";
import { streamIdFromLabel, tableStreamId } from "./types.js";
import type { Frame, FrameKind } from "./ws.js";

/** The socket the bot is handed: it does not know or care how it was opened. */
export interface BotLink {
  send(frame: Frame): void;
  /** Re-register so the handshake can name the game stream that just started. */
  reopen(): void;
  close(): void;
}

export interface BotTransport {
  /**
   * Open a socket whose first frame is `handshake()`, which is called again on
   * every reconnect: the first call is an `enter` with the invite code, and every
   * later one is a `hello` with the token that `enter` answered with. A transport
   * that asked for the handshake once would re-enter on a reconnect and be told
   * "already claimed" by its own earlier claim.
   */
  open(
    handshake: () => Frame,
    onFrame: (frame: Frame, kind: FrameKind) => void,
    onStatus: (text: string) => void,
  ): BotLink;
}

export interface BotOptions {
  /** The invite code that opens the empty seat. */
  code: string;
  name: string;
  /** The PRNG seed: the same seed plays the same game. */
  seed: number;
  transport: BotTransport;
  onNote(message: string, kind: "error" | "info"): void;
  /** Called whenever the state behind the status line changed. */
  onStatus(): void;
}

/** mulberry32: small, deterministic, and good enough to choose among 20 moves. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Milliseconds the bot holds a decision for, so a human can follow the game. */
const THINK_MS = 450;
/** A reply that never came: re-ask for the position rather than sit silent. */
const WATCHDOG_MS = 6000;

export class Bot {
  private readonly next: () => number;
  private link: BotLink | null = null;
  private belief: Projection | null = null;
  /** The token `enter` answered with, which every later handshake proves. */
  private token = "";
  private tableId = "";
  /** Highest seq applied per stream, which is what a reconnect resumes from. */
  private lastSeen: Record<string, number> = {};
  /** The game number the current registration names (0: only the table stream). */
  private followedGame = 0;
  private mySeat: SeatOrNone = null;
  private color: Side | null = null;
  private connection = "opening";
  private stopped = false;
  /** A move is in flight: do not decide twice while the answer is outstanding. */
  private pendingMove = false;
  /** The game number this bot has already pressed Ready for. */
  private readyFor = 0;
  private timers: number[] = [];
  private readonly seed: number;
  private readonly opts: BotOptions;

  constructor(opts: BotOptions) {
    this.opts = opts;
    this.seed = opts.seed >>> 0;
    this.next = rng(this.seed);
  }

  start(): void {
    this.stopped = false;
    this.link = this.opts.transport.open(
      () => this.handshake(),
      (frame, kind) => this.onFrame(frame, kind),
      (text) => {
        this.connection = text;
        this.opts.onStatus();
      },
    );
    this.opts.onStatus();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) {
      window.clearTimeout(t);
    }
    this.timers = [];
    this.link?.close();
    this.link = null;
    this.opts.onStatus();
  }

  /** The line beside the `auto` button: what it is doing, in its own words. */
  statusLine(): string {
    if (this.stopped) {
      return "auto is off";
    }
    if (!this.belief || !this.token) {
      return `auto: ${this.connection}`;
    }
    const p = this.belief;
    const t = tableOf(p);
    const seatName = this.mySeat === 0 ? "A" : this.mySeat === 1 ? "B" : "?";
    const played = Number(p.ply ?? 0);
    if (t.seriesResult || p.result) {
      return `auto in seat ${seatName}${this.color ? ` (${this.color})` : ""} - ${typeof p.status === "string" ? p.status : "over"}`;
    }
    if (t.intermission) {
      return `auto in seat ${seatName}${this.color ? ` (${this.color})` : ""} - between games`;
    }
    return `auto is sitting in seat ${seatName}${this.color ? ` (${this.color})` : ""} - ${played} move${played === 1 ? "" : "s"} played - seed ${this.seed}`;
  }

  /** The frame that registers the socket: `enter` once, then `hello` forever. */
  private handshake(): Frame {
    const streams = this.followedGame > 0 ? [this.followedGame] : [];
    if (!this.token) {
      return { type: "enter", code: this.opts.code, name: this.opts.name, streams };
    }
    const lastSeen: Record<string, number> = { [tableStreamId(this.tableId)]: this.lastSeen[tableStreamId(this.tableId)] ?? 0 };
    for (const g of streams) {
      const id = `g:${this.tableId}-${g}`;
      lastSeen[id] = this.lastSeen[id] ?? 0;
    }
    return { type: "hello", token: this.token, tableId: this.tableId, streams, lastSeen };
  }

  private onFrame(frame: Frame, kind: FrameKind): void {
    if (this.stopped) {
      return;
    }
    if (kind === "session") {
      this.onSession(frame);
      return;
    }
    if (kind === "reply") {
      this.onReply(frame);
      return;
    }
    this.onPush(frame);
  }

  private onSession(frame: Frame): void {
    const session = decodeSession(frame);
    if (!session) {
      const code = typeof frame.code === "string" ? frame.code : "unknown";
      this.opts.onNote(
        `auto could not take the seat: ${typeof frame.message === "string" ? frame.message : code}`,
        "error",
      );
      this.stop();
      return;
    }
    this.token = session.token;
    this.tableId = session.tableId;
    for (const [streamId, tail] of Object.entries(session.tails)) {
      this.lastSeen[streamId] = Math.max(this.lastSeen[streamId] ?? 0, tail.seq);
    }
    this.belief = session.projection;
    this.mySeat = session.seat;
    this.color = session.seat === 0 || session.seat === 1 ? colorOfSeat(session.projection, session.seat) : null;
    this.connection = "seated";
    this.opts.onStatus();
    if (session.code) {
      // The bot now holds the resume code for the seat it claimed, and nobody
      // else does: `projection.codes` shows a resume only to the seat it belongs
      // to, so the human's share panel still cannot read it. Say what happened so
      // the human knows the invite they pasted has spent itself.
      this.opts.onNote(`${this.opts.name} has taken the seat and keeps its own resume code`, "info");
    }
    this.followAfter(session.projection);
    this.decide();
  }

  private onReply(frame: Frame): void {
    if (frame.ok !== true) {
      const message = typeof frame.message === "string" ? frame.message : "the server refused that";
      this.pendingMove = false;
      this.opts.onNote(`auto: ${message}`, "error");
      this.later(() => this.ask(), 400);
      return;
    }
    const projection = frame.projection as Projection | undefined;
    if (projection) {
      this.pendingMove = false;
      this.belief = projection;
      if (projection.mySeat === 0 || projection.mySeat === 1) {
        this.mySeat = projection.mySeat;
        this.color = colorOfSeat(projection, projection.mySeat);
      }
      this.opts.onStatus();
      this.followAfter(projection);
      this.decide();
    }
  }

  private onPush(frame: Frame): void {
    const type = typeof frame.type === "string" ? frame.type : "";
    const payload = (frame.payload ?? {}) as Record<string, unknown>;
    if (type === "session.taken") {
      this.stopped = true;
      const rotated = payload.rotated === true;
      this.opts.onNote(
        rotated ? `${this.opts.name} was retired when the code was rotated` : `somebody else took the seat ${this.opts.name} was sitting in`,
        "info",
      );
      this.stop();
      return;
    }
    if (type === "stream.dropped") {
      this.reopen();
      return;
    }
    if (type !== "game.move" && type !== "game.ended" && type !== "game.started" && type !== "clock.tick" && type !== "intermission.started") {
      return;
    }
    const label = typeof frame.stream === "string" ? frame.stream : "table";
    const gameNo = this.belief ? tableOf(this.belief).gameNo : 0;
    const streamId = streamIdFromLabel(this.tableId, label, gameNo);
    const seq = Number(frame.seq ?? 0);
    if (seq <= (this.lastSeen[streamId] ?? 0)) {
      return;
    }
    this.lastSeen[streamId] = seq;
    // The opponent's ply is what the bot is waiting for. Its own projection is
    // not carried by an event, so ask for it - which is also what a watcher of a
    // finished game cannot do and a seated player can.
    this.later(() => this.ask(), 120);
  }

  /** Ask the server for the head and its projection: `ping`, the verb for that. */
  private ask(): void {
    this.link?.send({ type: "ping" });
  }

  /** Follow the game the table is on now, which needs a re-registration. */
  private followAfter(p: Projection): void {
    const gameNo = tableOf(p).gameNo;
    if (gameNo !== this.followedGame) {
      this.followedGame = gameNo;
      this.reopen();
    }
  }

  private reopen(): void {
    if (this.link && !this.stopped) {
      this.link.reopen();
    }
  }

  /**
   * Decide whether to move, and press *Ready* if that is what the table needs.
   *
   * The rule is the server's: a non-empty `legalTargets` in the projection issued
   * for this session means it is this seat's turn, because the server sends an
   * empty list to the seat that is not to move. Nothing here consults a clock, a
   * colour or a rule table.
   */
  private decide(): void {
    const p = this.belief;
    if (!p || this.stopped || this.pendingMove) {
      return;
    }
    const t = tableOf(p);
    const status = typeof p.status === "string" ? p.status : "";
    if (t.seriesResult) {
      this.opts.onNote(`${this.opts.name}: ${status || "the series is over"}`, "info");
      this.stop();
      return;
    }
    if (p.result && t.intermission === false && t.status === "finished") {
      this.opts.onNote(`${this.opts.name}: ${status || "the game is over"}`, "info");
      this.stop();
      return;
    }
    if (t.intermission) {
      if (this.mySeat !== null && this.readyFor !== t.gameNo) {
        this.readyFor = t.gameNo;
        this.send({ type: "ready" });
      }
      return;
    }
    const targets = targetsOf(p);
    if (targets.length === 0 || t.seriesResult) {
      // Not this seat's turn (or the game has stopped): there is nothing to do,
      // and the push that changes that also wakes this bot up again.
      return;
    }
    const chosen = targets[Math.floor(this.next() * targets.length) % targets.length];
    if (!chosen) {
      return;
    }
    const fields: Record<string, unknown> = { from: chosen.from, to: chosen.to };
    if (chosen.promotes === true) {
      // Four targets share a from/to, and the piece is the one the chosen
      // target's own SAN names, so the uniform pick over targets is also a
      // uniform pick over the four pieces - and `promoteTo` is what the server
      // demands before it will accept the ply at all.
      const eq = chosen.san.indexOf("=");
      const piece = eq >= 0 ? chosen.san.slice(eq + 1, eq + 2).toLowerCase() : "q";
      fields.promoteTo = "qrbn".includes(piece) ? piece : "q";
    }
    this.later(() => {
      if (!this.stopped && !this.pendingMove) {
        this.pendingMove = true;
        this.send({ type: "move", ...fields });
        // A watchdog: if the answer never arrives, re-ask for the position
        // instead of sitting on a move the server already applied.
        this.later(() => {
          if (this.pendingMove) {
            this.pendingMove = false;
            this.ask();
          }
        }, WATCHDOG_MS);
      }
    }, THINK_MS);
  }

  private send(frame: Frame): void {
    this.link?.send({ ...frame, cmdId: newCmdId() });
  }

  private later(fn: () => void, ms: number): void {
    const id = window.setTimeout(() => {
      this.timers = this.timers.filter((t) => t !== id);
      fn();
    }, ms);
    this.timers.push(id);
  }

  /** The invite code the bot spent, for the human's copy of the share sheet. */
  heldInvite(): string {
    return this.opts.code;
  }

  /** The codes this bot's own session can see, which never include a human's. */
  visibleKinds(): string[] {
    const p = this.belief;
    return p ? codesOf(p).map((c) => c.kind) : [];
  }
}
