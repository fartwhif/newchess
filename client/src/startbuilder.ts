// The start position builder: a tiny door beside the manual FEN box for people
// who would rather CLICK the pieces down than type a position.
//
// Three rules shape the whole file.
//
// (1) The box is the only truth. Every edit here writes the FEN into `#inpStart`
//     and nothing else: the door's create path keeps reading that one box by name,
//     a hand-typed FEN stays fully usable (the board re-reads the box whenever it
//     changes and every time the builder opens), and the builder imposes nothing -
//     open it, click, close it, and what you built is whatever the box says.
//
// (2) The builder edits PLACEMENT ONLY. Turn, castling and en passant are not
//     touched: the box's own values ride along (a hand-typed `b KQkq e3 12 30`
//     keeps them), with fallbacks to the standard `w KQkq - 0 1` when the box is
//     blank or half-typed. Castling is deliberately NOT auto-corrected: a piece
//     dropped on h1 while the box still says `K` would be refused by the server
//     with its own sentence naming the right and the rook - the validator
//     answering a wrong click, not the builder's business to guess which right
//     you meant. The tip's promise ("the server checks it") covers every position
//     this file can spell.
//
// (3) One palette per side, because that is the choice a builder actually makes:
//     "what am I placing right now". Click a square to stamp the current piece;
//     the eraser takes a piece off. Nothing here knows what a legal position is -
//     that question belongs to `src/chess/fen.ts`, and the server answers it at
//     create time, naming the field that was wrong.
import { byId } from "./display.js";

/** Square names in FEN reading order: rank 8 first, a-file first. */
const RANK8_FIRST: string[] = [];
for (let rank = 8; rank >= 1; rank--) {
  for (let file = 0; file < 8; file++) {
    RANK8_FIRST.push(`${"abcdefgh"[file]}${rank}`);
  }
}

/** FEN letters -> the piece half of the wire names the tileset classes use. */
const PIECE_OF: Record<string, string> = {
  p: "pawn", r: "rook", n: "knight", b: "bishop", q: "queen", k: "king",
};

/** The wire piece names -> FEN letters (the inverse, its own const). */
const LETTER_OF: Record<string, string> = {};
for (const [letter, piece] of Object.entries(PIECE_OF)) {
  LETTER_OF[`${piece}-white`] = letter.toUpperCase();
  LETTER_OF[`${piece}-black`] = letter.toLowerCase();
}

/** The palette, in the order a player reaches for them. */
const TOOLS: { piece: string; letter: string }[] = [
  { piece: "king", letter: "k" },
  { piece: "queen", letter: "q" },
  { piece: "rook", letter: "r" },
  { piece: "bishop", letter: "b" },
  { piece: "knight", letter: "n" },
  { piece: "pawn", letter: "p" },
];

/** The trailing fields, spelled the way `positionOf` writes them, when the box
 *  carries nothing to ride along. */
const DEFAULT_TAIL = ["w", "KQkq", "-", "0", "1"];

/** Read a FEN's placement into a 64-entry board (rank 8 first), tolerating a
 *  partial or wrong paste: unknown rows, short rows and stray characters are
 *  skipped rather than refused, because the builder opens beside ANY box
 *  content and the server is what refuses the nonsense. */
function boardOf(fen: string): Record<string, string> {
  const board: Record<string, string> = {};
  const rows = fen.trim().split(/\s+/)[0].split("/");
  for (let r = 0; r < 8; r++) {
    const row = rows[r] ?? "";
    let col = 0;
    for (const ch of row) {
      if (col >= 8) break;
      if (ch >= "1" && ch <= "8") {
        for (let n = 0; n < ch.charCodeAt(0) - 48 && col < 8; n++) {
          board[RANK8_FIRST[r * 8 + col++]] = "blank";
        }
      } else {
        const color = ch === ch.toUpperCase() ? "white" : "black";
        const piece = PIECE_OF[ch.toLowerCase()];
        board[RANK8_FIRST[r * 8 + col++]] = piece && color ? `${piece}-${color}` : "blank";
      }
    }
    while (col < 8) {
      board[RANK8_FIRST[r * 8 + col++]] = "blank";
    }
  }
  return board;
}

/** The trailing fields of the box, or the standard ones when there is nothing
 *  to ride along: field 0 (the placement) is rebuilt from the board, the REST
 *  is the box's own text. */
