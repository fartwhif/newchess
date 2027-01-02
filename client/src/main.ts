// The page: the route, the two transports, and the one belief every panel renders.
//
// Routing first, in the order the credential discipline requires.
//
// `GET /w/<watchCode>` is the only server route that puts a credential in a URL,
// and the server answers it with this same page plus unfurl metadata. A path of
// that shape therefore means *watch*: no `enter`, no token, nothing in storage, an
// SSE stream authorized by the public code alone.
//
// A fragment (`#code=...`) means *this link was meant to seat somebody*: the code
// comes out of the fragment, the fragment is stripped from the history entry at
// once (a resume code must never live in `location`), and the door runs its
// preview so the player presses one verb instead of retyping.
//
// A session token in `sessionStorage` - the one item this client stores - means
// *come back where you were*: `hello` with the last seq this tab applied per
// stream, which is how a reload, a laptop waking, or a container restart resumes
// without duplicating a single event.
//
// Otherwise, the front door.
//
// One belief, many sources. The projection a session response carries, the one a
// command ack carries, a fold of a committed `game.move` payload (so an opponent's
// ply paints the moment its push lands), and a server-folded projection from
// `/w/<code>/view?seq=` (a scrub) all arrive at the same field, and every panel
// renders that one object. The fold is a *recording*, not a re-derivation: it
// applies what the payload says the move did and never decides legality. After a
// fold an authoritative projection is asked for - `ping` for a seated player,
// `view?seq=` for a watcher - because `status` is a sentence the server composes,
// and `legalTargets` is the one thing an event payload does not carry.

import { FocusCursor, registerFormControls, registerSquare } from "./a11y.js";
import { BoardController } from "./board.js";
import { Bot } from "./bot.js";
import { enterCode, fetchGames, hello, isApiError, newCmdId, sendCmd, streamUrl, viewAt, wsUrl } from "./cmd.js";
import { decodeAnyCode, explainCode, isWatchCode, normCode } from "./codes.js";
import { BoardView, byId, replaceText, setText, show } from "./display.js";
import { Console3D } from "./console3d.js";
import { toggleHelp } from "./help.js";
import { ENVIRONMENTS, environmentFromPermutation, readStoredPreference, sceneUrlFromPermutation, writeStoredPreference, type EnvironmentId } from "./environment.js";
import type { Board3D } from "./board3d.js";
import { namePermutationForTableName, type NamePermutation } from "./names.js";
import { Door, fillVariants, setDoorStatus, type DoorResult } from "./door.js";
import { startGamepad } from "./gamepad.js";
import { initHelp } from "./help.js";
import { LobbyPane, type LobbySeated } from "./lobby.js";
import { FlowController } from "./flow.js";
import { wireKeys } from "./keys.js";
import { MoveBar } from "./movebar.js";
import { TablesView } from "./live.js";
import { HistoryPanel, foldEventInto } from "./history.js";
import { foldTableEvent } from "./results.js";
import { PromotionPicker } from "./promotion.js";
import { asStyle } from "./personality.js";
import { SharePanel } from "./share.js";
import { wireScanner } from "./scanner.js";
import { openStream, type StreamHandle } from "./sse.js";
import { SidePanel, toggleFullscreen } from "./view.js";
import { WatchDelay } from "./watch.js";
import { connectSocket, type Frame, type WsSession } from "./ws.js";
import {
  codesOf,
  decodeSession,
  freeSeatOf,
  streamIdFor,
  streamIdFromLabel,
  tableOf,
  tableStreamId,
  type Client,
  type CommandOutcome,
  type Projection,
  type Seat,
  type SessionInfo,
  type SessionPayload,
  type StreamEvent,
} from "./types.js";

/** The one item this client stores: where to get back to, plus its proof. */
interface Stored {
  token: string;
  tableId: string;
  /** `watch` for a spectator: no token, the code in the address is the door. */
  kind: "resume" | "watch";
  /** The code this tab holds, kept so a takeover or an expiry is one press to undo. */
  code: string | null;
}

/**
 * The auto player's own seat, kept across a reload. The bot is a SEPARATE client
 * with its own session (its own token, its own table), so it cannot ride the
 * human's `Stored` item above - and on a reload the human's session is restored by
 * `bootStored` while the bot would otherwise simply vanish, leaving its seat
 * claimed but nobody driving it. This is that missing half: the token and table of the
 * seat the bot is in, plus the config it was started with (name, seed, style), so a
 * reload can hand them back and the bot RESUMES (a `hello`) instead of trying to
 * re-claim an invite the seat has already spent. A separate key, because the two
 * sessions are independent and either can end without the other.
 */
interface StoredBot {
  token: string;
  tableId: string;
  name: string;
  seed: number;
  style: string;
  llamaDifficulty: string;
}

const BOT_STORE_KEY = "newchess-bot";

function loadStoredBot(): StoredBot | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(BOT_STORE_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const s = parsed as Record<string, unknown>;
    if (typeof s.token !== "string" || typeof s.tableId !== "string") {
      return null;
    }
    return {
      token: s.token,
      tableId: s.tableId,
      name: typeof s.name === "string" && s.name.trim() ? s.name : "Auto",
      seed: typeof s.seed === "number" && Number.isInteger(s.seed) && s.seed >= 0 ? s.seed : 0,
      style: typeof s.style === "string" ? s.style : "blind",
      llamaDifficulty: typeof s.llamaDifficulty === "string" ? s.llamaDifficulty : "hard",
    };
  } catch {
    return null;
  }
}

const STORE_KEY = "newchess";

function loadStored(): Stored | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(STORE_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const s = parsed as Record<string, unknown>;
    if (typeof s.token !== "string" || typeof s.tableId !== "string") {
      return null;
    }
    return {
      token: s.token,
      tableId: s.tableId,
      kind: s.kind === "watch" ? "watch" : "resume",
      code: typeof s.code === "string" ? s.code : null,
    };
  } catch {
    return null;
  }
}

/** `table.expired` is the one push the server sends with a `tableId` in it. */
function expiredFrame(frame: Frame): string | null {
  if (frame.type !== "table.expired") {
    return null;
  }
  const payload = (frame.payload ?? {}) as Record<string, unknown>;
  return typeof payload.tableId === "string" ? payload.tableId : "";
}

class Page implements Client {
  private readonly board: BoardView;
  private board3d: Board3D | null = null;
  private mode3d = false;
  private start3d = false;
  private fallbackNotified = false;
  private viewGeneration = 0;
  private environmentId: EnvironmentId = "wood";
  private readonly picker: PromotionPicker;
  private readonly boardCtl: BoardController;
  private readonly panel: SidePanel;
  private readonly share: SharePanel;
  private readonly history: HistoryPanel;
  private readonly delay: WatchDelay;
  private readonly door: Door;
  /** The tables page: the directory's proper destination, shown on `/tables`. */
  private readonly tables: TablesView;
  /** The quick-match pane: the pool's two buttons and its long-poll. */
  private readonly lobby: LobbyPane;
  private readonly flow: FlowController;
  private readonly console: Console3D;
  /** The interface layer: one focus cursor over the page's real elements, the
   *  typed-move bar over the board, and the one keydown listener. Built in
   *  the constructor (after the panels exist) and wired in `boot`. */
  private readonly focus: FocusCursor;
  private readonly movebar: MoveBar;

  private belief: Projection | null = null;
  private info: SessionInfo | null = null;
  /** Highest seq applied per stream, which is what `hello {lastSeen}` resumes from. */
  private lastSeen: Record<string, number> = {};
  private socket: WsSession | null = null;
  /** The game number the socket's handshake named, so a new game re-registers. */
  private wsGame = -1;
  private sse: StreamHandle[] = [];
  private sseGame = -1;
  /** An explicit replay link keeps its game when the table stream says otherwise. */
  private requestedGame: number | null = null;
  private scrub = false;
  /** Has this tab's resume code ever been copied? Drives the leave-the-tab nag. */
  private resumeCopied = false;
  private bot: Bot | null = null;
  private botSocket: WsSession | null = null;
  private refreshTimer: number | undefined = undefined;
  private booted = false;
  private doorHooks = {
    onEnter: (result: DoorResult) => {
      this.startSession(result);
    },
    onStatus: (message: string, kind: "error" | "info") => {
      setDoorStatus(message, kind);
      if (this.mode3d) this.console.setupStatus(message, kind);
    },
    onNamePermutation: (permutation: NamePermutation) => {
      this.setEnvironment(environmentFromPermutation(permutation).id);
    },
    onTableNameChange: (name: string) => {
      this.board3d?.setBackgroundUrl(sceneUrlFromPermutation(namePermutationForTableName(name)));
    },
  };

