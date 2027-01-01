// Replay, rewind, save and load - all of them reads of the event log, because
// the log is the truth and the server can fold it to any point.
//
// There is no client-side undo stack here. *Rewind* and *scrub* are
// `GET /w/<watch>/view?seq=N`: a projection the server folded to that point, so
// what a scrub shows is what the server believed then, including the clocks.
// *Replay* is the same read on a timer. *Save* is a link to
// `GET /w/<watch>/events?download`, and *Load* is a local replay of a file that
// link produced - which is why this file knows how to walk a board forward from
// `game.move` payloads.
// THREE THINGS ARE CALLED `seq`, and mixing two of them in one expression is the
// trap in this file. They are equal only by coincidence.
//
//   1. An ack's `seq` is the seq of the LAST event that command wrote.
//   2. `GET /w/<watch>/events`'s `head` is the last event seq of that stream - a
//      real event, the last slider position, the largest `view?seq=` to ask for.
//   3. A session/`enter` ack's `seq` is where its tail STARTS, i.e. head + 1. The
//      same number appears as a tail's `seq`, and as `Last-Event-ID`, which the
//      server reads as "I have read through here".
//
// So this file's ranges are built from `head` alone (`head` is a slider's max and
// a scrub's clamp), a cursor is a real event seq (`head`, or the seq of an event
// already applied), and a tail's start seq never enters either arithmetic. A lobby
// proves the distinction: `/events` answers `head: 1` while the `enter` ack says
// `seq: 2`.
//
// That last thing is the only place the client touches a board outside a
// projection, and it is not rules: applying the server's own committed move (the
// payload names the piece that lands, the square the castling rook came from, the
// square the en-passant pawn is removed from) needs no legality test. Legality
// stays the server's; an imported file is a recording, and a recording cannot
// make a move that was never committed.
//
// The two export links are one affordance with two renderings: `export` is the
// log's own JSON (the format *open a saved game* reads back) and `pgn` is the same
// rows rendered as a game file. Both urls come from `cmd.ts`, which is why they
// cannot drift apart on a `g` or a `download`, and neither file is a second source
// of truth: the log is the truth, so a log with a takeback in it renders as the
// moves that remain and the undone plies are simply not in the file.

import { downloadUrl, fetchEvents, pgnDownloadUrl, viewAt } from "./cmd.js";
import { byId, clear, make, replaceText, setText, show } from "./display.js";
import { appPaneUp } from "./keys.js";
import { applyGameEnd } from "./results.js";
import {
  boardOf,
  type Client,
  type LegalTarget,
  type Projection,
  type StreamEvent,
} from "./types.js";

/**
 * The standard start position, by square. This is the only chess fact in this file
 * apart from the FEN reader below, and both are only used to *draw a recording* of a
 * game the server already played: a recording states the position it began from, and
 * this is what gets drawn when the file does not state one.
 */
const STANDARD_START: Record<string, string> = {};
{
  const back = ["rook", "knight", "bishop", "queen", "king", "bishop", "knight", "rook"];
  for (let file = 0; file < 8; file++) {
    const f = "abcdefgh".slice(file, file + 1);
    STANDARD_START[`${f}1`] = `${back[file]}-white`;
    STANDARD_START[`${f}2`] = "pawn-white";
    STANDARD_START[`${f}7`] = "pawn-black";
    STANDARD_START[`${f}8`] = `${back[file]}-black`;
    for (let rank = 3; rank <= 6; rank++) {
      STANDARD_START[`${f}${rank}`] = "blank";
    }
  }
}

/**
 * The pieces a FEN placement field names, in the wire vocabulary `projection.board`
 * uses. A lowercase letter is black, an uppercase one white - the only reason this
 * file knows chess letters at all is that a recording's `start` field is a FEN,
 * because a FEN is the format another site hands you.
 */
const FEN_PIECE: Record<string, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

