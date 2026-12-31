import test from "node:test";
import assert from "node:assert/strict";

import { planBoardAnimation } from "../client/build/animation.js";

const empty = () => Object.fromEntries(
  "abcdefgh".split("").flatMap((file) => Array.from({ length: 8 }, (_, index) => [`${file}${index + 1}`, "blank"])),
);

function board(entries = {}) {
  return { ...empty(), ...entries };
}

test("normal move animates one piece", () => {
  const before = board({ e2: "pawn-white" });
  const after = board({ e2: "blank", e4: "pawn-white" });
  assert.deepEqual(planBoardAnimation(before, after, { from: "e2", to: "e4" }), {
    moves: [{ from: "e2", to: "e4", piece: "pawn-white" }],
    captured: [],
  });
});

test("capture removes the destination occupant", () => {
  const before = board({ e4: "pawn-white", d5: "pawn-black" });
  const after = board({ e4: "blank", d5: "pawn-white" });
  assert.deepEqual(planBoardAnimation(before, after, { from: "e4", to: "d5" }), {
    moves: [{ from: "e4", to: "d5", piece: "pawn-white" }],
    captured: ["d5"],
  });
});

test("castling animates both king and rook", () => {
  const before = board({ e1: "king-white", h1: "rook-white" });
  const after = board({ e1: "blank", g1: "king-white", h1: "blank", f1: "rook-white" });
  assert.deepEqual(planBoardAnimation(before, after, { from: "e1", to: "g1" }), {
    moves: [
      { from: "e1", to: "g1", piece: "king-white" },
      { from: "h1", to: "f1", piece: "rook-white" },
    ],
    captured: [],
  });
});

test("queenside castling animates the rook from a8", () => {
  const before = board({ e8: "king-black", a8: "rook-black" });
  const after = board({ e8: "blank", c8: "king-black", a8: "blank", d8: "rook-black" });
  assert.equal(planBoardAnimation(before, after, { from: "e8", to: "c8" })?.moves.length, 2);
});

test("en passant removes the pawn behind the destination", () => {
  const before = board({ e5: "pawn-white", d5: "pawn-black" });
  const after = board({ e5: "blank", d5: "blank", d6: "pawn-white" });
  assert.deepEqual(planBoardAnimation(before, after, { from: "e5", to: "d6" }), {
    moves: [{ from: "e5", to: "d6", piece: "pawn-white" }],
    captured: ["d5"],
  });
});

test("promotion uses the destination piece at the end of the move", () => {
  const before = board({ e7: "pawn-white" });
  const after = board({ e7: "blank", e8: "queen-white" });
  assert.deepEqual(planBoardAnimation(before, after, { from: "e7", to: "e8" }), {
    moves: [{ from: "e7", to: "e8", piece: "pawn-white", promotionTo: "queen-white" }],
    captured: [],
  });
});

test("unexplained board differences snap", () => {
  const before = board({ e2: "pawn-white", d2: "pawn-white" });
  const after = board({ e2: "blank", e4: "pawn-white", d2: "blank", d4: "pawn-white" });
  assert.equal(planBoardAnimation(before, after, { from: "e2", to: "e4" }), null);
});

test("a new game or reconnect snaps when lastMove is absent", () => {
  assert.equal(planBoardAnimation(board(), board({ e1: "king-white" }), null), null);
});

test("hidden or null squares do not produce an invented move", () => {
  const before = board({ e2: "pawn-white", e4: null });
  const after = board({ e2: "blank", e4: "pawn-white" });
  assert.equal(planBoardAnimation(before, after, { from: "e2", to: "e4" }), null);
});

test("same-square and malformed moves snap", () => {
  assert.equal(planBoardAnimation(board({ e2: "pawn-white" }), board({ e2: "pawn-white" }), { from: "e2", to: "e2" }), null);
  assert.equal(planBoardAnimation(board({ e2: "pawn-white" }), board({ e2: "blank", e4: "rook-white" }), { from: "e2", to: "e4" }), null);
});
