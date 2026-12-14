/**
 * The quick-match pool: one pool of players, paired at random, seated by a
 * ready check, and started automatically.
 *
 * The whole feature is two buttons for the player - *join the queue* and *I'm
 * ready* - and everything between them is the coordinator's:
 *
 *   join  ->  waiting in the pool
 *   pair  ->  the coordinator picks two WAITING players at random and marks
 *             them PAIRED, then starts the ready-check window
 *   ready ->  both press "I'm ready" inside the window
 *   start ->  the coordinator creates the table, seats both, and the actor's
 *             own `maybeStartGame` opens game 1 for them
 *
 * The failure rules are the ones the owner asked for, and they are the reason
 * the window exists:
 *
 *   - a player who never presses "I'm ready" inside the window is REMOVED from
 *     the pool, and
 *   - a player who DOES press in time is returned to the pool when their
 *     prospective opponent fails, so one slow thumb never costs two players
 *     their game.
 *
 * In-memory by design, exactly like the actor registry: the pool is a
 * coordination layer over tables that are themselves durable, so a restart
 * losing the queue is a restart losing the queue - nobody is seated, no code
 * was spent, and the next *join* simply starts a fresh pool. Nothing here
 * writes the database until a pair is actually seated, and a table is only
 * ever created once both players have answered the check, so a crash between
 * pairing and seating costs the pair their moment and nothing else.
 *
 * The client drives the flow with one long-poll (`wait`): the pool resolves a
 * waiter the instant the player's state changes, so the two-button experience
 * has no fixed-interval polling behind it - a waiter that times out simply
 * re-arms, which is the long-poll's own idle answer and not a ticker.
 */

import { createActor } from "./actors.js";
import { getModule } from "./games/index.js";

/** The ready-check window. The owner's number: ten seconds, both players, or
 *  the pair is broken up. An env knob exists only so a test can shorten it;
 *  the deployed default is the specified ten seconds. */
export const READY_WINDOW_MS = 10_000;

/** How long a joined player waits in the pool before being aged out with no
 *  pairing at all. A generous idle bound so a player who steps away is not
 *  removed the instant they blink, but bounded so the pool cannot accumulate
 *  ghosts. */
export const POOL_IDLE_MS = 10 * 60_000;

/** The longest one `wait` long-poll blocks. The client re-arms after this; it
 *  is a ceiling on one held connection, not a state change. */
export const WAIT_POLL_MS = 25_000;

/** A player's place in the pool. `pairId` is set the moment the coordinator
 *  matches two of them, and it is what the ready check and the seat both key
 *  on. */
export type PoolState = "waiting" | "paired";

interface PoolPlayer {
  /** Stable per-connection id. The client never sees anything but this; it is
   *  the key the routes use to address exactly one join. */
  readonly id: string;
  readonly name: string;
  state: PoolState;
  pairId: string | null;
  /** Set once this player has pressed "I'm ready" during a check. */
  ready: boolean;
  /** When they joined; ages them out of an unpaired pool. */
  joinedAt: number;
}

/** One pairing attempt: two players and the window they both have to answer. */
interface Pair {
  readonly id: string;
  readonly a: string;
  readonly b: string;
  deadlineAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** True while `seatPair` is awaiting the table create. A pair being seated
   *  is never broken up: the window may close mid-create, but requeueing a
   *  player who is simultaneously being seated would hand them a pool entry
   *  AND a table. `breakPair` and `tick` both refuse a seating pair. */
  seating: boolean;
}

/** A seated player's own session - never another player's. */
export interface SeatedSession {
  poolId: string;
  name: string;
  seat: 0 | 1;
  tableId: string;
  /** The raw actor session, exactly what `/api/create` and `/api/enter` answer
   *  with, so the client adopts it through its existing decode path. */
  session: Record<string, unknown>;
  /** The resume code for this seat, or null when the table issued none. */
  resume: string | null;
}