/**
 * The board a recording says it started from, or null when it did not say.
 *
 * Deliberately dumb, and that is the point: this reader only has to survive a string
 * the server already validated and normalized (eight rows, piece letters, empty
 * counts, then the fields after the placement field, which a board does not need),
 * because a position a FEN can *spell* but chess cannot *be* never reaches a
 * recording - the create call refused it before anybody sat down. So there is no
 * legality test here, no king count, no "is this the standard start": a reader with
 * opinions would be a second validator, and the server's answer about a position is
 * the only answer that has to be right.
 *
 * An unreadable field answers null, which draws the standard start rather than a
 * half-parsed board: a file that cannot say where it began is exactly the file this
 * reader existed to serve before the `start` field did.
 */
export function boardFromFen(fen: unknown): Record<string, string> | null {
  if (typeof fen !== "string") {
    return null;
  }
  const rows = fen.trim().split(/\s+/)[0].split("/");
  if (rows.length !== 8) {
    return null;
  }
  const board: Record<string, string> = {};
  for (let r = 0; r < 8; r++) {
    // A FEN names rank 8 first; the wire board is keyed by square name.
    const rank = 8 - r;
    let file = 0;
    for (const ch of rows[r]) {
      const code = ch.charCodeAt(0);
      if (code >= 49 && code <= 56) {
        // `5` stands for five empty squares.
        for (let i = 0; i < code - 48; i++) {
          if (file > 7) {
            return null;
          }
          board[`${"abcdefgh".slice(file++, file)}${rank}`] = "blank";
        }
        continue;
      }
      const kind = FEN_PIECE[ch.toLowerCase()];
      if (kind === undefined) {
        return null;
      }
      const color = code >= 97 ? "black" : "white";
      board[`${"abcdefgh".slice(file++, file)}${rank}`] = `${kind}-${color}`;
    }
    if (file !== 8) {
      return null;
    }
  }
  return board;
}

/**
 * Apply one committed `game.move` payload to a board map, in place.
 *
 * The payload carries everything the move did: the piece that lands on `to`, the
 * rook that castled (`from2`/`to2`), and the pawn an en-passant capture removed
 * (`from2` is that pawn's square). So a board can be walked forward without
 * knowing any rule - a recording, not a re-derivation.
 *
 * A payload that does not NAME the piece changes nothing, because it is not a claim
 * about the board: a log read of a game that hides information nulls `piece` while it
 * keeps `from` and `to` - the squares a move touched are public, which piece moved is
 * not. Folding such a row anyway would blank `from` and blank `to`, inventing a board
 * the file never stated, so the fold stops at what the rows say and `paintMoveList`
 * says on the line that the board is therefore the file's best answer.
 */
export function foldMoveOnto(board: Record<string, string | null>, payload: Record<string, unknown>): void {
  const from = String(payload.from ?? "");
  const to = String(payload.to ?? "");
  const piece = typeof payload.piece === "string" ? payload.piece : "";
  if (!from || !to || !piece) {
    return;
  }
  board[from] = "blank";
  if (payload.ep === true && payload.from2) {
    // The captured pawn sits on a square the mover never touched.
    board[String(payload.from2)] = "blank";
  }
  if (payload.castle === true && payload.from2 && payload.to2) {
    // The rook moved too, and the payload names both squares: the rook's home and
    // the square it jumped to. The colour comes from the king's own wire name.
    const color = piece.split("-")[1] ?? "white";
    board[String(payload.from2)] = "blank";
    board[String(payload.to2)] = `rook-${color}`;
  }
  board[to] = piece;
}
/**
 * The whole board a `game.undone` row carries, in the shape this file draws from.
 *
 * A takeback row is a checkpoint, not an instruction to walk the board backwards: the
 * row states the position the game returned to, so a recording folds to the same board
 * the server folds to without this file re-deriving anything. `null` answers for the
 * rows that do not carry it - which is not only old files: while a game that hides
 * information is still running, its log read nulls `restored` on purpose, because the
 * field is the whole board and the whole board is what the game is hiding.
 */
function boardFromRestored(v: unknown): Record<string, string> | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return null;
  }
  const map = (v as Record<string, unknown>).board;
  if (map === null || typeof map !== "object" || Array.isArray(map)) {
    return null;
  }
  const out: Record<string, string> = {};
  let named = 0;
  for (const [sq, piece] of Object.entries(map as Record<string, unknown>)) {
    if (typeof piece !== "string" || !/^[a-h][1-8]$/.test(sq)) {
      return null;
    }
    out[sq] = piece;
    if (piece !== "blank") {
      named++;
    }
  }
  // A board with no piece on it is not a position, and 64 empty keys is what a
  // truncated row looks like once JSON has had its way with it.
  return named > 0 ? out : null;
}


