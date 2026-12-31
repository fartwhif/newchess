// The quick-match pane: one pool, two buttons, and a coordinator that does
// everything in between.
//
// The flow is exactly the one the owner asked for:
//
//   join  ->  waiting in the pool
//   pair  ->  the coordinator matched you; press "I'm ready" within the window
//   ready ->  both answered in time and the game is starting
//   fail  ->  you did not answer in time and you are OUT of the pool; your
//             opponent, who DID answer, is back in the queue
//
// The client never computes the match and never knows the opponent's identity
// until they are seated: the server owns the pool, the random pairing and the
// ten-second window, and this pane only renders what the long-poll answers.
// The long-poll is re-armed by the client (one request in flight at a time,
// `idle` means "ask again"), so a pane that is being looked at rather than
// used spends no rate budget on a timer.

import { isApiError, lobbyJoin, lobbyLeave, lobbyReady, lobbyStatus, lobbyWait, type ApiResponse } from "./cmd.js";
import { byId, replaceText, show } from "./display.js";
import { decodeSession, type SessionPayload } from "./types.js";

/** The poll window one `wait` request asks for. The server caps it; this is
 *  what the client asks for, and `idle` (the window lapsing) re-arms. */
const WAIT_MS = 25_000;

/** How the pane reads the server's `wait` answer. */
type WaitAnswer =
  | { kind: "waiting" }
  | { kind: "paired"; deadlineAt: number }
  | { kind: "settled"; session: SessionPayload; seat: number; opponent: string; tableId: string; resume: string | null }
  | { kind: "requeued" }
  | { kind: "removed"; reason: string }
  | { kind: "gone" }
  | { kind: "idle" };

/** What the page hands back when the pane seats somebody. */
export interface LobbySeated {
  session: SessionPayload;
  seat: number;
  opponent: string;
  tableId: string;
  /** The resume code for the seat, when the server named one. */
  resume: string | null;
}

export interface LobbyHooks {
  /** The pair seated: the page adopts the session and shows the board. */
  onSeated(seated: LobbySeated): void;
  /** One status line for the pane's refusals, in the door's own voice. */
  onStatus(message: string, kind: "error" | "info"): void;
  onJoined?(): void;
  onPool?(waiting: number, paired: number): void;
  onPaired?(deadlineAt: number): void;
  onReady?(): void;
  onReadyFailed?(): void;
  onOutcome?(outcome: "requeued" | "removed" | "gone", reason?: string): void;
}

export class LobbyPane {
  private readonly statusLine: HTMLElement;
  /** The pool id the server handed this tab's join, null until it joins. */
  private poolId: string | null = null;
  private paired = false;
  /** The wait in flight, so the pane never has two of them. */
  private waiting = false;
  /** The join in flight, so a double press cannot mint two pool entries. */
  private joining = false;
  /** Set when the pane is torn down (the player was seated or left). */
  private stopped = true;
  private countdownTimer: number | undefined = undefined;
  private generation = 0;
  private readyDeadlineAt: number | null = null;
  private readonly hooks: LobbyHooks;

