// The `auto` button, which is the interesting question the old client raised.
//
// In the 2023 build, `auto` meant the browser drove the game: a private move
// generator, a retry loop over all 64 squares, and a poll protocol that let the
// page write a board. None of that survives, because the server now owns the
// rules. What is left is better: a bot is *just another client*. It claims the
// empty chair with the invite code, exactly as a human arriving from a share link
// does; it asks the server for its seat's legal targets; it picks one of them; it
// sends it through the same idempotent command path a human click uses. The
// server's legality is what makes its moves legal, so two browsers with one bot
// each is a real game, and this file never contains a chess rule.
//
// The picking lives in `personality.ts` and not here, because the ranking is the
// part worth testing and it needs no socket to test. Which style is in play
// changes only the ORDER of the server's own target list; this file still holds no
// rule, still cannot name a square the server did not offer, and its moves go
// through the same command a click sends.
//
// The choice is a seeded PRNG rather than `Math.random`: with the same seed, the
// same style and the same server, the same game comes out, which is what makes a
// bug report about "the bot did something odd" reproducible instead of a coin
// flip. `blind` - the default - draws its one number over the whole target list in
// exactly the expression this file used before personalities existed, so an old
// seed replays an old game.
//
// It holds its own session on its own socket. The human's tab does not lend it a
// projection and does not care about its token; the bot's `mySeat`, its colour and
// its `legalTargets` all come from the projection its own handshake and its own
// `ping` answers with, because those fields are seat-scoped and the server redacts
// them per principal.