/**
 * The board a recording describes: the position it began from, the moves it logged,
 * and any `game.undone` checkpoint it logged along the way. Exported and pure so a
 * check can drive the claim it carries - "the file alone draws the game the log
 * recorded", which for a game from a pasted position, or one with a takeback in it,
 * is exactly the claim nobody should have to take on faith.
 */
export function boardFromLog(events: StreamEvent[], start?: string | null): Record<string, string> {
  let board: Record<string, string> = boardFromFen(start) ?? { ...STANDARD_START };
  for (const e of events) {
    if (e.type === "game.move") {
      foldMoveOnto(board, e.payload);
    } else if (e.type === "game.undone") {
      // Assign, never unwind: the row names the position the game returned to, so an
      // undo cannot drift here and this file needs none of the castling, en-passant
      // or repetition bookkeeping that walking the moves backwards would have to
      // guess at. A null `restored` (a redacted dark read, or an old file) is not a
      // claim about the board, so it changes nothing.
      const restored = boardFromRestored(e.payload.restored);
      if (restored !== null) {
        board = restored;
      }
    }
  }
  return board;
}

/** UCI for a move row, including legacy promotion fields when `uci` is absent. */
function moveUci(payload: Record<string, unknown>): string {
  if (typeof payload.uci === "string" && payload.uci !== "" && payload.uci !== "null") {
    return payload.uci;
  }
  const kind = typeof payload.piece === "string" ? payload.piece.split("-")[0] : "";
  const suffix = payload.promotes === true
    ? ({ queen: "q", rook: "r", bishop: "b", knight: "n" } as Record<string, string>)[kind] ?? ""
    : "";
  return `${String(payload.from ?? "")}${String(payload.to ?? "")}${suffix}`;
}

/**
 * Fold a `game.move` into the projection this client already believes, so the
 * board repaints the moment the event lands instead of waiting for a refresh
 * round trip. The dots are dropped: after somebody else's move the server's
 * `legalTargets` is the one thing the payload does not carry, and showing a
 * stale dot a click would be refused is worse than a dot that appears a moment
 * later.
 */
