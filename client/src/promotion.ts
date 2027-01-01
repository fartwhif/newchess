// The promotion picker, and the rule that makes it necessary: the server refuses
// a `move` onto a promotion square unless `promoteTo` already names the piece
// (`bad_promotion`), so the choice has to be made **before** the command is sent.
// There is no second round trip and no server-side default.
//
// The picker is four sprite squares, so it uses the same tileset the board does
// and needs nothing new in `public/img`.

import { registerPickerButtons, type FocusCursor, type FocusTarget } from "./a11y.js";
import type { Side } from "./types.js";

/** The four letters the server accepts in `promoteTo`. */
export type PromoteTo = "q" | "r" | "b" | "n";

const CHOICES: { letter: PromoteTo; piece: string }[] = [
  { letter: "q", piece: "queen" },
  { letter: "r", piece: "rook" },
  { letter: "b", piece: "bishop" },
  { letter: "n", piece: "knight" },
];

export class PromotionPicker {
  private readonly panel: HTMLElement;
  private readonly squares: HTMLElement;
  private pick: ((to: PromoteTo | null) => void) | null = null;
  /** The focus cursor the choices join while the picker is open (optional:
   *  the picker works without one, the ring just does not enter it). */
  private focus: FocusCursor | null = null;
  private registered: FocusTarget[] = [];
  private popped = false;
  constructor(panelId: string, squaresId: string, focus?: FocusCursor) {
    const panel = document.getElementById(panelId);
    const squares = document.getElementById(squaresId);
    if (!panel || !squares) {
      throw new Error(`the page has no #${panel ? squaresId : panelId} for the promotion picker`);
    }
    this.panel = panel;
    this.squares = squares;
    this.focus = focus ?? null;
  }

  /**
   * Show the picker for `color` (the promoting side, so the sprites are the
   * right colour) and call `onPick` with the chosen letter, or with null when
   * the player changes their mind. The callback is cleared first, so opening a
   * second picker cannot leave the first one's caller waiting.
   */
  open(color: Side, onPick: (to: PromoteTo | null) => void): void {
    // Close whatever is open (a second picker must not leave the first one's
    // caller waiting) - but only when it IS open, so `close()`'s overlay pop
    // never runs on a picker that was never pushed.
    if (this.isOpen()) {
      this.close();
    }
    this.pick = onPick;
    this.squares.textContent = "";
    const buttons: HTMLButtonElement[] = [];
    for (const choice of CHOICES) {
      const el = document.createElement("button");
      el.type = "button";
      el.className = `sprite big promote-choice ${choice.piece}-${color}`;
      el.title = `promote to ${choice.piece}`;
      el.setAttribute("aria-label", `promote to ${choice.piece}`);
      el.addEventListener("click", () => this.choose(choice.letter));
      this.squares.appendChild(el);
      buttons.push(el);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn cancel";
    cancel.textContent = "cancel";
    cancel.addEventListener("click", () => this.choose(null));
    this.squares.appendChild(cancel);
    buttons.push(cancel);
    this.panel.classList.remove("hidden");
    // The ring enters the picker: the choices are focus targets while it is
    // open and leave with it, and the first choice takes the focus so the
    // d-pad and arrows walk the five buttons straight away.
    if (this.focus !== null) {
      this.registered = registerPickerButtons(this.focus, buttons);
      this.focus.openOverlay("promotionPicker", () => this.choose(null));
      this.popped = true;
      buttons[0]?.focus({ preventScroll: true });
    }
  }

  private choose(to: PromoteTo | null): void {
    const done = this.pick;
    this.pick = null;
    this.close();
    if (done) {
      done(to);
    }
  }

  close(): void {
    this.panel.classList.add("hidden");
    if (this.focus === null) {
      return;
    }
    for (const t of this.registered) {
      this.focus.remove(t);
    }
    this.registered = [];
    // Idempotent: `choose()` closes, and `open()`'s own close-up-front must
    // not pop an overlay this picker never pushed.
    if (this.popped) {
      this.popped = false;
      this.focus.removeOverlay("promotionPicker");
    }
  }

  isOpen(): boolean {
    return !this.panel.classList.contains("hidden");
  }
}
