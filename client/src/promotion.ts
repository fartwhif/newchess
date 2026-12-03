// The promotion picker, and the rule that makes it necessary: the server refuses
// a `move` onto a promotion square unless `promoteTo` already names the piece
// (`bad_promotion`), so the choice has to be made **before** the command is sent.
// There is no second round trip and no server-side default.
//
// The picker is four sprite squares, so it uses the same tileset the board does
// and needs nothing new in `public/img`.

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

  constructor(panelId: string, squaresId: string) {
    const panel = document.getElementById(panelId);
    const squares = document.getElementById(squaresId);
    if (!panel || !squares) {
      throw new Error(`the page has no #${panel ? squaresId : panelId} for the promotion picker`);
    }
    this.panel = panel;
    this.squares = squares;
  }

  /**
   * Show the picker for `color` (the promoting side, so the sprites are the
   * right colour) and call `onPick` with the chosen letter, or with null when
   * the player changes their mind. The callback is cleared first, so opening a
   * second picker cannot leave the first one's caller waiting.
   */
  open(color: Side, onPick: (to: PromoteTo | null) => void): void {
    this.close();
    this.pick = onPick;
    this.squares.textContent = "";
    for (const choice of CHOICES) {
      const el = document.createElement("button");
      el.type = "button";
      el.className = `sprite big promote-choice ${choice.piece}-${color}`;
      el.title = `promote to ${choice.piece}`;
      el.setAttribute("aria-label", `promote to ${choice.piece}`);
      el.addEventListener("click", () => this.choose(choice.letter));
      this.squares.appendChild(el);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn cancel";
    cancel.textContent = "cancel";
    cancel.addEventListener("click", () => this.choose(null));
    this.squares.appendChild(cancel);
    this.panel.classList.remove("hidden");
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
  }

  isOpen(): boolean {
    return !this.panel.classList.contains("hidden");
  }
}