export function foldEventInto(p: Projection, ev: StreamEvent): Projection {
  const payload = ev.payload;
  if (ev.type === "game.move") {
    // The copy is the CURRENT belief, and a row that does not name its piece changes
    // nothing in it (`foldMoveOnto`): a game that hides information keeps the squares
    // public and withholds which piece moved, so the board this tab holds is the one a
    // moment ago, not an invented one. `applyEvent` schedules the authoritative refresh
    // right after this fold, and that read answers the position from this seat's eyes.
    const board: Record<string, string | null> = { ...boardOf(p) };
    foldMoveOnto(board, payload);
    const colors = p.seatColor;
    const moverSeat = payload.seat;
    const moverColor =
      colors && (moverSeat === 0 || moverSeat === 1)
        ? (colors as Record<string, unknown>)[String(moverSeat)]
        : undefined;
    const turn = moverColor === "white" ? "black" : moverColor === "black" ? "white" : p.turn;
    const mate = payload.mate === true;
    const stalemate = payload.stalemate === true;
    return {
      ...p,
      board,
      ply: Number(payload.ply ?? p.ply ?? 0),
      turn,
      lastMove: {
        from: String(payload.from),
        to: String(payload.to),
        san: typeof payload.san === "string" ? payload.san : null,
        fide: typeof payload.fide === "string" ? payload.fide : null,
        uci: moveUci(payload),
        ply: Number(payload.ply ?? 0),
      },
      // A redacted row states `check: null`, and null is not false: the file is not
      // telling this reader whether anybody is in check.
      check: payload.check === null ? null : payload.check === true,
      legalTargets: [] as LegalTarget[],
      clocks: (payload.clocks as { w: number; b: number } | null) ?? p.clocks ?? null,
      clockAtMs: Number(payload.at ?? p.clockAtMs ?? 0),
      halfmove: Number(payload.halfmove ?? p.halfmove ?? 0),
      fullmove: Number(payload.fullmove ?? p.fullmove ?? 1),
      castling: typeof payload.castling === "string" ? payload.castling : p.castling,
      epTarget: payload.epTarget === null ? null : (payload.epTarget as string | undefined) ?? p.epTarget ?? null,
      result:
        mate || stalemate
          ? {
              reason: mate ? "mate" : "stalemate",
              winnerSeat: mate && (moverSeat === 0 || moverSeat === 1) ? moverSeat : null,
            }
          : p.result ?? null,
      status:
        mate || stalemate
          ? mate
            ? "checkmate"
            : "stalemate - draw"
          : p.status,
    };
  }
  if (ev.type === "game.ended") {
    return applyGameEnd(p, payload);
  }
  if (ev.type === "game.undone") {
    // A takeback row is a checkpoint: the board is ASSIGNED from the row rather than
    // unwound, exactly as `boardFromLog` does it, so an undo cannot drift here and this
    // file never re-derives the castling rights, the en-passant square or the
    // repetition counts that walking the moves backwards would have to guess at. The
    // clocks come from the row too - a takeback refunds nobody's thinking time.
    const restored = payload.restored as Record<string, unknown> | null;
    const board = restored === null ? null : boardFromRestored(restored);
    if (board === null || restored === null) {
      // The one case a row does not state the board: a log read of a game that hides
      // information while it is still running nulls `restored` on purpose. The board
      // this tab is holding is then the PRE-undo one, which is a statement the log no
      // longer supports, so the dots go and the line says what happened instead of
      // letting a stale board sit under it. The authoritative refresh re-derives the
      // position from this seat's own eyes a moment later.
      return {
        ...p,
        legalTargets: [] as LegalTarget[],
        lastMove: null,
        ply: Number(payload.ply ?? p.ply ?? 0),
        clocks: (payload.clocks as { w: number; b: number } | null) ?? p.clocks ?? null,
        clockAtMs: Number(payload.clockAtMs ?? p.clockAtMs ?? 0),
        check: null,
        status: `a takeback was accepted - ${Number(payload.taken ?? 0)} plies taken back`,
      };
    }
    return {
      ...p,
      board,
      // `restored` carries the position's own side to move, so no arithmetic about how
      // many plies went back is needed to know whose turn it is again.
      turn: restored.turn === "black" || restored.turn === "white" ? restored.turn : p.turn,
      castling: typeof restored.castling === "string" ? restored.castling : p.castling,
      epTarget:
        restored.epTarget === undefined ? (p.epTarget ?? null) : (restored.epTarget as string | null) ?? null,
      halfmove: Number(restored.halfmove ?? p.halfmove ?? 0),
      fullmove: Math.max(1, Number(restored.fullmove ?? p.fullmove ?? 1)),
      ply: Number(payload.ply ?? p.ply ?? 0),
      lastMove: null,
      // `restored` names a board, not a verdict: whether that position is a check is
      // the server's read of the position, so this says "not stated" and the
      // authoritative refresh answers it from this seat's own eyes.
      check: null,
      legalTargets: [] as LegalTarget[],
      clocks: (payload.clocks as { w: number; b: number } | null) ?? p.clocks ?? null,
      clockAtMs: Number(payload.clockAtMs ?? p.clockAtMs ?? 0),
      status: `a takeback was accepted - ${Number(payload.taken ?? 0)} plies taken back`,
    };
  }
  if (ev.type === "clock.tick") {
    const clocks = payload.clocks as { w?: number; b?: number } | undefined;
    if (!clocks || typeof clocks.w !== "number" || typeof clocks.b !== "number") {
      return p;
    }
    // `dueAtMs` rides a tick row only when the pace changed: an accepted `extend` or
    // `shorten` writes a tick that ASSIGNS the new bank and the new deadline in one row, so
    // the fold assigns both instead of accruing. An ordinary tick carries no `dueAtMs` and
    // must not clear one - the deadline is state, and only the row that changed it is
    // allowed to say what it is now.
    return {
      ...p,
      clocks: { w: clocks.w, b: clocks.b },
      clockAtMs: Number(payload.at ?? p.clockAtMs ?? 0),
      dueAtMs: typeof payload.dueAtMs === "number" ? payload.dueAtMs : (p.dueAtMs ?? null),
      moveMs: typeof payload.moveMs === "number" ? payload.moveMs : (p.moveMs ?? null),
    };
  }
  return p;
}

