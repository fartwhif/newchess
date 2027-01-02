// The board's behaviour: what a click means, and the one command it can produce.
//
// The client never computes a legal move. `projection.legalTargets` is the
// server's own legality list, so this file's job is to turn a pair of clicks into
// either a `move {from,to}` or a refusal message, and to paint the dots that list
// describes. It is `[]` for the seat not to move and populated for a watcher (the
// side to move's targets, so a spectator sees the same dots), which is why "may
// this tab actually move?" is a question about the *role* - answered here - and
// not about the dots.
//
// The one rule that still lives on the client is promotion, and only because the
// server makes it live there: a `move` onto a promotion square without `promoteTo`
// is refused `bad_promotion`, so the picker must answer before the command leaves.

import { PromotionPicker } from "./promotion.js";
import { type FocusCursor } from "./a11y.js";
import { boardOf, checkedKingSquare, hintsShownFor, litOf, targetsOf, type Client, type Projection } from "./types.js";
import { type BoardRenderer, type BoardRenderSource } from "./renderer.js";

/** What a click on a square is an answer to. */
export class BoardController {
  private selected: string | null = null;
  private view: BoardRenderer;
  private readonly picker: PromotionPicker;
  private readonly client: Client;
  /** The focus cursor, so a move can put the ring back where the player left
   *  it: the browser keeps focus on the last touched square, and after a move
   *  that square is the piece's NEW square - a ring there reads as "still
   *  picked up". Clearing it is the move's own cleanup, not the paint's. */
  private readonly focus: FocusCursor | null;
  /** The *flip* button's own state: the effective orientation is this XOR
   *  the seat's colour, recomputed on every render, so a flip and a colour
   *  change compose instead of fighting. */
  private manualFlip = false;

  /** Switch renderers without replacing the persistent DOM square listeners. */
  setView(view: BoardRenderer): void {
    this.view = view;
  }

  /** Repaint with the current tab's local dot preference after it changes. */
  refreshDots(): void {
    const p = this.client.projection();
    if (p) {
      this.render(p);
    }
  }

  constructor(client: Client, view: BoardRenderer, picker: PromotionPicker, focus: FocusCursor | null = null) {
    this.client = client;
    this.view = view;
    this.picker = picker;
    this.focus = focus;
    for (let file = 0; file < 8; file++) {
      for (let rank = 1; rank <= 8; rank++) {
        const name = `${"abcdefgh".slice(file, file + 1)}${rank}`;
        const el = this.view.elementOf(name);
        if (el) {
          el.addEventListener("click", () => {
            void this.click(name);
          });
        }
      }
    }
  }

  /** The square the ring stands on, as the paint reads it. The selection is
   *  still `private` - a move is only ever decided by the click path - but
   *  the renderer paints `sq-selected` from this, so a square the keyboard or
   *  the d-pad selected reads as selected like a clicked one. */
  selectedIsPublic(): string | null {
    return this.selected;
  }

  /** The board's public click path: the focus ring and the keyboard press a
   *  square through this, and the 64 click listeners call the same method. */
  activateSquare(name: string): void {
    void this.click(name);
  }

  /** The *flip* button: flips the player's own orientation, for players and
   *  watchers alike. */
  toggleFlip(): void {
    this.manualFlip = !this.manualFlip;
    const p = this.client.projection();
    if (p) {
      this.render(p);
    }
  }

  /**
   * Render one projection: pieces, the server's dots, the three highlights and the
   * fog. The flip is a seat view, not a server fact - black's chair reads the board
   * from rank 1 up - so it follows `myColor`, and a watcher keeps white below.
   *
   * The dots are the only part of a projection a seat may be denied: `hintsShownFor`
   * is the table's per-seat flag, and this tab's local green-dots preference can
   * hide them as well. The click path below still reads the FULL `targetsOf` list,
   * so hiding the paint does not change which moves can be played.
   * The knob costs that seat its map, not its legs: a piece it cannot see targeted is
   * still selectable by clicking the piece then the square, which is the whole point.
   *
   * The fog is the other kind of not-seeing, and it comes from the server: `litOf` is
   * `projection.lit`, null for a variant that hides nothing. It goes to the paint only,
   * for exactly the reason the dots knob does - a dark seat may still click a move its
   * own geometry named, and a dim square whose click was refused is a fact about the
   * square, not a reason to make the seat lame.
   */
  render(p: Projection, source: BoardRenderSource = "snap"): void {
    // A selection only means "this piece is picked up" while this seat may still
    // move it. The turn hands over, the opponent moves, the position folds - and a
    // selection that outlives its turn paints a ring on a square that can no longer
    // move, which reads as "selected" and does nothing when pressed. So every render
    // re-checks it against the server's own target list, and a square that is no
    // longer a `from` is dropped here, before the paint.
    if (this.selected !== null && !this.mayMoveFrom(p, this.selected)) {
      this.selected = null;
    }
    const last = p.lastMove && typeof p.lastMove === "object" ? { from: p.lastMove.from, to: p.lastMove.to } : null;
    this.view.render(boardOf(p), targetsOf(p), {
      selected: this.selectedIsPublic(),
      lastMove: last,
      checkSquare: checkedKingSquare(p),
    }, hintsShownFor(p) && this.client.greenDotsShown(), litOf(p), source);
    this.view.setFlipped(this.manualFlip !== (p.myColor === "black"));
  }

  /** A scrub, a takeover, a refusal to move on somebody else's turn: drop it. */
  clearSelection(): void {
    this.selected = null;
  }

  private mayMoveFrom(p: Projection, name: string): boolean {
    return targetsOf(p).some((t) => t.from === name);
  }

