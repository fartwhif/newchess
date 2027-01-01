// The share panel: the codes this principal is shown, as links, with the
// discipline that keeps them credentials.
//
// What the server hands back in `projection.codes` is already filtered for who
// may see what (a watcher holds nothing; a seated player sees their own resume,
// the public watch code, and the invite that opens the *other* chair). This panel
// renders exactly that list: it never invents a code, never re-filters, and never
// puts a code in a place the server did not intend.
//
// Three rules shape the panel.
//
// (1) Only a watch code may appear in a URL. The invite and resume links carry
//     the code in the *fragment*, which is not sent to the server and not stored
//     in a history entry's visible path; and once `main.ts` has spent it, it
//     strips the fragment. The panel's own "copy link" therefore offers the
//     fragment link, and the copy button never writes to `location`.
//
// (2) Codes are masked by default and revealed on demand. The QR is drawn from
//     the code, so it is masked and revealed with the code it pictures - a QR on
//     the screen at all times is a code on the screen at all times, just harder
//     to read. The printed link is masked the same way: its href is the real
//     address (the link still works while masked), but its TEXT carries the same
//     mask as the code, so a masked panel shows no readable code anywhere - not
//     in the code line, not in the printed URL, not in the QR. That is what makes
//     the panel safe to leave on screen while streaming.
//
// (3) Copying must not reveal. `copy-without-reveal` copies the real code while
//     the panel stays masked, because "copy" is what you do with a code you are
//     about to paste into a chat, and having it flip to readable text afterwards
//     is what makes shoulder-surfing a thing. Copying the resume code counts as
//     having saved it, which is what silences the leave-the-tab nag in `main.ts`.

import type { Client, CodeEntry, Projection } from "./types.js";
import { codesOf, listedOf, tableOf } from "./types.js";
import { byId, clear, make, setText, show } from "./display.js";
import { LISTED_LINE } from "./live.js";
import { encodeQr, qrFits, qrSvg } from "./qr.js";
import { appPaneUp } from "./keys.js";

function on(id: string, fn: () => void): void {
  const el = byId(id);
  if (el) {
    el.addEventListener("click", fn);
  }
}

/**
 * The glyph that heads a code row: one mark per kind of credential, so a row is
 * recognisable at a glance without reading its headline. Each is a single
 * character drawn in the row's own colour, sized by the css.
 */
function glyphFor(kind: string): string {
  switch (kind) {
    case "watch":
      return "◉"; // an eye: the link anybody can open
    case "invite":
      return "✉"; // a letter: the link you paste into a chat
    case "resume":
      return "⟳"; // a return arrow: the code that brings you back
    case "organizer":
      return "♛"; // the crown: the table's owner
    default:
      return "•";
  }
}

/** What a code's link looks like, and where the credential sits in it. */
function linkFor(kind: string, code: string, watchCode: string | null): string {
  const origin = location.origin;
  if (kind === "watch") {
    // The one credential that belongs in a path: it is public, it is what makes a
    // chat unfurl, and the server's `/w/<code>` routes are built around it.
    return `${origin}/w/${code}`;
  }
  // Everything else travels in the fragment, where it never reaches the server,
  // the access log, or the readable part of a history entry.
  void watchCode;
  return `${origin}/#code=${code}`;
}

interface Row {
  entry: CodeEntry;
  revealed: boolean;
  copied: boolean;
}

export class SharePanel {
  private readonly client: Client;
  private readonly body: HTMLElement;
  private rows: Row[] = [];
  /** Codes this principal has ever been shown, so a reveal is not a surprise. */
  private readonly revealedKinds = new Set<string>();
  /**
   * What the organizer's checkbox is currently asking for, or null when nothing is
   * in flight. It exists for one reason: `render` repaints the box from the
   * projection, and between the press and the ack the projection still says the
   * OLD state - so without this the box would flip back under the finger mid-flight
   * and then flip forward again when the ack landed.
   */
  private listPending: boolean | null = null;
  /** The util row's toggle, same shape as the history panel's: a dismissed
   *  panel stays dismissed until the next press. */
  private userClosed = false;

