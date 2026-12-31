// The board itself: 64 square divs, written one at a time, drawn from the
// tileset sprites in `public/img`.
//
// The per-square DOM write is kept from the 2023 client because it is the plain
// way to draw a board: a projection arrives, one class is set per square, and
// nothing else on the page moves. What changed is who decides what goes on a
// square - the server's `projection.board`, not a client-side rules engine -
// and that is why this file has no idea what a legal move is. It paints classes;
// `board.ts` decides what a click may ask for.
//
// jQuery is gone. `document.getElementById` plus `classList` does every job the
// 2023 `$(selector).addClass/.removeClass` loop did, and it does it better: a
// square carries exactly one piece class, so `paint` writes `className` once
// instead of removing six classes and hoping it caught them all.

import { type FocusCursor } from "./a11y.js";
import { type BoardRenderer } from "./renderer.js";

/** Square names in file-major order (`a1..a8, b1..h8`): the server's order. */
export const SQUARES: string[] = [];
for (let file = 0; file < 8; file++) {
  for (let rank = 1; rank <= 8; rank++) {
    SQUARES.push(`${"abcdefgh".slice(file, file + 1)}${rank}`);
  }
}

/**
 * A square's colour is a property of the square, not of the position or the
 * orientation: `a1` is dark, `h1` is light, and the parity check says so.
 */
function isDarkSquare(name: string): boolean {
  return ("abcdefgh".indexOf(name.slice(0, 1)) + Number(name.slice(1))) % 2 === 1;
}

/**
 * One square, kept as its own element for its whole life. The legal-target dot
 * is a child element shown or hidden rather than added and removed, so a render
 * pass is 64 cheap writes and no node churn.
 */
class Square {
  readonly el: HTMLElement;
  readonly name: string;
  private readonly dot: HTMLElement;
  private pieceClass = "";
  private dotClass = "";

  constructor(name: string) {
    this.name = name;
    const el = document.createElement("div");
    el.id = name;
    el.className = `sq ${isDarkSquare(name) ? "sq-dark" : "sq-light"} sprite blank`;
    // A square is a focus target: `tabIndex = 0` and the button role so Tab
    // reaches it and the focus ring can stand on it, and the aria-label is the
    // square's own name (`e4`) - what a ring over a board has to read as. The
    // attribute spellings matter for the structure check: a square is markup
    // the client BUILDS, so its id has to be a `built` id (`.id = "x"`) and
    // its role and label have to be readable from this file's source.
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", name);
    const dot = document.createElement("span");
    dot.className = "dot";
    el.appendChild(dot);
    this.el = el;
    this.dot = dot;
    this.pieceClass = "blank";
  }

  /** Apply the piece wire name (`pawn-white`, `blank`) in one class write. */
  paint(piece: string): void {
    const kind = piece.includes("-") ? piece : "blank";
    if (kind !== this.pieceClass) {
      this.pieceClass = kind;
      this.el.className = `sq ${isDarkSquare(this.name) ? "sq-dark" : "sq-light"} sprite ${kind}`;
    }
  }

  /**
   * Put the target marker in state `kind`: `""` (no target), `"dot"` (a quiet
   * target) or `"dot-capture"` (a target that takes).
   *
   * `show` is the marker the stylesheet paints on, and it has to be its own token.
   * The hidden state used to be `dot` and the shown one `dot dot`, but a class list
   * is a SET - an element holding `dot` once and one holding it twice are the same
   * element to a selector, and the compound `.dot.dot` is just `.dot` written twice.
   * So the rule meant "this square is a target" also matched every square that is
   * not one, and a lobby with no legal moves painted 64 dots.
   */
  showDot(kind: string): void {
    if (kind !== this.dotClass) {
      this.dotClass = kind;
      this.dot.className = kind ? `dot show ${kind}` : "dot";
    }
  }

  mark(cls: string, on: boolean): void {
    if (this.el.classList.contains(cls) !== on) {
      if (on) {
        this.el.classList.add(cls);
      } else {
        this.el.classList.remove(cls);
      }
    }
  }
}

