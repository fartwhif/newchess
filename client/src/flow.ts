import { byId, formatClock, replaceText, show } from "./display.js";
import {
  codesOf,
  colorOfSeat,
  runningClock,
  tableOf,
  type CommandOutcome,
  type Projection,
  type Seat,
  type TableInfo,
} from "./types.js";
import type { LobbySeated } from "./lobby.js";

export type FlowScreen = "menu" | "setup" | "queue" | "ready" | "match" | "result";
export type FlowOutcome = "requeued" | "removed" | "gone";

interface FlowState {
  screen: FlowScreen;
  setup: "friend" | "code" | "watch" | null;
  deadlineAt: number | null;
  pool: { waiting: number; paired: number } | null;
  joined: boolean;
  readyPressed: boolean;
  outcome: FlowOutcome | null;
  outcomeReason: string | null;
  intro: { mine: string; opponent: string } | null;
  result: ResultPaint | null;
  muted: boolean;
}

interface FlowHooks {
  onMode(mode: "quick" | "friend" | "code" | "watch"): void;
  onMatch?(active: boolean): void;
  onMenu(): void;
  onJoin(): void;
  onCancel(): void;
  onReady(): void;
  onRejoin(): void;
  onClassic(): void;
  command(type: string, fields?: Record<string, unknown>): Promise<CommandOutcome>;
  note(message: string, kind?: "error" | "info"): void;
}

interface Intro {
  mine: string;
  opponent: string;
}

interface ResultPaint {
  outcome: string;
  reason: string;
  series: string;
}

export class FlowController {
  private readonly hooks: FlowHooks;
  private readonly audio: AudioContext | null;
  private state: FlowState = {
    screen: "menu", setup: null, deadlineAt: null, pool: null, joined: false,
    readyPressed: false, outcome: null, outcomeReason: null, intro: null, result: null,
    muted: readMuted(),
  };
  private active = false;
  private lastProjection: Projection | null = null;
  private clockOffset = 0;
  private queueStartedAt: number | null = null;
  private countdown: number | undefined;
  private queueTimer: number | undefined;
  private introTimer: number | undefined;
  private clockTimer: number | undefined;
  private statusTimer: number | undefined;