export class HistoryPanel {
  private readonly client: Client;
  private watchCode: string | null = null;
  private gameNo = 0;
  /** The log this panel is showing: live (server folds) or imported (local fold). */
  private events: StreamEvent[] = [];
  private head = 0;
  private index = 0;
  private timer: number | undefined = undefined;
  /** An imported recording: a local replay, with no server to scrub against. */
  private imported: StreamEvent[] | null = null;
  /**
   * The position the imported recording says it began from (its `start`: a normalized
   * FEN, or null for the standard start). Only the local fold needs it - a live board
   * is the server's own - which is why it travels with `imported` and nowhere else.
   */
  private start: string | null = null;
  private slider: HTMLInputElement | null = null;
  private busy = false;
  /** The util row's toggle: a closed panel stays closed until the next press,
   *  because the projection re-renders this panel on every move and a bare
   *  `watchCode !== null` would reopen it under a player who dismissed it. */
  private userClosed = false;

  constructor(client: Client) {
    this.client = client;
    this.wire();
  }

  private wire(): void {
    on("btnReplay", () => {
      void this.togglePlay();
    });
    on("btnBack", () => {
      void this.step(-1);
    });
    on("btnForward", () => {
      void this.step(1);
    });
    on("btnLive", () => {
      this.stopPlay();
      this.imported = null;
      this.start = null;
      this.index = this.head;
      this.client.followHead();
      this.paint();
    });
    const slider = byId("seqSlider");
    if (slider instanceof HTMLInputElement) {
      this.slider = slider;
      slider.addEventListener("input", () => {
        this.stopPlay();
        void this.scrubTo(Number(slider.value) || 1);
      });
    }
    const file = byId("inpImport");
    if (file instanceof HTMLInputElement) {
      file.addEventListener("change", () => {
        const picked = file.files?.[0];
        if (picked) {
          void this.loadFile(picked);
        }
      });
    }
    on("btnHistory", () => {
      this.toggle();
    });
  }

  /** Which stream this panel scrubs, refreshed from the projection every render. */
  setSource(watchCode: string | null, gameNo: number): void {
    if (this.watchCode !== watchCode || this.gameNo !== gameNo) {
      this.imported = null;
      this.start = null;
      this.events = [];
      this.head = 0;
      this.index = 0;
    }
    this.watchCode = watchCode;
    this.gameNo = gameNo;
  }

  /** Track the live log: every event the page applies is offered here. */
  noteEvent(ev: StreamEvent): void {
    if (this.imported) {
      // An imported recording is its own timeline; a live event must not extend it.
      return;
    }
    if (ev.stream === undefined || ev.stream === "table") {
      // Table-level events (presence, offers, seat claims) change the side panel,
      // not the board, and the scrub slider is a board timeline.
      this.paintMoveList();
      return;
    }
    if (this.events.length === 0 || ev.seq > this.events[this.events.length - 1].seq) {
      this.events.push(ev);
      this.head = ev.seq;
      if (!this.client.scrubbing()) {
        this.index = this.head;
      }
      this.paint();
    }
  }

  renderFrom(p: Projection): void {
    const t = p.table;
    if (t && t.gameNo > 0 && this.head === 0) {
      // First paint on a table with a game already playing: the log is fetched
      // once, so the slider has a range and the move list has its lines.
      void this.loadRange(1, null);
    }
    // Both save links come from `cmd.ts`, built from the same two facts (the watch
    // code this panel scrubs, and the game number the projection names), so the pair
    // cannot drift apart on a `g` or a `download`: `export` is the log's own JSON and
    // `pgn` is the same rows rendered as a game file, and both are files not pages.
    const exportGameNo = t && t.gameNo > 0 ? t.gameNo : null;
    const exportLink = byId("lnkExport");
    const pgnLink = byId("lnkPgn");
    if (this.watchCode) {
      if (exportLink instanceof HTMLAnchorElement) {
        exportLink.href = downloadUrl(this.watchCode, exportGameNo);
      }
      if (pgnLink instanceof HTMLAnchorElement) {
        pgnLink.href = pgnDownloadUrl(this.watchCode, exportGameNo);
      }
    }
    show("historyPanel", this.watchCode !== null && !this.userClosed && appPaneUp());
    this.paint();
  }