  constructor(client: Client) {
    const body = byId("shareBody");
    if (!body) {
      throw new Error("the page has no #shareBody for the share panel");
    }
    this.client = client;
    this.body = body;
    const box = byId("inpListTable");
    if (box instanceof HTMLInputElement) {
      // `change` and not `click`: a press on the LABEL toggles the box too, and a
      // listener on the input would miss the half of the presses made on the words
      // beside it.
      box.addEventListener("change", () => {
        void this.setListed(box.checked === true);
      });
    }
    on("btnShare", () => this.toggle());
  }

  /** The util row's toggle: keep a dismissed panel closed across repaints. */
  toggle(): void {
    this.setOpen(this.userClosed);
  }

  /** Open or dismiss the panel without relying on a hidden console button. */
  setOpen(open: boolean): void {
    this.userClosed = !open;
    const p = this.client.projection();
    if (p) {
      this.render(p);
    }
  }

  /**
   * The line above the codes: which seat this principal is, and how long the
   * table outlives the last move. Part of this class rather than a separate export
   * because the panel belongs to the projection, not to a moment in a caller's
   * flow - whoever paints the screen calls `render`, and `render` decides whether
   * there is anything worth showing. A watcher holding no code gets the panel
   * hidden rather than an empty box to wonder at.
   */
  private statusLine(p: Projection): void {
    const t = tableOf(p);
    const seat = p.mySeat;
    const who =
      p.myRole === "watcher"
        ? "you are watching this table"
        : seat === 0 || seat === 1
          ? `you are ${t.seatNames[seat] ?? "?"} in seat ${seat === 0 ? "A" : "B"}`
          : "you are at this table with no seat";
    setText("shareStatus", `${who} - this table is kept for ${t.expiresInDays} more days after the last move`);
  }
  /**
   * The organizer's checkbox: whether the box exists, what it shows, and what the
   * line under it says.
   *
   * The box appears when the server's own code list contains this table's organizer
   * code, because that list is where the server states who may list a table:
   * `codesFor` shows an organizer code to the seat the row names and to nobody else,
   * so a box on this panel means a credential in this tab's hand rather than a guess
   * about who is in charge. A watcher holding no code gets no box; a seat admitted by
   * some other kind of code that presses anyway gets the server's refusal, and then
   * the box goes back to what the log says.
   *
   * A finished series hides the box rather than waiting for a refusal, because the
   * same commit that ends a series takes the table off the list: the state the box
   * would change is already settled, and an affordance for a settled thing is noise
   * beside the codes you are about to share.
   */
  private paintList(p: Projection, codes: CodeEntry[]): void {
    const t = tableOf(p);
    const may = codes.some((c) => c.kind === "organizer") && t.seriesResult === null;
    show("listRow", may);
    const on = this.listPending ?? listedOf(p);
    const box = byId("inpListTable");
    if (box instanceof HTMLInputElement) {
      box.checked = on;
      box.disabled = this.listPending !== null;
    }
    show("listStatus", may);
    if (may) {
      setText(
        "listStatus",
        on
          ? LISTED_LINE
          : "off the live list - only somebody with a code can find this table",
      );
    }
  }

  /**
   * `setListed`, as an ordinary command: its ack is stored and replayable, so a
   * retry writes nothing, and the ack's projection is what the box reads next time
   * round - the same path `rotate` below takes.
   */
  private async setListed(on: boolean): Promise<void> {
    if (this.listPending !== null) {
      return;
    }
    this.listPending = on;
    this.repaint();
    const out = await this.client.command("setListed", { on });
    this.listPending = null;
    if (!out.ok) {
      // The server's own sentence, in the channel this panel already uses for a
      // refused command (a refused rotate answers there too); then the box goes back
      // to the projection, because a checkbox that stayed where a refused press put
      // it is the client claiming an authority the server just refused.
      this.client.note(out.message, "error");
    }
    this.repaint();
  }

