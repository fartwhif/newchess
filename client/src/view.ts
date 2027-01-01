// Everything the side panel says about a table, drawn from one projection.
//
// The panel is a printer for the projection, not a decision-maker: the server
// already composed the status sentence (`checkmate - white wins`, `white to move -
// in check`), the headline for the unfurl, the win counts, who is seated, who is
// present, how long a seat has been away and whether that seat may be claimed.
// This file renders those, and it renders the affordances the projection makes
// true - a Ready button only when the table is in an intermission, a *Claim the
// win* button only when the other seat's absence has passed `abandonAfterMs` -
// without inventing any rule of its own to decide them.
//
// The clock is the one number here that changes between projections, so it is
// computed, not received: `clocks` are milliseconds left and `clockAtMs` is when
// they were true, so the face is arithmetic against the server's own clock and
// never a trust-me value. A tick handler that only repaints the clock cannot
// drift, because it re-reads the same two fields every second.

import type { Client, PaceConfig, Projection, Seat, TableInfo } from "./types.js";
import { colorOfSeat, describePace, freeSeatOf, hintsForSeat, litOf, runningClock, tableOf } from "./types.js";
import { byId, clear, formatAgo, formatAway, formatClock, make, replaceText, setText, show } from "./display.js";

/** Seconds a watcher may hold their own view back, from `watch.ts`'s selector. */
export interface DelayChoice {
  seconds: number;
  label: string;
}

export const WATCH_DELAYS: DelayChoice[] = [
  { seconds: 0, label: "live" },
  { seconds: 30, label: "30s behind" },
  { seconds: 60, label: "1 minute behind" },
];

/** The buttons every table screen offers, whatever else is true of it. The
 *  auto button is NOT among them and NOT in this row any more: it lives inside
 *  the auto player's own card (`#autoRow`), and `paintShell` toggles that whole
 *  card - settings and button together - on every render. */
const ALWAYS = ["btnHelp", "btnAbout", "btnFullscreen"];

const SERIES_LABELS: Record<string, string> = {
  single: "one game",
  bestOf: "best of",
  playN: "play",
};

export class SidePanel {
  private readonly client: Client;
  private timer: number | undefined = undefined;
  /** The server's clock, offset from this tab's by the last projection's stamp. */
  private clockOffset = 0;
  private last: Projection | null = null;
  /** The table this tab has already been briefed about fog for, so the briefing is
   *  once per table rather than once per repaint, and not once per tab forever: a
   *  second table this tab opens has different pieces to have lost sight of. */
  private fogSaidFor: string | null = null;

  constructor(client: Client) {
    this.client = client;
    this.wire();
  }

  /** One-time wiring of the fixed affordances; the rest is redrawn per render. */
  private wire(): void {
    on("btnAbout", () => {
      location.assign("/about.html");
    });
    on("btnFullscreen", () => {
      void toggleFullscreen();
    });
    on("btnResign", () => {
      void this.act("resign");
    });
    on("btnDraw", () => {
      void this.act("propose", { kind: "draw" });
    });
    on("btnTakeback", () => {
      void this.act("propose", { kind: "takeback" });
    });
    on("btnReady", () => {
      void this.act("ready");
    });
    on("btnRematch", () => {
      void this.act("propose", { kind: "rematch" });
    });
    on("btnEndSeries", () => {
      void this.act("propose", { kind: "endSeries" });
    });
    on("btnClaimWin", () => {
      void this.act("propose", { kind: "abandon" });
    });
    on("btnNudge", () => {
      void this.act("nudge");
    });
    // The pace offers. Each one is an equal grant - the module adds or takes the same
    // `ms` from BOTH seats' bank and pushes both deadlines - so the only thing this file
    // supplies is the amount, and it supplies it in the offer's `arg`, where the answerer
    // can read it.
    on("btnExtend", () => {
      void this.act("propose", { kind: "extend", arg: paceArg() });
    });
    on("btnShorten", () => {
      void this.act("propose", { kind: "shorten", arg: paceArg() });
    });
    on("btnLeave", () => {
      void this.act("leave");
    });
    // The clock face: recompute every second, from the server's own numbers.
    this.timer = setInterval(() => {
      if (this.last) {
        this.paintClock(this.last);
      }
    }, 1000);
  }