  constructor() {
    this.board = new BoardView("board", "boardLabels");
    this.start3d = readStoredPreference("newchess-view") === "3d";
    const savedEnvironment = readStoredPreference("newchess-environment") as EnvironmentId | null;
    this.environmentId = ENVIRONMENTS.some((environment) => environment.id === savedEnvironment)
      ? savedEnvironment as EnvironmentId
      : this.environmentId;
    this.focus = new FocusCursor();
    // The board leaves its last move on the cursor as the cold-start resume
    // point: a direction press from a cold cursor walks on from the square
    // just played instead of the top-left corner.
    this.board.setFocus(this.focus);
    this.picker = new PromotionPicker("promotionPicker", "pickSquares", this.focus);
    this.panel = new SidePanel(this);
    this.share = new SharePanel(this);
    this.history = new HistoryPanel(this);
    this.delay = new WatchDelay("delaySelect", () => this.paintDelayLine());
    this.boardCtl = new BoardController(this, this.board, this.picker, this.focus);
    this.movebar = new MoveBar(this.boardCtl, () => this.belief, this.focus, (message, kind) => this.note(message, kind));
    this.door = new Door(this.doorHooks);
    this.tables = new TablesView();
    this.console = new Console3D(this.focus, {
      classic: () => {
        if (this.mode3d) void this.toggleViewMode();
      },
      menu: () => this.flow.openMenu(),
      move: () => this.movebar.open(),
      closeMove: () => this.movebar.close(),
      flip: () => this.boardCtl.toggleFlip(),
      replay: (open) => this.history.setOpen(open),
      share: (open) => this.share.setOpen(open),
      help: () => toggleHelp(document.activeElement instanceof HTMLElement ? document.activeElement : null),
      fullscreen: () => void toggleFullscreen(),
      mute: () => this.flow.toggleMute(),
    });
    this.flow = new FlowController({
      onMode: (mode) => this.openFlowMode(mode),
      onMenu: () => {
        this.console.close();
        this.lobby.stop();
        this.openFlowMenu();
      },
      onMatch: (active) => {
        this.console.close();
        this.board3d?.setIdle(!active);
      },
      onJoin: () => this.joinFlowQueue(),
      onCancel: () => {
        this.lobby.stop();
        this.flow.openMenu();
      },
      onReady: () => this.readyFlowQueue(),
      onRejoin: () => this.joinFlowQueue(),
      onClassic: () => {
        if (this.mode3d) void this.toggleViewMode();
      },
      command: (type, fields) => this.command(type, fields),
      note: (message, kind) => this.note(message, kind),
    });
    this.lobby = new LobbyPane({
      onSeated: (seated: LobbySeated) => {
        this.lobbySeated(seated);
      },
      onStatus: (message, kind) => {
        setDoorStatus(message, kind);
        if (this.mode3d) this.console.setupStatus(message, kind);
      },
      onReadyFailed: () => this.flow.readyFailed(),
      onJoined: () => this.flow.markJoined(),
      onPool: (waiting, paired) => this.flow.setPool({ waiting, paired }),
      onPaired: (deadlineAt) => this.flow.paired(deadlineAt),
      onReady: () => this.flow.markReady(),
      onOutcome: (outcome, reason) => this.flow.queued(outcome, reason ?? null),
    });
  }

  // ------------------------------------------------------------- Client impl

  projection(): Projection | null {
    return this.belief;
  }

  session(): SessionInfo | null {
    return this.info;
  }

  scrubbing(): boolean {
    return this.scrub;
  }

  markCopied(): void {
    this.resumeCopied = true;
  }

  followHead(): void {
    this.scrub = false;
    this.board3d?.snap();
    this.render();
    // A scrub replaced the belief with a projection the server folded to a past
    // seq, so coming back to live is not a repaint of what is already in hand: the
    // head projection has to be re-read, or *Live* leaves the scrubbed board under
    // a seq line that says head.
    this.refreshAuthoritative();
  }

  note(message: string, kind: "error" | "info" = "info"): void {
    if (this.mode3d) {
      this.flow.status(message, kind);
    }
    const el = byId("noteLine");
    if (!el) {
      return;
    }
    replaceText(el, message);
    el.classList.toggle("error", kind === "error");
    show("noteLine", message.length > 0);
    if (kind === "error") {
      // A refusal is worth reading, not worth wearing: it clears itself unless
      // something newer has already replaced it.
      window.setTimeout(() => {
        if (el.textContent === message) {
          show("noteLine", false);
        }
      }, 9000);
    }
  }

  /**
   * Adopt a projection a panel fetched itself, and say whether it shows a past
   * point: `pastPoint` is what raises the scrub flag, so the flag follows the
   * board instead of being a second fact each caller has to remember to set. A
   * projection folded from the log is a scrub; a command ack's is the head.
   *
   * Nothing else is carried over except `codes`, which a scrub read never returns
   * (`viewAt` answers no credentials) and which belong to the session, not to the
   * point in the log being shown.
   *
   * The perspective is NOT carried, on purpose. The scrub read carries this tab's
   * own bearer (`history.scrubTo`), so the server folds it with this seat's colour
   * and this seat's status sentence - and in a series with alternating sides, the
   * colour the fold names is the one this seat held in THAT game, which a carry
   * from the live belief could not know. When the server answers as a watcher
   * anyway, it is because this tab's credential no longer resolves at this table -
   * taken over, rotated, or run out its idle window - and a tab in that state
   * genuinely is not sitting in the chair, so "spectator" and white-below are the
   * honest report rather than a lie to polish.
   *
   * `scrub` is the reason the flag matters: while a past point is on screen a click
   * must not become a move (it would be played against the head, not the shown
   * position), a head refresh must not overwrite the scrubbed board, the move list
   * must not slide its own cursor out from under the slider, and *Live* must exist
   * as the way back.
   */
  applyProjection(p: Projection, pastPoint = false): void {
    this.board3d?.snap();
    const carry = this.belief;
    const next: Projection = { ...p };
    if (next.codes === undefined && carry?.codes) {
      next.codes = carry.codes;
    }
    this.scrub = pastPoint;
    this.belief = next;
    this.render();
  }

  /**
   * One command, over whichever transport is live, with a `cmdId` a retry reuses.
   *
   * The socket is preferred when it is open: no extra round trip and no second
   * HTTP request. A socket that dies between the click and the answer is not a
   * failure, it is the HTTP fallback's cue, and because the id travels on both
   * paths the server's idempotency makes them indistinguishable in the log: a
   * command that was committed before the socket died comes back with its
   * original ack and `replayed`, not as a second event.
   */
  async command(type: string, fields: Record<string, unknown> = {}): Promise<CommandOutcome> {
    const info = this.info;
    if (!info) {
      return { ok: false, code: "unknown_token", message: "this tab has no session at that table" };
    }
    const cmdId = newCmdId();
    const socket = this.socket;
    if (socket && socket.open) {
      try {
        const frame = await socket.request({ type, ...fields }, cmdId);
        if (frame.ok === true) {
          const projection = frame.projection as Projection | undefined;
          if (projection) {
            this.scrub = false;
            this.belief = projection;
            this.render(type === "move" ? "live" : "snap");
          }
          if (frame.replayed === true) {
            this.note("that was already applied - the answer was replayed, nothing new was written", "info");
          }
          return { ok: true, projection: projection ?? this.belief ?? {}, replayed: frame.replayed === true };
        }
        return {
          ok: false,
          code: typeof frame.code === "string" ? frame.code : "bad_command",
          message: typeof frame.message === "string" ? frame.message : "the server refused that",
        };
      } catch {
        // Fall through to HTTP with the same `cmdId`.
      }
    }
    const res = await sendCmd(info.tableId, info.token, type, fields, cmdId);
    if (res.ok !== true) {
      return { ok: false, code: res.code, message: res.message };
    }
    const projection = res.projection as Projection;
    this.scrub = false;
    this.belief = projection;
    this.render(type === "move" ? "live" : "snap");
    return { ok: true, projection, replayed: res.replayed === true };
  }