function tailOf(fen: string): string[] {
  const fields = fen.trim().split(/\s+/);
  if (fields.length >= 4) {
    const turn = fields[1] === "b" ? "b" : "w";
    const castling = /^[KQkq]{1,4}$/.test(fields[2]) ? fields[2] : "-";
    const ep = fields[3] !== "" ? fields[3] : "-";
    const halfmove = /^\d{1,4}$/.test(fields[4] ?? "") ? fields[4] : "0";
    const fullmove = /^\d{1,4}$/.test(fields[5] ?? "") ? fields[5] : "1";
    return [turn, castling, ep, halfmove, fullmove];
  }
  return DEFAULT_TAIL.slice();
}

/** The whole FEN: the board spelled out, then the box's own tail. */
function fenOf(board: Record<string, string>, tail: string[]): string {
  const rows: string[] = [];
  for (let r = 0; r < 8; r++) {
    let row = "";
    let run = 0;
    for (let f = 0; f < 8; f++) {
      const piece = board[RANK8_FIRST[r * 8 + f]];
      if (piece === "blank" || piece === undefined) {
        run++;
        continue;
      }
      if (run > 0) {
        row += String(run);
        run = 0;
      }
      row += LETTER_OF[piece] ?? "p";
    }
    if (run > 0) row += String(run);
    rows.push(row);
  }
  return `${rows.join("/") } ${tail.join(" ")}`.trim();
}

export class StartBuilder {
  private readonly pane: HTMLElement;
  private readonly boardEl: HTMLElement;
  private readonly toolBox: HTMLElement;
  private board: Record<string, string> = {};
  private tail: string[] = DEFAULT_TAIL.slice();
  private tool = "king-white";
  /** The palette's current side. Independent of `tool` because the eraser has
   *  no side: a builder who flipped to black and then picked the eraser still
   *  means black, and the next flip has to go back to white. */
  private side: "white" | "black" = "white";
  private writing = false;

