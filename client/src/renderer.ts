// The board renderer contract shared by the 2D and 3D views.
//
// Rendering is always driven by the server projection.

export interface BoardTarget {
  from: string;
  to: string;
  captures: boolean;
}

export interface BoardMarks {
  selected: string | null;
  lastMove: { from: string; to: string } | null;
  checkSquare: string | null;
}

export type BoardRenderSource = "live" | "snap";

export interface BoardRenderer {
  render(
    board: Record<string, string | null>,
    targets: BoardTarget[],
    marks: BoardMarks,
    showDots: boolean,
    source?: BoardRenderSource,
  ): void;

  setFlipped(flipped: boolean): void;
  isFlipped(): boolean;

  // The existing controller attaches its click path to these persistent DOM
  // squares. A 3D renderer returns the same squares rather than replacing the
  // keyboard, gamepad, and screen-reader input surface.
  elementOf(name: string): HTMLElement | null;
}