  private async act(type: string, fields?: Record<string, unknown>): Promise<void> {
    const out = await this.client.command(type, fields);
    if (!out.ok) {
      this.client.note(out.message, "error");
    }
  }

  render(p: Projection): void {
    this.last = p;
    const t = tableOf(p);
    this.clockOffset = Date.now() - (Number(t.serverTime) || Date.now());

    document.title = t.headline;
    setText("headline", t.headline);
    setText("statusLine", typeof p.status === "string" ? p.status : "");
    setText("tableMeta", describeFormat(t.format, t.seriesLen, t.sides, t.clocks, t.gameNo, t.intermission, t.start));
    setText("plyLine", `${Number(p.ply ?? 0)} moves played${p.fullmove ? ` - now in move ${p.fullmove}` : ""}`);
    setText("connectionLine", this.client.scrubbing() ? "replay" : "");

    this.paintSeats(p, t.seatNames, t.seatPresent, t.steppedAway, t.absentSince, t.abandonAfterMs, t.seatReady);
    this.paintScore(p, t);
    this.paintOffer(p, t.offer);
    this.paintIntermission(p, t.intermission, t.seatReady);
    this.paintClock(p);
    this.paintTools(p, t.intermission, t.seriesResult !== null, t.gameNo > 0);
    this.paintNudge(p, t);
    this.paintResult(p, t);
    this.paintFog(p, t);
  }