import { newCmdId } from "./cmd.js";
import { WorkerChessLlamaClient, type ChessLlamaClient } from "./chessLlama.js";
import { loadChessLlamaHistory } from "./chessLlamaHistory.js";
import { chessLlamaLevel, type ChessLlamaLevel } from "./chessLlamaLevels.js";
import { asStyle, chooseTarget, promotionLetter, STYLE_BLURB, type BotStyle } from "./personality.js";
import { boardOf, codesOf, colorOfSeat, decodeSession, tableOf, targetsOf, type Projection, type SeatOrNone, type Side } from "./types.js";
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
  /** The invite code that opens the empty chair. */
  code: string;
  name: string;
  /** The PRNG seed: the same seed plays the same game. */
  seed: number;
  /**
   * How to order the server's target list. Omitted or empty uses Chess Llama;
   * an unrecognised explicit style falls back to `blind`.
   */
  style?: string;
  /** Chess Llama's rank selection; omitted defaults to intermediate. */
  llamaDifficulty?: string;
  transport: BotTransport;
  onNote(message: string, kind: "error" | "info"): void;
  /** Called whenever the state behind the status line changed. */
  onStatus(): void;
  /**
   * A session this bot already holds, from a previous page life: the token and the
   * table it seats in. With it, the first handshake is a `hello` (resume) instead of
   * an `enter` (claim), so a reload picks the seat back up instead of trying to
   * re-claim an invite the seat has already spent. Without it the bot claims the
   * chair with `code`, exactly as before.
   */
  resume?: { token: string; tableId: string };
  /**
   * Called once the bot holds a session worth keeping: the token and table of the
   * seat it is in. The page persists these so a reload can hand them back as
   * `resume` and the bot resumes rather than re-claims. Not called until the bot is
   * actually seated, so a bot that never got a seat persists nothing.
   */
  onResumable?(token: string, tableId: string): void;
  /** Inject the model client in browser tests; production uses the lazy worker. */
  chessLlama?: ChessLlamaClient;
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
  /** The table this bot holds; exposed for the page's status/resume guard. */
  tableId = "";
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
  private deciding = false;
  private decisionGeneration = 0;
  private decisionGame = 0;
  private timers: number[] = [];
  private readonly seed: number;
  private readonly style: BotStyle;
  private readonly opts: BotOptions;
  private readonly model: ChessLlamaClient | null;
  private readonly llamaDifficulty: ChessLlamaLevel;

  constructor(opts: BotOptions) {
    this.opts = opts;
    this.seed = opts.seed >>> 0;
    this.style = opts.style === undefined || opts.style.trim() === "" ? "chessLlama" : asStyle(opts.style);
    this.next = rng(this.seed);
    this.model = this.style === "chessLlama" ? opts.chessLlama ?? new WorkerChessLlamaClient() : null;
    this.llamaDifficulty = chessLlamaLevel(opts.llamaDifficulty);
    // A resume carries the seat this bot already holds from a previous page life:
    // seed the token and table so the FIRST handshake is a `hello`, not an `enter`.
    // The handshake reads `this.token`, so setting it here is the whole difference
    // between resuming and re-claiming.
    if (opts.resume) {
      this.token = opts.resume.token;
      this.tableId = opts.resume.tableId;
    }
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
    this.decisionGeneration++;
    this.deciding = false;
    this.pendingMove = false;
    for (const t of this.timers) {
      window.clearTimeout(t);
    }
    this.timers = [];
    this.link?.close();
    this.link = null;
    this.model?.dispose();
    this.opts.onStatus();
  }

  /** The line beside the `auto` button: what it is doing, in its own words. */
  statusLine(): string {
    if (this.stopped) {
      return "auto is off";
    }
    // The style belongs on every line after the seat is known, including the
    // connecting one: a person who set the bot to `greedy` and sees it behaving
    // oddly needs to know which rule it is being told to follow, and the seed is
    // only worth quoting alongside it (same seed AND same style replays a game).
    const plays = ` - ${this.style} (${STYLE_BLURB[this.style]})`;
    if (!this.belief || !this.token) {
      return `auto: ${this.connection}${plays}`;
    }
    const p = this.belief;
    const t = tableOf(p);
    const seatName = this.mySeat === 0 ? "A" : this.mySeat === 1 ? "B" : "?";
    const played = Number(p.ply ?? 0);
    if (t.seriesResult || p.result) {
      return `auto in seat ${seatName}${this.color ? ` (${this.color})` : ""}${plays} - ${typeof p.status === "string" ? p.status : "over"}`;
    }
    if (t.intermission) {
      return `auto in seat ${seatName}${this.color ? ` (${this.color})` : ""}${plays} - between games`;
    }
    return `auto is sitting in seat ${seatName}${this.color ? ` (${this.color})` : ""}${plays} - ${played} move${played === 1 ? "" : "s"} played - seed ${this.seed}`;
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
    // The bot now holds a session worth keeping: hand the token and table to the
    // page so it can persist them and hand them back as `resume` on a reload, rather
    // than this bot having to re-claim an invite the seat has already spent. Called
    // on every session (claim AND resume), so the stored pair is always current.
    this.opts.onResumable?.(this.token, this.tableId);
    this.followAfter(session.projection);
    this.decide();
  }

  private onReply(frame: Frame): void {
    if (frame.ok !== true) {
      const message = typeof frame.message === "string" ? frame.message : "the server refused that";
      if (!this.deciding) this.pendingMove = false;
      this.opts.onNote(`auto: ${message}`, "error");
      this.later(() => this.ask(), 400);
      return;
    }
    const projection = frame.projection as Projection | undefined;
    if (projection) {
      if (!this.deciding) this.pendingMove = false;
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
    if (type !== "game.move" && type !== "game.undone" && type !== "game.ended" && type !== "game.started" && type !== "clock.tick" && type !== "intermission.started") {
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
    if (!p || this.stopped || this.pendingMove || this.deciding) {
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
    if (this.model) {
      void this.decideWithModel(p, targets.map((target) => target.uci));
      return;
    }
    // The one place a personality is applied. `boardOf(p)` is the PUBLIC board, all
    // a ranking is allowed to look at, and the result is by construction an element
    // of `targets` - the server's own legality list for this seat - so a style can
    // reorder the menu and cannot add a dish. `blind` scores every target equal, so
    // this draws the same single number over the same list that this file used
    // before personalities existed: an old seed still replays the old game.
    const chosen = chooseTarget(targets, this.next, this.style, boardOf(p));
    if (!chosen) {
      return;
    }
    const fields: Record<string, unknown> = { from: chosen.from, to: chosen.to };
    if (chosen.promotes === true) {
      // Four targets share one from/to and differ only in the piece that arrives,
      // which each one's UCI names (`a7a8q` - see `promotionLetter`
      // in `personality.ts`). The piece sent here must be the piece the CHOSEN
      // target named, or the ply played is not the ply picked. Under `blind` all four
      // score equal, so this is a uniform pick over the four pieces; a ranked style
      // prices the arriving piece (`materialGain`), so `greedy` and `flashy` promote
      // to a queen, which is the personality doing its job rather than a bug. The
      // old code misread coordinate promotion letters, so it answered queen
      // whatever was chosen.
      fields.promoteTo = promotionLetter(chosen.uci);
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

  private async decideWithModel(projection: Projection, legalUcis: string[]): Promise<void> {
    if (!this.model || this.stopped || this.deciding) return;
    this.deciding = true;
    this.decisionGame = tableOf(projection).gameNo;
    const generation = ++this.decisionGeneration;
    let retry = false;
    try {
      const watchCode = codesOf(projection).find((code) => code.kind === "watch")?.code ?? null;
      const color = this.color ?? projection.myColor;
      if (color !== "white" && color !== "black") {
        this.opts.onNote("Chess Llama needs a seated white or black player", "info");
        return;
      }
      const history = await loadChessLlamaHistory(projection, watchCode, color);
      if (!history.prompt.ok) {
        this.opts.onNote(history.prompt.reason, "info");
        return;
      }
      if (history.prompt.truncated) this.opts.onNote("Chess Llama is using the most recent 255 moves", "info");
      const chosenUci = await this.model.choose(history.prompt.prompt, legalUcis, this.llamaDifficulty, (loaded, total) => {
        if (!this.stopped && total > 0) this.opts.onNote(`Chess Llama loading: ${Math.round((loaded / total) * 100)}%`, "info");
      });
      if (this.stopped || generation !== this.decisionGeneration) return;
      const current = this.belief;
      if (!current || current.seq !== projection.seq || tableOf(current).gameNo !== this.decisionGame) {
        retry = true;
        return;
      }
      const target = targetsOf(current).find((candidate) => candidate.uci === chosenUci);
      if (!target) {
        this.opts.onNote("Chess Llama returned no legal move", "error");
        return;
      }
      const fields: Record<string, unknown> = { from: target.from, to: target.to };
      if (target.promotes) fields.promoteTo = promotionLetter(target.uci);
      this.pendingMove = true;
      this.later(() => {
        if (this.stopped || generation !== this.decisionGeneration) return;
        const current = this.belief;
        if (!current || current.seq !== projection.seq || tableOf(current).gameNo !== this.decisionGame) {
          this.pendingMove = false;
          this.deciding = false;
          this.decide();
          return;
        }
        this.send({ type: "move", ...fields });
        this.deciding = false;
        this.later(() => {
          if (this.pendingMove && generation === this.decisionGeneration) {
            this.pendingMove = false;
            this.decide();
          }
        }, WATCHDOG_MS);
      }, THINK_MS);
    } catch (error) {
      if (!this.stopped) this.opts.onNote(`Chess Llama: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      if (generation === this.decisionGeneration && !this.pendingMove) {
        this.deciding = false;
        if (retry && !this.stopped) this.later(() => this.decide(), 0);
      }
    }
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