  // ---------------------------------------------------------------- rendering

  private async toggleViewMode(): Promise<void> {
    const generation = ++this.viewGeneration;
    if (!this.mode3d) {
      try {
        // Lazy-loaded so the main bundle and 2D mode do not pay for Three.js.
        const { Board3D: LoadedBoard3D } = await import("./board3d.js");
        if (generation !== this.viewGeneration) return;
        const canvas = byId("board3d");
        if (!(canvas instanceof HTMLCanvasElement)) throw new Error("missing 3D canvas");
        this.board3d = new LoadedBoard3D(
          canvas,
          this.board,
          ENVIRONMENTS.find((environment) => environment.id === this.environmentId) ?? ENVIRONMENTS[0],
          (name) => this.boardCtl.activateSquare(name),
          (message) => {
            if (this.board3d !== null) {
              void this.toggleViewMode();
            }
            this.notifyFallback();
          },
        );
        this.mode3d = true;
        document.body.classList.add("mode-3d");
        this.console.setActive(true);
        const doorName = byId("inpTableName");
        const tableName = this.belief
          ? tableOf(this.belief).name
          : doorName instanceof HTMLInputElement ? doorName.value.trim() : "";
        this.board3d.setBackgroundUrl(sceneUrlFromPermutation(namePermutationForTableName(tableName)));
        this.board3d.layout();
        this.board3d.setAmbient(true);
        this.board3d.setFlipped(this.board.isFlipped());
        this.boardCtl.setView(this.board3d);
        show("board3d", true);
        show("btnResetCamera", true);
        show("appPane", true);
        this.flow.setActive(true);
        if (this.belief) {
          this.boardCtl.render(this.belief);
          this.flow.match(this.belief);
          this.console.render(this.belief);
        } else {
          this.flow.openMenu();
        }
      } catch {
        this.mode3d = false;
        document.body.classList.remove("mode-3d");
        show("board3d", false);
        show("btnResetCamera", false);
        this.boardCtl.setView(this.board);
        this.flow.setActive(false);
        this.console.setActive(false);
        this.board3d?.dispose();
        this.board3d = null;
        if (this.belief) this.boardCtl.render(this.belief);
        this.notifyFallback();
        return;
      }
    } else {
      this.mode3d = false;
      document.body.classList.remove("mode-3d");
      show("board3d", false);
      show("btnResetCamera", false);
      this.board3d?.dispose();
      this.board3d = null;
      this.boardCtl.setView(this.board);
      this.flow.setActive(false);
      this.console.setActive(false);
      if (this.belief) this.boardCtl.render(this.belief);
    }
    writeStoredPreference("newchess-view", this.mode3d ? "3d" : "2d");
    replaceText(byId("btnViewMode"), this.mode3d ? "2D view" : "3D view");
  }

  private notifyFallback(): void {
    if (this.fallbackNotified) return;
    this.fallbackNotified = true;
    this.note("3D view is unavailable; using the 2D board.", "info");
  }

  private setEnvironment(id: EnvironmentId): void {
    this.environmentId = id;
    document.body.dataset.environment = id;
    const select = byId("inpEnvironment");
    if (select instanceof HTMLSelectElement) select.value = id;
    writeStoredPreference("newchess-environment", id);
    this.board3d?.setEnvironment(ENVIRONMENTS.find((environment) => environment.id === id) ?? ENVIRONMENTS[0]);
  }

  private render(source: "live" | "snap" = "snap"): void {
    const p = this.belief;
    if (!p) {
      return;
    }
    this.board3d?.setBackgroundUrl(sceneUrlFromPermutation(namePermutationForTableName(tableOf(p).name)));
    this.boardCtl.render(p, source);
    this.panel.render(p);
    this.share.render(p);
    const codes = codesOf(p);
    const watch = codes.find((c) => c.kind === "watch")?.code ?? this.info?.watchCode ?? null;
    if (this.info && this.info.watchCode !== watch) {
      this.info = { ...this.info, watchCode: watch };
    }
    const gameNo = tableOf(p).gameNo;
    this.history.setSource(watch, gameNo);
    // The history panel's condition includes "the app pane is up" (its toggle
    // paints through `renderFrom`, and a door render would otherwise close it),
    // so this one call repaints it on every render with the same rule.
    this.history.renderFrom(p);
    this.paintShell(p, watch);
    if (this.mode3d) this.flow.render(p);
    this.console.render(p);
    registerFormControls(this.focus, byId("shareBody"));
    registerFormControls(this.focus, byId("historyPanel"));
    this.trackStreams(gameNo);
    this.movebar.refresh();
  }

  /**
   * The screen furniture the panels do not own: which pane is up, the delay
   * selector, the `auto` affordance, and the connection line's second half (the
   * first half is the transports reporting their own state).
   */
  private paintShell(p: Projection, watchCode: string | null): void {
    const watching = this.info === null || this.info.role === "watcher";
    // A watcher's screen says so structurally, not only by which buttons are
    // missing, so a spectator cannot mistake their tab for a seat.
    document.body.classList.toggle("watching", watching);
    show("watchControls", watching && watchCode !== null);
    this.paintDelayLine();
    const t = tableOf(p);
    const openSeat = freeSeatOf(p);
    const running = this.bot !== null;
    const canAuto = openSeat !== null && t.seriesResult === null && watchCode !== null;
    // The whole card - name, seed, style, note and the button that runs it -
    // shows and hides as ONE unit: the button lives inside `autoRow` now, so it
    // can never be visible while its settings are hidden. It shows while a bot
    // is running (to stop it), while an open seat could take one, or while the
    // seat is merely open (the settings are still worth reading).
    show("autoRow", running || canAuto || openSeat !== null);
    const styleSelect = byId("inpBotStyle");
    show("llamaDifficultyRow", styleSelect instanceof HTMLSelectElement && asStyle(styleSelect.value) === "chessLlama");
    const btn = byId("btnAuto");
    if (btn) {
      // The button carries a glyph span plus a text node; only the node is
      // replaced, so the 🤖 prefix survives the repaint (`replaceText` would
      // write the whole element and lose the icon).
      const words = running ? "stop auto player" : "auto player";
      const last = btn.lastChild;
      if (last !== null && last.nodeType === Node.TEXT_NODE) {
        last.textContent = words;
      } else {
        btn.appendChild(document.createTextNode(` ${words}`));
      }
    }
    const note = byId("botNote");
    if (note) {
      replaceText(note, this.bot ? this.bot.statusLine() : openSeat !== null && !running ? "no one is sitting in that chair" : "");
    }
  }

  // ---------------------------------------------------------------- transports

  /**
   * A socket cannot change the streams it follows after its handshake, so when the
   * table starts another game the only way to follow that game's move stream is a
   * fresh handshake naming it. That is the whole reason `reopen` exists.
   */
  private trackStreams(gameNo: number): void {
    const info = this.info;
    if (!info) {
      return;
    }
    if (info.role === "watcher" && this.requestedGame !== null) {
      gameNo = this.requestedGame;
    }
    if (info.role === "player") {
      if (this.socket && gameNo !== this.wsGame) {
        this.wsGame = gameNo;
        this.socket.reopen();
      }
      return;
    }
    const watch = info.watchCode;
    if (watch && this.sse.length > 0 && gameNo !== this.sseGame) {
      this.openWatchStreams(watch);
    }
  }