  constructor(paneId: string) {
    const pane = byId(paneId);
    if (!pane) {
      throw new Error(`the page has no #${paneId} for the start builder`);
    }
    const boardEl = byId("startBoard");
    const toolBox = byId("startTools");
    if (!boardEl || !toolBox) {
      throw new Error("the page has no #startBoard or #startTools for the start builder");
    }
    this.pane = pane;
    this.boardEl = boardEl;
    this.toolBox = toolBox;
    for (const sq of RANK8_FIRST) {
      this.board[sq] = "blank";
    }
    // The opener beside the label: a real button of the page's own shape
    // (`.btn small`, like the table name's shuffle), with a spanner glyph.
    // It is a SIBLING of the tip's wrap, not a child, so hovering it never
    // opens the tip. `preventDefault` because the button sits INSIDE the
    // field's label - without it the press would also activate the input
    // underneath, the same guard the tip's handler needs.
    const toggle = byId("btnStartBuilder");
    if (toggle) {
      toggle.addEventListener("click", (ev) => {
        ev.preventDefault();
        const open = this.pane.classList.toggle("hidden") === false;
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
        if (open) this.load();
      });
    }
    // The palette: six piece buttons plus an eraser, built from one list.
    for (const tool of TOOLS) {
      const el = document.createElement("button");
      el.type = "button";
      el.className = `sprite tool ${tool.piece}-white`;
      el.dataset.tool = `${tool.piece}-white`;
      el.title = `place ${tool.letter.toUpperCase()}`;
      el.setAttribute("aria-label", `place ${tool.piece}`);
      el.addEventListener("click", () => this.pick(el.dataset.tool ?? "king-white"));
      toolBox.appendChild(el);
    }
    const eraser = document.createElement("button");
    eraser.type = "button";
    eraser.id = "startErase";
    eraser.className = "tool tool-blank";
    eraser.dataset.tool = "blank";
    eraser.title = "take a piece off";
    eraser.setAttribute("aria-label", "eraser");
    eraser.textContent = "⌫";
    eraser.addEventListener("click", () => this.pick("blank"));
    toolBox.appendChild(eraser);
    // A flip button for the OTHER side's pieces: the palette names white by
    // default because that is what most positions start with; clicking *black*
    // swaps every tool to the black half of the sheet. The tool a click selects
    // is read from the button's OWN `dataset.tool` at click time, never
    // captured here: a closure that names a tool at build time keeps naming it
    // after this handler renames the button, and the palette would silently
    // snap back to white's pieces the first time you flipped.
    const flip = byId("startFlip");
    if (flip) {
      flip.addEventListener("click", () => {
        this.side = this.side === "white" ? "black" : "white";
        // Each button's CURRENT side comes from its own `dataset.tool`, not
        // from a `${piece}-white` key lookup: after one flip the buttons are
        // NAMED `-black`, and a loop that only finds the white names would
        // miss every one of them and the palette would stick at black forever.
        for (const el of Array.from(toolBox.querySelectorAll<HTMLElement>("button[data-tool]"))) {
          const current = el.dataset.tool ?? "";
          if (current === "blank") continue; // the eraser has no side
          const piece = current.replace(/-(white|black)$/, "");
          const next = `${piece}-${this.side}`;
          el.className = `sprite tool ${next}`;
          el.dataset.tool = next;
          el.title = `place ${piece}`;
        }
        // Keep the SELECTED tool selected, in the new side: the eraser stays
        // the eraser, and a black queen stays a black queen.
        this.pick(this.tool === "blank" ? "blank" : this.tool.replace(/-(white|black)$/, `-${this.side}`));
      });
    }
    const standardBtn = byId("startStandard");
    if (standardBtn) {
      standardBtn.addEventListener("click", () => {
        this.seedStandard();
        this.paintAll();
        this.write();
      });
    }
    const clearBtn = byId("startClear");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        for (const sq of RANK8_FIRST) this.board[sq] = "blank";
        this.paintAll();
        this.write();
      });
    }
    const closeBtn = byId("startClose");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        this.pane.classList.add("hidden");
        byId("btnStartBuilder")?.setAttribute("aria-expanded", "false");
      });
    }
    // The 64 squares: one element each, painted by class like the real board.
    for (const sq of RANK8_FIRST) {
      const el = document.createElement("div");
      el.className = "sqb sq-light sprite blank";
      el.dataset.sq = sq;
      el.addEventListener("click", () => this.stamp(sq));
      el.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        this.board[sq] = "blank";
        this.paintAll();
        this.write();
      });
      boardEl.appendChild(el);
    }
    this.pick("king-white");
    // A hand-typed FEN is news to the board: re-read the box whenever it changes,
    // so typing a position paints it and the builder never fights a keyboard.
    // The builder's own writes set `writing` first, so a write never re-enters.
    const inp = byId("inpStart");
    if (inp instanceof HTMLInputElement) {
      inp.addEventListener("input", () => {
        if (this.writing) return; // the builder's own write, not a fresh edit
        if (inp.value.trim() === "") return; // blank means standard; keep what is painted
        this.board = boardOf(inp.value);
        this.tail = tailOf(inp.value);
        this.paintAll();
      });
    }
  }

  /** Re-read the box and paint it. Called on every open. */
  load(): void {
    const inp = byId("inpStart");
    const value = inp instanceof HTMLInputElement ? inp.value.trim() : "";
    if (value !== "") {
      this.board = boardOf(value);
      this.tail = tailOf(value);
    } else {
      this.seedStandard();
    }
    this.paintAll();
  }

  private seedStandard(): void {
    this.board = boardOf("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
    this.tail = DEFAULT_TAIL.slice();
  }

  private pick(tool: string): void {
    this.tool = tool;
    for (const el of Array.from(this.toolBox.querySelectorAll("button"))) {
      el.classList.toggle("tool-on", el.dataset.tool === tool);
    }
  }

  private stamp(sq: string): void {
    this.board[sq] = this.tool;
    this.paintAll();
    this.write();
  }

  /** One class write per square, the real board's own shape at builder scale. */
  private paintAll(): void {
    for (const sq of RANK8_FIRST) {
      const el = this.boardEl.querySelector<HTMLElement>(`[data-sq="${sq}"]`);
      if (!el) continue;
      const file = sq.charCodeAt(0) - 97;
      const rank = Number(sq[1]);
      const dark = (file + rank) % 2 === 1;
      const piece = this.board[sq] ?? "blank";
      el.className = `sqb ${dark ? "sq-dark" : "sq-light"} sprite ${piece}`;
    }
  }

  /** Write the FEN into the box - the only consumer-facing effect of any click.
   *  `writing` guards the box's own listener: the write changes the box, and
   *  without the flag that change would read back as a fresh edit. No manual
   *  `input` dispatch - the door reads the box on submit, and the builder never
   *  needs to notify itself. */
  private write(): void {
    const inp = byId("inpStart");
    if (!(inp instanceof HTMLInputElement)) return;
    this.writing = true;
    inp.value = fenOf(this.board, this.tail);
    this.writing = false;
  }
}