  constructor(hooks: LobbyHooks) {
    this.hooks = hooks;
    this.statusLine = mustGet("lobbyStatus");
    const join = byId("btnLobbyJoin");
    if (join) {
      join.addEventListener("click", () => {
        void this.join();
      });
    }
    const ready = byId("btnLobbyReady");
    if (ready) {
      ready.addEventListener("click", () => {
        void this.pressReady();
      });
    }
    const leave = byId("btnLobbyLeave");
    if (leave) {
      leave.addEventListener("click", () => {
        void this.leave();
      });
    }
    // The name box is a form field: Enter is the join press, the same way the
    // door's code box submits on Enter.
    const nameInput = byId("inpLobbyName");
    if (nameInput instanceof HTMLInputElement) {
      nameInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          void this.join();
        }
      });
    }
  }

  /** The pane came up: show the join button, nothing else. Every row in this
   *  pane ships hidden in the markup; `open` is the one place that decides which
   *  of them the pane's state earns. The pool census rides along: the join row's
   *  one open question is whether the queue is empty or already has somebody. */
  isOpen(): boolean {
    return !this.stopped;
  }

  open(): void {
    this.generation += 1;
    this.stopped = false;
    this.paired = false;
    this.readyDeadlineAt = null;
    show("lobbyJoinRow", true);
    show("lobbyReadyRow", false);
    replaceText(this.statusLine, "press join and wait - the coordinator pairs you at random");
    const nameInput = byId("inpLobbyName");
    if (nameInput instanceof HTMLInputElement) {
      nameInput.focus();
    }
    void this.census();
  }

  /**
   * The pool's shape, painted into the status line while the player is still
   * deciding: "the pool is empty - you would be the first" or "N in the queue,
   * M paired". A read that answers nothing (a refused or unreachable census)
   * leaves the shipped line alone, because a census is news, never a verdict.
   */
  private async census(): Promise<void> {
    const generation = this.generation;
    const res = await lobbyStatus();
    if (this.stopped || generation !== this.generation || isApiError(res)) {
      return;
    }
    const waiting = Number(res.waiting) || 0;
    const paired = Number(res.paired) || 0;
    this.hooks.onPool?.(waiting, paired);
    if (waiting === 0 && paired === 0) {
      replaceText(this.statusLine, "the pool is empty - join and you are the first in the queue");
    } else {
      replaceText(this.statusLine, `the pool has ${waiting} waiting and ${paired} paired - join to be paired`);
    }
  }

  /** Tear the pane down: no more polls, no more buttons. The pool id goes with
   *  it: a stopped pane that keeps its id would answer a second `stop` with a
   *  second leave, and a re-opened pane must not inherit the old queue place. */
  stop(): void {
    this.generation += 1;
    this.stopped = true;
    this.stopCountdown();
    this.readyDeadlineAt = null;
    const poolId = this.poolId;
    this.poolId = null;
    this.paired = false;
    if (poolId !== null) {
      void lobbyLeave(poolId);
    }
  }

  async join(name?: string): Promise<void> {
    if (this.joining) {
      return;
    }
    if (this.poolId !== null) {
      void this.poll();
      return;
    }
    this.joining = true;
    try {
      const nameInput = byId("inpLobbyName");
      const playerName = name !== undefined
        ? name.trim()
        : nameInput instanceof HTMLInputElement ? nameInput.value.trim() : "";
      if (playerName === "") {
        this.hooks.onStatus("set your player name - the quick match needs one", "error");
        return;
      }
      if (nameInput instanceof HTMLInputElement) {
        nameInput.value = playerName;
      }
      const generation = this.generation;
      const res = await lobbyJoin(playerName);
      if (generation !== this.generation || this.stopped) {
        if (!isApiError(res) && typeof res.poolId === "string" && res.poolId !== "") {
          void lobbyLeave(res.poolId);
        }
        return;
      }
      if (isApiError(res)) {
        this.hooks.onStatus(res.message, "error");
        return;
      }
      const poolId = typeof res.poolId === "string" ? res.poolId : "";
      if (poolId === "") {
        this.hooks.onStatus("the pool answered with something that is not a join", "error");
        return;
      }
      this.poolId = poolId;
      this.readyDeadlineAt = null;
      this.hooks.onJoined?.();
      show("lobbyJoinRow", false);
      show("lobbyReadyRow", false);
      replaceText(this.statusLine, "in the queue - waiting for the coordinator to pair you");
      void this.poll();
    } finally {
      this.joining = false;
    }
  }

  async pressReady(): Promise<void> {
    const poolId = this.poolId;
    if (poolId === null || !this.paired) {
      return;
    }
    if (this.readyDeadlineAt !== null && Date.now() >= this.readyDeadlineAt) {
      this.paired = false;
      this.readyDeadlineAt = null;
      this.stopCountdown();
      replaceText(this.statusLine, "the ready window closed - waiting for the coordinator");
      void this.poll();
      return;
    }
    // Paint the waiting state before the request resolves. The server does not
    // answer "you are ready yet"; the next `wait` is the only confirmation.
    this.hooks.onReady?.();
    const res = await lobbyReady(poolId);
    if (isApiError(res)) {
      this.hooks.onReadyFailed?.();
      this.hooks.onStatus(res.message, "error");
      return;
    }
    replaceText(this.statusLine, "ready - waiting for your opponent to answer");
  }

  private async leave(): Promise<void> {
    this.stop();
    show("lobbyJoinRow", true);
    show("lobbyReadyRow", false);
    replaceText(this.statusLine, "you left the queue");
  }

  /** One long-poll in flight at a time; `idle` re-arms, everything else acts. */
  private async poll(): Promise<void> {
    const poolId = this.poolId;
    if (poolId === null || this.stopped || this.waiting) {
      return;
    }
    const generation = this.generation;
    this.waiting = true;
    let res: ApiResponse;
    try {
      res = await lobbyWait(poolId, WAIT_MS);
    } finally {
      this.waiting = false;
    }
    if (this.stopped || generation !== this.generation || this.poolId !== poolId) {
      // A stop/reopen can happen while the old long-poll is still in flight.
      // Its answer belongs to the old generation; re-arm the new pool now that
      // the one-in-flight guard has been released.
      if (!this.stopped && this.poolId !== null && !this.waiting) {
        void this.poll();
      }
      return;
    }
    const answer = readWait(res);
    switch (answer.kind) {
      case "idle":
        void this.poll();
        return;
      case "waiting":
        replaceText(this.statusLine, "in the queue - waiting for the coordinator to pair you");
        void this.poll();
        return;
      case "paired":
        this.paired = true;
        this.readyDeadlineAt = answer.deadlineAt;
        this.hooks.onPaired?.(answer.deadlineAt);
        show("lobbyReadyRow", true);
        this.runCountdown(answer.deadlineAt);
        void this.poll();
        return;
      case "settled":
        this.seated(answer);
        return;
      case "requeued":
        this.paired = false;
        this.hooks.onOutcome?.("requeued");
        this.stopCountdown();
        show("lobbyReadyRow", false);
        replaceText(this.statusLine, "your opponent did not answer in time - you are back in the queue");
        void this.poll();
        return;
      case "removed":
        this.paired = false;
        this.poolId = null;
        this.readyDeadlineAt = null;
        this.hooks.onOutcome?.("removed", answer.reason);
        this.stopCountdown();
        show("lobbyReadyRow", false);
        show("lobbyJoinRow", true);
        replaceText(
          this.statusLine,
          "you did not press I'm ready in time, so you are out of the queue - press join to try again",
        );
        return;
      case "gone":
        this.paired = false;
        this.poolId = null;
        this.readyDeadlineAt = null;
        this.hooks.onOutcome?.("gone");
        this.stopCountdown();
        show("lobbyReadyRow", false);
        show("lobbyJoinRow", true);
        replaceText(this.statusLine, "the pool forgot you - press join to try again");
        return;
    }
  }

  /** The ten-second window, painted from the deadline the server named. The
   *  status line carries the countdown, so the pane has exactly one text node
   *  that changes while the check is open. */
  private runCountdown(deadlineAt: number): void {
    this.stopCountdown();
    const paint = (): void => {
      const left = Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000));
      replaceText(
        this.statusLine,
        left > 0
          ? `you are matched - press I'm ready (${left}s to answer)`
          : "the window closed - the coordinator is sorting this out",
      );
    };
    paint();
    this.countdownTimer = window.setInterval(paint, 500);
  }

  /** Stop the countdown. Every branch that leaves the paired state calls this,
   *  so a stale interval can never repaint over the news that replaced it. */
  private stopCountdown(): void {
    if (this.countdownTimer !== undefined) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = undefined;
    }
  }

  private seated(answer: Extract<WaitAnswer, { kind: "settled" }>): void {
    this.stopped = true;
    this.poolId = null;
    this.stopCountdown();
    this.hooks.onSeated({
      session: answer.session,
      seat: answer.seat,
      opponent: answer.opponent,
      tableId: answer.tableId,
      resume: answer.resume,
    });
  }
}