/** What one `wait` long-poll can answer with. */
export type WaitOutcome =
  /** You have been matched; the ready-check window is open until `deadlineAt`. */
  | { kind: "paired"; pairId: string; deadlineAt: number }
  /** Both answered; here is your seat. */
  | { kind: "settled"; seat: SeatedSession; opponent: string }
  /** The pair broke and you are back in the queue (you answered in time). */
  | { kind: "requeued" }
  /** The pair broke and you are out of the pool (you did not answer). */
  | { kind: "removed"; reason: BreakReason }
  /** Your pool entry is gone (you left, or the pool forgot you). */
  | { kind: "gone" }
  /** Nothing happened within the poll window; re-arm. */
  | { kind: "idle" };

/** The reason a pair was broken up. */
export type BreakReason = "timeout" | "left" | "gone";

export interface LobbyConfig {
  /** The game every quick-match table is created with. */
  game: string;
  variant: string;
  /** The clock every quick-match game is played under, or null for none. */
  clock: { wMs: number | null; bMs: number | null; perMoveMs: number | null } | null;
  /** How long the ready-check window is. Injectable so a test can shorten it. */
  readyMs: number;
}

export interface LobbyStatus {
  waiting: number;
  paired: number;
  readyMs: number;
}

interface Waiter {
  resolve: (o: WaitOutcome) => void;
}

function nowMs(): number {
  return Math.trunc(Date.now());
}

/**
 * The pool. One instance per process, owned by `createApp`; the heartbeat
 * calls `tick` and the routes call the verbs.
 */
export class MatchPool {
  private readonly players = new Map<string, PoolPlayer>();
  private readonly pairs = new Map<string, Pair>();
  /** One active waiter per player at a time (the client polls one at a
   *  time); a list only so a stray double-register cannot drop an answer. */
  private readonly waiters = new Map<string, Waiter[]>();
  /**
   * The latest outcome each player has NOT yet collected. A long-poll that
   * resolves a waiter whose client has already moved on would otherwise drop
   * the news on the floor, and the next poll would answer from stale state -
   * a settled player reading as `gone`. Every state change stamps the player's
   * slot; `wait` drains it on arrival, so an outcome is delivered exactly once
   * and never overwritten by an `idle` that arrived after it.
   */
  private readonly pending = new Map<string, WaitOutcome>();
  private readonly cfg: LobbyConfig;
  private seq = 0;
  private nextId = 1;

  constructor(cfg: LobbyConfig) {
    this.cfg = cfg;
  }

  /** The public face of the pool, for the status route. */
  status(): LobbyStatus {
    let waiting = 0;
    let paired = 0;
    for (const p of this.players.values()) {
      if (p.state === "waiting") {
        waiting += 1;
      } else {
        paired += 1;
      }
    }
    return { waiting, paired, readyMs: this.cfg.readyMs };
  }

  /**
   * A player joins the queue and is paired immediately if the queue already
   * has someone waiting. Returns their pool id.
   */
  join(name: string): { id: string; state: PoolState } {
    const id = `p${this.nextId++}`;
    this.players.set(id, {
      id,
      name,
      state: "waiting",
      pairId: null,
      ready: false,
      joinedAt: nowMs(),
    });
    this.tryPair();
    const p = this.players.get(id);
    return { id, state: p?.state ?? "waiting" };
  }

  /**
   * The heartbeat's job: age out idle waiters, and break up pairs whose window
   * ran out. The pair timer is the primary breaker; this is the belt for a
   * timer lost across an event-loop gap.
   */
  tick(): void {
    const now = nowMs();
    for (const p of [...this.players.values()]) {
      if (p.state === "waiting" && now - p.joinedAt > POOL_IDLE_MS) {
        this.remove(p.id, "gone");
        continue;
      }
      if (p.state === "paired" && p.pairId !== null) {
        const pair = this.pairs.get(p.pairId);
        if (pair !== undefined && now >= pair.deadlineAt) {
          this.breakPair(pair, "timeout");
        }
      }
    }
  }

  /**
   * A player pressed "I'm ready". Idempotent and silent about everything but
   * the success path: a late press, a press after the window closed, or a
   * press from an unpaired player changes nothing and says nothing.
   */
  ready(id: string): void {
    const p = this.players.get(id);
    if (p === undefined || p.state !== "paired" || p.pairId === null) {
      return;
    }
    const pair = this.pairs.get(p.pairId);
    if (pair === undefined || nowMs() >= pair.deadlineAt) {
      return;
    }
    if (p.ready) {
      return;
    }
    p.ready = true;
    const a = this.players.get(pair.a);
    const b = this.players.get(pair.b);
    if (a !== undefined && b !== undefined && a.ready && b.ready) {
      void this.seatPair(pair);
    }
  }