/** The board's children in reading order for one orientation. */
function orderFor(flipped: boolean): string[] {
  const out: string[] = [];
  for (let row = 0; row < 8; row++) {
    const rank = flipped ? row + 1 : 8 - row;
    for (let col = 0; col < 8; col++) {
      const file = flipped ? 7 - col : col;
      out.push(`${"abcdefgh".slice(file, file + 1)}${rank}`);
    }
  }
  return out;
}

export class BoardView implements BoardRenderer {
  private readonly board: HTMLElement;
  private readonly labels: HTMLElement;
  /** The label rows the CSS positions: files along the bottom, ranks down the left. */
  private readonly fileRow: HTMLElement;
  private readonly rankCol: HTMLElement;
  private readonly rows: HTMLElement[] = [];
  private readonly squares = new Map<string, Square>();
  private flipped = false;
  /** The focus cursor, so every painted board can leave its own last move as
   *  the cursor's resume point: a direction press from a cold cursor walks on
   *  from the square just played - whoever played it - instead of the top-left
   *  corner. Set once at construction; `null` only if the page has no cursor. */
  private focus: FocusCursor | null = null;

  constructor(boardId: string, labelsId: string) {
    this.board = mustGet(boardId);
    this.labels = mustGet(labelsId);
    this.fileRow = document.createElement("div");
    this.fileRow.className = "lbl-row";
    this.rankCol = document.createElement("div");
    this.rankCol.className = "lbl-col";
    this.labels.appendChild(this.rankCol);
    this.labels.appendChild(this.fileRow);
    for (let i = 0; i < 8; i++) {
      const row = document.createElement("div");
      row.className = "sq-row";
      this.rows.push(row);
      this.board.appendChild(row);
    }
    for (const name of SQUARES) {
      this.squares.set(name, new Square(name));
    }
    this.layout();
  }

  /** The focus cursor this board leaves its last move on, for the cursor's
   *  cold-start resume. Called once at wiring; `null` keeps the board inert. */
  setFocus(focus: FocusCursor | null): void {
    this.focus = focus;
  }

  /**
   * Put the 64 squares in reading order for the current orientation. The
   * elements are moved, never rebuilt: the id-to-square mapping every
   * per-square write depends on survives a flip, and an orientation change
   * costs 64 `appendChild` calls on nodes that already exist.
   */
  private layout(): void {
    const order = orderFor(this.flipped);
    let i = 0;
    for (const row of this.rows) {
      row.textContent = "";
      for (let c = 0; c < 8; c++) {
        const sq = this.squares.get(order[i++]);
        if (sq) {
          row.appendChild(sq.el);
        }
      }
    }
    this.paintLabels();
  }

  /** File letters along the bottom, ranks down the left, for this orientation. */
  private paintLabels(): void {
    this.fileRow.textContent = "";
    this.rankCol.textContent = "";
    const files = this.flipped ? "hgfedcba" : "abcdefgh";
    for (let c = 0; c < 8; c++) {
      const el = document.createElement("span");
      el.className = "lbl lbl-file";
      el.textContent = files.slice(c, c + 1);
      this.fileRow.appendChild(el);
    }
    const ranks = this.flipped ? "12345678" : "87654321";
    for (let r = 0; r < 8; r++) {
      const el = document.createElement("span");
      el.className = "lbl lbl-rank";
      el.textContent = ranks.slice(r, r + 1);
      this.rankCol.appendChild(el);
    }
  }

  setFlipped(flipped: boolean): void {
    if (flipped !== this.flipped) {
      this.flipped = flipped;
      this.layout();
    }
  }

  isFlipped(): boolean {
    return this.flipped;
  }