/** Read one `wait` answer into the pane's vocabulary. */
function readWait(res: ApiResponse): WaitAnswer {
  if (isApiError(res)) {
    // A refusal is not news about the player's place in the pool; the next
    // poll asks again (the server's own rate bucket answers a hammering loop).
    return { kind: "idle" };
  }
  const kind = typeof res.kind === "string" ? res.kind : "";
  if (kind === "paired") {
    return { kind: "paired", deadlineAt: Number(res.deadlineAt) || Date.now() + WAIT_MS };
  }
  if (kind === "settled") {
    const session = decodeSession(res.session);
    if (session === null) {
      return { kind: "gone" };
    }
    return {
      kind: "settled",
      session,
      seat: Number(res.seat) || 0,
      opponent: typeof res.opponent === "string" ? res.opponent : "",
      tableId: typeof res.tableId === "string" ? res.tableId : session.tableId,
      resume: typeof res.resume === "string" ? res.resume : null,
    };
  }
  if (kind === "requeued") {
    return { kind: "requeued" };
  }
  if (kind === "removed") {
    return { kind: "removed", reason: typeof res.reason === "string" ? res.reason : "" };
  }
  if (kind === "gone") {
    return { kind: "gone" };
  }
  if (kind === "waiting") {
    return { kind: "waiting" };
  }
  return { kind: "idle" };
}

function mustGet(id: string): HTMLElement {
  const el = byId(id);
  if (el === null) {
    throw new Error(`the page has no #${id} for the quick-match pane`);
  }
  return el;
}