  /** The util row's toggle: flips `userClosed` and paints THIS panel, through
   *  the same condition `renderFrom` uses - the projection re-renders the panel
   *  on every move, and a bare `watchCode !== null` would reopen it under a
   *  player who dismissed it. */
  toggle(): void {
    this.setOpen(this.userClosed);
  }

  /** Open or dismiss the panel without relying on a hidden console button. */
  setOpen(open: boolean): void {
    this.userClosed = !open;
    const p = this.client.projection();
    if (p) {
      this.renderFrom(p);
    }
  }

  /** Read a range of the log. Below the head the server marks it immutable. */
  private async loadRange(from: number, to: number | null): Promise<void> {
    if (!this.watchCode) {
      return;
    }
    const res = await fetchEvents(this.watchCode, from, to, this.gameNo || null);
    if (res.ok !== true) {
      return;
    }
    const events = Array.isArray(res.events) ? (res.events as StreamEvent[]) : [];
    const head = Number(res.head ?? 0);
    this.events = events;
    this.head = head || (events.length > 0 ? events[events.length - 1].seq : 0);
    if (!this.client.scrubbing()) {
      this.index = this.head;
    }
    this.paint();
  }

  /**
   * Show the board as it was at `seq`. The server folds it (`/view?seq=`), so a
   * scrub is a projection like any other and a panel cannot tell it apart from a
   * live one except by the bar that says so - and by the `true` that tells
   * `main.ts` this is a past point, which is what stops a click on the scrubbed
   * board from becoming a move against the head.
   *
   * The read carries this tab's own bearer, because WHO is asking is a fact about
   * the answer: colour (and therefore which way the board is flipped), the status
   * sentence and whose legal-target dots are painted are all seat facts, and in a
   * series with alternating sides the colour a seat held in the scrubbed game is a
   * fact about that game, so only the server's fold of it can name it. A spectator
   * has only a watch code, so their scrub is the public view, exactly as before.
   */
  private async scrubTo(seq: number): Promise<void> {
    if (this.imported) {
      this.index = Math.max(1, Math.min(seq, this.head));
      this.applyImported();
      this.paint();
      return;
    }
    if (!this.watchCode || this.busy || this.gameNo === 0) {
      return;
    }
    this.busy = true;
    try {
      const clamped = Math.max(1, Math.min(seq, this.head || seq));
      const res = await viewAt(this.watchCode, clamped, this.gameNo, this.client.session()?.token);
      if (res.ok === true && res.projection) {
        this.index = clamped;
        this.client.applyProjection(res.projection as Projection, clamped < this.head);
      } else if (res.code) {
        const err = res as { code?: string; message?: string };
        this.client.note(err.message ?? "there is nothing at that point in the log", "error");
      }
    } finally {
      this.busy = false;
    }
  }

  private async step(delta: number): Promise<void> {
    const target = (this.index || this.head) + delta;
    if (target >= 1 && target <= this.head) {
      await this.scrubTo(target);
    }
  }

  private togglePlay(): void {
    if (this.timer !== undefined) {
      this.stopPlay();
      return;
    }
    if (this.head <= 1) {
      this.client.note("there is nothing to replay yet", "info");
      return;
    }
    this.index = 0;
    void this.playTick();
    this.timer = setInterval(() => {
      void this.playTick();
    }, 900);
    this.paint();
  }

  private async playTick(): Promise<void> {
    if (this.index >= this.head) {
      this.stopPlay();
      this.paint();
      return;
    }
    await this.scrubTo(this.index + 1);
  }

  private stopPlay(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** A downloaded file becomes a local replay: no server, no token, no code. */
  private async loadFile(file: File): Promise<void> {
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const recording = importedRecording(parsed);
      if (recording === null) {
        this.client.note("that file is not a newchess event export", "error");
        return;
      }
      const { events, start } = recording;
      this.start = start;
      this.imported = events;
      this.events = events;
      this.client.note(`replaying ${file.name} - ${events.length} moves, read from this file alone`, "info");
    } catch {
      this.client.note("that file could not be read", "error");
    }
  }

