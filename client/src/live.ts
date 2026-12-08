// The live directory: the one browse affordance on this platform, in two faces.
//
// (a) The door's STRIP (`LiveStrip`) - a few featured rows and a *see all*
//     link. A strip on a door is a headline, not a catalogue: it answers "is
//     anybody playing right now" and points at the page that answers it properly.
// (b) The tables PAGE (`TablesView`) - the same one read at the server's cap,
//     with the controls a browse needs: sort, filter, a search box, and every
//     fact the row carries. This is the "go to a place to see the proper list of
//     games to join" the strip used to have to BE.
//
// Why the strip exists at all: every other way onto a table on this page starts
// with a code somebody handed you, so a visitor with no code can only make a
// table and wait. The directory is the one thing that answers "is anybody playing
// right now" without a credential, because a watch code is public by definition
// and a listing leaks nothing a watch link does not already leak.
//
// Four rules shape this file.
//
// (1) No timer. This client asks once for anything it can ask once: the door
//     reads the directory when it opens and when the visitor presses *refresh*,
//     and the page reads it when it opens and on the same button. A strip that
//     quietly re-read every few seconds would spend a rate-bucket token on a tab
//     that is being read rather than used. A row's watcher count is therefore
//     true at the instant that read answered, and the button is how you ask
//     again - which is also the honest reading of a number the server never
//     pushes.
//
// (2) A failed read is the directory's problem, not the door's. The heading, the
//     rows box and the honest line under it are markup; only the list changes,
//     and what appears there is the server's own sentence when the server had
//     one. Painting "nobody is listing a table" over a read that never answered
//     would turn a transport failure into a claim about other people's tables.
//
// (3) The rows are plain links, so a click is a navigation the browser does. A
//     watch code is the one credential this client may put in a URL, and it is
//     the only thing a row puts there.
//
// (4) ONE read per face, never two. The page's sort and filter run over the rows
//     already in hand: they are a re-PRESENTATION of one answer, and a control
//     that re-fetched would make the rate bucket pay for every keystroke in the
//     search box.
import { fetchLive, fetchTables, isApiError } from "./cmd.js";
import { byId, clear, make } from "./display.js";
import { liveTablesOf, type LiveTable } from "./types.js";

/**
 * The sentence both the organizer's status line and the door's preview line use for
 * a table that is on the list. Spelled once, in the module about the live list, so
 * the two places cannot phrase one state two ways.
 */
export const LISTED_LINE = "on the live list - anybody can find it";

/**
 * The one failure that says nothing about the request. A directory that never answered
 * is not an empty directory, so the two need different sentences; every refusal the
 * server DOES answer is shown in the server's own words, because the message it sends
 * is already the sentence meant for a human - the rule `cmd.ts` states for every
 * failure this client displays. A 429's "read that list less often" says more than a
 * generic shrug, and a server with no such route answers 404 in those same words.
 */
const READ_FAIL_LINE = "the list of live tables could not be read - press refresh to ask again";

/** An `ok: true` answer with no rows array: page and server disagree about the route. */
const NO_ROWS_LINE = "the list of live tables answered with nothing to read";

/** The empty list is an invitation, not a report: *make one* is a button on the same card. */
const EMPTY_LINE = "nobody has a table listed right now. make one from the front door";

/** What opening a row costs, which is the question a listing should answer. */
const ROW_TITLE = "opens the board live - it asks for nothing, no code needed";

/** How many rows the door's strip shows: a headline, not a catalogue. */
const FEATURED = 5;

/** The sorts a reader can choose between, in dropdown order. Each is a function
 *  over the rows the one read answered - the server's order (newest `listedAt`
 *  first) is the first entry and needs no comparator at all. */
const SORTS: { id: string; label: string; cmp: ((a: LiveTable, b: LiveTable) => number) | null }[] = [
  { id: "listed", label: "newest listed", cmp: null },
  {
    id: "watchers",
    label: "most watching",
    cmp: (a, b) => b.watchers - a.watchers || b.lastPlayerAt - a.lastPlayerAt,
  },
  {
    id: "players",
    label: "last player action",
    cmp: (a, b) => b.lastPlayerAt - a.lastPlayerAt,
  },
  { id: "name", label: "table name", cmp: (a, b) => a.name.localeCompare(b.name) },
];

/** The filters, as one select: every row, or the rows in a phase. `all` is the
 *  default and the only one that is not a claim about a phase the server states. */