  constructor(hooks: FlowHooks) {
    this.hooks = hooks;
    this.audio = makeAudio();
    this.wire();
    this.paint();
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.stopTimers();
      this.stopClock();
      this.status("", "info");
    }
    this.paint();
  }

  openMenu(): void {
    this.hooks.onMatch?.(false);
    this.stopTimers();
    this.stopClock();
    this.status("", "info");
    const previous = this.lastProjection;
    this.state = { ...this.state, screen: "menu", setup: null, deadlineAt: null, pool: null,
      joined: false, readyPressed: false, outcome: null, outcomeReason: null, intro: null, result: null };
    this.lastProjection = previous;
    this.queueStartedAt = null;
    this.paint();
    this.hooks.onMenu();
  }

  openSetup(setup: "friend" | "code" | "watch"): void {
    this.hooks.onMatch?.(false);
    this.stopTimers();
    this.stopClock();
    this.status("", "info");
    this.state = { ...this.state, screen: "setup", setup, deadlineAt: null, joined: false,
      readyPressed: false, outcome: null, outcomeReason: null, intro: null, result: null };
    this.paint();
    this.hooks.onMode(setup);
  }

  openQuick(): void {
    this.hooks.onMatch?.(false);
    this.stopTimers();
    this.stopClock();
    this.status("", "info");
    this.state = { ...this.state, screen: "queue", setup: null, deadlineAt: null, pool: null,
      joined: false, readyPressed: false, outcome: null, outcomeReason: null, intro: null, result: null };
    this.queueStartedAt = null;
    this.paint();
    this.hooks.onMode("quick");
  }

  /** The visible 3D queue form supplies the name used by the existing pane. */
  queueName(): string {
    const input = byId("inpFlowName");
    return input instanceof HTMLInputElement ? input.value.trim() : "";
  }

  /** A queue or match refusal belongs on the visible 3D surface, not only the
   *  hidden 2D note/door lines. */
  status(message: string, kind: "error" | "info" = "info"): void {
    if (this.statusTimer !== undefined) {
      clearTimeout(this.statusTimer);
      this.statusTimer = undefined;
    }
    const el = byId("flowStatus");
    replaceText(el, message);
    el?.classList.toggle("error", kind === "error");
    show("flowStatus", this.active && message.length > 0);
    if (!this.active || message.length === 0) return;
    const text = message;
    this.statusTimer = window.setTimeout(() => {
      this.statusTimer = undefined;
      const current = byId("flowStatus");
      if (current?.textContent === text) {
        replaceText(current, "");
        show("flowStatus", false);
      }
    }, kind === "error" ? 9000 : 4000);
  }

  readyFailed(): void {
    this.state.readyPressed = false;
    this.paint();
  }

  markJoined(): void {
    this.state.joined = true;
    this.state.outcome = null;
    this.state.outcomeReason = null;
    this.queueStartedAt ??= Date.now();
    this.startQueueTimer();
    this.paint();
  }

  setPool(pool: { waiting: number; paired: number }): void {
    this.state.pool = pool;
    this.paint();
  }

  paired(deadlineAt: number): void {
    this.stopQueueTimer();
    this.stopClock();
    this.state = { ...this.state, screen: "ready", deadlineAt, joined: true,
      readyPressed: false, outcome: null, outcomeReason: null, intro: null, result: null };
    this.paint();
    this.startCountdown(deadlineAt);
    this.sound();
    navigator.vibrate?.([80, 40, 80]);
    document.title = "Ready to play - New Chess";
  }

  markReady(): void {
    this.state.readyPressed = true;
    this.paint();
    this.sound();
  }

  queued(outcome: FlowOutcome, reason: string | null = null): void {
    this.stopCountdown();
    this.stopClock();
    this.clearIntro();
    this.state = { ...this.state, screen: "queue", deadlineAt: null,
      joined: outcome === "requeued", readyPressed: false, outcome, outcomeReason: reason,
      intro: null, result: null };
    this.queueStartedAt = outcome === "requeued" ? Date.now() : null;
    this.paint();
    if (outcome === "requeued") this.startQueueTimer();
  }

  seated(seated: LobbySeated): void {
    const projection = seated.session.projection;
    const table = tableOf(projection);
    const mine = seated.seat === 0 || seated.seat === 1 ? table.seatNames[seated.seat] ?? "You" : "You";
    this.match(projection, { mine, opponent: seated.opponent || "Opponent" });
  }

  match(projection: Projection, intro?: Intro | null): void {
    this.hooks.onMatch?.(true);
    this.stopCountdown();
    this.stopQueueTimer();
    this.stopClock();
    this.clearIntro();
    this.status("", "info");
    this.lastProjection = projection;
    const table = tableOf(projection);
    this.clockOffset = Date.now() - (Number(table.serverTime) || Date.now());
    const mine = projection.mySeat === 0 || projection.mySeat === 1 ? table.seatNames[projection.mySeat] : null;
    const other = projection.mySeat === 0 ? 1 : projection.mySeat === 1 ? 0 : null;
    const opponent = other === null ? null : table.seatNames[other];
    const nextIntro = intro === null ? null : intro ?? (mine && opponent ? { mine, opponent } : null);
    const result = resultPaint(projection, table);
    this.state = { ...this.state, screen: result === null ? "match" : "result", setup: null,
      deadlineAt: null, joined: false, readyPressed: false, outcome: null, outcomeReason: null,
      intro: nextIntro, result };
    this.paint();
    this.paintClocks();
    this.paintOffer();
    this.paintResume();
    if (nextIntro !== null) this.scheduleIntro();
    if (this.active) this.startClock();
  }

  render(projection: Projection): void {
    if (!this.active) return;
    if (this.lastProjection === null) {
      this.match(projection);
      return;
    }
    const table = tableOf(projection);
    if (this.state.screen === "menu" || this.state.screen === "setup" || this.state.screen === "queue" || this.state.screen === "ready") {
      this.lastProjection = projection;
      this.clockOffset = Date.now() - (Number(table.serverTime) || Date.now());
      return;
    }
    this.clockOffset = Date.now() - (Number(table.serverTime) || Date.now());
    this.lastProjection = projection;
    const result = resultPaint(projection, table);
    if (result !== null) {
      this.stopCountdown();
      this.stopQueueTimer();
      this.stopClock();
      this.clearIntro();
      this.state = { ...this.state, screen: "result", intro: null, result };
    } else if (this.state.screen === "result") {
      this.clearIntro();
      this.state = { ...this.state, screen: "match", intro: null, result: null };
    }
    this.paint();
    this.paintClocks();
    this.paintOffer();
    this.paintResume();
    this.startClock();
  }

  toggleMute(): void {
    this.state.muted = !this.state.muted;
    writeMuted(this.state.muted);
    this.paint();
  }

  dispose(): void {
    this.stopTimers();
    this.stopClock();
    void this.audio?.close();
  }

  private wire(): void {
    on("btnFlowMenu", () => this.openMenu());
    on("btnFlowResumeMatch", () => {
      if (this.lastProjection) this.match(this.lastProjection, null);
    });
    on("btnFlowQuick", () => this.openQuick());
    on("btnFlowFriend", () => this.openSetup("friend"));
    on("btnFlowCode", () => this.openSetup("code"));
    on("btnFlowWatch", () => this.openSetup("watch"));
    on("btnFlowBack", () => this.openMenu());
    on("btnFlowJoin", () => this.hooks.onJoin());
    on("btnFlowCancel", () => this.hooks.onCancel());
    on("btnFlowReady", () => {
      this.hooks.onReady();
      this.sound();
    });
    on("btnFlowRejoin", () => {
      this.openQuick();
      this.hooks.onRejoin();
    });
    on("btnFlowSkipIntro", () => {
      this.clearIntro();
      this.state.intro = null;
      this.paint();
    });
    on("btnFlowClassic", () => this.hooks.onClassic());
    on("btnFlowMenuClassic", () => this.hooks.onClassic());
    on("btnFlowReadyBack", () => this.hooks.onCancel());
    on("btnFlowResultMenu", () => this.openMenu());
    on("btnFlowRematch", () => {
      void this.hooks.command("propose", { kind: "rematch" })
        .then((outcome) => {
          if (!outcome.ok) this.hooks.note(outcome.message, "error");
        });
    });
    on("btnFlowAccept", () => void this.answerOffer(true));
    on("btnFlowDecline", () => void this.answerOffer(false));
    on("btnFlowMute", () => this.toggleMute());
    on("btnFlowMenuMute", () => this.toggleMute());
    on("btnFlowIntermissionReady", () => {
      void this.hooks.command("ready").then((outcome) => {
        if (!outcome.ok) this.hooks.note(outcome.message, "error");
      });
    });
  }

  private async answerOffer(accept: boolean): Promise<void> {
    const projection = this.lastProjection;
    if (!projection) return;
    const tableOffer = tableOf(projection).offer;
    const proposal = projection.proposals?.find((item) => !item.mine);
    const proposalId = tableOffer ? tableOffer.id : proposal?.proposalId;
    if (!proposalId) return;
    const outcome = await this.hooks.command("respond", { proposalId, accept });
    if (!outcome.ok) this.hooks.note(outcome.message, "error");
  }

  private startCountdown(deadlineAt: number): void {
    this.stopCountdown();
    const paint = (): void => {
      const left = Math.max(0, deadlineAt - Date.now());
      replaceText(byId("flowReadyCountdown"), left > 0 ? `${Math.ceil(left / 1000)}s` : "closing");
      byId("flowReadyRing")?.style.setProperty("--ready-progress", String(Math.max(0, Math.min(1, left / 10000))));
      show("flowReadyButton", left > 0 && !this.state.readyPressed);
    };
    paint();
    this.countdown = window.setInterval(paint, 200);
  }

  private stopCountdown(): void {
    if (this.countdown !== undefined) clearInterval(this.countdown);
    this.countdown = undefined;
  }

  private startQueueTimer(): void {
    this.stopQueueTimer();
    const paint = (): void => {
      const elapsed = this.queueStartedAt === null ? 0 : Math.max(0, Date.now() - this.queueStartedAt);
      replaceText(byId("flowQueueWaited"), elapsed > 0 ? `waited ${formatClock(elapsed)}` : "waiting");
    };
    paint();
    this.queueTimer = window.setInterval(paint, 500);
  }

  private stopQueueTimer(): void {
    if (this.queueTimer !== undefined) clearInterval(this.queueTimer);
    this.queueTimer = undefined;
  }

  private stopTimers(): void {
    this.stopCountdown();
    this.stopQueueTimer();
    this.clearIntro();
  }

  private clearIntro(): void {
    if (this.introTimer !== undefined) clearTimeout(this.introTimer);
    this.introTimer = undefined;
  }

  private scheduleIntro(): void {
    this.clearIntro();
    this.introTimer = window.setTimeout(() => {
      this.state.intro = null;
      this.introTimer = undefined;
      this.paint();
    }, 1800);
  }

  private startClock(): void {
    if (this.clockTimer !== undefined || !this.active) return;
    this.clockTimer = window.setInterval(() => this.paintClocks(), 250);
  }

  private stopClock(): void {
    if (this.clockTimer !== undefined) clearInterval(this.clockTimer);
    this.clockTimer = undefined;
  }

  private paint(): void {
    const state = this.state;
    document.body.classList.toggle("flow-active", this.active);
    if (this.active) document.body.dataset.flowScreen = state.screen;
    else delete document.body.dataset.flowScreen;
    const visible = this.active && state.screen !== "setup"
      && ((state.screen !== "match" && state.screen !== "result") || this.lastProjection !== null);
    show("flowPane", visible);
    show("flowMenu", this.active && state.screen === "menu");
    show("btnFlowResumeMatch", this.active && state.screen === "menu" && this.lastProjection !== null);
    show("flowQueue", this.active && state.screen === "queue");
    show("flowReady", this.active && state.screen === "ready");
    show("flowMatch", this.active && (state.screen === "match" || state.screen === "result"));
    show("flowIntro", this.active && state.screen === "match" && state.intro !== null);
    show("flowResult", this.active && state.screen === "result");
    const intermission = this.lastProjection ? tableOf(this.lastProjection).intermission : false;
    const canReady = this.lastProjection?.myRole === "player"
      && (this.lastProjection.mySeat === 0 || this.lastProjection.mySeat === 1);
    show("btnFlowIntermissionReady", this.active && canReady && intermission && (state.screen === "match" || state.screen === "result"));
    show("flowQueueJoin", this.active && state.screen === "queue" && !state.joined && state.outcome === null);
    show("flowQueueCancel", this.active && state.screen === "queue" && state.joined);
    show("flowRejoin", this.active && state.screen === "queue" && (state.outcome === "removed" || state.outcome === "gone"));
    show("flowReadyButton", this.active && state.screen === "ready" && !state.readyPressed && (state.deadlineAt === null || state.deadlineAt > Date.now()));
    show("flowReadyPressed", this.active && state.screen === "ready" && state.readyPressed);
    const flowStatus = byId("flowStatus");
    show("flowStatus", this.active && (flowStatus?.textContent?.trim() ?? "") !== "");
    const seated = this.lastProjection?.myRole === "player"
      && (this.lastProjection.mySeat === 0 || this.lastProjection.mySeat === 1);
    const finishedSeries = this.lastProjection !== null && tableOf(this.lastProjection).seriesResult !== null;
    show("btnFlowRematch", seated && finishedSeries && state.screen === "result" && !intermission);
    replaceText(byId("flowMuteLabel"), state.muted ? "sound off" : "sound on");
    replaceText(byId("flowMenuMuteLabel"), state.muted ? "sound off" : "sound on");
    replaceText(byId("flowPool"), state.pool ? `${state.pool.waiting} waiting · ${state.pool.paired} paired` : "");
    replaceText(byId("flowOutcome"), outcomeText(state.outcome, state.outcomeReason));
    if (state.result) {
      replaceText(byId("flowResultOutcome"), state.result.outcome);
      replaceText(byId("flowResultReason"), state.result.reason);
      replaceText(byId("flowResultSeries"), state.result.series);
    }
    if (state.intro) {
      replaceText(byId("flowVersusMine"), state.intro.mine);
      replaceText(byId("flowVersusOpponent"), state.intro.opponent);
    }
  }

  private paintClocks(): void {
    const projection = this.lastProjection;
    if (!projection || !this.active || (this.state.screen !== "match" && this.state.screen !== "result")) {
      show("flowClocks", false);
      return;
    }
    const table = tableOf(projection);
    const configured = table.clocks;
    const bank = projection.clocks ?? (configured !== null
      && typeof configured.wMs === "number" && typeof configured.bMs === "number"
      ? { w: configured.wMs, b: configured.bMs }
      : null);
    if (bank === null) {
      show("flowClocks", false);
      return;
    }
    const live = runningClock(projection, Date.now() + this.clockOffset);
    const white = live ? live.w : bank.w;
    const black = live ? live.b : bank.b;
    for (const seat of [0, 1] as Seat[]) {
      const color = colorOfSeat(projection, seat);
      if (!color) continue;
      const name = table.seatNames[seat] ?? `Seat ${seat === 0 ? "A" : "B"}`;
      const clock = color === "white" ? byId("flowClockWhite") : byId("flowClockBlack");
      const label = color === "white" ? byId("flowNameWhite") : byId("flowNameBlack");
      replaceText(label, name);
      replaceText(clock, formatClock(color === "white" ? white : black));
      const remaining = live?.side === color ? live.ms : color === "white" ? white : black;
      clock?.classList.toggle("flow-low-time", remaining < 30000);
    }
    show("flowClocks", true);
  }

  private paintOffer(): void {
    const projection = this.lastProjection;
    if (!projection || !this.active || (this.state.screen !== "match" && this.state.screen !== "result")) {
      show("flowOffer", false);
      return;
    }
    const table = tableOf(projection);
    const tableOffer = table.offer;
    const proposal = projection.proposals?.find((item) => !item.mine);
    const mineProposal = projection.proposals?.find((item) => item.mine);
    const offer = tableOffer ?? proposal ?? mineProposal;
    if (!offer) {
      show("flowOffer", false);
      return;
    }
    const mine = "mine" in offer ? offer.mine === true : false;
    const name = table.seatNames[offer.bySeat] ?? "Your opponent";
    replaceText(byId("flowOfferText"), mine ? `You offered ${offerLabel(offer.kind, offer.arg)}` : `${name} offered ${offerLabel(offer.kind, offer.arg)}`);
    const seated = projection.myRole === "player" && (projection.mySeat === 0 || projection.mySeat === 1);
    show("flowOfferActions", !mine && seated);
    show("flowOffer", true);
  }

  private paintResume(): void {
    const projection = this.lastProjection;
    let code: string | null = null;
    if (projection?.myRole === "player" && (projection.mySeat === 0 || projection.mySeat === 1)) {
      code = codesOf(projection).find((entry) => entry.kind === "resume" && entry.seat === projection.mySeat)?.code ?? null;
    }
    replaceText(byId("flowResume"), code ? `resume code: ${code}` : "");
    show("flowResume", Boolean(code) && this.active && (this.state.screen === "match" || this.state.screen === "result"));
  }

  private sound(): void {
    if (this.state.muted || !this.audio) return;
    void this.audio.resume();
    const oscillator = this.audio.createOscillator();
    const gain = this.audio.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 660;
    gain.gain.setValueAtTime(0.08, this.audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, this.audio.currentTime + 0.18);
    oscillator.connect(gain);
    gain.connect(this.audio.destination);
    oscillator.start();
    oscillator.stop(this.audio.currentTime + 0.18);
  }
}