  /** The handshake: this identity, the streams it wants, and where it stopped reading. */
  private firstFrame(): Frame {
    const info = this.info;
    if (!info) {
      return { type: "ping" };
    }
    const streams = this.streamsWanted();
    const lastSeen: Record<string, number> = {
      [tableStreamId(info.tableId)]: this.lastSeen[tableStreamId(info.tableId)] ?? 0,
    };
    for (const gameNo of streams) {
      const id = streamIdFor(info.tableId, gameNo);
      lastSeen[id] = this.lastSeen[id] ?? 0;
    }
    return { type: "hello", token: info.token, tableId: info.tableId, streams, lastSeen };
  }

  private streamsWanted(): number[] {
    const gameNo = this.belief ? tableOf(this.belief).gameNo : 0;
    return gameNo > 0 ? [gameNo] : [];
  }

  private openSocket(): void {
    this.wsGame = this.belief ? tableOf(this.belief).gameNo : 0;
    this.socket = connectSocket(wsUrl(), () => this.firstFrame(), {
      onFrame: (frame, kind) => {
        if (kind === "session") {
          const session = decodeSession(frame);
          if (session) {
            this.adoptSession(session, null, true);
          }
          return;
        }
        if (kind === "reply") {
          // An ack nobody was waiting for (it arrived after a reconnect): its
          // projection is still the freshest belief available.
          const projection = frame.projection as Projection | undefined;
          if (projection) {
            this.belief = projection;
            this.render();
          }
          return;
        }
        this.onPush(frame);
      },
      onStatus: (text) => setText("connectionLine", text),
    });
    // A heartbeat is not only presence: `ping` answers with the current head and
    // its projection, so a quiet board still refreshes, and the gateway's read
    // timeout stays off.
    window.setInterval(() => {
      if (this.socket?.open) {
        this.socket.send({ type: "ping" });
      }
    }, 25_000);
  }

  private openWatchStreams(watchCode: string): void {
    for (const handle of this.sse) {
      handle.close();
    }
    this.sse = [];
    this.sseGame = this.belief ? tableOf(this.belief).gameNo : 0;
    if (this.requestedGame !== null) {
      this.sseGame = this.requestedGame;
    }
    this.sse.push(
      openStream(streamUrl(watchCode, null), {
        onEvent: (ev) => this.onWatchEvent(ev, "table"),
        onSnapshot: (seq, projection) => this.onSnapshot(seq, projection),
        onDropped: () => {
          // The drop's re-sync answers the HEAD through the snapshot, and the
          // held queue is rows from BEFORE the gap: releasing them after the
          // snapshot would fold stale events over the fresh board. `clear()`
          // is the queue's own answer - nothing behind the gap can be trusted.
          this.delay.clear();
          this.refreshAuthoritative();
        },
        onStatus: (text) => setText("connectionLine", text),
      }),
    );
    if (this.sseGame > 0) {
      const gameNo = this.sseGame;
      this.sse.push(
        openStream(streamUrl(watchCode, gameNo), {
          onEvent: (ev) => this.onWatchEvent(ev, `game:${gameNo}`),
          onSnapshot: (seq, projection) => this.onSnapshot(seq, projection, gameNo),
          onDropped: () => {
            this.delay.clear();
            this.refreshAuthoritative();
          },
          onStatus: () => {},
        }),
      );
    }
  }

  // -------------------------------------------------------------- event intake

  /**
   * The SSE stream's terminal frame: the head, with the projection that matches
   * it. It is authoritative, so it replaces whatever the folds had assembled.
   */
  private onSnapshot(seq: number, projection: Record<string, unknown>, gameNo?: number): void {
    const p = projection as Projection;
    const tableId = tableOf(p).tableId || this.info?.tableId || "";
    // A table snapshot describes the table's current game. Keep its watermark
    // without replacing the explicitly selected game's board.
    const tableGame = gameNo === undefined ? tableOf(p).gameNo : gameNo;
    if (this.requestedGame !== null && tableGame !== this.requestedGame && gameNo === undefined) {
      const tableStream = tableStreamId(tableId);
      this.lastSeen[tableStream] = Math.max(this.lastSeen[tableStream] ?? 0, seq);
      return;
    }
    const streamId = gameNo ? streamIdFor(tableId, gameNo) : tableStreamId(tableId);
    // The snapshot is the authoritative head, but it is still a watcher-visible
    // update. Delay it with the events around it; otherwise a 30/60 s watcher
    // delay is bypassed on every reconnect or dropped-stream resync.
    this.delay.schedule(() => {
      // Table and game streams have independent seq spaces. A snapshot for one
      // stream must not suppress the other stream's next event. Do not let a
      // delayed snapshot overwrite an event that landed after it arrived.
      if (seq < (this.lastSeen[streamId] ?? 0)) {
        return;
      }
      this.lastSeen[streamId] = Math.max(this.lastSeen[streamId] ?? 0, seq);
      const carry = this.belief;
      this.board3d?.snap();
      this.belief = { ...p, codes: p.codes ?? carry?.codes, seq };
      this.render();
    }, seq, streamId);
  }

  private onWatchEvent(ev: StreamEvent, label: string): void {
    const tableId = this.info?.tableId ?? "";
    const streamId = streamIdFromLabel(tableId, ev.stream ?? label, this.sseGame);
    if (this.requestedGame !== null && streamId === tableStreamId(tableId)) {
      // Table rows still refresh the move list and table watermark, but their
      // current-game fold must not replace the explicitly selected replay.
      this.lastSeen[streamId] = Math.max(this.lastSeen[streamId] ?? 0, ev.seq);
      this.history.noteEvent(ev);
      return;
    }
    // A watcher's screen is the one place the delay selector applies: an event
    // arrives when the server committed it, and this tab decides when it is shown.
    this.delay.schedule(() => this.applyEvent(ev, streamId), ev.seq, streamId);
  }

  private onPush(frame: Frame): void {
    const type = typeof frame.type === "string" ? frame.type : "";
    const payload = (frame.payload ?? {}) as Record<string, unknown>;
    if (type === "session.taken") {
      this.onTaken(payload);
      return;
    }
    if (type === "stream.dropped") {
      // The server stopped feeding this socket because it could not drain. The
      // answer is the same as a reconnect's: re-register, and the handshake's
      // `lastSeen` replays exactly what was missed.
      this.note("this tab fell behind the log and re-registered", "info");
      this.socket?.reopen();
      return;
    }
    const expired = expiredFrame(frame);
    if (expired !== null) {
      if (expired === (this.info?.tableId ?? "") || expired === "") {
        this.note("that table has expired - its log is gone", "error");
        // Nothing left to come back to: the table is a tombstone, its token was
        // killed with it, and a reload should open the door rather than replay a
        // doomed `hello`.
        this.forget();
        this.closeTransports();
      }
      return;
    }
    const info = this.info;
    if (!info) {
      return;
    }
    const label = typeof frame.stream === "string" ? frame.stream : "table";
    const gameNo = this.belief ? tableOf(this.belief).gameNo : 0;
    const streamId = streamIdFromLabel(info.tableId, label, gameNo);
    this.applyEvent(
      {
        seq: Number(frame.seq ?? 0),
        ts: Number(frame.ts ?? 0),
        actor: typeof frame.actor === "string" ? frame.actor : "",
        type,
        payload,
        stream: label,
      },
      streamId,
    );
  }

  /**
   * Apply one committed event.
   *
   * A seq already applied is dropped (a resume's tail and a live push can overlap
   * by exactly one), and the event is folded into the belief so the board is
   * instant rather than one round trip late. What a fold cannot do is compose the
   * server's sentences (`status`, the score, who is present) or supply
   * `legalTargets`, so an authoritative projection is requested after the fold,
   * coalesced because starting a game writes several events at once and one read
   * answers all of them.
   */
  private applyEvent(ev: StreamEvent, streamId: string): void {
    const seen = this.lastSeen[streamId] ?? 0;
    if (ev.seq <= seen) {
      return;
    }
    this.lastSeen[streamId] = ev.seq;
    // The log is offered to the move list whatever the screen is doing; only the
    // board follows the delay and the scrub.
    this.history.noteEvent(ev);
    if (this.belief) {
      this.belief = streamId === tableStreamId(this.info?.tableId ?? "") ? this.foldTable(this.belief, ev) : foldEventInto(this.belief, ev);
      if (!this.scrub) {
        this.render(ev.type === "game.move" ? "live" : "snap");
      }
    }
    this.refreshAuthoritative();
  }