  /** A player left of their own accord (closed the tab, pressed leave). */
  leave(id: string): void {
    const p = this.players.get(id);
    if (p === undefined) {
      return;
    }
    if (p.state === "paired" && p.pairId !== null) {
      const pair = this.pairs.get(p.pairId);
      if (pair !== undefined) {
        this.breakPair(pair, "left");
        return;
      }
    }
    this.remove(id, "gone");
  }

  /**
   * The long-poll: block until this player's state changes, the pair settles,
   * or `timeoutMs` passes (then `idle`, and the client re-arms). Exactly one
   * answer per call; every resolution path unregisters the waiter. An outcome
   * already stamped for this player is delivered immediately, so a poll that
   * arrives after the change still gets the news instead of blocking on a
   * state that already moved.
   */
  wait(id: string, timeoutMs: number): Promise<WaitOutcome> {
    // The stamp is checked BEFORE the player-exists test: a player who was
    // removed (or left) still has their final outcome to collect, and answering
    // `gone` from the missing-player branch would throw that news away.
    const stamped = this.pending.get(id);
    if (stamped !== undefined) {
      this.pending.delete(id);
      return Promise.resolve(stamped);
    }
    const p = this.players.get(id);
    if (p === undefined) {
      return Promise.resolve({ kind: "gone" });
    }
    return this.blockFor(id, timeoutMs);
  }

  // -------------------------------------------------------------- internals

  /** Pair waiting players at random, as many pairs as the queue supports. */
  private tryPair(): void {
    const waiting: PoolPlayer[] = [];
    for (const p of this.players.values()) {
      if (p.state === "waiting") {
        waiting.push(p);
      }
    }
    // Fisher-Yates over a COPY: the pairing is fairness, not a secret, so the
    // platform RNG is enough and the map's own order is never mutated.
    for (let i = waiting.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [waiting[i], waiting[j]] = [waiting[j], waiting[i]];
    }
    while (waiting.length >= 2) {
      const a = waiting.shift() as PoolPlayer;
      const b = waiting.shift() as PoolPlayer;
      this.makePair(a, b);
    }
  }

  private makePair(a: PoolPlayer, b: PoolPlayer): void {
    const pairId = `pair${this.seq++}`;
    const deadlineAt = nowMs() + this.cfg.readyMs;
    const pair: Pair = { id: pairId, a: a.id, b: b.id, deadlineAt, timer: null, seating: false };
    a.state = "paired";
    a.pairId = pairId;
    b.state = "paired";
    b.pairId = pairId;
    this.pairs.set(pairId, pair);
    // Tell both waiters they are paired, then arm the window's own breaker.
    this.settleWaiters(a.id, { kind: "paired", pairId, deadlineAt });
    this.settleWaiters(b.id, { kind: "paired", pairId, deadlineAt });
    pair.timer = setTimeout(() => {
      const live = this.pairs.get(pairId);
      if (live !== undefined) {
        this.breakPair(live, "timeout");
      }
    }, this.cfg.readyMs);
    pair.timer.unref?.();
  }