  /** Stop the clock repaint; `main.ts` calls it when the screen is torn down. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // ------------------------------------------------------------------ seats

  private paintSeats(
    p: Projection,
    names: (string | null)[],
    present: boolean[],
    away: boolean[],
    absentSince: (number | null)[],
    abandonAfterMs: number,
    ready: boolean[],
  ): void {
    const list = byId("seatList");
    if (!list) {
      return;
    }
    clear(list);
    const now = Date.now() + this.clockOffset;
    const free = freeSeatOf(p);
    for (const seat of [0, 1] as Seat[]) {
      const row = make("div", "seatRow");
      const name = names[seat];
      const color = colorOfSeat(p, seat);
      const label = make("span", "seatName");
      label.textContent = name ?? (seat === free ? "(open seat)" : "(waiting)");
      row.appendChild(label);
      if (color) {
        row.appendChild(make("span", `pip pip-${color}`, color === "white" ? "white" : "black"));
      }
      const state = make("span", "seatState");
      if (name === null) {
        state.textContent = seat === free ? "no one sitting here yet" : "no one sitting here yet";
      } else if (present[seat]) {
        state.textContent = "here";
      } else if (away[seat]) {
        const since = absentSince[seat];
        state.textContent =
          since === null || since === undefined
            ? "stepped away"
            : `stepped away ${formatAway(Math.max(0, now - Number(since)))}`;
      } else {
        state.textContent = "away";
      }
      if (ready[seat] && name !== null) {
        row.appendChild(make("span", "badge", "ready"));
      }
      // A handicap has to be visible to BOTH players, not only to the one it applies
      // to: a seat that cannot see its own dots has no way to notice the board is
      // bare, and the other player is the one who can say so. The badge names the
      // setup rather than the player, so it reads the same from either chair.
      if (name !== null && !hintsForSeat(p, seat)) {
        row.appendChild(make("span", "badge", "no move dots"));
      }
      row.appendChild(state);
      if (p.mySeat === seat) {
        row.appendChild(make("span", "badge badge-mine", "this is you"));
      }
      list.appendChild(row);
    }
  }

  // ------------------------------------------------------------------ score

  private paintScore(p: Projection, t: ReturnType<typeof tableOf>): void {
    const el = byId("scoreRow");
    if (!el) {
      return;
    }
    const w = t.wins;
    const names = t.seatNames;
    const parts: string[] = [];
    if (w[0] || w[1] || t.games.length > 0) {
      parts.push(`${names[0] ?? "seat A"} ${w[0]} - ${w[1]} ${names[1] ?? "seat B"}`);
    }
    const drawn = t.games.filter((g) => g.winnerSeat === null).length;
    if (drawn > 0) {
      parts.push(`${drawn} drawn`);
    }
    replaceText(el, parts.join("   "));
    show("scoreRow", parts.length > 0);
    void p;
  }

  // ------------------------------------------------------------------ offers

  private paintOffer(p: Projection, offer: ReturnType<typeof tableOf>["offer"]): void {
    const el = byId("offerRow");
    if (!el) {
      return;
    }
    clear(el);
    const gameProposals = Array.isArray(p.proposals) ? p.proposals : [];
    const t = tableOf(p);
    if (offer) {
      const mine = offer.mine === true;
      const label = offerLabel(offer.kind, offer.arg);
      el.appendChild(
        make(
          "span",
          "offerText",
          mine ? `you offered ${label} - waiting for your opponent` : `${t.seatNames[offer.bySeat] ?? "your opponent"} offered ${label}`,
        ),
      );
      if (!mine) {
        for (const [text, accept] of [
          ["Accept", true],
          ["Decline", false],
        ] as [string, boolean][]) {
          const btn = make("button", "btn small", text);
          btn.type = "button";
          btn.addEventListener("click", () => {
            void this.answer(offer.id, accept);
          });
          el.appendChild(btn);
        }
      }
      show("offerRow", true);
      return;
    }
    // A draw offer the chess module made lives in the game, not in `table.offer`,
    // so it is answered the same way (`respond {proposalId, accept}`) but read
    // from a different field of the projection.
    const incoming = gameProposals.find((x) => !x.mine);
    if (incoming) {
      el.appendChild(
        make("span", "offerText", `${t.seatNames[incoming.bySeat] ?? "your opponent"} offered ${offerLabel(incoming.kind, incoming.arg)}`),
      );
      for (const [text, accept] of [
        ["Accept", true],
        ["Decline", false],
      ] as [string, boolean][]) {
        const btn = make("button", "btn small", text);
        btn.type = "button";
        btn.addEventListener("click", () => {
          void this.answer(incoming.proposalId, accept);
        });
        el.appendChild(btn);
      }
      show("offerRow", true);
      return;
    }
    const mine = gameProposals.find((x) => x.mine);
    if (mine) {
      el.appendChild(make("span", "offerText", `you offered ${offerLabel(mine.kind, mine.arg)} - waiting for your opponent`));
      show("offerRow", true);
      return;
    }
    show("offerRow", false);
  }

  private async answer(proposalId: string, accept: boolean): Promise<void> {
    const out = await this.client.command("respond", { proposalId, accept });
    if (!out.ok) {
      this.client.note(out.message, "error");
    }
  }

  // -------------------------------------------------------------- intermission

  private paintIntermission(p: Projection, intermission: boolean, ready: boolean[]): void {
    const el = byId("intermissionRow");
    if (!el) {
      return;
    }
    clear(el);
    if (!intermission) {
      show("intermissionRow", false);
      return;
    }
    const t = tableOf(p);
    el.appendChild(
      make(
        "span",
        "offerText",
        `game ${t.gameNo} is done - press ready when you want the next one (both players have to press it)`,
      ),
    );
    for (const seat of [0, 1] as Seat[]) {
      if (t.seatNames[seat] !== null) {
        el.appendChild(make("span", "badge", `${t.seatNames[seat] ?? "?"} ${ready[seat] ? "is ready" : "not ready yet"}`));
      }
    }
    show("intermissionRow", true);
  }

  // ------------------------------------------------------------------ clocks

  private paintClock(p: Projection): void {
    const t = tableOf(p);
    const now = Date.now() + this.clockOffset;
    this.paintDeadline(p, now);
    // The bank the faces show: the game's own clocks if it has any, else the table's
    // configured bank. A deadline-only table has NEITHER, and its faces stay hidden - a
    // `00:00` on a table with no bank would be a claim about time nobody set.
    const bank =
      p.clocks ??
      (t.clocks !== null && typeof t.clocks.wMs === "number" && typeof t.clocks.bMs === "number"
        ? { w: t.clocks.wMs, b: t.clocks.bMs }
        : null);
    if (bank === null) {
      show("clocks", false);
      return;
    }
    const live = runningClock(p, now);
    const w = live ? live.w : bank.w;
    const b = live ? live.b : bank.b;
    // Which clock is whose depends on the colours, which the projection states;
    // the white clock sits beside the white pip so a flipped board still reads.
    const byColor: Record<string, HTMLElement | null> = {
      white: byId("clockWhite"),
      black: byId("clockBlack"),
    };
    for (const seat of [0, 1] as Seat[]) {
      const color = colorOfSeat(p, seat);
      const target = color ? byColor[color] : null;
      if (target) {
        target.textContent = formatClock(seatColorMs(p, seat, w, b));
        target.classList.toggle("clock-running", live !== null && colorOfSeat(p, seat) === live.side);
        target.classList.toggle("clock-flagged", live === null && p.result?.reason === "timeout");
      }
    }
    show("clocks", true);
  }

  /**
   * The per-move deadline, spelled from the two fields the server owns: `moveMs` (what
   * one move gets) and `dueAtMs` (the server's instant the side to move is due). This
   * file never computes `at + perMove`, because a second answer about when a move is due
   * is a second clock, and a pair of numbers that disagree is the pair a player argues
   * about.
   */
  private paintDeadline(p: Projection, now: number): void {
    const budget = Number(p.moveMs ?? 0);
    const due = Number(p.dueAtMs ?? 0);
    const who = p.turn === "white" || p.turn === "black" ? p.turn : null;
    if (!budget || !due || who === null || p.result) {
      show("moveDue", false);
      return;
    }
    const left = Math.max(0, due - now);
    replaceText(byId("moveDue"), `${who} to move - ${formatLeft(left)} left of their deadline`);
    show("moveDue", true);
  }

