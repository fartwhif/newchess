// The game directory: the one browse affordance on this platform, in two faces,
// both reading the SAME per-game feed.
//
// (a) The door's STRIP (`LiveStrip`) - a few featured rows and a *see all*
//     link. A strip on a door is a headline, not a catalogue: it answers "has
//     anybody moved a game recently" and points at the page that answers it
//     properly.
// (b) The games PAGE (`TablesView`) - the same feed at the server's cap, with a
//     search box over the rows already in hand. This is the "go to a place to
//     see the proper list of games to open" the strip used to have to BE.
//
// The server owns what belongs on the feed and in which order: a game appears
// only when its own log saw a `game.move` or a `game.undone` in the last 24
// hours, newest such activity first, and `completed` is information rather than
// a filter. These views do not re-sort and do not add a phase or completion
// filter of their own - the one question they answer is which of these games to
// open, and every row is a plain link to that game.
//
// Why the strip exists at all: every other way onto a game on this page starts
// with a code somebody handed you, so a visitor with no code can only make a
// table and wait. The directory is the one thing that answers "is anybody
// playing right now" without a credential, because a watch code is public by
// definition and a listing leaks nothing a watch link does not already leak.
//
// Four rules shape this file.
//
// (1) No timer. This client asks once for anything it can ask once: the door
//     reads the feed when it opens and when the visitor presses *refresh*, and
//     the page reads it when it opens and on the same button. A strip that
//     quietly re-read every few seconds would spend a rate-bucket token on a tab
//     that is being read rather than used. A row's watcher count is therefore
//     true at the instant that read answered, and the button is how you ask
//     again - which is also the honest reading of a number the server never
//     pushes.
//
// (2) A failed read is the directory's problem, not the door's. The heading, the
//     rows box and the honest line under it are markup; only the list changes,
//     and what appears there is the server's own sentence when the server had
//     one. Painting "no game has moved" over a read that never answered would
//     turn a transport failure into a claim about other people's games.
//
// (3) The rows are plain links, so a click is a navigation the browser does. A
//     watch code is the one credential this client may put in a URL, and it is
//     the only thing a row puts there - with `?g=<gameNo>` naming the game the
//     row is about, which may be an earlier game of the series.
//
// (4) ONE read per face, never two. The page's search runs over the rows
//     already in hand: it is a re-PRESENTATION of one answer, and a control
//     that re-fetched would make the rate bucket pay for every keystroke in the
//     search box.
import { fetchGameList, isApiError } from "./cmd.js";
import { byId, clear, formatAgo, make } from "./display.js";
import { liveGamesOf, type GameListRow } from "./types.js";

/**
 * The sentence both the organizer's status line and the door's preview line use for
 * a table that is on the list. Spelled once, in the module about the live list, so
 * the two places cannot phrase one state two ways. Table inclusion is a different
 * question from the game feed below it, which is why this constant stays here.
 */
export const LISTED_LINE = "on the live list - anybody can find it";

/**
 * The one failure that says nothing about the request. A feed that never answered
 * is not an empty feed, so the two need different sentences; every refusal the
 * server DOES answer is shown in the server's own words, because the message it sends
 * is already the sentence meant for a human - the rule `cmd.ts` states for every
 * failure this client displays. A 429's "read that list less often" says more than a
 * generic shrug, and a server with no such route answers 404 in those same words.
 */
const READ_FAIL_LINE = "the list of games could not be read - press refresh to ask again";

/** An `ok: true` answer with no rows array: page and server disagree about the route. */
const NO_ROWS_LINE = "the list of games answered with nothing to read";

/** The empty feed is an invitation, not a report: *make one* is a button on the same card. */
const EMPTY_LINE = "no games have had a move or undo in the last 24 hours. make one from the home page";

/** What opening a row costs, which is the question a feed row should answer. */
const ROW_TITLE = "opens this game - it asks for nothing, no code needed";

/** How many rows the door's strip shows: a headline, not a catalogue. */
const FEATURED = 5;

/** The one row as the page shows it: the game and its players on top, every fact under.
 *  The link names the game itself, so a series with several active games does not send
 *  every row to the same board. */
function gameRow(g: GameListRow): HTMLElement {
  const row = make("a", "liveRow");
  row.href = `/w/${g.watch}?g=${g.gameNo}`;
  row.title = ROW_TITLE;
  const head = make("span", "liveRowHead");
  head.appendChild(make("span", "liveRowName", g.name === "" ? `(game ${g.gameNo})` : g.name));
  head.appendChild(make("span", "liveCount", `game ${g.gameNo}`));
  row.appendChild(head);
  const seats = `${g.seatNames[0] ?? "(waiting)"} vs ${g.seatNames[1] ?? "(waiting)"}`;
  const bits = [
    seats,
    g.series,
    g.completed ? "completed" : "in progress",
    g.hides ? "hidden information" : null,
    `last activity ${formatAgo(Date.now() - g.lastActivityAt)}`,
    g.watchers > 0 ? `${g.watchers} watching` : "nobody watching yet",
  ].filter((s): s is string => s !== null);
  row.appendChild(make("span", "liveRowFacts", bits.join(" · ")));
  row.appendChild(make("span", "liveRowLine", g.line));
  return row;
}

export class LiveStrip {
  /** The box the rows (or the one sentence) go into. */
  private readonly list: HTMLElement;
  /** A read is in flight, so a *refresh* press beside a running read is not two reads. */
  private busy = false;
  /** Called after every repaint: the focus cursor re-registers its rows here,
   *  because the rows are built after the page's one-time registration ran. */
  onRows: (() => void) | null = null;