  render(p: Projection): void {
    const codes = codesOf(p);
    const watch = codes.find((c) => c.kind === "watch")?.code ?? null;
    this.statusLine(p);
    this.paintList(p, codes);
    clear(this.body);
    if (codes.length === 0) {
      this.body.appendChild(make("p", "note", "no code is yours to share from this page."));
      if (p.myRole === "watcher") {
        this.body.appendChild(
          make("p", "note", "you are watching through the link in this tab's address bar - nothing here to copy."),
        );
      }
      this.rows = [];
      show("sharePanel", false);
      return;
    }
    show("sharePanel", codes.length > 0 && !this.userClosed && appPaneUp());
    this.rows = codes.map((entry) => ({
      entry,
      revealed: this.revealedKinds.has(entry.kind) || this.rows.some((r) => r.entry.kind === entry.kind && r.revealed),
      copied: this.rows.find((r) => r.entry.kind === entry.kind && r.entry.code === entry.code)?.copied ?? false,
    }));
    for (const row of this.rows) {
      this.body.appendChild(this.rowFor(row, watch));
    }
  }

  private rowFor(row: Row, watchCode: string | null): HTMLElement {
    const { entry } = row;
    const wrap = make("div", "codeRow");
    const kind = entry.kind;
    const headline =
      kind === "watch"
        ? "watch link - anybody can open it, no code needed, not a secret"
        : kind === "invite"
          ? "invite link - whoever opens it first takes the other seat"
          : kind === "resume"
            ? "your resume code - it gets you back into this seat, and it is your seat"
            : `your ${kind} code`;
    const kindRow = make("div", "codeKind");
    kindRow.appendChild(make("span", "codeGlyph", glyphFor(kind)));
    kindRow.appendChild(make("span", "codeKindText", headline));
    wrap.appendChild(kindRow);

    const line = make("div", "codeLine");
    const text = make("span", "codeValue");
    text.textContent = row.revealed ? entry.grouped : mask(entry.grouped);
    line.appendChild(text);

    const reveal = make("button", "btn small");
    reveal.type = "button";
    reveal.textContent = row.revealed ? "hide" : "show";
    reveal.title = row.revealed
      ? "mask the code again (a code on screen is a code readable over a shoulder)"
      : "show the full code and the QR";
    reveal.addEventListener("click", () => {
      row.revealed = !row.revealed;
      // The kind set is what makes a reveal survive a re-render, so a HIDE has to
      // take it back out again or the button would flip the row and then paint it
      // revealed anyway - a hide that never hides.
      if (row.revealed) {
        this.revealedKinds.add(kind);
      } else {
        this.revealedKinds.delete(kind);
      }
      this.repaint();
    });
    line.appendChild(reveal);

    const copyCode = make("button", "btn small");
    copyCode.type = "button";
    copyCode.textContent = row.copied ? "copied!" : "copy code";
    copyCode.title = "copy the code itself, to paste somewhere";
    copyCode.addEventListener("click", () => {
      void this.copy(entry.code).then(() => {
        row.copied = true;
        if (kind === "resume") {
          // The nag exists to stop a player losing their seat by closing the tab.
          // Once they have the code in hand it has done its job.
          this.client.markCopied();
        }
        this.repaint();
      });
    });
    line.appendChild(copyCode);

    const copyLink = make("button", "btn small");
    copyLink.type = "button";
    copyLink.textContent = "copy link";
    copyLink.title = "copy the whole link this code lives in";
    copyLink.addEventListener("click", () => {
      void this.copy(linkFor(kind, entry.code, watchCode)).then(() => {
        if (kind === "resume") {
          this.client.markCopied();
        }
        this.repaint();
      });
    });
    line.appendChild(copyLink);
    wrap.appendChild(line);

    // A link is only useful if it can be pasted, so the address is printed too -
    // and printing it is also the honest thing to do about a fragment link.
    // The printed link's TEXT is masked with its code, so a masked panel shows no
    // readable code anywhere. The href stays the real address: the link works
    // while masked, and only its text is what a camera or a shoulder can read.
    const link = make("a", "codeLink", row.revealed ? linkFor(kind, entry.code, watchCode) : maskLink(linkFor(kind, entry.code, watchCode), entry.code));
    link.href = linkFor(kind, entry.code, watchCode);
    link.target = kind === "watch" ? "_self" : "_blank";
    wrap.appendChild(link);

    if (kind === "watch" || kind === "invite" || kind === "resume" || kind === "organizer") {
      const qr = make("div", "qr");
      const url = linkFor(kind, entry.code, watchCode);
      if (row.revealed && qrFits(url)) {
        // Masked means no QR: the picture is the code, at a size a phone camera
        // reads from across a table.
        const sym = encodeQr(url);
        if (sym) {
          qr.innerHTML = qrSvg(sym);
        }
      } else {
        qr.appendChild(make("span", "note", "press show to display the QR code"));
      }
      wrap.appendChild(qr);
    }

    if (kind === "invite" || kind === "resume" || kind === "watch") {
      const rotate = make("button", "btn small");
      rotate.type = "button";
      rotate.textContent = "rotate";
      rotate.title =
        kind === "invite"
          ? "issue a new invite - the old link stops working"
          : kind === "resume"
            ? "issue a new resume code - this kills any session that stole it"
            : "issue a new watch link";
      rotate.addEventListener("click", () => {
        void this.rotate(kind);
      });
      wrap.appendChild(rotate);
    }
    return wrap;
  }

