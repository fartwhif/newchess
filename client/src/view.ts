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

import type { Client, Projection, Seat, TableInfo } from "./types.js";
import { colorOfSeat, freeSeatOf, hintsForSeat, runningClock, tableOf } from "./types.js";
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

/** The buttons every table screen offers, whatever else is true of it. */
const ALWAYS = ["btnAbout", "btnFullscreen", "btnAuto"];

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
    setText("plyLine", `${Number(p.ply ?? 0)} moves played${p.fullmove ? ` - move ${p.fullmove}` : ""}`);
    setText("connectionLine", this.client.scrubbing() ? "replay" : "");

    this.paintSeats(p, t.seatNames, t.seatPresent, t.steppedAway, t.absentSince, t.abandonAfterMs, t.seatReady);
    this.paintScore(p, t);
    this.paintOffer(p, t.offer);
    this.paintIntermission(p, t.intermission, t.seatReady);
    this.paintClock(p);
    this.paintTools(p, t.intermission, t.seriesResult !== null, t.gameNo > 0);
    this.paintNudge(p, t);
    this.paintResult(p, t);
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
      label.textContent = name ?? (seat === free ? "(open)" : "(waiting)");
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
    if (offer) {
      const mine = offer.mine === true;
      const label = offerLabel(offer.kind, offer.arg);
      el.appendChild(
        make(
          "span",
          "offerText",
          mine ? `you offer ${label} - waiting for your opponent` : `your opponent offers ${label}`,
        ),
      );
      if (!mine) {
        for (const [text, accept] of [
          ["Answer", true],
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
      el.appendChild(make("span", "offerText", `your opponent offers ${offerLabel(incoming.kind, incoming.arg)}`));
      for (const [text, accept] of [
        ["Answer", true],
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
      el.appendChild(make("span", "offerText", `you offer ${offerLabel(mine.kind, mine.arg)} - waiting for your opponent`));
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
        `game ${t.gameNo} is done - press Ready when you want the next one (both seats have to press it)`,
      ),
    );
    for (const seat of [0, 1] as Seat[]) {
      if (t.seatNames[seat] !== null) {
        el.appendChild(make("span", "badge", `${t.seatNames[seat] ?? "?"} ${ready[seat] ? "is ready" : "not ready"}`));
      }
    }
    show("intermissionRow", true);
  }

  // ------------------------------------------------------------------ clocks

  private paintClock(p: Projection): void {
    const el = byId("clocks");
    if (!el) {
      return;
    }
    const t = tableOf(p);
    if (!t.clocks && !p.clocks) {
      show("clocks", false);
      return;
    }
    const now = Date.now() + this.clockOffset;
    const live = runningClock(p, now);
    const w = live ? live.w : Number(p.clocks?.w ?? t.clocks?.wMs ?? 0);
    const b = live ? live.b : Number(p.clocks?.b ?? t.clocks?.bMs ?? 0);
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
    show("btnAuto", seated === false || !playing);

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
 * An offer's own words. A draw is the one kind the page names in prose; every other kind
 * names an amount, and an answerer who cannot see the amount is consenting to something
 * they have to guess at, so the count rides in the sentence (`you offer takeback (2 plies)
 * - waiting for your opponent`). The number comes from the offer's `arg`, never from a
 * default this file assumes: an offer of 4 plies has to say 4 plies back.
 */
function offerLabel(kind: string, arg?: Record<string, unknown>): string {
  if (kind === "draw") {
    return "a draw";
  }
  const plies = Number(arg?.plies ?? 0);
  return plies > 0 ? `${kind} (${plies} ${plies === 1 ? "ply" : "plies"})` : kind;
}

function describeFormat(
  format: string,
  seriesLen: number,
  sides: string,
  clocks: { wMs: number; bMs: number } | null,
  gameNo: number,
  intermission: boolean,
  /** The normalized FEN this table's games start from, or null for the standard start. */
  start: unknown,
): string {
  const series =
    format === "single"
      ? SERIES_LABELS.single
      : `${SERIES_LABELS[format] ?? format} ${seriesLen}`;
  const clock = clocks ? `${formatClock(clocks.wMs)} / ${formatClock(clocks.bMs)}` : "no clock";
  const game = gameNo > 0 ? (intermission ? `between games` : `game ${gameNo}`) : "waiting for both seats";
  // The position this series is played from, named only when it is not the one every
  // chess table starts at. The server states it (`table.start`), so this is a read and
  // not a judgement - and a series that replays one pasted position three times is one
  // fact about the table, not three facts about the games.
  const position = typeof start === "string" && start !== "" ? " - from a position you pasted" : "";
  return `${series} - ${sides} sides - ${clock}${position} - ${game}`;
}

function on(id: string, fn: () => void): void {
  const el = byId(id);
  if (el) {
    el.addEventListener("click", fn);
  }
}

/** The shipped fullscreen affordance, kept from the 2023 tool bar. */
async function toggleFullscreen(): Promise<void> {
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return;
  }
  const el = byId("board")?.parentElement ?? document.body;
  try {
    await el.requestFullscreen();
  } catch {
    // A browser that will not go fullscreen has already said so to the user; the
    // board is still usable at window size.
  }
}