  /**
   * Both players answered in time: create the table, seat them both, and hand
   * each ONLY their own session. The actor starts game 1 by itself once the
   * second seat is claimed, so no separate "start" step exists or is needed.
   */
  private async seatPair(pair: Pair): Promise<void> {
    const a = this.players.get(pair.a);
    const b = this.players.get(pair.b);
    if (a === undefined || b === undefined) {
      this.breakPair(pair, "gone");
      return;
    }
    if (pair.timer !== null) {
      clearTimeout(pair.timer);
      pair.timer = null;
    }
    // Mark the pair as being seated BEFORE the await, so the window-close
    // breaker (`tick`, the pair timer) and a concurrent `leave` refuse it.
    pair.seating = true;
    // Leave the pair in the map until the seats exist, so a concurrent
    // `ready`/`leave`/timer finds it and takes the guarded path; the delete
    // happens with the players' removal below.
    try {
      const { seatA, seatB } = await this.createSeatedTable(a, b);
      this.pairs.delete(pair.id);
      this.players.delete(a.id);
      this.players.delete(b.id);
      this.settleWaiters(a.id, { kind: "settled", seat: seatA, opponent: b.name });
      this.settleWaiters(b.id, { kind: "settled", seat: seatB, opponent: a.name });
    } catch {
      // A create failure is the coordinator's problem, not the players': put
      // them both back so they can try again rather than silently vanish.
      this.pairs.delete(pair.id);
      this.requeue(a);
      this.requeue(b);
      this.settleWaiters(a.id, { kind: "requeued" });
      this.settleWaiters(b.id, { kind: "requeued" });
    }
  }

  /** Create the table and seat both players, returning their own sessions. */
  private async createSeatedTable(
    a: PoolPlayer,
    b: PoolPlayer,
  ): Promise<{ seatA: SeatedSession; seatB: SeatedSession }> {
    if (getModule(this.cfg.game) === null) {
      throw new Error(`quick match needs a game module named "${this.cfg.game}"`);
    }
    // Seat 0 is the first-named player: the actor's `create` mints the codes
    // and seats the creator at seat 0, and the invite seats the opponent at
    // seat 1. `create` already ran `maybeStartGame`, which found seat 1 empty
    // and started nothing; the opponent's `enter` is what opens game 1.
    // The create body's clock fields are `number | undefined` (an absent field
    // stays absent - `NaN` is not "no bank"), while the pool's own config spells
    // "no value" as null; map nulls away rather than handing `create` a body
    // that means one thing to the route and another to the row.
    const bank = this.cfg.clock;
    const createClock =
      bank === null || bank === undefined
        ? undefined
        : {
            wMs: bank.wMs ?? undefined,
            bMs: bank.bMs ?? undefined,
            perMoveMs: bank.perMoveMs ?? undefined,
          };
    const { actor, session } = await createActor({
      game: this.cfg.game,
      variant: this.cfg.variant,
      format: "single",
      seriesLen: 1,
      sides: "random",
      clock: createClock,
      name: a.name,
      tableName: `${a.name} vs ${b.name}`,
    });
    const invite = inviteCodeOf(session.projection);
    if (invite === null) {
      throw new Error("quick match: the created table carried no invite code");
    }
    const second = await actor.enter({ code: invite, name: b.name });
    return {
      seatA: {
        poolId: a.id,
        name: a.name,
        seat: 0,
        tableId: actor.tableId,
        session: session as unknown as Record<string, unknown>,
        resume: session.code,
      },
      seatB: {
        poolId: b.id,
        name: b.name,
        seat: 1,
        tableId: actor.tableId,
        session: second as unknown as Record<string, unknown>,
        resume: second.code,
      },
    };
  }

  /**
   * Break a pair up and apply the owner's rules per player: one who ANSWERED
   * the check is returned to the pool, one who did not is removed.
   */
  private breakPair(pair: Pair, reason: BreakReason): void {
    if (!this.pairs.delete(pair.id)) {
      return;
    }
    if (pair.seating) {
      // The pair is mid-create: the seats are coming, so the players are not
      // requeued or removed. The create's own success/failure path settles them.
      return;
    }
    if (pair.timer !== null) {
      clearTimeout(pair.timer);
      pair.timer = null;
    }
    for (const pid of [pair.a, pair.b]) {
      const p = this.players.get(pid);
      if (p === undefined) {
        continue;
      }
      if (p.ready) {
        this.requeue(p);
        this.settleWaiters(pid, { kind: "requeued" });
      } else {
        this.players.delete(pid);
        this.settleWaiters(pid, { kind: "removed", reason });
      }
    }
  }

  /** Put a player back into the waiting queue and try to pair again. */
  private requeue(p: PoolPlayer): void {
    p.state = "waiting";
    p.pairId = null;
    p.ready = false;
    p.joinedAt = nowMs();
    this.tryPair();
  }