  /**
   * Draw the imported recording. The board is folded locally from the payloads
   * (see `boardFromLog`) because the file is a recording of moves the server
   * already judged, and the projection this tab holds still supplies everything
   * the log does not: the seats, their colours, and the codes.
   */
  private applyImported(): void {
    const p = this.client.projection();
    if (!p) {
      return;
    }
    const upto = this.events.slice(0, Math.max(0, this.index));
    const board = boardFromLog(upto, this.start);
    const last = upto.filter((e) => e.type === "game.move").pop();
    this.client.applyProjection({
      ...p,
      board,
      legalTargets: [],
      ply: last ? Number(last.payload.ply ?? upto.length) : 0,
      lastMove: last
        ? {
            from: String(last.payload.from),
            to: String(last.payload.to),
            san: typeof last.payload.san === "string" ? last.payload.san : null,
            fide: typeof last.payload.fide === "string" ? last.payload.fide : null,
            uci: moveUci(last.payload),
            ply: Number(last.payload.ply ?? 0),
          }
        : null,
      check: last ? (last.payload.check === null ? null : last.payload.check === true) : null,
      status: `replaying a saved game - showing ${upto.length} of ${this.events.length} moves`,
    });
  }

  private paint(): void {
    const slider = this.slider;
    if (slider) {
      slider.min = "1";
      slider.max = `${Math.max(1, this.head)}`;
      slider.value = `${Math.max(1, this.index || this.head)}`;
      slider.disabled = this.head <= 1;
    }
    setText("seqLine", this.head > 0 ? `move ${this.index || this.head} of ${this.head}` : "no moves yet");
    show("btnLive", this.client.scrubbing() || this.imported !== null);
    show("btnReplay", this.head > 1);
    const replayBtn = byId("btnReplay");
    if (replayBtn) {
      replaceText(replayBtn, this.timer !== undefined ? "pause" : "replay");
    }
    this.paintMoveList();
  }

  /**
   * The move list: the log's own SAN strings, two columns, with the scrub line marked,
   * and a row of its own for every `game.undone` the log wrote. The undo is in the list
   * because the record IS the transparency: an undo appended a row rather than editing
   * the moves out of existence, and a reader of the file is owed the difference. The
   * row number comes from the move rows' own `fullmove`, because a takeback renumbers
   * the tail of the list and a client-side counter would then disagree with the server.
   */
  private paintMoveList(): void {
    const el = byId("moveList");
    if (!el) {
      return;
    }
    clear(el);
    const plies = this.events.filter((e) => e.type === "game.move" || e.type === "game.undone");
    if (!plies.some((e) => e.type === "game.move")) {
      el.appendChild(make("p", "note", "no moves yet - play one and it appears here"));
      return;
    }
    // A file read while its game was still hiding information names the squares every
    // move touched but not the pieces that moved, and this board was folded from those
    // rows: the reader has to know the board is the file's best answer, not the truth.
    if (plies.some((e) => e.type === "game.move" && typeof e.payload.piece !== "string")) {
      el.appendChild(
        make(
          "p",
          "note",
          "this file was read while the game was still hidden - the squares are named, the pieces are not, so this board is the file's best answer",
        ),
      );
    }
    let white: StreamEvent | null = null;
    for (const ev of plies) {
      if (ev.type === "game.undone") {
        if (white !== null) {
          el.appendChild(this.moveRow([white, null]));
          white = null;
        }
        el.appendChild(this.undoRow(ev));
        continue;
      }
      if (white === null) {
        white = ev;
        continue;
      }
      el.appendChild(this.moveRow([white, ev]));
      white = null;
    }
    if (white !== null) {
      el.appendChild(this.moveRow([white, null]));
    }
  }