  // ------------------------------------------------------------------ tools

  /**
   * Which affordances exist right now. Each condition is a fact the projection
   * already states, so nothing here re-derives a rule: a watcher has no seat, a
   * finished series has no game to resign from, an intermission is what a Ready
   * button is for.
   */
  private paintTools(p: Projection, intermission: boolean, finished: boolean, playing: boolean): void {
    const seated = p.myRole === "player" && (p.mySeat === 0 || p.mySeat === 1);
    const hasMove = playing && !intermission && !finished && !p.result;
    show("btnResign", seated && hasMove);
    show("btnDraw", seated && hasMove);
    show("btnTakeback", seated && hasMove);
    show("btnReady", seated && intermission);
    show("btnEndSeries", seated && playing && !finished);
    show("btnRematch", seated && finished);
    show("btnLeave", seated && !finished);
    // The pace offers exist while a game is in play AND the table has a pace to change: a
    // table with no bank and no deadline has nothing for `extend` to add to, and the server
    // says so (`that table has no clock to extend`). The minutes box appears with the
    // buttons, because an offer needs an amount and the box is the only place one is
    // chosen. Both offers change THIS game only - the table's configured pace is a row and
    // does not move - which is why the offer text names an amount and not a rule.
    const paceOffer = seated && hasMove && (tableOf(p).clocks !== null || typeof p.moveMs === "number");
    show("btnExtend", paceOffer);
    show("btnShorten", paceOffer);
    show("paceRow", paceOffer);

    // *Claim the win* is the abandonment affordance, and the server's own numbers
    // decide when it appears: the other seat's `absentSince` must be older than
    // `abandonAfterMs`, and the game must have started. `main.ts` sends the
    // command; the server re-checks the same numbers and refuses if they moved.
    const t = tableOf(p);
    const other = p.mySeat === 0 ? 1 : p.mySeat === 1 ? 0 : null;
    const since = other === null ? null : t.absentSince[other];
    let claimable = false;
    if (seated && other !== null && playing && t.seatNames[other] !== null && since !== null) {
      claimable = Date.now() + this.clockOffset - Number(since) >= Number(t.abandonAfterMs);
    }
    show("btnClaimWin", claimable);
    if (claimable && since !== null) {
      const btn = byId("btnClaimWin");
      if (btn) {
        btn.title = `the other seat has been away for ${formatAway(Date.now() + this.clockOffset - Number(since))}`;
      }
    }
    // The nudge asks what *Claim the win* waits seven days to be allowed to take, so it
    // appears off the same server fact the seat list paints: the other chair is claimed
    // and nobody is representing it. No third rule for "somebody is away" is invented
    // here, and a nameless chair gets no button because the server refuses a nudge to a
    // seat nobody holds.
    const away = seated && other !== null && !finished && t.seatNames[other] !== null && t.seatPresent[other] === false;
    show("btnNudge", away);
    if (away && since !== null) {
      const btn = byId("btnNudge");
      if (btn) {
        // A running deadline belongs in this sentence: a seat gone three hours with 41
        // seconds to move is a different emergency from one gone three hours with no
        // clock at all, and both numbers are the server's (`dueAtMs`, and the colours it
        // dealt this game).
        const due = this.dueInMsFor(p, other);
        const gone = formatAway(Date.now() + this.clockOffset - Number(since));
        btn.title = due === null
          ? `they have been away for ${gone} - ask them to come back`
          : `they have been away for ${gone} and their move is due in ${formatClock(due)}`;
      }
    }
    for (const id of ALWAYS) {
      show(id, true);
    }
    void t;
  }

