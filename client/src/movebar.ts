// The typed-move bar: the tool that creates move input instead of only raw.
//
// The board's click path stays the only judge of legality - this module reads
// the server's OWN list (`targetsOf(projection)`) and matches typed text
// against it. Each target carries SAN, FIDE algebraic and UCI forms from the
// server, so the match is case-insensitive and nothing here works out a second
// chess brain. A suggestion's gloss comes from the target's own flags.
//
// The bar registers as an overlay on the focus cursor, so Escape/B close it,
// and a send routes through `BoardController.playTyped` - the same resolver
// `click()` uses - which means a promotion without a piece opens the picker
// exactly as a click does, and a watcher's refusal is the same sentence.

import { FocusCursor } from "./a11y.js";
import { byId, clear, make, show } from "./display.js";
import type { LegalTarget, Projection } from "./types.js";
import { targetsOf } from "./types.js";

/** The board half the bar needs: the public move resolver. */
export interface MoveBarBoard {
  playTyped(san: string): Promise<boolean>;
}

/** One suggestion: the target plus its plain-English gloss. */
interface Suggestion {
  target: LegalTarget;
  gloss: string;
}

function glossOf(t: LegalTarget): string {
  if (t.captures === true) {
    return "takes";
  }
  if (t.castle) {
    return "castles";
  }
  if (t.promotes) {
    return "promotes";
  }
  if (t.ep) {
    return "en passant";
  }
  return "";
}

/** A substring match, strongest first: a typed `e4` should offer `e2e4`
 *  (contains) before a bare `e4`-ish coordinate that merely starts with it,
 *  and the exact form beats both. */
function matches(text: string, targets: LegalTarget[]): Suggestion[] {
  const needle = text.toLowerCase();
  const exact: Suggestion[] = [];
  const prefix: Suggestion[] = [];
  const rest: Suggestion[] = [];
  for (const t of targets) {
    const forms = [t.san, t.fide, t.uci].filter((form): form is string => typeof form === "string").map((form) => form.toLowerCase());
    if (forms.includes(needle)) {
      exact.push({ target: t, gloss: glossOf(t) });
    } else if (forms.some((form) => form.startsWith(needle))) {
      prefix.push({ target: t, gloss: glossOf(t) });
    } else if (needle.length >= 2 && forms.some((form) => form.includes(needle))) {
      rest.push({ target: t, gloss: glossOf(t) });
    }
  }
  return [...exact, ...prefix, ...rest].slice(0, 6);
}

export class MoveBar {
  private readonly box: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly hints: HTMLElement;
  private readonly board: MoveBarBoard;
  private readonly projection: () => Projection | null;
  private readonly focus: FocusCursor;
  /** The page's note channel, for a typed move the legal list does not know. */
  private readonly note: (message: string, kind: "error" | "info") => void;
  private matches: Suggestion[] = [];

  constructor(
    board: MoveBarBoard,
    projection: () => Projection | null,
    focus: FocusCursor,
    note: (message: string, kind: "error" | "info") => void,
  ) {
    const pane = byId("moveBar");
    const input = byId("inpMove");
    const hints = byId("moveHints");
    if (
      !(pane instanceof HTMLElement) ||
      !(input instanceof HTMLInputElement) ||
      hints === null
    ) {
      throw new Error("the page has no #moveBar with its #inpMove and #moveHints");
    }
    this.box = pane;
    this.input = input;
    this.hints = hints;
    this.board = board;
    this.projection = projection;
    this.focus = focus;
    this.note = note;
    this.input.addEventListener("input", () => this.recompute());
    this.input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.send();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        if (document.body.classList.contains("console-active")) {
          ev.stopPropagation();
        }
        this.close();
      }
    });
    const send = byId("btnMoveSend");
    if (send) {
      send.addEventListener("click", () => {
        void this.send();
      });
    }
    const closeBtn = byId("btnMoveClose");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => this.close());
    }
    // A click anywhere else closes the bar - the same "blur with no choice"
    // the focus ring's Escape path covers.
    document.addEventListener("mousedown", (ev) => {
      if (!this.isOpen()) {
        return;
      }
      const target = ev.target;
      if (target instanceof Node && (this.box.contains(target) || byId("btnTypeMove")?.contains(target))) {
        return;
      }
      this.close();
    });
  }

  isOpen(): boolean {
    return !this.box.classList.contains("hidden");
  }

  open(): void {
    show("moveBar", true);
    this.recompute();
    if (!this.focus.overlayNames().includes("moveBar")) {
      this.focus.openOverlay("moveBar", () => this.close());
    }
    this.input.focus();
    this.input.select();
  }

  close(): void {
    if (!this.isOpen()) {
      return;
    }
    show("moveBar", false);
    clear(this.hints);
    this.matches = [];
    this.focus.removeOverlay("moveBar");
  }

  private recompute(): void {
    const p = this.projection();
    const typed = this.input.value.trim().toLowerCase();
    clear(this.hints);
    this.matches = [];
    if (p === null || typed.length === 0) {
      return;
    }
    this.matches = matches(typed, targetsOf(p));
    for (const m of this.matches) {
      const label = m.target.san ?? m.target.uci;
      const btn = make("button", "moveHint", label + (m.gloss !== "" ? ` - ${m.gloss}` : ""));
      btn.type = "button";
      btn.addEventListener("click", () => {
        this.input.value = label;
        void this.send();
      });
      this.hints.appendChild(btn);
    }
  }

  private async send(): Promise<void> {
    const typed = this.input.value.trim();
    if (typed === "") {
      return;
    }
    const p = this.projection();
    if (p !== null && (p.myRole !== "player" || p.mySeat === null)) {
      // A watcher is shown the side-to-move's targets on purpose, but may not
      // move; the bar says the same sentence `click()` says, BEFORE the match -
      // a "not in the legal list" for a move the list plainly carries would be
      // the bar claiming the list is wrong.
      this.note("you are watching: only the two seated players can move pieces", "info");
      this.close();
      return;
    }
    // The bar's own match first (so `e4` with suggestions up sends the
    // suggestion the player can see), then the controller's resolver.
    const direct = this.matches.find((m) => [m.target.san, m.target.fide, m.target.uci].some((form) => form?.toLowerCase() === typed.toLowerCase()));
    const text = direct !== undefined ? (direct.target.san ?? direct.target.uci) : typed;
    if (document.body.classList.contains("console-active")) this.close();
    const ok = await this.board.playTyped(text);
    if (!ok) {
      // The board reported no match: the sentence a refused click earns, and
      // the bar closes so the player is not typing into a refusal.
      this.note(`that move is not in the legal list - try ${text.toLowerCase()}`, "error");
      this.close();
    }
  }

  /** Called by the page's render: while the bar is open, the suggestion list
   *  tracks the server's target list (a move landed, a turn changed). */
  refresh(): void {
    if (this.isOpen()) {
      this.recompute();
    }
  }
}