const FILTERS: { id: string; label: string; test: (t: LiveTable) => boolean }[] = [
  { id: "all", label: "every table", test: () => true },
  { id: "live", label: "in play", test: (t) => t.status === "live" },
  { id: "intermission", label: "between games", test: (t) => t.status === "intermission" },
  { id: "lobby", label: "waiting for players", test: (t) => t.status === "lobby" },
  { id: "watched", label: "somebody is watching", test: (t) => t.watchers > 0 },
  { id: "clock", label: "a clock is running", test: (t) => t.clocks !== null && (t.clocks.wMs !== null || t.clocks.perMoveMs !== null) },
];

/** The pace words for a row, from the row's own clocks. A table with no bank and
 *  no deadline has none, and "no clock" is the honest sentence. */
function paceOf(t: LiveTable): string {
  const c = t.clocks;
  if (c === null) {
    return "no clock";
  }
  const bank = c.wMs !== null && c.bMs !== null ? `${Math.max(1, Math.round(c.wMs / 60_000))} min each` : null;
  const due = c.perMoveMs !== null ? `a move every ${Math.max(1, Math.round(c.perMoveMs / 60_000))} min` : null;
  if (bank !== null && due !== null) {
    return `${bank} - ${due}`;
  }
  return bank ?? due ?? "no clock";
}

/** The seconds an instant is old, spelled the way `formatAgo` spells one. */
function ago(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) {
    return "just now";
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m} min ago`;
  }
  const h = Math.floor(m / 60);
  if (h < 24) {
    return `${h} hour${h === 1 ? "" : "s"} ago`;
  }
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** The one row as the page shows it: name and seats on top, every fact under. */
function tableRow(t: LiveTable): HTMLElement {
  const row = make("a", "liveRow");
  row.href = `/w/${t.watch}`;
  row.title = ROW_TITLE;
  const head = make("span", "liveRowHead");
  head.appendChild(make("span", "liveRowName", t.name === "" ? "(unnamed table)" : t.name));
  head.appendChild(
    make(
      "span",
      "liveCount",
      t.watchers > 0 ? `${t.watchers} watching` : "nobody watching yet",
    ),
  );
  row.appendChild(head);
  const seats = `${t.seatNames[0] ?? "(waiting)"} vs ${t.seatNames[1] ?? "(waiting)"}`;
  const phase =
    t.status === "live"
      ? t.gameNo > 0
        ? `game ${t.gameNo} in play`
        : "in play"
      : t.status === "intermission"
        ? "between games"
        : "waiting for players";
  const series =
    t.format === "single" ? "one game" : `${t.format === "bestOf" ? "best of" : "play"} ${t.seriesLen}`;
  const bits = [
    seats,
    phase,
    series,
    paceOf(t),
    t.hides ? "hidden information" : null,
    `last move ${ago(t.lastPlayerAt)}`,
    `listed ${ago(t.listedAt)}`,
  ].filter((s): s is string => s !== null);
  row.appendChild(make("span", "liveRowFacts", bits.join(" · ")));
  row.appendChild(make("span", "liveRowLine", t.line));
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
      throw new Error("the page has no #livePane with a #liveList for the live strip");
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
   * The door came up: read the directory once. `door.ts` calls this on the same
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
      const res = await fetchLive();
      if (isApiError(res)) {
        // The server's own sentence for anything it refused - which, for a server
        // that has no `/api/live` route yet, reads as exactly that. Either way it is
        // not "nobody is playing", and the rest of the door is untouched.
        this.paint(res.code === "network" ? READ_FAIL_LINE : res.message);
        return;
      }
      const rows = liveTablesOf(res);
      if (rows === null) {
        this.paint(NO_ROWS_LINE);
        return;
      }
      this.paintRows(rows);
    } finally {
      this.busy = false;
    }
  }

  /** One sentence in the rows' place: an empty list, or a read that failed. */
  private paint(text: string): void {
    clear(this.list);
    this.list.appendChild(make("p", "note", text));
    if (this.onRows !== null) {
      this.onRows();
    }
  }

  /**
   * The featured rows: the strip is a headline, so it shows the most-watched
   * tables first (a row nobody watches and a row three people watch are both
   * "somebody is playing" - the count is the tiebreak that puts the liveliest
   * at the top) and leaves the rest to the page the *see all* link opens. The
   * server's order is newest-listed first; a strip that kept it would show the
   * five most recently LISTED tables, which is a fact about the organizers and
   * not about the games.
   */
  private paintRows(rows: LiveTable[]): void {
    clear(this.list);
    if (rows.length === 0) {
      this.paint(EMPTY_LINE);
      return;
    }
    const featured = [...rows]
      .sort((a, b) => b.watchers - a.watchers || b.lastPlayerAt - a.lastPlayerAt)
      .slice(0, FEATURED);
    for (const row of featured) {
      const link = make("a", "liveRow", row.line);
      link.href = `/w/${row.watch}`;
      link.title = ROW_TITLE;
      // The count is its own span so the clickable headline stays the readable
      // part, and `nobody` rather than `0` because a bare zero reads like the read
      // went wrong rather than like an empty room.
      link.appendChild(
        make("span", "liveCount", row.watchers > 0 ? ` - ${row.watchers} watching` : " - nobody watching yet"),
      );
      this.list.appendChild(link);
    }
    // The door to the page, whenever there IS a page: a strip that only linked
    // when it had trimmed something would leave a directory of four tables with
    // no way to reach the sort, the filter and the facts - which is the whole
    // reason the page exists.
    const more = make("a", "liveRow liveRowMore", `see all ${rows.length} listed table${rows.length === 1 ? "" : "s"} - sort, filter and open any of them`);
    more.href = "/tables";
    this.list.appendChild(more);
    if (this.onRows !== null) {
      this.onRows();
    }
  }
}

/**
 * The tables page: the directory read at the server's cap, presented the way a
 * browse needs it - a sort, a filter, a search box, and every fact the row
 * carries. One read, then re-presentation only: the controls sort and filter
 * the rows already in hand, so a keystroke in the search box costs nothing the
 * rate bucket is counting, and *refresh* is the only way to ask the server
 * again.
 *
 * The pane is markup like every other screen (`main.ts` shows one of three);
 * `#tablesList` is the only node this class writes, and the controls it reads
 * are the page's own selects and input.
 */
