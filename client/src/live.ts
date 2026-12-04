// The `live now` strip: the door's one browse affordance, and a rendering of
// `GET /api/live` and nothing else.
//
// Why the strip exists at all: every other way onto a table on this page starts
// with a code somebody handed you, so a visitor with no code can only make a table
// and wait. The directory is the one thing that answers "is anybody playing right
// now" without a credential, because a watch code is public by definition and a
// listing leaks nothing a watch link does not already leak.
//
// Three rules shape this file.
//
// (1) No timer. This client asks once for anything it can ask once: the door reads
//     the directory when it opens and when the visitor presses *refresh*, and a
//     strip that quietly re-read every few seconds would spend a rate-bucket token
//     on a tab that is being read rather than used. A row's watcher count is
//     therefore true at the instant that read answered, and the button is how you
//     ask again - which is also the honest reading of a number the server never
//     pushes.
//
// (2) A failed read is the strip's problem, not the door's. The heading, the rows
//     box and the honest line under it are markup; only `#liveList` changes, and
//     what appears there is the server's own sentence when the server had one.
//     Painting "nobody is listing a table" over a read that never answered would
//     turn a transport failure into a claim about other people's tables.
//
// (3) The rows are plain links, so a click is a navigation the browser does. A
//     watch code is the one credential this client may put in a URL, and it is the
//     only thing a row puts there.
import { fetchLive, isApiError } from "./cmd.js";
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
const READ_FAIL_LINE = "the live list could not be read - refresh to ask again";

/** An `ok: true` answer with no rows array: page and server disagree about the route. */
const NO_ROWS_LINE = "the live list answered with nothing to read";

/** The empty list is an invitation, not a report: *make one* is a button on the same card. */
const EMPTY_LINE = "nobody is listing a table. make one";

/** What opening a row costs, which is the question a listing should answer. */
const ROW_TITLE = "a watch link shows the board live and asks for nothing";

export class LiveStrip {
  /** The box the rows (or the one sentence) go into. */
  private readonly list: HTMLElement;
  /** A read is in flight, so a *refresh* press beside a running read is not two reads. */
  private busy = false;

  constructor() {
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
  }

  private paintRows(rows: LiveTable[]): void {
    clear(this.list);
    if (rows.length === 0) {
      this.paint(EMPTY_LINE);
      return;
    }
    for (const row of rows) {
      const link = make("a", "liveRow", row.line);
      link.href = `/w/${row.watch}`;
      link.title = ROW_TITLE;
      // The count is its own span so the clickable headline stays the readable
      // part, and `nobody` rather than `0` because a bare zero reads like the read
      // went wrong rather than like an empty room.
      link.appendChild(
        make("span", "liveCount", row.watchers > 0 ? ` - ${row.watchers} watching` : " - nobody watching"),
      );
      this.list.appendChild(link);
    }
  }
}