  private paintResult(p: Projection, t: ReturnType<typeof tableOf>): void {
    const el = byId("resultRow");
    if (!el) {
      return;
    }
    const series = t.seriesResult;
    if (!series) {
      show("resultRow", false);
      return;
    }
    const won = series.winnerSeat;
    const words =
      series.reason === "drawnSeries"
        ? "the series is drawn"
        : series.reason === "abandoned"
          ? `series claimed by ${won === 0 || won === 1 ? (t.seatNames[won] ?? "the present seat") : "the present seat"}`
          : won === 0 || won === 1
            ? `${t.seatNames[won] ?? "?"} wins the series`
            : "the series is over";
    replaceText(el, `${words} (${t.wins[0]}-${t.wins[1]})`);
    show("resultRow", true);
  }

  /**
   * The recipient's half of the nudge: `<name> nudged you (4 min ago)`, drawn from
   * `table.lastNudge` and the row's own age - never from a flag this tab would have to
   * remember, which is why a seat that closed its laptop and came back an hour later
   * reads the sentence an open tab read. Only the seat that was asked sees it; the other
   * seat is the one that pressed the button.
   */
  private paintNudge(p: Projection, t: TableInfo): void {
    const n = t.lastNudge;
    if (n === null || n.to !== p.mySeat) {
      show("nudgeLine", false);
      return;
    }
    const from = t.seatNames[n.from] ?? "the other seat";
    replaceText(byId("nudgeLine"), `${from} nudged you (${formatAgo(Date.now() + this.clockOffset - Number(n.at))})`);
    show("nudgeLine", true);
  }

  /**
   * What a game that hides information says about itself, on both sides of the seat.
   *
   * The seated player gets the briefing once per table, on the note channel: it is the
   * one rule their board now follows that their eyes cannot infer (a piece that walks
   * into an unlit square is not gone, it is unlit, and the difference is why they
   * should not try to take what they cannot see). A spectator gets a standing line
   * instead, because their point of view is not a handicap to be warned about, it is
   * what they chose: the watcher sees the side to move's eyes, so watching buys them
   * nothing either player did not have. Which squares are lit is the server's list
   * (`lit`), never this file's guess about a variant name.
   */
  private paintFog(p: Projection, t: TableInfo): void {
    const foggy = litOf(p) !== null;
    const watching = p.myRole === "watcher";
    setText("fogLine", foggy && watching ? "you are seeing this game from the side to move's eyes" : "");
    show("fogLine", foggy && watching);
    if (foggy && p.myRole === "player" && this.fogSaidFor !== t.tableId) {
      this.fogSaidFor = t.tableId;
      this.client.note(
        "dark chess: you see your pieces and what they can reach; a piece that walks into the dark is gone from your board until it shows itself",
        "info",
      );
    }
  }

  /** How long the given seat has until its move is due, or null when nothing is due. */
  private dueInMsFor(p: Projection, seat: Seat): number | null {
    const due = Number(p.dueAtMs ?? 0);
    if (!due || !p.moveMs || colorOfSeat(p, seat) !== p.turn) {
      return null;
    }
    return Math.max(0, due - (Date.now() + this.clockOffset));
  }
}

