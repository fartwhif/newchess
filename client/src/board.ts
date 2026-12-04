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
import { boardOf, checkedKingSquare, hintsShownFor, litOf, targetsOf, type Client, type Projection } from "./types.js";
import { BoardView } from "./display.js";

/** What a click on a square is an answer to. */
export class BoardController {
  private selected: string | null = null;
  private readonly view: BoardView;
  private readonly picker: PromotionPicker;
  private readonly client: Client;

  constructor(client: Client, view: BoardView, picker: PromotionPicker) {
    this.client = client;
    this.view = view;
    this.picker = picker;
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

  /**
   * Render one projection: pieces, the server's dots, the three highlights and the
   * fog. The flip is a seat view, not a server fact - black's chair reads the board
   * from rank 1 up - so it follows `myColor`, and a watcher keeps white below.
   *
   * The dots are the only part of a projection a seat may be denied: `hintsShownFor`
   * is `table.hints[mySeat]`, so a seat set up to play sighted-blind looks at an
   * empty board. The click path below still reads the FULL `targetsOf` list, so the
   * knob costs that seat its map, not its legs: a piece it cannot see targeted is
   * still selectable by clicking the piece then the square, which is the whole point.
   *
   * The fog is the other kind of not-seeing, and it comes from the server: `litOf` is
   * `projection.lit`, null for a variant that hides nothing. It goes to the paint only,
   * for exactly the reason the dots knob does - a dark seat may still click a move its
   * own geometry named, and a dim square whose click was refused is a fact about the
   * square, not a reason to make the seat lame.
   */
  render(p: Projection): void {
    const last = p.lastMove && typeof p.lastMove === "object" ? { from: p.lastMove.from, to: p.lastMove.to } : null;
    this.view.render(boardOf(p), targetsOf(p), {
      selected: this.selected,
      lastMove: last,
      checkSquare: checkedKingSquare(p),
    }, hintsShownFor(p), litOf(p));
    this.view.setFlipped(p.myColor === "black");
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
      return;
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

    if (p.myRole !== "player" || p.mySeat === null) {
      // A watcher is shown the side-to-move's dots on purpose, but may not move;
      // the honest answer is that it is watching, not a fake server refusal.
      this.render(p);
      this.client.note("you are watching: only the two seated players can move pieces", "info");
      return;
    }

    this.render(p);
    await this.send(from, name, null);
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