function resultPaint(projection: Projection, table: TableInfo): ResultPaint | null {
  // A watcher has no rematch or ready action to collect. Keep the completed
  // projection on the non-blocking match screen instead of reopening a modal
  // result over the board on every projection update. The console's Game panel
  // still exposes the watcher's status and result details.
  if (projection.myRole === "watcher") return null;
  const series = table.seriesResult;
  if (series) {
    return { outcome: seriesOutcome(table), reason: series.reason, series: `${table.wins[0]} - ${table.wins[1]}` };
  }
  if (!projection.result) return null;
  const game = projection.result;
  return { outcome: gameOutcome(projection), reason: game.reason, series: `${table.wins[0]} - ${table.wins[1]}` };
}

function outcomeText(outcome: FlowOutcome | null, reason: string | null): string {
  if (outcome === "requeued") return "Your opponent did not answer in time. You are back in the queue.";
  if (outcome === "removed") return reason === "left" ? "Your opponent left the ready check." : "The ready window closed. You left the queue.";
  if (outcome === "gone") return "This queue entry is no longer available.";
  return "";
}

function gameOutcome(projection: Projection): string {
  const result = projection.result;
  if (!result || result.winnerSeat === null) return "Draw";
  const table = tableOf(projection);
  return `${table.seatNames[result.winnerSeat] ?? `Seat ${result.winnerSeat === 0 ? "A" : "B"}`} wins`;
}