  /** Remove a player and answer their waiters. */
  private remove(id: string, _reason: BreakReason): void {
    this.players.delete(id);
    this.settleWaiters(id, { kind: "gone" });
  }

  /** Block one waiter for `timeoutMs`, answering with `idle` on timeout. */
  private blockFor(id: string, timeoutMs: number): Promise<WaitOutcome> {
    return new Promise<WaitOutcome>((resolve) => {
      const waiter: Waiter = { resolve };
      const list = this.waiters.get(id) ?? [];
      list.push(waiter);
      this.waiters.set(id, list);
      const timer = setTimeout(() => {
        this.dropWaiter(id, waiter);
        // `idle` never overwrites a stamped outcome: the timeout fired while
        // no state change arrived, and a later `settleWaiters` must still be
        // able to deliver the real news.
        resolve({ kind: "idle" });
      }, timeoutMs);
      timer.unref?.();
    });
  }

  /**
   * Stamp the player's slot with the outcome and answer every waiter of that
   * player. The stamp is what makes the news durable: a waiter that was
   * already gone (its client moved on) leaves the outcome for the next poll,
   * and a stamp already present is replaced by the newer state change.
   */
  private settleWaiters(id: string, outcome: WaitOutcome): void {
    this.pending.set(id, outcome);
    const list = this.waiters.get(id);
    if (list === undefined) {
      return;
    }
    this.waiters.delete(id);
    for (const w of list) {
      w.resolve(outcome);
    }
  }

  private dropWaiter(id: string, waiter: Waiter): void {
    const list = this.waiters.get(id);
    if (list === undefined) {
      return;
    }
    const i = list.indexOf(waiter);
    if (i >= 0) {
      list.splice(i, 1);
    }
    if (list.length === 0) {
      this.waiters.delete(id);
    }
  }
}

/** Read the invite code out of a create/enter projection's `codes` array. */
function inviteCodeOf(projection: Record<string, unknown>): string | null {
  const codes = Array.isArray(projection.codes) ? (projection.codes as Record<string, unknown>[]) : [];
  for (const c of codes) {
    if ((c.kind === "invite" || c.kind === "join") && typeof c.code === "string") {
      return c.code;
    }
  }
  return null;
}

// ---------------------------------------------------------------- the instance

/**
 * The process's one pool. Created from the environment at boot (`server.ts`
 * validates the knobs and calls `initLobby`); `getLobby` falls back to the
 * shipped defaults so a process that forgot to initialize still serves a
 * working pool rather than crashing every join.
 */
let POOL: MatchPool | null = null;

/** The shipped defaults: standard chess, no clock, the owner's ten seconds. */
export function defaultLobbyConfig(): LobbyConfig {
  const minutes = Number(process.env.NEWCHESS_LOBBY_CLOCK_MINUTES ?? 0);
  const clock =
    Number.isFinite(minutes) && minutes > 0
      ? { wMs: Math.trunc(minutes * 60_000), bMs: Math.trunc(minutes * 60_000), perMoveMs: null }
      : null;
  const readySeconds = Number(process.env.NEWCHESS_LOBBY_READY_SECONDS ?? 10);
  return {
    game: process.env.NEWCHESS_LOBBY_GAME ?? "chess",
    variant: process.env.NEWCHESS_LOBBY_VARIANT ?? "standard",
    clock,
    readyMs: (Number.isFinite(readySeconds) && readySeconds > 0 ? readySeconds : 10) * 1000,
  };
}

/** Boot the pool with an explicit configuration (the entry point's job). */
export function initLobby(cfg: LobbyConfig): void {
  POOL = new MatchPool(cfg);
}

/** The pool, creating the default one if nobody initialized it. */
export function getLobby(): MatchPool {
  if (POOL === null) {
    POOL = new MatchPool(defaultLobbyConfig());
  }
  return POOL;
}

/** The heartbeat's backstop pass: age out idle waiters, break dead windows. */
export function tickLobby(): void {
  getLobby().tick();
}

/** For the test suite: replace the pool outright. */
export function resetLobby(cfg: LobbyConfig): void {
  POOL = new MatchPool(cfg);
}