  constructor(options?: { onRows?: () => void }) {
    // The panel requires the markup it draws into, which is the discipline
    // `SharePanel` (`#shareBody`) and `Door` (`#doorPreview`) already follow: the
    // page advertises the affordance, so a strip with nowhere to paint is a broken
    // page rather than a condition to code around.
    const pane = byId("livePane");
    const list = byId("liveList");
    if (pane === null || list === null) {
      throw new Error("the page has no #livePane with a #liveList for the featured games");
    }
    this.list = list;
    this.onRows = options?.onRows ?? null;
    const btn = byId("btnLiveRefresh");
    if (btn) {
      btn.addEventListener("click", () => {
        void this.load();
      });
    }
  }

  /**
   * The door came up: read the feed once. `door.ts` calls this on the same
   * event that focuses the code box, which is the moment the strip becomes readable
   * and therefore the only reason it needs a read at all.
   */
  open(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      // The featured strip asks for exactly the five rows it can show, from the
      // same feed the page reads - there is no second ordering to keep in step.
      const res = await fetchGameList(FEATURED);
      if (isApiError(res)) {
        // The server's own sentence for anything it refused. Either way it is
        // not "no game has moved", and the rest of the door is untouched.
        this.paint(res.code === "network" ? READ_FAIL_LINE : res.message);
        return;
      }
      const rows = liveGamesOf(res);
      if (rows === null) {
        this.paint(NO_ROWS_LINE);
        return;
      }
      this.paintRows(rows);
    } finally {
      this.busy = false;
    }
  }

  /** One sentence in the rows' place: an empty feed, or a read that failed. */
  private paint(text: string): void {
    clear(this.list);
    this.list.appendChild(make("p", "note", text));
    if (this.onRows !== null) {
      this.onRows();
    }
  }

  /**
   * The featured rows: the first FEATURED of the feed exactly as the server
   * ordered them - latest move or undo first - followed by the door to the page.
   * The strip never sorts a second time; a watchers-first order would put a game
   * nobody had opened above the one that just moved, which reads as "the strip
   * is not my game".
   */
  private paintRows(rows: GameListRow[]): void {
    clear(this.list);
    if (rows.length === 0) {
      this.paint(EMPTY_LINE);
      return;
    }
    for (const row of rows.slice(0, FEATURED)) {
      this.list.appendChild(gameRow(row));
    }
    // The door to the page, whenever there IS a page: a strip that only linked
    // when it had trimmed something would leave a feed of four games with no way
    // to reach the search and the facts - which is the whole reason the page exists.
    const more = make("a", "liveRow liveRowMore", "see all recent games");
    more.href = "/tables";
    this.list.appendChild(more);
    if (this.onRows !== null) {
      this.onRows();
    }
  }
}

/**
 * The games page: the feed read at the server's cap, presented the way a browse
 * needs it - a search box over the rows already in hand, and every fact the row
 * carries. One read, then re-presentation only: the search filters the rows the
 * one read answered, so a keystroke costs nothing the rate bucket is counting,
 * and *refresh* is the only way to ask the server again. There is deliberately
 * no sort and no completed/phase filter: the server's activity order IS the
 * list, and `completed` is information a row shows, not a question to filter on.
 *
 * The pane is markup like every other screen (`main.ts` shows one of three);
 * `#tablesList` is the only node this class writes, and the controls it reads
 * are the page's own search input and buttons.
 */
export class TablesView {
  private readonly list: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly count: HTMLElement;
  private busy = false;
  /** The last answer, kept so a keystroke re-presents rather than re-fetches. */
  private rows: GameListRow[] = [];
  /** Called after every repaint, like the strip's. */
  onRows: (() => void) | null = null;

  constructor() {
    const list = byId("tablesList");
    const search = byId("inpTableSearch");
    const count = byId("tablesCount");
    if (list === null || !(search instanceof HTMLInputElement) || count === null) {
      throw new Error("the page has no #tablesPane with its game list, search and count");
    }
    this.list = list;
    this.search = search;
    this.count = count;
    this.search.addEventListener("input", () => {
      this.paintRows();
    });
    const btn = byId("btnTablesRefresh");
    if (btn) {
      btn.addEventListener("click", () => {
        void this.load();
      });
    }
  }

  /** The page came up: read the feed once. */
  open(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const res = await fetchGameList();
      if (isApiError(res)) {
        this.paint(res.code === "network" ? READ_FAIL_LINE : res.message);
        this.rows = [];
        this.count.textContent = "";
        return;
      }
      const rows = liveGamesOf(res);
      if (rows === null) {
        this.paint(NO_ROWS_LINE);
        this.rows = [];
        this.count.textContent = "";
        return;
      }
      this.rows = rows;
      this.paintRows();
    } finally {
      this.busy = false;
    }
  }

  private paint(text: string): void {
    clear(this.list);
    this.list.appendChild(make("p", "note", text));
  }

  /** Search the rows in hand - preserving the server's order - then paint. */
  private paintRows(): void {
    const needle = this.search.value.trim().toLowerCase();
    const rows =
      needle === ""
        ? this.rows
        : this.rows.filter((g) => {
            const hay = [g.name, g.line, g.seatNames[0] ?? "", g.seatNames[1] ?? "", g.variant, g.format, g.series]
              .join(" ")
              .toLowerCase();
            return hay.includes(needle);
          });
    clear(this.list);
    this.count.textContent =
      rows.length === this.rows.length
        ? `${rows.length} recent game${rows.length === 1 ? "" : "s"} - click any row to open it`
        : `showing ${rows.length} of ${this.rows.length} recent games`;
    if (rows.length === 0) {
      this.paint(this.rows.length === 0 ? EMPTY_LINE : "nothing matches - clear the search box");
      return;
    }
    for (const row of rows) {
      this.list.appendChild(gameRow(row));
    }
    if (this.onRows !== null) {
      this.onRows();
    }
  }
}