  /** One move number and its two plies (the black column is blank when there was none). */
  private moveRow(plies: (StreamEvent | null)[]): HTMLElement {
    const row = make("div", "moveRow");
    const first = plies[0];
    const no = first ? Number(first.payload.fullmove ?? 0) : 0;
    row.appendChild(make("span", "moveNo", `${no > 0 ? no : "?"}.`));
    for (const ev of plies) {
      if (!ev) {
        row.appendChild(make("span", "moveCell", ""));
        continue;
      }
      const cell = make("button", "moveCell", plyText(ev));
      cell.type = "button";
      if (ev.seq === this.index) {
        cell.classList.add("moveCell-current");
      }
      cell.addEventListener("click", () => {
        this.stopPlay();
        void this.scrubTo(ev.seq);
      });
      row.appendChild(cell);
    }
    return row;
  }

  /** A takeback, spelled as what it is: the row names how many plies it took back. */
  private undoRow(ev: StreamEvent): HTMLElement {
    const row = make("div", "moveRow");
    row.appendChild(make("span", "moveNo", ""));
    const taken = Number(ev.payload.taken ?? 0);
    row.appendChild(
      make("span", "undoCell", taken > 0 ? `takeback - ${taken} ${taken === 1 ? "move" : "moves"} taken back` : "takeback"),
    );
    return row;
  }

  stop(): void {
    this.stopPlay();
  }
}

/**
 * What one ply's cell says.
 *
 * New rows carry canonical SAN. When a file nulls it - a read of a game that hides
 * information - UCI retains the public coordinates and promotion piece. An old
 * coordinate-only row retains its stored text here: this renderer has no position
 * context from which to derive SAN without guessing.
 */
function plyText(ev: StreamEvent): string {
  const san = ev.payload.san;
  if (typeof san === "string" && san !== "" && san !== "null") {
    return san;
  }
  const fide = ev.payload.fide;
  if (typeof fide === "string" && fide !== "" && fide !== "null") {
    return fide;
  }
  const uci = ev.payload.uci;
  if (typeof uci === "string" && uci !== "" && uci !== "null") {
    return uci;
  }
  const from = ev.payload.from;
  const to = ev.payload.to;
  if (typeof from === "string" && typeof to === "string" && from && to) {
    return `${from}-${to}`;
  }
  return "(no move named)";
}

/**
 * The shape `?download` writes, read back for a local replay: its rows, and the
 * position the file says the game began from.
 *
 * `start` comes from the doc, not from a row, because a GAME-stream file holds only
 * that game's rows - the table's `table.created` row lives on another stream - so a
 * recording of a game from a pasted position would otherwise lose the one fact a
 * local fold cannot do without. A file written before the field existed reads null,
 * which is the standard start, which is what every such file meant.
 */
function importedRecording(parsed: unknown): { events: StreamEvent[]; start: string | null } | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const doc = parsed as Record<string, unknown>;
  if (!Array.isArray(doc.events)) {
    return null;
  }
  const out: StreamEvent[] = [];
  for (const raw of doc.events) {
    if (raw === null || typeof raw !== "object") {
      continue;
    }
    const e = raw as Record<string, unknown>;
    if (typeof e.type !== "string") {
      continue;
    }
    out.push({
      seq: Number(e.seq ?? out.length + 1),
      ts: Number(e.ts ?? 0),
      actor: typeof e.actor === "string" ? e.actor : "",
      type: e.type,
      payload: (e.payload ?? {}) as Record<string, unknown>,
      stream: typeof e.stream === "string" ? e.stream : undefined,
    });
  }
  // The position the file says it began from, in the precedence the two shapes
  // allow: the doc's own `start` (which every export carries, of either stream),
  // then a `table.created` row's `start` (the table-stream file's shape - a game
  // stream never carries that row), then null, which is the standard start. A file
  // written before either field existed reads null, which is what it always meant.
  const created = out.find((e) => e.type === "table.created");
  const fromDoc = typeof doc.start === "string" && doc.start !== "" ? doc.start : null;
  const fromRow = typeof created?.payload.start === "string" && created.payload.start !== "" ? created.payload.start : null;
  // A game export is the interesting one; a table export (no `g`) has no board, so
  // it replays as an empty board with the table's own events.
  return { events: out, start: fromDoc ?? fromRow };
}

function on(id: string, fn: () => void): void {
  const el = byId(id);
  if (el) {
    el.addEventListener("click", fn);
  }
}