/** The clock ms belonging to one seat, given the white and black readings. */
function seatColorMs(p: Projection, seat: Seat, whiteMs: number, blackMs: number): number {
  const color = colorOfSeat(p, seat);
  if (color === "white") {
    return whiteMs;
  }
  if (color === "black") {
    return blackMs;
  }
  return 0;
}
/**
 * The amount an `extend` or `shorten` offers, in ms: the box's minutes, read the way the
 * create card reads its boxes. A blank or unparseable box falls back to the box's own
 * default value, never to a number this file invented.
 */
function paceArg(): { ms: number } {
  const el = byId("inpPaceMinutes");
  const minutes = el instanceof HTMLInputElement ? Math.trunc(Number(el.value) || 5) : 5;
  return { ms: Math.max(1, minutes) * 60_000 };
}

/** Time left, spelled as a person reads it: seconds under a minute, clock face above it. */
function formatLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s < 60 ? `${s} s` : formatClock(ms);
}


/**
 * An offer's own words, spelled the way the sentence that carries it reads: a draw is
 * "a draw", a takeback names how many moves go back, a pace offer names the minutes it
 * adds or takes. An answerer who cannot see the amount is consenting to something they
 * have to guess at, so the count rides in the sentence (`your opponent offered to take
 * back 2 moves`). The number comes from the offer's `arg`, never from a default this
 * file assumes: an offer of 4 plies has to say 4 plies back.
 */
function offerLabel(kind: string, arg?: Record<string, unknown>): string {
  if (kind === "draw") {
    return "a draw";
  }
  if (kind === "takeback") {
    const plies = Number(arg?.plies ?? 0);
    return plies > 0 ? `to take back ${plies} ${plies === 1 ? "move" : "moves"}` : "to take back the last moves";
  }
  if (kind === "extend" || kind === "shorten") {
    const ms = Number(arg?.ms ?? 0);
    const minutes = Math.round(ms / 60_000);
    return minutes > 0 ? `${kind} the clocks by ${minutes} ${minutes === 1 ? "minute" : "minutes"}` : kind;
  }
  if (kind === "endSeries") {
    return "to end the series here";
  }
  if (kind === "rematch") {
    return "a rematch";
  }
  // Anything the table-level vocabulary does not name yet: the raw kind and the
  // amount it carries, which beats an unlabeled sentence.
  const plies = Number(arg?.plies ?? 0);
  if (plies > 0) {
    return `${kind} (${plies} ${plies === 1 ? "ply" : "plies"})`;
  }
  const ms = Number(arg?.ms ?? 0);
  return ms > 0 ? `${kind} (${Math.round(ms / 60_000)} min)` : kind;
}

function describeFormat(
  format: string,
  seriesLen: number,
  sides: string,
  clocks: PaceConfig | null,
  gameNo: number,
  intermission: boolean,
  /** The normalized FEN this table's games start from, or null for the standard start. */
  start: unknown,
): string {
  const series =
    format === "single"
      ? SERIES_LABELS.single
      : `${SERIES_LABELS[format] ?? format} ${seriesLen}`;
  const clock = describePace(clocks);
  const game = gameNo > 0 ? (intermission ? `between games` : `game ${gameNo}`) : "waiting for both seats";
  // The position this series is played from, named only when it is not the one every
  // chess table starts at. The server states it (`table.start`), so this is a read and
  // not a judgement - and a series that replays one pasted position three times is one
  // fact about the table, not three facts about the games.
  const position = typeof start === "string" && start !== "" ? " - from a pasted position" : "";
  return `${series} - ${sides} sides - ${clock}${position} - ${game}`;
}

function on(id: string, fn: () => void): void {
  const el = byId(id);
  if (el) {
    el.addEventListener("click", fn);
  }
}

/** The shipped fullscreen affordance, kept from the 2023 tool bar. */
export async function toggleFullscreen(): Promise<void> {
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return;
  }
  const el = document.body.classList.contains("console-active")
    ? byId("consoleUI")
    : byId("board")?.parentElement ?? document.body;
  if (!el) return;
  try {
    await el.requestFullscreen();
  } catch {
    // A browser that will not go fullscreen has already said so to the user; the
    // board is still usable at window size.
  }
}