export class TablesView {
  private readonly list: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly sort: HTMLSelectElement;
  private readonly filter: HTMLSelectElement;
  private readonly count: HTMLElement;
  private busy = false;
  /** The last answer, kept so a control press re-presents rather than re-fetches. */
  private rows: LiveTable[] = [];
  /** Called after every repaint, like the strip's. */
  onRows: (() => void) | null = null;

  constructor() {
    const list = byId("tablesList");
    const search = byId("inpTableSearch");
    const sort = byId("selTableSort");
    const filter = byId("selTableFilter");
    const count = byId("tablesCount");
    if (
      list === null ||
      !(search instanceof HTMLInputElement) ||
      !(sort instanceof HTMLSelectElement) ||
      !(filter instanceof HTMLSelectElement) ||
      count === null
    ) {
      throw new Error("the page has no #tablesPane with its list, search, sort, filter and count");
    }
    this.list = list;
    this.search = search;
    this.sort = sort;
    this.filter = filter;
    this.count = count;
    this.search.addEventListener("input", () => {
      this.paintRows();
    });
    this.sort.addEventListener("change", () => {
      this.paintRows();
    });
    this.filter.addEventListener("change", () => {
      this.paintRows();
    });
    const btn = byId("btnTablesRefresh");
    if (btn) {
      btn.addEventListener("click", () => {
        void this.load();
      });
    }
  }

  /** The page came up: read the directory once. */
  open(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const res = await fetchTables();
      if (isApiError(res)) {
        this.paint(res.code === "network" ? READ_FAIL_LINE : res.message);
        this.rows = [];
        this.count.textContent = "";
        return;
      }
      const rows = liveTablesOf(res);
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

  /** Sort, filter and search the rows in hand, then paint. */
  private paintRows(): void {
    const needle = this.search.value.trim().toLowerCase();
    const sort = SORTS.find((s) => s.id === this.sort.value) ?? SORTS[0];
    const filter = FILTERS.find((f) => f.id === this.filter.value) ?? FILTERS[0];
    let rows = this.rows.filter(filter.test);
    if (needle !== "") {
      rows = rows.filter((t) => {
        const hay = [t.name, t.line, t.seatNames[0] ?? "", t.seatNames[1] ?? "", t.variant, t.format]
          .join(" ")
          .toLowerCase();
        return hay.includes(needle);
      });
    }
    if (sort.cmp !== null) {
      rows = [...rows].sort(sort.cmp);
    }
    clear(this.list);
    this.count.textContent =
      rows.length === this.rows.length
        ? `${rows.length} listed table${rows.length === 1 ? "" : "s"} - click any row to watch it`
        : `showing ${rows.length} of ${this.rows.length} listed tables`;
    if (rows.length === 0) {
      this.paint(this.rows.length === 0 ? EMPTY_LINE : "nothing matches - widen the filter or clear the search box");
      return;
    }
    for (const row of rows) {
      this.list.appendChild(tableRow(row));
    }
    if (this.onRows !== null) {
      this.onRows();
    }
  }
}