  /**
   * Fold a table-stream event. A fold needs a rule the payload does not state
   * ("both seats are ready now"), so rather than invent it this keeps the belief
   * and only records the facts the payload does name; the authoritative refresh
   * then replaces the whole thing with what the server actually believes.
   */
  private foldTable(p: Projection, ev: StreamEvent): Projection {
    return foldTableEvent(p, ev);
  }

  /**
   * The delay line, painted from the queue itself. It has to be its own method
   * because the queue changes on TWO schedules that are not renders: an event
   * arrives (`schedule`) and the delay is turned off (`releaseAll`), and neither
   * of those waits for a projection - a held count that only repaints inside
   * `paintShell` reads "0 events waiting" the moment a watcher sets a delay,
   * and then a stale count long after the queue empties.
   */
  private paintDelayLine(): void {
    const held = this.delay.pending();
    setText(
      "delayLine",
      held > 0 ? `your view is held back ${this.delay.getSeconds()}s - ${held} event${held === 1 ? "" : "s"} waiting` : "",
    );
  }

  /** Ask for the head, coalesced across a burst of events. */
  private refreshAuthoritative(): void {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshNow();
    }, 250);
  }

  private async refreshNow(): Promise<void> {
    if (this.scrub) {
      // A scrub is reading a past point on purpose; the head can wait for *live*.
      return;
    }
    const info = this.info;
    if (!info) {
      return;
    }
    if (info.role === "player") {
      const socket = this.socket;
      if (!socket?.open) {
        return;
      }
      try {
        const frame = await socket.request({ type: "ping" }, newCmdId(), 12_000);
        const projection = frame.projection as Projection | undefined;
        if (projection && !this.scrub) {
          const carry = this.belief;
          this.belief = { ...projection, codes: projection.codes ?? carry?.codes };
          this.render("live");
        }
      } catch {
        // The socket is gone; its reconnect's session frame refreshes instead.
      }
      return;
    }
    const watch = info.watchCode;
    const gameNo = info.role === "watcher" && this.requestedGame !== null
      ? this.requestedGame
      : this.belief ? tableOf(this.belief).gameNo : 0;
    if (!watch || gameNo === 0) {
      return;
    }
    // The seq to ask for is the game stream's own head, which this tab knows
    // because it is following that stream; `min(seq, head)` on the server makes
    // an off-by-one arrival harmless.
    const at = Math.max(1, this.lastSeen[streamIdFor(info.tableId, gameNo)] ?? 1);
    const res = await viewAt(watch, at, gameNo);
    if (res.ok === true && res.projection && !this.scrub) {
      const projection = res.projection as Projection;
      const carry = this.belief;
      this.belief = { ...projection, codes: projection.codes ?? carry?.codes };
      this.render();
    }
  }

  /**
   * A `session.taken` frame: this tab stopped being the live session for its seat,
   * because somebody else arrived with the same code, because the seat was
   * vacated, or because the code was rotated. The first two come with a *Take
   * back* affordance, because the seat can be reclaimed with the code this tab
   * already holds; a rotation does not, because the code that would have taken it
   * back is the very thing that was retired.
   */
  private onTaken(payload: Record<string, unknown>): void {
    const seat = payload.seat === 0 || payload.seat === 1 ? (payload.seat as Seat) : null;
    const seatName = seat === 0 ? "A" : seat === 1 ? "B" : "the";
    const rotated = payload.rotated === true;
    const left = payload.left === true;
    const holdsCode = this.info?.code != null;
    const line = byId("takeBackLine");
    if (line) {
      replaceText(
        line,
        rotated
          ? "that code was rotated, so this tab's session is retired - ask for a fresh link"
          : left
            ? `seat ${seatName} was vacated${holdsCode ? " - press take back to sit down again" : ""}`
            : `somebody else took seat ${seatName} with the same code${holdsCode ? " - press take back to take it back" : ""}`,
      );
    }
    show("takeBackRow", true);
    const btn = byId("btnTakeBack");
    if (btn) {
      show("btnTakeBack", !rotated && holdsCode);
      btn.onclick = () => {
        const code = this.info?.code;
        if (!code) {
          return;
        }
        show("takeBackRow", false);
        void this.reEnter(code);
      };
    }
  }

  // ------------------------------------------------------------------ session

  /**
   * Adopt a session from any source: enter, create, hello, or a socket frame.
   *
   * Two things every entry does that no caller can be trusted to remember, both
   * done here because this is the one place the four paths meet.
   *
   * (1) The token in this payload is a NEW proof. The server mints a fresh token
   *     per entry and a player entry kills that seat's older session rows, so an
   *     `enter`'s token is already dead once a `hello` has answered - which is why
   *     a socket handshake uses the newest one and why the newest one must
   *     overwrite `sessionStorage` right here. A tab that stored the first token
   *     and lived on the socket's would reload into a 401 for a proof the server
   *     threw away.
   *
   * (2) A resume code is re-read, not remembered. Only a claim reveals a code, so
   *     `hello` answers with `code: null`, and a rotation retires the code this tab
   *     has been carrying. `projection.codes` is the server's own list of the codes
   *     this principal may see, so it is where a resumed tab finds its current one.
   *
   * `fromOwnSocket` says which transport the payload arrived on, and it is what
   * keeps this from looping: since every entry mints a token, a session frame from
   * the socket this tab already holds must not read as "a different session, so
   * open another socket". It is the same session, with newer proof.
   */
  private adoptSession(
    session: SessionPayload,
    heldCode: string | null,
    fromOwnSocket = false,
    flowIntro?: { mine: string; opponent: string },
  ): void {
    // A new session is a new board: the resume point must not carry over from
    // the game this tab left. `render()` below re-remembers the new board's
    // own last move, so a fresh table with no moves yet starts cold (the
    // top-left corner), exactly as it did before.
    this.focus.forgetSquare();
    const watch = codesOf(session.projection).find((c) => c.kind === "watch")?.code ?? null;
    const seat = session.seat;
    const mine = session.role === "player" && seat !== null
      ? codesOf(session.projection).find((c) => c.kind === "resume" && c.seat === seat)?.code ?? null
      : null;
    const held = session.code ?? heldCode ?? mine;
    this.info = {
      token: session.token,
      tableId: session.tableId,
      role: session.role,
      seat: session.seat,
      code: held,
      watchCode: watch,
    };
    // The tail rows are offered to the move list, not folded into the belief: the
    // projection this session carries is already the head those rows produced.
    for (const [streamId, tail] of Object.entries(session.tails)) {
      this.lastSeen[streamId] = Math.max(this.lastSeen[streamId] ?? 0, tail.seq);
      for (const ev of tail.events) {
        // A session tail row carries no `stream` of its own (the server's tails
        // are bare rows), so the label is derived from the stream it arrived on:
        // `t:` is the table stream, `g:<id>-<n>` is that game's. Leaving a game
        // row unlabelled reads as a table row in the move list and drops it from
        // the board timeline the scrub slider is built on.
        const gameMatch = /^g:[0-9A-Z]+-(\d+)$/.exec(streamId);
        this.history.noteEvent({
          ...ev,
          stream: ev.stream ?? (streamId.startsWith("t:") ? "table" : `game:${gameMatch ? gameMatch[1] : ""}`),
        });
      }
    }
    this.belief = session.projection;
    this.board3d?.snap();
    this.scrub = false;
    if (session.role === "player") {
      for (const handle of this.sse) {
        handle.close();
      }
      this.sse = [];
      // A session frame from the socket in hand needs a new socket only if the
      // stream list changed, i.e. a game has started since it registered.
      if (fromOwnSocket && this.socket) {
        this.trackStreams(tableOf(session.projection).gameNo);
      } else {
        if (this.socket) {
          this.socket.close();
        }
        this.openSocket();
      }
    } else if (watch) {
      if (this.socket) {
        this.socket.close();
        this.socket = null;
      }
      this.openWatchStreams(watch);
    }
    this.persist(
      session.token,
      session.tableId,
      session.role === "player" ? "resume" : "watch",
      session.role === "player" ? held : watch,
    );
    this.render();
    if (this.mode3d) {
      this.flow.match(session.projection, flowIntro);
      this.console.render(session.projection);
    }
    if (session.role === "player" && held && !this.resumeCopied) {
      this.note("copy your resume code now - it is the only way back into this seat", "info");
    }
    // A reload restores the human's session here; the auto player is a separate
    // client with its own seat, so it is recreated from its own stored session -
    // once, and only when this tab has just come back into the table (a fresh
    // `adoptSession` from a socket frame must not stack a second bot).
    this.maybeResumeBot();
  }

  private startSession(result: DoorResult): void {
    const session = decodeSession(result.session);
    if (!session) {
      setDoorStatus("the server answered with something that is not a session", "error");
      return;
    }
    setDoorStatus("", "info");
    // `adoptSession` stores the token and the code it just read out of the
    // projection; nothing here needs to store them a second time.
    show("doorPane", false);
    show("newPane", false);
    show("appPane", true);
    show("tablesPane", false);
    this.adoptSession(session, result.code);
  }

  /**
   * Store the session, and nothing else. One key, one value: the token (the
   * proof), the tableId (an address, not a credential), and the code this
   * principal holds - which is kept so a reload or a takeover can be answered
   * without asking the user to find the paste again.
   */
  private persist(token: string, tableId: string, kind: "resume" | "watch", code: string | null): void {
    const item: Stored = { token, tableId, kind, code };
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(item));
    } catch {
      this.note("this browser will not store the session, so a reload will ask for the code again", "info");
    }
  }

  private forget(): void {
    try {
      sessionStorage.removeItem(STORE_KEY);
    } catch {
      // Nothing to forget.
    }
  }

  /**
   * Store the auto player's seat so a reload can hand it back. Called from the
   * bot's `onResumable`, once it holds a session. The config (name, seed, style) is
   * what the bot was started with, so a resumed bot is the SAME bot - same seed
   * plays the same game, same style keeps its taste - not a new one.
   */
  private persistBot(token: string, tableId: string, name: string, seed: number, style: string, llamaDifficulty: string): void {
    const item: StoredBot = { token, tableId, name, seed, style, llamaDifficulty };
    try {
      sessionStorage.setItem(BOT_STORE_KEY, JSON.stringify(item));
    } catch {
      // A browser that will not store: the bot still runs this page life, it just
      // will not survive a reload. Nothing to say twice - `persist` already warned.
    }
  }

  private forgetBot(): void {
    try {
      sessionStorage.removeItem(BOT_STORE_KEY);
    } catch {
      // Nothing to forget.
    }
  }

  private closeTransports(): void {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    for (const handle of this.sse) {
      handle.close();
    }
    this.sse = [];
  }

  /** Re-enter with a code this tab already holds: the *Take back* path. */
  reEnter(code: string): void {
    void this.reEnterNow(code);
  }

  private async reEnterNow(code: string): Promise<void> {
    const res = await enterCode(code);
    const session = decodeSession(res);
    if (!session) {
      this.note(
        typeof res === "object" && "message" in res
          ? String((res as { message?: string }).message ?? "that code no longer opens the seat")
          : "that code no longer opens the seat",
        "error",
      );
      return;
    }
    // `adoptSession` stores the fresh proof this `enter` answered with.
    this.adoptSession(session, code);
    this.note("you are back in the seat", "info");
  }

  // -------------------------------------------------------------------- boot

  boot(): void {
    if (this.booted) {
      return;
    }
    this.booted = true;
    void this.fillGames();
    this.wireInterface();
    window.addEventListener("beforeunload", (ev: BeforeUnloadEvent) => {
      // In-memory only, on purpose: the nag is about *this* tab's unsaved code. A
      // browser that persisted the flag would keep nagging about a code the user
      // copied an hour ago.
      const info = this.info;
      if (info && info.role === "player" && info.code && !this.resumeCopied) {
        ev.preventDefault();
        ev.returnValue = "";
      }
    });
    const watchMatch = /^\/w\/([^/]+)$/.exec(location.pathname);
    if (watchMatch) {
      this.bootWatchPath(watchMatch[1]);
      return;
    }
    // The directory's own address: the same page, one pane up. Checked before
    // the stored session, because a tab that was watching a table and then
    // opened `/tables` means it means to browse - the resume path is for a RELOAD
    // of the table itself, not for a path that names somewhere else.
    if (location.pathname === "/tables") {
      this.bootTables();
      return;
    }
    const fragment = /[#&]code=([^&]+)/.exec(location.hash || "");
    if (fragment) {
      this.bootFragment(fragment[1]);
      return;
    }
    const stored = loadStored();
    if (stored) {
      void this.bootStored(stored);
      return;
    }
    show("doorPane", true);
    show("appPane", false);
    show("tablesPane", false);
    this.door.show("door");
  }

  /**
   * The interface layer, wired once the panels exist: the focus ring over the
   * page's real elements, the one keydown listener, the gamepad over the same
   * dispatch table, the scanner's buttons, and the door/app/tables controls
   * registered in one walk each.
   */
  private wireInterface(): void {
    initHelp(this.focus);
    wireScanner();

    // Any real keyboard, mouse or pad activity is "the keyboard is driving"
    // again: the pad mode is a statement about the LAST input, not a lock.
    for (const ev of ["pointerdown", "mousedown", "wheel"] as const) {
      window.addEventListener(ev, () => this.focus.notifyActivity(), { passive: true });
    }
    wireKeys({
      focus: this.focus,
      console: {
        move: () => this.console.move(),
        flip: () => this.console.flip(),
        openReplay: () => this.console.openReplay(),
        openShare: () => this.console.openShare(),
        help: () => this.console.help(),
        fullscreen: () => this.console.fullscreen(),
        mute: () => this.console.mute(),
        command: (type, fields = {}) => {
          void this.command(type, fields);
        },
      },
      activateSquare: (name) => this.boardCtl.activateSquare(name),
      clearSelection: () => this.boardCtl.clearSelection(),
      moveBar: this.movebar,
    });
    startGamepad(this.focus, (message, kind) => this.note(message, kind));
    this.door.live.onRows = () => registerFormControls(this.focus, byId("liveList"));
    this.tables.onRows = () => registerFormControls(this.focus, byId("tablesList"));
    on("btnFlipBoard", () => {
      this.boardCtl.toggleFlip();
    });
    on("btnTypeMove", () => {
      if (this.mode3d) this.console.move();
      else this.movebar.open();
    });
    on("btnViewMode", () => {
      void this.toggleViewMode();
    });
    on("btnResetCamera", () => {
      this.board3d?.resetCamera();
    });
    const environment = byId("inpEnvironment");
    if (environment instanceof HTMLSelectElement) {
      environment.value = this.environmentId;
      environment.addEventListener("change", () => {
        this.setEnvironment(environment.value as EnvironmentId);
      });
    }
    this.setEnvironment(this.environmentId);
    replaceText(byId("btnViewMode"), this.mode3d ? "2D view" : "3D view");

    this.registerAll();
    if (this.start3d) void this.toggleViewMode();
  }

  /** One walk per pane: every focusable control under it, in DOM order. The
   *  live/tables rows and the share rows register through their repaint hooks,
   *  because they are built after this runs. */
  private registerAll(): void {
    registerFormControls(this.focus, byId("viewControls"));
    registerFormControls(this.focus, byId("doorPane"));
    registerFormControls(this.focus, byId("newPane"));
    registerFormControls(this.focus, byId("tablesPane"));
    registerFormControls(this.focus, byId("lobbyPane"));
    registerFormControls(this.focus, byId("flowPane"));
    registerFormControls(this.focus, byId("appPane"));
    registerFormControls(this.focus, byId("historyPanel"));
    registerFormControls(this.focus, byId("sharePanel"));
    registerFormControls(this.focus, byId("helpPane"));
    registerFormControls(this.focus, byId("scanPane"));
    // The 64 squares: divs with a click path, registered once with the label
    // being the square's own name.
    for (const el of this.board.squareElements()) {
      const name = el.getAttribute("aria-label") ?? el.id;
      registerSquare(this.focus, el, name, () => this.boardCtl.activateSquare(name));
    }
  }

  /**
   * The tables page: the directory's destination. No code, no token, nothing
   * stored - the pane reads `/api/live` itself and paints the rows, so the only
   * thing this method does is put the pane up and tell the view to read.
   */
  private bootTables(): void {
    show("doorPane", false);
    show("appPane", false);
    show("tablesPane", true);
    show("lobbyPane", false);
    this.tables.open();
  }

  /**
   * The quick-match pane: the pool's two buttons. Like the tables page, nothing
   * is stored and no code is spent until the coordinator seats somebody; the
   * pane drives its own join/ready/long-poll loop and calls `lobbySeated` when
   * a table exists for this tab. Public because the door's verb button (wired
   * at module level, where `page` is in scope) opens it.
   */
  private openFlowMenu(): void {
    this.closeFlowPanes();
    if (this.mode3d) {
      show("appPane", true);
    }
    show("doorStatus", false);
  }

  private openFlowMode(mode: "quick" | "friend" | "code" | "watch"): void {
    if (!this.mode3d) return;
    this.console.close();
    this.closeFlowPanes();
    if (mode === "quick") {
      if (!this.lobby.isOpen()) {
        this.lobby.open();
      }
    } else if (mode === "friend") {
      show("appPane", true);
      this.door.show("new");
    } else if (mode === "code") {
      show("appPane", true);
      this.door.show("door");
    } else {
      show("appPane", true);
      show("tablesPane", true);
      this.tables.open();
    }
    show("doorStatus", false);
  }

  private joinFlowQueue(): void {
    if (!this.mode3d) {
      this.bootLobbyPane();
      return;
    }
    if (!this.lobby.isOpen()) {
      this.lobby.open();
    }
    void this.lobby.join(this.flow.queueName());
  }

  private readyFlowQueue(): void {
    if (!this.mode3d) return;
    void this.lobby.pressReady();
  }

  private closeFlowPanes(): void {
    show("doorPane", false);
    show("newPane", false);
    show("tablesPane", false);
    show("lobbyPane", false);
  }

  bootLobbyPane(): void {
    if (this.mode3d) {
      this.flow.openQuick();
      return;
    }
    show("doorPane", false);
    show("appPane", false);
    show("tablesPane", false);
    show("lobbyPane", true);
    setDoorStatus("", "info");
    this.lobby.open();
    registerFormControls(this.focus, byId("lobbyPane"));
  }

  /** The lobby's *back*: tear the pool down (a queued join leaves) and show the
   *  door again. */
  backToDoorPane(): void {
    this.lobby.stop();
    show("lobbyPane", false);
    show("doorPane", true);
    this.door.show("door");
  }

  /**
   * The coordinator seated this tab: adopt the session the wait answered with
   * exactly as a create/enter would be adopted, then show the board. The seat
   * the server named is the seat this tab holds; the opponent's name is news
   * for the status line and nothing more.
   */
   private lobbySeated(seated: LobbySeated): void {
    const session = seated.session;
    show("lobbyPane", false);
    show("doorPane", false);
    show("newPane", false);
    show("tablesPane", false);
    show("appPane", true);
    const mine = seated.seat === 0 || seated.seat === 1
      ? tableOf(session.projection).seatNames[seated.seat] ?? "You"
      : "You";
    this.adoptSession(session, seated.resume, false, { mine, opponent: seated.opponent || "Opponent" });
    this.note(`paired with ${seated.opponent} - game on`, "info");
  }

  /** The watch door: no enter, no token, nothing stored, an SSE stream. */
  private bootWatchPath(raw: string): void {
    const canon = normCode(raw);
    if (isWatchCode(canon)) {
      const requested = Number(new URLSearchParams(location.search).get("g") ?? 0);
      this.requestedGame = Number.isSafeInteger(requested) && requested > 0 ? requested : null;
      show("doorPane", false);
      show("newPane", false);
      show("appPane", true);
      show("tablesPane", false);
      this.info = { token: "", tableId: "", role: "watcher", seat: null, code: null, watchCode: canon };
      setText("connectionLine", "listening");
      this.openWatchStreams(canon);
      return;
    }
    // Only a watch code may appear in a URL, so a longer code that arrived in a
    // path is somebody's paste that missed the box. The door is where that gets
    // said, with the paste still in hand.
    show("doorPane", true);
    show("appPane", false);
    show("tablesPane", false);
    this.door.show("door");
    this.door.setCode(raw);
    const explained = explainCode(raw);
    setDoorStatus(
      explained
        ? `${explained.message} - and only a 7-character watch link belongs in an address, so paste it here`
        : "only a watch link belongs in an address - paste this code into the box instead",
      "error",
    );
  }

  /** A fragment link: strip the fragment first, then preview, then let them press. */
  private bootFragment(raw: string): void {
    const decoded = decodeAnyCode(raw);
    const code = decoded.ok === true ? decoded.canon : normCode(raw);
    history.replaceState(null, "", location.pathname + location.search);
    show("doorPane", true);
    show("appPane", false);
    show("tablesPane", false);
    this.door.show("door");
    this.door.setCode(code);
    const explained = explainCode(code);
    if (explained) {
      setDoorStatus(explained.message, "error");
      return;
    }
    // A link is a promise, not a claim: the preview is shown and the verb is left
    // to the player, because an invite into an empty seat needs a name and this
    // file is not entitled to invent one.
    void this.door.previewThenWait(this.doorHooks);
  }

  /**
   * The resume path: a token proves the session, so `hello` first. A token that no
   * longer works (idle-expired, or killed by a rotation) is not a dead end - the
   * door comes back with the code this tab holds still filled in, and coming back
   * is one press.
   */
  private async bootStored(stored: Stored): Promise<void> {
    show("doorPane", false);
    show("newPane", false);
    show("appPane", true);
    show("tablesPane", false);
    this.resumeCopied = true;
    // No token means the last attempt already learned this one is dead. The code
    // is still in hand, so go straight back to the door instead of asking twice.
    if (stored.token === "") {
      this.backToDoor(stored.code, "that session has ended");
      return;
    }
    this.info = {
      token: stored.token,
      tableId: stored.tableId,
      role: "player",
      seat: null,
      code: stored.code,
      watchCode: null,
    };
    const res = await hello(stored.tableId, stored.token, {});
    const session = decodeSession(res);
    if (session) {
      this.adoptSession(session, stored.code);
      return;
    }
    const why = "message" in res ? String(res.message ?? "that session has expired") : "that session has expired";
    const code = "code" in res ? String(res.code) : "";
    if (code === "unknown_token" || code === "expired_token" || code === "expired") {
      // Drop the proof, keep the credential. The code is what takes the seat back;
      // the token only ever proved this tab already had it, and the next `enter`
      // mints a new one, so nothing is lost but the shortcut - which is why the
      // stored item is rewritten rather than removed.
      this.persist("", stored.tableId, "resume", stored.code);
      this.backToDoor(stored.code, why);
      return;
    }
    this.backToDoor(stored.code, "message" in res ? String(res.message ?? "that table could not be reached") : "that table could not be reached");
  }

  /** The door again, with the code this tab holds still filled into the box. */
  private backToDoor(code: string | null, message: string): void {
    this.closeTransports();
    this.info = null;
    this.belief = null;
    this.requestedGame = null;
    show("appPane", false);
    show("doorPane", true);
    this.door.show("door");
    if (code) {
      this.door.setCode(code);
    }
    setDoorStatus(
      code
        ? `${message} - your code is filled in below, press sit down and play to come back`
        : `${message}, and this tab no longer holds a code for that table`,
      "error",
    );
  }

  /**
   * *New table*'s game/variant selects, filled from the server's own registry. A
   * failed read leaves the options the page ships with, because the page must be
   * usable before this answer arrives and nothing here is worth blocking on.
   */
  private async fillGames(): Promise<void> {
    const res = await fetchGames();
    if (isApiError(res) || !Array.isArray(res.games)) {
      return;
    }
    fillVariants(res.games as { id: string; variants: Record<string, string> }[]);
  }

  // ------------------------------------------------------------------ the bot

  /**
   * The `auto` button. The bot claims the empty chair with the invite code, which
   * is what a human arriving from a share link uses too, and then plays only the
   * targets the server listed for its own seat - so it is the server's legality
   * that makes its moves legal, and two browsers with one bot each is a real game.
   *
   * The bot needs no rules of its own and no projection of the human's: it opens
   * its own socket, gets its own session, and its seat's targets arrive in the
   * projection its own `ping` answers with.
   */
  async toggleAuto(): Promise<void> {
    const running = this.bot;
    if (running) {
      running.stop();
      this.bot = null;
      if (this.botSocket) {
        this.botSocket.close();
        this.botSocket = null;
      }
      // Stopping is a decision to end the auto player, not a pause: drop its stored
      // seat so a reload does not quietly resurrect it.
      this.forgetBot();
      this.render();
      return;
    }
    const p = this.belief;
    if (!p) {
      return;
    }
    const open = freeSeatOf(p);
    if (open === null) {
      this.note("both seats are taken, so there is nothing for auto to claim", "info");
      return;
    }
    if (tableOf(p).seriesResult !== null) {
      this.note("the series is over", "info");
      return;
    }
    // `projection.codes` carries the invite for every seat except the one it
    // opens, so a seated player can read the link they are meant to paste - and a
    // tab that is not holding it (a watcher, or a second device) cannot seat one.
    const invite = codesOf(p).find((c) => c.kind === "invite" || c.kind === "join");
    if (!invite) {
      this.note("this tab is not holding the invite code, so it cannot seat a bot", "error");
      return;
    }
    const nameInput = byId("inpBotName");
    const name = nameInput instanceof HTMLInputElement && nameInput.value.trim() ? nameInput.value.trim() : "Auto";
    const seedInput = byId("inpSeed");
    const seed = seedInput instanceof HTMLInputElement ? seedFrom(seedInput.value) : Math.floor(Math.random() * 4294967296);
    if (seedInput instanceof HTMLInputElement && !seedInput.value) {
      seedInput.value = String(seed >>> 0);
    }
    // The personality is read when the bot is seated, not on every move, so one bot
    // runs one personality for its whole life and the line beside the button can
    // quote it. A select the page never shipped (a stale cached bundle) reads as
    // `blind` inside the bot, which is the behaviour every recorded seed predates
    // personalities under.
    const styleSelect = byId("inpBotStyle");
    const style = styleSelect instanceof HTMLSelectElement ? styleSelect.value : "blind";
    const difficultySelect = byId("inpLlamaDifficulty");
    const llamaDifficulty = difficultySelect instanceof HTMLSelectElement ? difficultySelect.value : "hard";
    this.startBot({ code: invite.code, name, seed, style, llamaDifficulty });
  }

  /**
   * Seat one auto player and keep it. `resume` is set when this is a bot handed
   * back a session it already holds (a reload): its first handshake is then a
   * `hello`, not an `enter`, so it picks the seat up instead of re-claiming an
   * invite the seat has spent. `code` is still passed because a fresh bot needs it;
   * a resumed bot never reads it.
   */
  private startBot(opts: { code: string; name: string; seed: number; style: string; llamaDifficulty: string; resume?: { token: string; tableId: string } }): void {
    const p = this.belief;
    const bot = new Bot({
      code: opts.code,
      name: opts.name,
      seed: opts.seed,
      style: opts.style,
      llamaDifficulty: opts.llamaDifficulty,
      resume: opts.resume,
      onNote: (message, kind) => this.note(message, kind),
      onStatus: () => {
        if (p) {
          this.paintShell(p, this.info?.watchCode ?? null);
        }
      },
      onResumable: (token, tableId) => {
        // The bot holds a session: store it (with the config it runs under) so a
        // reload resumes this exact bot rather than losing it.
        this.persistBot(token, tableId, opts.name, opts.seed, opts.style, opts.llamaDifficulty);
      },
      transport: {
        // The bot rides the same socket helper the table client uses, and the
        // helper builds the handshake per attempt - which is what makes the bot's
        // reconnect a `hello` rather than a second claim of its own invite.
        open: (handshake, onFrame, onStatus) => {
          const socket = connectSocket(wsUrl(), handshake, { onFrame, onStatus });
          this.botSocket = socket;
          return {
            send: (frame: Frame) => socket.send(frame),
            reopen: () => socket.reopen(),
            close: () => {
              socket.close();
              this.botSocket = null;
            },
          };
        },
      },
    });
    this.bot = bot;
    bot.start();
    this.render();
  }

  /**
   * Recreate the auto player from a stored seat on boot. The seat is the bot's own
   * (its token, its table), so this hands the session back as `resume` and the bot
   * hellos into the seat it already holds. The invite code is a placeholder here: a
   * resumed bot never reads it, because its first handshake is a `hello`.
   */
  private resumeBot(stored: StoredBot): void {
    const style = byId("inpBotStyle");
    if (style instanceof HTMLSelectElement) style.value = stored.style;
    const difficulty = byId("inpLlamaDifficulty");
    if (difficulty instanceof HTMLSelectElement) difficulty.value = stored.llamaDifficulty;
    this.startBot({ code: "", name: stored.name, seed: stored.seed, style: stored.style, llamaDifficulty: stored.llamaDifficulty, resume: { token: stored.token, tableId: stored.tableId } });
  }

  /**
   * Recreate the auto player once, from its stored seat, when a tab comes back
   * into the table. Guarded on `this.bot === null` so a later `adoptSession` (a
   * socket frame, a takeover) never stacks a second bot on top of the one already
   * running, and on a stored seat existing so a tab that never ran a bot resumes
   * nothing. The stored session is consumed here: once the bot is back in its seat
   * it re-persists its own session from `onResumable`, so the pair stays current.
   */
  private maybeResumeBot(): void {
    if (this.bot !== null) {
      return;
    }
    const stored = loadStoredBot();
    if (stored === null) {
      return;
    }
    this.resumeBot(stored);
  }
}

/** A reproducible seed from a text box: the same seed, the same games. */
function seedFrom(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return Math.floor(Math.random() * 4294967296);
  }
  const asNumber = Number(trimmed);
  if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber <= 4294967295) {
    return asNumber >>> 0;
  }
  let h = 2166136261;
  for (const ch of trimmed) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const page = new Page();
page.boot();

/** The page's own affordances, as opposed to the ones the panels wire. */
function on(id: string, fn: () => void): void {
  const el = byId(id);
  if (el) {
    el.addEventListener("click", fn);
  }
}

on("btnAuto", () => {
  void page.toggleAuto();
});

const botStyle = byId("inpBotStyle");
if (botStyle instanceof HTMLSelectElement) {
  botStyle.addEventListener("change", () => {
    show("llamaDifficultyRow", asStyle(botStyle.value) === "chessLlama");
  });
}

// The quick-match pane's two page-level controls: the door verb that opens the
// pane, and the pane's own way back to the door. The join/ready/leave buttons
// belong to the pane itself and are wired in its constructor.
on("btnQuickMatch", () => {
  page.bootLobbyPane();
});
on("btnLobbyBack", () => {
  page.backToDoorPane();
});