  /**
   * Paint `projection.board` and lay the legal-target dots over it. The targets
   * are the server's own legality list, so the dots are exactly what a click may
   * send; this file never works out for itself whether a move is legal.
   *
   * `showDots` is the per-seat display knob (`hintsShownFor` in `types.ts`), and it
   * gates the PAINT only. It lives here rather than as a trimmed target list in
   * `board.ts` because that same list is what the click path reads (`mayMoveFrom`,
   * `aimed`): handing the sighted-blind seat an empty list would take away its
   * ability to move at all, not just the hint of where to move.
   *
   * `lit` is the fog: the server's own list of squares this viewer can see, or null
   * when nothing is hidden. A square outside it is dimmed, NOT painted empty - "the
   * server stopped telling me about this square" is not "this square is empty", and a
   * viewer who cannot tell the two apart would refuse a move into the dark. A
   * `captures` flag of `null` (an unseen target square) paints a plain dot: the server
   * would not say whether something is standing there, so a ring would be a guess.
   */
  render(
    board: Record<string, string | null>,
    targets: { from: string; to: string; captures: boolean | null }[],
    marks: { selected: string | null; lastMove: { from: string; to: string } | null; checkSquare: string | null },
    showDots: boolean,
    lit: Set<string> | null,
  ): void {
    const dots = new Map<string, string>();
    if (showDots) {
      for (const t of targets) {
        dots.set(t.to, t.captures === true ? "dot-capture" : "dot");
      }
    }
    for (const name of SQUARES) {
      const sq = this.squares.get(name);
      if (!sq) {
        continue;
      }
      sq.paint(board[name] ?? "blank");
      sq.showDot(dots.get(name) ?? "");
      sq.mark("sq-selected", marks.selected === name);
      sq.mark(
        "sq-last",
        marks.lastMove !== null && (marks.lastMove.from === name || marks.lastMove.to === name),
      );
      sq.mark("sq-check", marks.checkSquare === name);
      // Last, because `paint` rewrites the whole class list: the dim is a claim about
      // the SQUARE, not about what stands on it, so it has to survive a piece changing.
      sq.mark("sq-unlit", lit !== null && !lit.has(name));
    }
    // The board's own last move is the focus cursor's resume point: a direction
    // press from a cold cursor (the ring was cleared by the move's cleanup, or
    // this seat just joined) walks on from the square just played - whoever
    // played it - instead of the top-left corner. No ring is painted here; the
    // square is only remembered.
    if (marks.lastMove !== null && this.focus !== null) {
      const el = this.elementOf(marks.lastMove.to);
      if (el !== null) {
        this.focus.rememberSquare(el);
      }
    }
  }

  /** The click target for a square, so `board.ts` wires each one up once. */
  elementOf(name: string): HTMLElement | null {
    return this.squares.get(name)?.el ?? null;
  }

  /** Every square element, for the focus registration (`board.ts` wires all
   *  64 as targets once, at construction). */
  squareElements(): HTMLElement[] {
    return SQUARES.map((name) => this.squares.get(name)?.el).filter((el): el is HTMLElement => el !== undefined);
  }
}

/**
 * The board's visual geometry, for the focus cursor's directional walk.
 *
 * The board is eight `.sq-row` (visual rows, top to bottom) of eight `.sq`
 * (visual columns, left to right), and there is no CSS `order` anywhere on the
 * board, so DOCUMENT order IS visual order: a square's place in document order
 * within `#board` is `row * 8 + col`. A flip re-lays the same 64 elements into
 * a different document order (`orderFor`), which is exactly what makes "up"
 * mean the right thing on both orientations - the walk reads the live DOM, not
 * a cached rank/file, so it follows the board the player is looking at.
 *
 * These two helpers answer "where is this square on the grid" and "what square
 * is one step away in this direction", wrapping at the edge to the opposite
 * edge of the SAME plane: up/down keep the column, left/right keep the row.
 * `boardSquareOf` returns null for any element that is not one of the 64, so
 * the caller can fall back to the linear walk for the rest of the page.
 */