  private async rotate(kind: string): Promise<void> {
    const out = await this.client.command("rotateCode", { kind });
    if (!out.ok) {
      this.client.note(out.message, "error");
      return;
    }
    // The ack's projection carries the replacement under `rotated`; the panel
    // shows it because the new code is worth nothing if its holder cannot read it.
    if (out.projection.rotated) {
      this.revealedKinds.add(out.projection.rotated.kind);
    }
    this.client.applyProjection(out.projection);
    this.client.note(`a new ${kind} code was issued - the old one is retired`, "info");
    // A resume/organizer rotation kills this tab's own session with the old code
    // (the seat's generation moved), so the press that rotated also retires the
    // hand it rotated from. Sit back down with the replacement the ack just
    // handed over, or the panel is left showing a code whose tab is already out.
    if (kind === "resume" || kind === "organizer") {
      const rotated = out.projection.rotated;
      if (rotated && typeof rotated.code === "string") {
        this.client.reEnter(rotated.code);
      }
    }
  }

  private repaint(): void {
    const p = this.client.projection();
    if (p) {
      this.render(p);
    }
  }

  /**
   * Clipboard first, `execCommand` second, textarea-and-paste third: the first is
   * what modern browsers offer, the second still works on a plain http page where
   * `navigator.clipboard` is withheld for being insecure, and the third is what a
   * user on such a page can still do by hand.
   */
  private async copy(value: string): Promise<void> {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        return;
      }
    } catch {
      // Fall through to the selection path; a denied clipboard permission is not
      // a reason to leave the user with nothing to paste.
    }
    const area = byId("copyBuffer");
    if (area instanceof HTMLTextAreaElement) {
      area.value = value;
      area.classList.remove("hidden");
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        // Nothing left to try automatically; the text is selected and visible, so
        // the user's own Ctrl+C works.
      }
      area.classList.add("hidden");
    }
  }
}

/**
 * The mask for a code: enough to recognise *which* code it is (the first group)
 * and not enough to read it. The grouping hyphens stay, so a masked resume code
 * is visibly a resume code.
 */
function mask(grouped: string): string {
  const groups = grouped.split("-");
  return groups
    .map((g, i) => (i === 0 ? g : "*".repeat(g.length)))
    .join("-");
}

/**
 * The mask for a whole LINK: the code's first four characters stay (the same
 * first-group convention `mask` uses on the code line) and every character after
 * them is starred, in place, wherever the code sits in the address. The code is
 * the only part a camera or a shoulder can read, so that is the only part the
 * mask has to hide; the scheme, host and path around it stay, so a masked link
 * still looks like the link it is. Replacing the code itself (not parsing the
 * address) is what makes this work for BOTH link shapes: the watch code in a
 * path and the fragment link, whose code carries no grouping hyphens.
 */
function maskLink(link: string, code: string): string {
  const head = code.slice(0, 4);
  return link.replace(code, head + "*".repeat(code.length - head.length));
}