  private async click(name: string): Promise<void> {
    const p = this.client.projection();
    if (!p) {
      return;
    }
    if (this.client.scrubbing()) {
      this.client.note("this is a replay - press Live to play on the real board", "info");
      return;
    }
    if (this.picker.isOpen()) {
      // A click while the picker is up is a change of mind: the picker closes
      // with no piece chosen, and the click answers the board underneath it.
      // Without this the click is swallowed and the player presses twice.
      this.picker.close();
    }
    const aimed = targetsOf(p).filter((t) => t.from === this.selected && t.to === name);
    if (this.selected !== null && aimed.length === 0) {
      // A second click that is not a target is either a change of mind (another
      // piece you could move) or a mis-aim. Those read differently to a human, so
      // the mis-aim says so, and sends nothing.
      if (this.mayMoveFrom(p, name)) {
        this.selected = name;
      } else {
        this.selected = null;
        this.client.note(`${name} is not a legal target`, "error");
      }
      this.render(p);
      return;
    }
    if (this.selected === null) {
      if (this.mayMoveFrom(p, name)) {
        this.selected = name;
        this.render(p);
      } else {
        this.client.note(`${name} has nothing it may move to`, "error");
      }
      return;
    }

    const from = this.selected;
    this.selected = null;
    // The move is on its way: the ring comes off the board with it. The browser
    // keeps focus on the square that was just clicked (the piece's old square,
    // now empty), and a ring there reads as a piece still picked up - so the
    // cursor's own paint is cleared here, and `syncFrom` re-picks it up the
    // moment the player tabs or arrows back onto the board.
    this.focus?.clear();
    if (aimed.length > 1) {
      // Several moves with the same from and to is, by the rules, only ever a
      // promotion (four pieces), so the picker answers and then the command goes.
      this.render(p);
      this.picker.open(p.turn ?? p.myColor ?? "white", (to) => {
        if (to === null) {
          this.client.note("promotion cancelled", "info");
        } else {
          void this.send(from, name, to);
        }
      });
      return;
    }

    const watching = p.myRole !== "player" || p.mySeat === null;
    if (watching) {
      // A watcher is shown the side-to-move's dots on purpose, but may not move;
      // the honest answer is that it is watching, not a fake server refusal.
      this.render(p);
      this.client.note("you are watching: only the two seated players can move pieces", "info");
      return;
    }

    this.render(p);
    await this.send(from, name, null);
  }

   /**
    * Resolve typed SAN/FIDE/UCI text against the server's own target list. A
    * base-form promotion without a piece opens the picker only when its origin is
    * unambiguous; explicit forms and ambiguous origins go to the server.
    */
  async playTyped(text: string): Promise<boolean> {
    const p = this.client.projection();
    if (!p) {
      return false;
    }
    if (this.client.scrubbing()) {
      this.client.note("this is a replay - press Live to play on the real board", "info");
      return false;
    }
    const needle = text.trim().toLowerCase();
    if (needle === "") {
      return false;
    }
    const allTargets = targetsOf(p);
    const targets = allTargets.filter((t) =>
      [t.san, t.fide, t.uci].some((form) => form?.toLowerCase() === needle),
    );
    if (p.myRole !== "player" || p.mySeat === null) {
      if (targets.length > 0) {
        this.render(p);
      }
      this.client.note("you are watching: only the two seated players can move pieces", "info");
      return false;
    }
    if (targets.length === 0 || targets.every((t) => t.promotes)) {
      const normalize = (value: string | null | undefined): string =>
        value?.trim().toLowerCase().replace(/\s+/g, "").replace(/[+#]+$/, "").replace(/=/g, "").replace(/x/g, "") ?? "";
      const promotionTargets = allTargets.filter((t) => {
        if (!t.promotes) {
          return false;
        }
        const bases = [
          t.to,
          `${t.from}${t.to}`,
          `${t.from[0]}${t.to}`,
          `${t.from[0]}x${t.to}`,
          t.san?.replace(/=[QRBN](?:[+#])?$/i, ""),
          t.fide?.replace(/[QRBN](?: e\.p\.)?(?:[+#])?$/i, ""),
          t.uci.slice(0, 4),
        ];
        return bases.some((base) => normalize(base) === normalize(needle));
      });
      const origins = new Set(promotionTargets.map((target) => `${target.from}${target.to}`));
      if (promotionTargets.length > 0 && origins.size === 1) {
        const from = promotionTargets[0].from;
        const to = promotionTargets[0].to;
        this.render(p);
        this.picker.open(p.turn ?? p.myColor ?? "white", (to2) => {
          if (to2 === null) {
            this.client.note("promotion cancelled", "info");
          } else {
            void this.send(from, to, to2);
          }
        });
        return true;
      }
      const out = await this.client.command("move", { san: text });
      if (!out.ok) {
        this.client.note(out.message, "error");
      }
      return true;
    }
    if (targets.length > 1) {
      const out = await this.client.command("move", { san: text });
      if (!out.ok) {
        this.client.note(out.message, "error");
      }
      return true;
    }
    const target = targets[0];
    const from = target.from;
    const to = target.to;
    this.render(p);
    await this.send(from, to, target.promotes ? target.uci.slice(4).toLowerCase() as "q" | "r" | "b" | "n" : null);
    return true;
  }

  private async send(from: string, to: string, promoteTo: string | null): Promise<void> {
    const fields: Record<string, unknown> = { from, to };
    if (promoteTo) {
      fields.promoteTo = promoteTo;
    }
    const out = await this.client.command("move", fields);
    if (!out.ok) {
      // The server's own sentence, verbatim - "e7 to e6 is not a legal target",
      // "white is seated here and it is black to move". Nothing here rephrases a
      // rule the server owns.
      this.client.note(out.message, "error");
    }
  }
}