export function boardSquareOf(el: HTMLElement): { row: number; col: number } | null {
  const board = document.getElementById("board");
  if (board === null || !board.contains(el) || !el.classList.contains("sq")) {
    return null;
  }
  // The row structure, not a flat list: a square's row is its `.sq-row`
  // parent's index among the board's rows, its column its index among that
  // row's `.sq` children. `layout()` MOVES the same 64 elements into a
  // different document order on a flip, so a flat `row * 8 + col` read of
  // `querySelectorAll(".sq")` answers the square at that INDEX - which after
  // a flip is a different square than the one the player sees. Reading the
  // parents answers the square the walk is standing on, whichever order the
  // board was laid in.
  const rows = Array.from(board.children).filter((r) => r.classList.contains("sq-row"));
  const row = el.parentElement === null ? -1 : rows.indexOf(el.parentElement);
  if (row === -1) {
    return null;
  }
  const squares = Array.from(el.parentElement?.children ?? []).filter((s) => s.classList.contains("sq"));
  const col = squares.indexOf(el);
  if (col === -1) {
    return null;
  }
  return { row, col };
}

/**
 * The element one visual step from `from` in `dir`, wrapping at the edge to the
 * opposite edge of the same plane. `dir` is the visual direction on screen:
 * "up" is row - 1 (toward the top of the board as painted), "down" row + 1,
 * "left" col - 1, "right" col + 1. Returns null when `from` is not a board
 * square, so the caller knows to fall back.
 */
export function boardNeighbour(from: HTMLElement, dir: "up" | "down" | "left" | "right"): HTMLElement | null {
  const pos = boardSquareOf(from);
  if (pos === null) {
    return null;
  }
  let row = pos.row;
  let col = pos.col;
  if (dir === "up") {
    row = (row + 7) % 8;
  } else if (dir === "down") {
    row = (row + 1) % 8;
  } else if (dir === "left") {
    col = (col + 7) % 8;
  } else {
    col = (col + 1) % 8;
  }
  const board = document.getElementById("board");
  if (board === null) {
    return null;
  }
  // The same row-structure read `boardSquareOf` answers with: the target is
  // the `.sq` at `col` in the `.sq-row` at `row`, whichever document order
  // the board was laid in (a flip re-lays the elements, the structure does
  // not move). A flat `row * 8 + col` index would answer a different square
  // after a flip.
  const rows = Array.from(board.children).filter((r) => r.classList.contains("sq-row"));
  const target = rows[row]?.children[col];
  return target instanceof HTMLElement && target.classList.contains("sq") ? target : null;
}

/** A missing element is a broken page, not a condition to code around. */
function mustGet(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`the page has no #${id} for the app to draw into`);
  }
  return el;
}

export function byId(id: string): HTMLElement | null {
  return document.getElementById(id);
}

/** One text write, with the missing-element case handled once, here. */
export function setText(id: string, value: string): void {
  const el = byId(id);
  if (el) {
    el.textContent = value;
  }
}

/** Show or hide a panel: every screen is in the page and hidden, never built. */
export function show(id: string, on: boolean): void {
  const el = byId(id);
  if (el) {
    el.classList.toggle("hidden", !on);
  }
}

/** Clear children and add one element, the shape every list panel needs. */
export function clear(el: HTMLElement | null): void {
  if (el) {
    el.textContent = "";
  }
}

/**
 * Build an element with a class and optional text.
 *
 * The return type is the tag's own interface, not `HTMLElement`: the panels set
 * `button.type`, `a.href`, `input.value`, and doing that through an
 * `HTMLElement` would mean a cast at every call site, which is exactly the
 * unchecked assertion that hides a wrong shape. Narrowing once, here, in the
 * function that knows the tag it was given, is what keeps the callers honest.
 */
export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text = "",
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) {
    el.className = cls;
  }
  el.textContent = text;
  return el;
}

/** Replace an element's text, with the missing-element case handled once. */
export function replaceText(el: HTMLElement | null, value: string): void {
  if (el) {
    el.textContent = value;
  }
}

/** Milliseconds left, as a clock face reads it. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const mm = `${m}`.padStart(2, "0");
  const ss = `${s}`.padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Hours or days of absence, for "stepped away" and the abandon affordance. */
export function formatAway(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 24) {
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * How long ago an instant was, spelled for the nudge: the row's AGE is the message,
 * because this client stores nothing that an "I have seen this" flag could live in.
 * Minutes are the unit that matters at first (`4 min ago` is the sentence the plan
 * prescribes) and the spelling then falls back to the hours and days `formatAway`
 * uses, so one age reads the same however it is phrased on the page.
 */
export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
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