function seriesOutcome(table: TableInfo): string {
  const series = table.seriesResult;
  if (!series || series.winnerSeat === null) return "Series drawn";
  return `${table.seatNames[series.winnerSeat] ?? "Player"} wins the series`;
}

function offerLabel(kind: string, arg?: Record<string, unknown>): string {
  if (kind === "draw") return "a draw";
  if (kind === "takeback") {
    const plies = Number(arg?.plies ?? 0);
    return plies > 0 ? `to take back ${plies} ${plies === 1 ? "move" : "moves"}` : "to take back the last moves";
  }
  if (kind === "extend" || kind === "shorten") {
    const minutes = Math.round(Number(arg?.ms ?? 0) / 60000);
    return minutes > 0 ? `${kind} the clocks by ${minutes} ${minutes === 1 ? "minute" : "minutes"}` : kind;
  }
  if (kind === "endSeries") return "to end the series here";
  if (kind === "rematch") return "a rematch";
  return kind;
}

function on(id: string, fn: () => void): void {
  byId(id)?.addEventListener("click", fn);
}

function readMuted(): boolean {
  try {
    return sessionStorage.getItem("newchess-muted") === "1";
  } catch {
    return false;
  }
}

function writeMuted(muted: boolean): void {
  try {
    sessionStorage.setItem("newchess-muted", muted ? "1" : "0");
  } catch {
  }
}

function makeAudio(): AudioContext | null {
  const AudioCtor = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;
  try {
    return new AudioCtor();
  } catch {
    return null;
  }
}
