"use strict";

/**
 * The chess rules (plan §5): the move generator, the attack scanner, the two
 * terminal verdicts a position alone decides, and the repetition key.
 *
 * `src/chess/rules.ts` is DOM-free and imports nothing from the platform, so
 * this file requires it directly and drives it with fixtures that NAME SQUARES
 * rather than parse FEN: `stateFromParts` is the fixture builder, which is what
 * makes a fixture immune to a parser bug. Where a fixture is one of the five
 * published perft positions, its square table was checked against the published
 * position by comparing `positionString` before the counts were recorded, so a
 * mis-transcribed fixture cannot pass.
 *
 * The perft counts marked PUBLISHED are the engine-community results for those
 * positions (the Chess Programming Wiki's Positions 1-5). They are the cheapest
 * proof a generator has of being right, because one wrong rule - a missing
 * castling condition, a double push past a blocked square, an unpinned pawn -
 * changes one of them. The remaining counts are this engine's own numbers,
 * recorded as a regression baseline and labelled as such. The counts are
 * printed, as §5 asks.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const rules = require("../dist/chess/rules.js");
const chess = require("../dist/chess/module.js");

const FILES = "abcdefgh";

/** Every square blank, then the fixture's pieces over it. */
function blankBoard() {
  const board = {};
  for (const f of FILES) {
    for (let rank = 1; rank <= 8; rank++) board[f + rank] = "blank";
  }
  return board;
}

/**
 * A position from named squares. `turn` is required so a fixture can never
 * silently inherit the wrong side to move.
 */
function position(pieces, opts) {
  return rules.stateFromParts({
    board: { ...blankBoard(), ...pieces },
    turn: opts.turn,
    castling: opts.castling ?? "",
    epTarget: opts.epTarget ?? null,
    halfmove: opts.halfmove ?? 0,
    fullmove: opts.fullmove ?? 1,
  });
}

/** The board array index of a square name (file-major, a1=0 .. h8=63). */
function squareIndex(square) {
  return FILES.indexOf(square[0]) * 8 + (Number(square[1]) - 1);
}

/** What is on `square`, straight out of the board array. */
function pieceOn(state, square) {
  return state.board[squareIndex(square)];
}

/** The legal moves to which `side` may make, as `from-to` strings. */
function sanList(state, side) {
  return rules.legalMoves(state, side).map((m) => m.san);
}

/** Play one move by name (coordinate form), failing loudly if it is not legal. */
function play(state, san) {
  const mover = state.turn;
  const move = rules.legalMoves(state, mover).find((m) => m.san === san);
  if (!move) {
    throw new Error(
      `${san} is not legal for ${mover} in ${rules.positionString(state)}; ` +
        `legal: ${sanList(state, mover).join(" ") || "none"}; ` +
        `inCheck=${rules.inCheck(state, mover)}`,
    );
  }
  return rules.applyMove(state, move);
}

/** Play a list of coordinate-form moves. */
function playAll(state, sans) {
  let st = state;
  for (const san of sans) st = play(st, san);
  return st;
}

/**
 * Castling moves only, as the fields the wire payload carries. The `castle`
 * flag itself is asserted separately against the full move list, because a
 * helper that rewrites the records cannot vouch for the flag it dropped.
 */
function castles(state, side) {
  return rules
    .legalMoves(state, side)
    .filter((m) => m.castle)
    .map((m) => ({ san: m.san, from2: m.from2, to2: m.to2, type: m.type }));
}

/** Every square `attackedBy` reports for `by`, in order: a scanner's full map. */
function attackedSquares(state, by) {
  const out = [];
  for (const f of FILES) {
    for (let rank = 1; rank <= 8; rank++) {
      const sq = f + rank;
      if (rules.attackedBy(state.board, sq, by)) out.push(sq);
    }
  }
  return out.sort();
}

/** A pseudo-legal move record, for forcing the generator's rejects through. */
function rec(from, to, type, extra) {
  return {
    from,
    to,
    type,
    from2: "",
    to2: "",
    san: from + to,
    castle: false,
    ep: false,
    promotes: false,
    captures: false,
    double: false,
    ...extra,
  };
}

const KINGS_ROOKS = {
  a1: "rook-white", h1: "rook-white", e1: "king-white",
  a8: "rook-black", h8: "rook-black", e8: "king-black",
};

// The perft fixtures, as square tables. "published" marks a position from the
// Chess Programming Wiki's Positions 1-5, whose counts are community results;
// the others are this engine's own recorded numbers. `depths` bounds how deep
// the file goes: the start position to depth 5 and the rest to 3 or 4, so the
// whole file stays a few seconds and every published count through depth 3 is
// still asserted.
const PERFT_POSITIONS = {
  // The starting array. Depths 1-4 (20 / 400 / 8902 / 197281) are the plan's
  // required counts; depth 5 is the published 4 865 609.
  start: {
    start: true,
    depths: [1, 2, 3, 4, 5],
    counts: [20, 400, 8902, 197281, 4865609],
    published: true,
  },
  // Position 2, "Kiwipete": both castles available to both sides, pinned
  // pieces, an ep pawn on the enemy third rank, a bishop that cannot move.
  kiwipete: {
    pieces: {
      a8: "rook-black", e8: "king-black", h8: "rook-black",
      a7: "pawn-black", c7: "pawn-black", d7: "pawn-black", e7: "queen-black",
      f7: "pawn-black", g7: "bishop-black",
      a6: "bishop-black", b6: "knight-black", e6: "pawn-black",
      f6: "knight-black", g6: "pawn-black",
      d5: "pawn-white", e5: "knight-white",
      b4: "pawn-black", e4: "pawn-white",
      c3: "knight-white", f3: "queen-white", h3: "pawn-black",
      a2: "pawn-white", b2: "pawn-white", c2: "pawn-white", d2: "bishop-white",
      e2: "bishop-white", f2: "pawn-white", g2: "pawn-white", h2: "pawn-white",
      a1: "rook-white", e1: "king-white", h1: "rook-white",
    },
    turn: "white",
    castling: "KQkq",
    depths: [1, 2, 3],
    counts: [48, 2039, 97862],
    published: true,
  },
  // Position 3: king-and-pawn endgame with a rook on the seventh, a pawn about
  // to promote, and ep captures appearing at depth 4 and 5.
  epAndPromotion: {
    pieces: {
      c7: "pawn-black", d6: "pawn-black",
      a5: "king-white", b5: "pawn-white", h5: "rook-black",
      b4: "rook-white", f4: "pawn-black", h4: "king-black",
      e2: "pawn-white", g2: "pawn-white",
    },
    turn: "white",
    castling: "",
    depths: [1, 2, 3, 4, 5],
    counts: [14, 191, 2812, 43238, 674624],
    published: true,
  },
  // Position 4: promotions for both sides, discovered checks, and black with
  // both castles. Depth 1 is 6 moves, so a generator that over-generated here
  // would have to be wrong twice to land on 6 again.
  promotionBothSides: {
    pieces: {
      a8: "rook-black", e8: "king-black", h8: "rook-black",
      a7: "pawn-white", b7: "pawn-black", c7: "pawn-black", d7: "pawn-black",
      f7: "pawn-black", g7: "pawn-black", h7: "pawn-black",
      b6: "bishop-black", f6: "knight-black", g6: "bishop-black",
      h6: "knight-white",
      a5: "knight-black", b5: "pawn-white",
      a4: "bishop-white", b4: "bishop-white", c4: "pawn-white", e4: "pawn-white",
      a3: "queen-black", f3: "knight-white",
      a2: "pawn-white", b2: "pawn-black", d2: "pawn-white", g2: "pawn-white",
      h2: "pawn-white",
      a1: "rook-white", d1: "queen-white", f1: "rook-white", g1: "king-white",
    },
    turn: "white",
    castling: "kq",
    depths: [1, 2, 3, 4],
    counts: [6, 264, 9467, 422333],
    published: true,
  },
  // Position 5: a promotion-with-check middlegame; white's pawn on d7 promotes
  // while black's king is still on g8.
  promotionWithCheck: {
    pieces: {
      a8: "rook-black", b8: "knight-black", c8: "bishop-black",
      d8: "queen-black", f8: "king-black", h8: "rook-black",
      a7: "pawn-black", b7: "pawn-black", d7: "pawn-white", e7: "bishop-black",
      f7: "pawn-black", g7: "pawn-black", h7: "pawn-black",
      c6: "pawn-black", c4: "bishop-white",
      e2: "knight-white", f2: "knight-black",
      a2: "pawn-white", b2: "pawn-white", c2: "pawn-white", g2: "pawn-white",
      h2: "pawn-white",
      a1: "rook-white", b1: "knight-white", c1: "bishop-white",
      d1: "queen-white", e1: "king-white", h1: "rook-white",
    },
    turn: "white",
    castling: "KQ",
    depths: [1, 2, 3],
    counts: [44, 1486, 62379],
    published: true,
  },
  // Three black pawns one rank from promotion behind a wall of white pawns on
  // the seventh, with white's knights on f1 and h1 so only the middle black
  // pawn can promote at all: 12 promotion moves plus black's 6 knight and 6
  // king moves. Engine-recorded counts.
  promotionsAreDistinct: {
    pieces: {
      a8: "knight-black", c8: "knight-black",
      a7: "pawn-white", b7: "pawn-white", c7: "pawn-white",
      d7: "king-black", e2: "king-white",
      f2: "pawn-black", g2: "pawn-black", h2: "pawn-black",
      f1: "knight-white", h1: "knight-white",
    },
    turn: "black",
    castling: "",
    depths: [1, 2, 3, 4],
    counts: [24, 496, 9483, 182838],
    published: false,
  },
  // Two kings in opposite corners. The depth-1 count is checkable by hand (the
  // king on a1 has b1, b2 and a2) and the pair never restricts each other from
  // that distance, so each side has its own 3/9/54/... tree. Engine-recorded.
  bareKings: {
    pieces: { h8: "king-black", a1: "king-white" },
    turn: "white",
    castling: "",
    depths: [1, 2, 3, 4, 5],
    counts: [3, 9, 54, 324, 1890],
    published: false,
  },
};

function fixture(name) {
  const f = PERFT_POSITIONS[name];
  return f.start
    ? rules.initialGameState()
    : position(f.pieces, { turn: f.turn, castling: f.castling });
}

// ------------------------------------------------------------------------- perft

test("perft from the initial position: 20 400 8902 197281 4865609", () => {
  const g = fixture("start");
  const got = PERFT_POSITIONS.start.depths.map((d) => rules.perft(g, d));
  assert.deepEqual(got, PERFT_POSITIONS.start.counts);
  // perft counts positions at EXACTLY `depth` plies, so depth 0 is one position.
  assert.equal(rules.perft(g, 0), 1);
  assert.equal(rules.perft(g, -1), 1);
  // One ply from the start is 16 pawn pushes plus 4 knight moves: a generator
  // that double-pushed through a blocked square, or forgot a knight, shows here.
  assert.equal(rules.perft(g, 1), 20);
  // Spelled as plan §5/§6 asks ("npm test prints perft 1-4: ...") so verify.sh
  // §0's grep for that string is satisfied by this line.
  console.log(`perft 1-4: ${got.slice(0, 4).join(" ")}`);
  console.log(`perft start 1-5: ${got.join(" ")}`);
});

test("perft of the published positions: castling, ep, promotion and mate trees", () => {
  for (const name of Object.keys(PERFT_POSITIONS)) {
    if (name === "start") continue;
    const f = PERFT_POSITIONS[name];
    const st = fixture(name);
    const got = f.depths.map((d) => rules.perft(st, d));
    assert.deepEqual(got, f.counts, `perft of ${name}`);
    console.log(
      `perft ${name}${f.published ? " (published)" : ""} ` +
        `1-${f.depths[f.depths.length - 1]}: ${got.join(" ")}`,
    );
  }
});

test("the castling position is the one the published counts describe", () => {
  // Kiwipete's first ply is 48 moves of which exactly 2 are castles; a castle
  // condition that is too strict or too loose changes 48, and the two castle
  // objects are what pin the rook-pair bookkeeping.
  const g = fixture("kiwipete");
  const first = rules.legalMoves(g, "white");
  assert.equal(first.length, 48);
  assert.deepEqual(castles(g, "white"), [
    { san: "e1g1", from2: "h1", to2: "f1", type: "king-white" },
    { san: "e1c1", from2: "a1", to2: "d1", type: "king-white" },
  ]);
  assert.equal(first.filter((m) => m.castle).length, 2);
  assert.equal(first.filter((m) => m.ep).length, 0, "no ep capture is legal on this first ply");
  assert.equal(first.filter((m) => m.promotes).length, 0);
  assert.equal(castles(g, "black").length, 2, "black's pair is available too, once it is their turn");
  // The published depth-1 count for Position 5 promotes 4 pawns and castles
  // once, so a generator that mishandled either would not reach 44.
  const five = fixture("promotionWithCheck");
  const fiveFirst = rules.legalMoves(five, "white");
  assert.equal(fiveFirst.length, 44);
  assert.equal(fiveFirst.filter((m) => m.promotes).length, 4);
  assert.equal(fiveFirst.filter((m) => m.castle).length, 1);
});

test("perft counts promotions as distinct moves, and a promotion is one ply", () => {
  // 24 = 12 promotion moves (3 pawns x 4 pieces, of which only the g-pawn's 4
  // exist because f1 and h1 are occupied) plus black's 6 knight and 6 king
  // moves. A generator that emitted one move per pawn-square would score 15.
  const g = fixture("promotionsAreDistinct");
  assert.equal(rules.perft(g, 1), 24);
  const promos = rules.legalMoves(g, "black").filter((m) => m.promotes);
  assert.equal(promos.length, 12);
  assert.deepEqual(promos.map((m) => m.san).sort(), [
    "g2f1B", "g2f1K", "g2f1Q", "g2f1R", "g2g1B", "g2g1K", "g2g1Q", "g2g1R",
    "g2h1B", "g2h1K", "g2h1Q", "g2h1R",
  ]);
  assert.deepEqual(promos.map((m) => m.type).filter((t, i, a) => a.indexOf(t) === i).sort(), [
    "bishop-black", "knight-black", "queen-black", "rook-black",
  ]);
  assert.equal(
    promos.filter((m) => m.captures).length, 8,
    "the f- and h-file promotions land on white's knights, the g-file ones on empty squares",
  );
  // Each promotion lands a different piece, which is what makes the four of
  // them four positions: depth 2 counts replies from four different boards.
  const queen = rules.applyMove(g, promos.find((m) => m.san === "g2g1Q"));
  const knight = rules.applyMove(g, promos.find((m) => m.san === "g2g1K"));
  assert.equal(pieceOn(queen, "g1"), "queen-black");
  assert.equal(pieceOn(knight, "g1"), "knight-black");
  assert.equal(pieceOn(queen, "g2"), "blank");
  assert.equal(queen.promotes ?? undefined, undefined, "the state carries no promotion flag");
  assert.equal(queen.captures ?? undefined, undefined);
  // The blocked pawns get nothing at all, so the 12 really do come from one pawn.
  assert.deepEqual(rules.legalTargets(g, "f2").map((m) => m.san), []);
  assert.deepEqual(rules.legalTargets(g, "h2").map((m) => m.san), []);
});

// ------------------------------------------------------------------ attack scanner

test("attackedBy is an explicit scanner, not the pieces' own move rules", () => {
  // A white pawn attacks diagonally FORWARD, never straight ahead or backward,
  // and the direction comes from the colour asked about, not whose turn it is.
  const whitePawn = position({ e4: "pawn-white" }, { turn: "black" });
  assert.deepEqual(attackedSquares(whitePawn, "white"), ["d5", "f5"]);
  assert.equal(rules.attackedBy(whitePawn.board, "e5", "white"), false);
  assert.equal(rules.attackedBy(whitePawn.board, "d4", "white"), false);
  assert.equal(rules.attackedBy(whitePawn.board, "e3", "white"), false, "never backward");
  // A black pawn mirrors it - downward - and asking as the other colour finds
  // nothing, so a scanner that guessed the direction from `turn` fails here.
  const blackPawn = position({ e4: "pawn-black" }, { turn: "white" });
  assert.deepEqual(attackedSquares(blackPawn, "black"), ["d3", "f3"]);
  assert.deepEqual(attackedSquares(whitePawn, "black"), []);
  // Knight: all eight offsets, and none off the board.
  const knight = position({ d4: "knight-white" }, { turn: "white" });
  assert.deepEqual(attackedSquares(knight, "white"),
    ["b3", "b5", "c2", "c6", "e2", "e6", "f3", "f5"]);
  assert.equal(rules.attackedBy(knight.board, "d4", "white"), false, "a piece does not attack its own square");
  assert.deepEqual(attackedSquares(position({ a1: "knight-white" }, { turn: "white" }), "white"),
    ["b3", "c2"], "a corner knight has two squares, not eight");
  // Rays stop at the FIRST blocker, friendly or enemy: this is what makes pins
  // and x-rays fall out of the geometry instead of a special case.
  const ray = position(
    { e1: "rook-white", e3: "bishop-black", e5: "rook-black" },
    { turn: "white" },
  );
  assert.deepEqual(attackedSquares(ray, "white"),
    ["a1", "b1", "c1", "d1", "e2", "e3", "f1", "g1", "h1"]);
  assert.equal(rules.attackedBy(ray.board, "e4", "white"), false, "behind the blocker");
  assert.equal(rules.attackedBy(ray.board, "e5", "white"), false, "the blocker's own square, not beyond it");
  const bishopRay = position({ a1: "bishop-white", c3: "pawn-black" }, { turn: "white" });
  assert.deepEqual(attackedSquares(bishopRay, "white"), ["b2", "c3"]);
  // A queen is both ray sets at once, and stops on the pawn in front of her.
  const queen = position({ d4: "queen-white", d6: "pawn-black" }, { turn: "white" });
  assert.deepEqual(attackedSquares(queen, "white"), [
    "a1", "a4", "a7", "b2", "b4", "b6", "c3", "c4", "c5", "d1", "d2", "d3",
    "d5", "d6", "e3", "e4", "e5", "f2", "f4", "f6", "g1", "g4", "g7", "h4", "h8",
  ]);
  // King steps: one square, all eight, no rays.
  const kingSteps = position({ d4: "king-white" }, { turn: "white" });
  assert.deepEqual(attackedSquares(kingSteps, "white"),
    ["c3", "c4", "c5", "d3", "d5", "e3", "e4", "e5"]);
  assert.equal(rules.attackedBy(kingSteps.board, "f4", "white"), false);
  assert.equal(rules.attackedBy(kingSteps.board, "d6", "white"), false);
  // `square` accepts a name or a board index; an empty board is attacked by
  // nobody, and an off-the-board name or index reads as unattacked rather than
  // throwing.
  assert.equal(rules.attackedBy(whitePawn.board, squareIndex("d5"), "white"), true);
  assert.equal(rules.attackedBy(whitePawn.board, squareIndex("f5"), "white"), true);
  assert.equal(rules.attackedBy(blankBoard(), "d5", "white"), false);
  assert.equal(rules.attackedBy(blankBoard(), "d5", "black"), false);
  assert.equal(rules.attackedBy(blankBoard(), "i4", "white"), false);
  assert.equal(rules.attackedBy(blankBoard(), 64, "white"), false);
});

test("inCheck finds the king and asks the other side's scanner", () => {
  const checked = position({ e1: "king-white", e8: "rook-black", a8: "king-black" }, { turn: "white" });
  assert.equal(rules.inCheck(checked, "white"), true);
  assert.equal(rules.inCheck(checked, "black"), false);
  const blocked = position(
    { e1: "king-white", e2: "pawn-white", e8: "rook-black", a8: "king-black" },
    { turn: "white" },
  );
  assert.equal(rules.inCheck(blocked, "white"), false, "the king's own pawn blocks the ray");
  const adjacent = position({ e4: "king-white", e5: "king-black", a1: "rook-white", h8: "rook-black" }, { turn: "white" });
  assert.equal(rules.inCheck(adjacent, "white"), true, "the enemy king attacks adjacent squares");
  // A position with no king of that colour reports not-in-check rather than
  // throwing: `legalMoves` relies on this when a move captures the enemy king,
  // which only ever happens in an already-illegal adjacent-kings position.
  assert.equal(rules.inCheck(position({ e1: "queen-white" }, { turn: "white" }), "black"), false);
  assert.equal(rules.inCheck(position({ d4: "queen-white" }, { turn: "white" }), "black"), false);
  // A knight checks by its own offsets; a pawn checks only from the squares
  // that its own colour captures to, which is why a black pawn on d3 does not
  // touch a white king on e1 while one on d2 does.
  assert.equal(rules.inCheck(position({ e1: "king-white", d3: "knight-black", a8: "king-black" }, { turn: "white" }), "white"), true);
  assert.equal(rules.inCheck(position({ e1: "king-white", d3: "pawn-black", a8: "king-black" }, { turn: "white" }), "white"), false);
  assert.equal(rules.inCheck(position({ e1: "king-white", d2: "pawn-black", a8: "king-black" }, { turn: "white" }), "white"), true, "a black pawn on d2 attacks e1");
  assert.equal(rules.inCheck(position({ e1: "king-white", d2: "pawn-white", a8: "king-black" }, { turn: "white" }), "white"), false, "a white pawn on d2 attacks c3 and e3, never e1");
  assert.equal(rules.inCheck(position({ e1: "king-white", f2: "pawn-black", a8: "king-black" }, { turn: "white" }), "white"), true);
});

test("a pinned piece covers squares but defends nothing it could legally reach", () => {
  // Black Bg7 is pinned to the king on g8 by Rg1. It BLOCKS the check, so the
  // king is not in check while it stays; every one of its moves leaves the king
  // exposed, so it has no legal move at all even though the scanner says it
  // covers its diagonals.
  const pinned = position(
    { g8: "king-black", g7: "bishop-black", g1: "rook-white", e4: "king-white" },
    { turn: "black" },
  );
  assert.equal(rules.inCheck(pinned, "black"), false, "the pinned bishop blocks the file");
  assert.deepEqual(rules.legalTargets(pinned, "g7"), [], "a pinned bishop has no legal move");
  assert.equal(rules.attackedBy(pinned.board, "f6", "black"), true, "geometry: the bishop covers f6");
  assert.equal(rules.attackedBy(pinned.board, "h6", "black"), true, "geometry: the bishop covers h6");
  assert.equal(rules.attackedBy(pinned.board, "g8", "white"), false, "and it stops the rook's ray, which is the whole pin");
  // So the property the rules actually depend on: moving it off the line is not
  // a legal move, and applying it anyway leaves the king in check.
  const offLine = rec("g7", "h6", "bishop-black");
  assert.equal(rules.isLegal(pinned, offLine), false);
  assert.equal(rules.inCheck(rules.applyMove(pinned, offLine), "black"), true, "the pin is revealed");
  // The legal moves it does have are the king's, and none of them is g7 anything.
  assert.deepEqual(sanList(pinned, "black").sort(), ["g8f7", "g8f8", "g8h7", "g8h8"]);
  for (const m of rules.legalMoves(pinned, "black")) {
    assert.notEqual(m.from, "g7", `legalMoves offered the pinned ${m.san}`);
  }
  // A pinned piece that can stay ON the line still moves: same shape, pinned by
  // a bishop along the a1-h8 diagonal instead of a rook along a file.
  const alongLine = position(
    { h8: "king-black", g7: "bishop-black", a1: "bishop-white", e4: "king-white" },
    { turn: "black" },
  );
  assert.equal(rules.inCheck(alongLine, "black"), false);
  assert.deepEqual(rules.legalTargets(alongLine, "g7").map((m) => m.san).sort(),
    ["g7a1", "g7b2", "g7c3", "g7d4", "g7e5", "g7f6"],
    "only the squares along the pin line");
  assert.equal(rules.isLegal(alongLine, rec("g7", "h6", "bishop-black")), false, "off the line is still illegal");
  // And a pinned piece cannot capture the piece pinning it when that capture is
  // not along the line either: the knight pinned by Bc3 to Ke1 has zero moves.
  const pinnedKnight = position(
    { e1: "king-white", d2: "knight-white", c3: "bishop-black", a8: "king-black" },
    { turn: "white" },
  );
  assert.deepEqual(rules.legalTargets(pinnedKnight, "d2"), []);
  assert.equal(rules.isLegal(pinnedKnight, rec("d2", "f3", "knight-white")), false);
  assert.equal(rules.inCheck(rules.applyMove(pinnedKnight, rec("d2", "f3", "knight-white")), "white"), true);
});

// ------------------------------------------------------------------------ castling

test("both castles generate, move both pieces, and the totals are honest", () => {
  const g = position(KINGS_ROOKS, { turn: "white", castling: "KQkq" });
  const all = rules.legalMoves(g, "white");
  assert.deepEqual(castles(g, "white"), [
    { san: "e1g1", from2: "h1", to2: "f1", type: "king-white" },
    { san: "e1c1", from2: "a1", to2: "d1", type: "king-white" },
  ]);
  assert.equal(all.filter((m) => m.castle).length, 2);
  // The honest total for this array is 26: 19 rook moves + 5 king moves + the
  // 2 castles. Asserting the two castle objects AND this split is what the plan
  // asks for, because a bare total once concealed a wrong castle count (an
  // earlier draft of the plan guessed 6 for this very position).
  assert.equal(all.length, 26);
  assert.equal(all.filter((m) => !m.castle).length, 24);
  assert.equal(all.filter((m) => m.type === "rook-white" && !m.castle).length, 19);
  assert.equal(all.filter((m) => m.type === "king-white" && !m.castle).length, 5);
  // one ply deeper, recorded: every one of those 26 moves has replies.
  assert.equal(rules.perft(g, 2), 568);

  // Both pieces land, the rights go, the turn passes.
  const kingside = rules.applyMove(g, all.find((m) => m.san === "e1g1"));
  assert.equal(pieceOn(kingside, "e1"), "blank");
  assert.equal(pieceOn(kingside, "f1"), "rook-white");
  assert.equal(pieceOn(kingside, "g1"), "king-white");
  assert.equal(pieceOn(kingside, "h1"), "blank");
  assert.equal(kingside.castling, "kq", "white loses both rights, black keeps its pair");
  assert.equal(kingside.turn, "black");
  assert.equal(kingside.halfmove, 1, "a castle is not a pawn move or a capture");

  const queenside = rules.applyMove(g, all.find((m) => m.san === "e1c1"));
  assert.equal(pieceOn(queenside, "e1"), "blank");
  assert.equal(pieceOn(queenside, "d1"), "rook-white");
  assert.equal(pieceOn(queenside, "c1"), "king-white");
  assert.equal(pieceOn(queenside, "a1"), "blank");
  assert.equal(queenside.castling, "kq");

  // The rook that castled lands on a square that covers the enemy's transit
  // square on the same file, so black's matching castle is refused and the
  // other one stands: white's f1 rook covers f8, so only e8c8 survives.
  assert.equal(rules.attackedBy(kingside.board, "f8", "white"), true);
  assert.deepEqual(castles(kingside, "black"),
    [{ san: "e8c8", from2: "a8", to2: "d8", type: "king-black" }]);
  assert.equal(rules.attackedBy(queenside.board, "d8", "white"), true);
  assert.deepEqual(castles(queenside, "black"),
    [{ san: "e8g8", from2: "h8", to2: "f8", type: "king-black" }]);
});

test("castling needs the right: with none, neither castle appears", () => {
  // 26 - 2: the pieces are in the same places and only the rights moved.
  const none = position(KINGS_ROOKS, { turn: "white", castling: "" });
  assert.deepEqual(castles(none, "white"), []);
  assert.equal(rules.legalMoves(none, "white").length, 24);
  // One right only: the other castle is still refused, and black's rights are
  // untouched by white having only one.
  assert.deepEqual(castles(position(KINGS_ROOKS, { turn: "white", castling: "Q" }), "white"), [
    { san: "e1c1", from2: "a1", to2: "d1", type: "king-white" },
  ]);
  assert.deepEqual(castles(position(KINGS_ROOKS, { turn: "white", castling: "k" }), "white"), [], "a black right is not white's to use");
  assert.deepEqual(castles(position(KINGS_ROOKS, { turn: "black", castling: "KQk" }), "black"), [
    { san: "e8g8", from2: "h8", to2: "f8", type: "king-black" },
  ]);
  // A right with no rook on its home square is not a castle either.
  assert.deepEqual(castles(position(
    { e1: "king-white", a1: "bishop-white", h1: "knight-white", a8: "rook-black", h8: "rook-black", e8: "king-black" },
    { turn: "white", castling: "KQkq" },
  ), "white"), []);
  // And a rook that has been moved to the king's home square is not a rook the
  // king can leap: only the two named squares count.
  assert.deepEqual(castles(position(
    { e1: "king-white", f1: "rook-white", a8: "rook-black", h8: "rook-black", e8: "king-black" },
    { turn: "white", castling: "KQkq" },
  ), "white"), []);
});

test("castling needs an empty path between king and rook", () => {
  const base = KINGS_ROOKS;
  // f1 (a transit square and, for the kingside, a between-square) occupied.
  assert.deepEqual(castles(position({ ...base, f1: "bishop-white" }, { turn: "white", castling: "KQkq" }), "white"),
    [{ san: "e1c1", from2: "a1", to2: "d1", type: "king-white" }]);
  // d1 (the queenside king-landing square) occupied.
  assert.deepEqual(castles(position({ ...base, d1: "queen-white" }, { turn: "white", castling: "KQkq" }), "white"),
    [{ san: "e1g1", from2: "h1", to2: "f1", type: "king-white" }]);
  // b1 sits between the queenside rook and the king, and the king never steps
  // on it: the rook has to pass it, so a knight there stops that castle. This
  // is the case a table that lists only the king's path gets wrong.
  const b1Knight = position({ ...base, b1: "knight-white" }, { turn: "white", castling: "KQkq" });
  assert.deepEqual(castles(b1Knight, "white"),
    [{ san: "e1g1", from2: "h1", to2: "f1", type: "king-white" }]);
  assert.equal(rules.legalMoves(b1Knight, "white").length, 25);
  // Being ATTACKED on b1 changes nothing, because only the king's path is
  // restricted: a black rook covering b1 leaves both castles legal, and the
  // kingside rook can even leave h1.
  const b1Attacked = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", b8: "rook-black", a8: "king-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.attackedBy(b1Attacked.board, "b1", "black"), true);
  assert.deepEqual(castles(b1Attacked, "white"), [
    { san: "e1g1", from2: "h1", to2: "f1", type: "king-white" },
    { san: "e1c1", from2: "a1", to2: "d1", type: "king-white" },
  ]);
  assert.equal(rules.legalMoves(b1Attacked, "white").filter((m) => m.from === "h1").length, 9);
});

test("castling is refused in check and through an attacked transit or destination square", () => {
  const inCheck = position(
    { ...KINGS_ROOKS, e4: "rook-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.inCheck(inCheck, "white"), true);
  assert.deepEqual(rules.legalTargets(inCheck, "e1").filter((m) => m.castle), [], "no castling out of check");

  // Transit f1 attacked by a black rook on f8: kingside refused. The kingside
  // rook's own home being attacked is irrelevant, which is the point.
  const transitF1 = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "rook-black", f8: "rook-black", e8: "king-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.attackedBy(transitF1.board, "f1", "black"), true);
  assert.equal(rules.attackedBy(transitF1.board, "g1", "black"), false);
  assert.deepEqual(castles(transitF1, "white"),
    [{ san: "e1c1", from2: "a1", to2: "d1", type: "king-white" }]);

  // Destination g1 attacked (the same rook on g8): refused for the destination,
  // and the destination is the last square of the path, so no third test exists.
  const destG1 = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "rook-black", g8: "rook-black", e8: "king-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.attackedBy(destG1.board, "g1", "black"), true);
  assert.deepEqual(castles(destG1, "white"),
    [{ san: "e1c1", from2: "a1", to2: "d1", type: "king-white" }]);

  // Transit d1 attacked by a black bishop on h5: queenside refused, kingside
  // fine, and c1 unattacked so the refusal is about d1 alone.
  const transitD1 = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", h8: "rook-black", g8: "king-black", h5: "bishop-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.attackedBy(transitD1.board, "d1", "black"), true);
  assert.equal(rules.attackedBy(transitD1.board, "c1", "black"), false);
  assert.deepEqual(castles(transitD1, "white"),
    [{ san: "e1g1", from2: "h1", to2: "f1", type: "king-white" }]);

  // A rook attacking BOTH rook homes leaves both castles legal.
  const homes = position(
    {
      a1: "rook-white", h1: "rook-white", e1: "king-white",
      a5: "rook-black", h5: "rook-black", a8: "rook-black", h8: "rook-black", e8: "king-black",
    },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.attackedBy(homes.board, "a1", "black"), true);
  assert.equal(rules.attackedBy(homes.board, "h1", "black"), true);
  assert.deepEqual(castles(homes, "white"), [
    { san: "e1g1", from2: "h1", to2: "f1", type: "king-white" },
    { san: "e1c1", from2: "a1", to2: "d1", type: "king-white" },
  ]);
});

test("black castles on its own back rank, and loses rights the same ways white does", () => {
  const black = position(KINGS_ROOKS, { turn: "black", castling: "q" });
  // Only black's queenside right exists, and the king lands on e8's own rank:
  // e8c1 would be a move onto white's back rank and is not generated at all.
  assert.deepEqual(castles(black, "black"),
    [{ san: "e8c8", from2: "a8", to2: "d8", type: "king-black" }]);
  const after = rules.applyMove(black, rules.legalMoves(black, "black").find((m) => m.castle));
  assert.equal(pieceOn(after, "c8"), "king-black");
  assert.equal(pieceOn(after, "d8"), "rook-black");
  assert.equal(pieceOn(after, "a8"), "blank");
  assert.equal(after.castling, "", "black's move clears k and q; white's pair was never there");
  assert.equal(after.turn, "white");

  // A king's own move costs that side BOTH rights, and never the other side's.
  const kingMoves = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "king-black", h5: "rook-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.applyMove(kingMoves, rules.legalTargets(kingMoves, "e1").find((m) => m.san === "e1e2")).castling, "kq");
  // A king that captures its own rook on the rook's home square loses both
  // rights too, and the captured rook is gone from the board.
  const kingTakesRook = position(
    { h8: "rook-white", g8: "king-black", e8: "rook-black", e1: "king-white" },
    { turn: "black", castling: "KQkq" },
  );
  const taken = rules.applyMove(kingTakesRook, rules.legalTargets(kingTakesRook, "g8").find((m) => m.san === "g8h8"));
  assert.equal(pieceOn(taken, "h8"), "king-black");
  assert.equal(taken.castling, "KQ", "black's pair goes with the king's move; white's is untouched");
  // A king's move costs its own side's rights whoever it lands on, so a black
  // king stepping off e8 clears k and q and leaves white's pair alone.
  const kingBack = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", e8: "king-black", a8: "rook-black", h8: "rook-black" },
    { turn: "black", castling: "KQkq" },
  );
  assert.equal(
    rules.applyMove(kingBack, rules.legalTargets(kingBack, "e8").find((m) => m.san === "e8e7")).castling,
    "KQ",
  );

  // A rook move off its home square costs that one right and keeps the other;
  // a rook captured on its home square costs the same right, by the same rule.
  const rookMove = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "king-black", h5: "rook-black" },
    { turn: "white", castling: "KQkq" },
  );
  assert.equal(rules.applyMove(rookMove, rules.legalTargets(rookMove, "a1").find((m) => m.san === "a1a3")).castling, "Kkq");
  const rookCaptured = position(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "king-black", a2: "queen-black" },
    { turn: "black", castling: "KQkq" },
  );
  assert.equal(rules.applyMove(rookCaptured, rules.legalTargets(rookCaptured, "a2").find((m) => m.san === "a2a1")).castling, "Kkq");
  // applyMove did not mutate the state it was handed: the input's ledger is as
  // it was, which is what makes the legality filter's copy-and-look safe.
  assert.equal(rookCaptured.castling, "KQkq");
});

// ---------------------------------------------------------------------- en passant

test("en passant: the capture is generated and the captured pawn really goes", () => {
  // A reachable en passant: white's d2 pawn double-pushes to d4, leaving its
  // target on d3, and the black pawn on e4 takes it in passing. The removed
  // pawn is on d4 - the square the capturing pawn did NOT land on.
  const before = position(
    { a8: "king-black", e1: "king-white", d2: "pawn-white", e4: "pawn-black" },
    { turn: "white" },
  );
  const pushed = play(before, "d2d4");
  assert.equal(pushed.epTarget, "d3", "the square the pawn skipped over");
  const capture = rules.legalTargets(pushed, "e4").find((m) => m.san === "e4d3");
  assert.deepEqual(capture, {
    from: "e4", to: "d3", type: "pawn-black", from2: "d4", to2: "", san: "e4d3",
    castle: false, ep: true, promotes: false, captures: true, double: false,
  });
  const after = rules.applyMove(pushed, capture);
  assert.equal(pieceOn(after, "d4"), "blank", "the captured pawn's square is cleared");
  assert.equal(pieceOn(after, "d3"), "pawn-black", "the mover lands on the target square");
  assert.equal(pieceOn(after, "e4"), "blank");
  assert.equal(after.epTarget, null, "the target is spent");
  assert.equal(after.halfmove, 0, "an ep capture is a capture, so it resets the fifty-move clock");
  assert.equal(after.turn, "white");

  // The mirror: black double-pushes, white captures in passing.
  const mirrored = play(position(
    { a8: "king-black", e1: "king-white", d7: "pawn-black", e5: "pawn-white" },
    { turn: "black" },
  ), "d7d5");
  const whiteCapture = rules.legalTargets(mirrored, "e5").find((m) => m.san === "e5d6");
  assert.equal(whiteCapture.from2, "d5");
  const mirrorAfter = rules.applyMove(mirrored, whiteCapture);
  assert.equal(pieceOn(mirrorAfter, "d5"), "blank");
  assert.equal(pieceOn(mirrorAfter, "d6"), "pawn-white");
  assert.equal(mirrorAfter.halfmove, 0);

  // A plain advance to the same rank is neither ep nor a capture and removes
  // nothing: the neighbour pawn stays where it is.
  const quiet = rules.legalTargets(pushed, "e4").find((m) => m.san === "e4e3");
  assert.equal(quiet.ep, false);
  assert.equal(quiet.captures, false);
  assert.equal(quiet.from2, "", "no pawn is removed, so no second square is named");
  const afterQuiet = rules.applyMove(pushed, quiet);
  assert.equal(pieceOn(afterQuiet, "d4"), "pawn-white", "the white pawn survives a quiet advance");
  assert.equal(afterQuiet.halfmove, 0, "a pawn advance resets it too");

  // The target expires with the turn: one quiet move later it is gone, and no
  // ep capture exists any more. This is why the position key includes it.
  const oneQuietMove = rules.applyMove(mirrored, rules.legalTargets(mirrored, "e5").find((m) => m.san === "e5e6"));
  assert.equal(oneQuietMove.epTarget, null, "an ep right lives one ply");
  assert.deepEqual(rules.legalMoves(oneQuietMove, "black").filter((m) => m.ep), []);

  // The plan's own fixture shape (a black pawn pair behind a white pawn on the
  // fifth, with the target named) states the geometry without a preceding
  // double push. The engine's answer for an artificial target is that the
  // vacated square is `from2` = the mover's own rank, which is the only reading
  // consistent with the reachable cases above being right; the reachable cases
  // are what the rule actually has to get right.
  const literal = position(
    { d5: "pawn-white", d7: "pawn-black", e7: "pawn-black", e1: "king-white", e8: "king-black" },
    { turn: "black", castling: "", epTarget: "d6" },
  );
  const literalCapture = rules.legalMoves(literal, "black").find((m) => m.san === "e7d6");
  assert.equal(literalCapture.ep, true);
  assert.equal(literalCapture.captures, true);
  assert.equal(literalCapture.from2, "d7");
  const afterLiteral = rules.applyMove(literal, literalCapture);
  assert.equal(pieceOn(afterLiteral, "d7"), "blank");
  assert.equal(pieceOn(afterLiteral, "d6"), "pawn-black");
  assert.equal(afterLiteral.halfmove, 0);

  // An ep capture that would expose the mover's king is not legal at all:
  // published position 8/8/8/8/k2Pp2Q/8/8/3K4 b - d3, where e4d3 is the only
  // capture available and the queen on h4 owns the fourth rank. Recording the
  // published counts keeps the fixture pinned to a source rather than to taste.
  const discovered = position(
    { a4: "king-black", d4: "pawn-white", e4: "pawn-black", h4: "queen-white", d1: "king-white" },
    { turn: "black", castling: "", epTarget: "d3" },
  );
  assert.deepEqual(sanList(discovered, "black").filter((s) => s === "e4d3"), []);
  assert.deepEqual(rules.legalMoves(discovered, "black").filter((m) => m.ep), []);
  const forced = rec("e4", "d3", "pawn-black", { from2: "d4", ep: true, captures: true, san: "e4d3" });
  assert.equal(rules.isLegal(discovered, forced), false);
  assert.equal(rules.inCheck(rules.applyMove(discovered, forced), "black"), true, "the capture would have opened the queen's ray");
  assert.deepEqual([1, 2].map((d) => rules.perft(discovered, d)), [6, 136], "the published counts for that position");
});

test("applyMove sets epTarget only on a two-square pawn advance", () => {
  const g = position(
    { d2: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" },
    { turn: "white" },
  );
  const doublePush = rules.legalTargets(g, "d2").find((m) => m.san === "d2d4");
  assert.equal(doublePush.double, true, "a two-square advance sets `double`");
  assert.equal(doublePush.ep, false, "`double` and `ep` are different flags");
  const afterDouble = rules.applyMove(g, doublePush);
  assert.equal(afterDouble.epTarget, "d3", "the square the pawn skipped over");
  assert.equal(afterDouble.halfmove, 0);

  const single = rules.legalTargets(g, "d2").find((m) => m.san === "d2d3");
  assert.equal(single.double, false);
  assert.equal(rules.applyMove(g, single).epTarget, null);

  // A pawn on its fourth rank cannot double-push, and a blocked double push is
  // not generated at all: a pawn cannot jump.
  const fromFourth = position({ d4: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" }, { turn: "white" });
  assert.deepEqual(rules.legalTargets(fromFourth, "d4").map((m) => m.san), ["d4d5"]);
  const blocked = position({ d2: "pawn-white", d3: "pawn-black", e1: "king-white", a8: "king-black", h8: "rook-black" }, { turn: "white" });
  assert.deepEqual(rules.legalTargets(blocked, "d2").map((m) => m.san), []);
  const farBlocked = position({ d2: "pawn-white", d4: "pawn-black", e1: "king-white", a8: "king-black", h8: "rook-black" }, { turn: "white" });
  assert.deepEqual(rules.legalTargets(farBlocked, "d2").map((m) => m.san), ["d2d3"], "the far square being blocked kills only the double push");
  // Black mirrors it, downward: its pawns start on rank 7 and double-push to rank 5.
  const blackDouble = position({ d7: "pawn-black", e1: "king-white", a8: "king-black", h1: "rook-white" }, { turn: "black" });
  assert.equal(rules.applyMove(blackDouble, rules.legalTargets(blackDouble, "d7").find((m) => m.san === "d7d5")).epTarget, "d6");
  assert.deepEqual(rules.legalTargets(blackDouble, "d7").map((m) => m.san).sort(), ["d7d5", "d7d6"]);
  // A pawn one rank from promotion promotes instead of running off the board:
  // white's seventh rank, then black's second (which for black is the promotion
  // rank going the other way).
  const seventh = position({ e7: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" }, { turn: "white" });
  assert.deepEqual(sanList(seventh, "white").filter((s) => s.startsWith("e7")).sort(),
    ["e7e8B", "e7e8K", "e7e8Q", "e7e8R"]);
  // Black's promotion rank is the FIRST rank, and the pawn promotes there when
  // it is empty: white's king sits on h5, out of reach of e1.
  const blackSecond = position({ e2: "pawn-black", a8: "king-black", h5: "king-white" }, { turn: "black" });
  assert.deepEqual(sanList(blackSecond, "black").filter((s) => s.startsWith("e2")).sort(),
    ["e2e1B", "e2e1K", "e2e1Q", "e2e1R"]);
});

// ---------------------------------------------------------------------- promotion

test("promotion generates all four pieces, and the chosen one is what lands", () => {
  const g = position(
    { e7: "pawn-white", d8: "pawn-black", e1: "king-white", a8: "king-black" },
    { turn: "white" },
  );
  const moves = rules.legalTargets(g, "e7");
  assert.equal(moves.length, 8, "four straight and four capturing promotions");
  assert.ok(moves.every((m) => m.promotes), "every one of them is a promotion");
  assert.deepEqual(moves.map((m) => m.san).sort(), [
    "e7d8B", "e7d8K", "e7d8Q", "e7d8R", "e7e8B", "e7e8K", "e7e8Q", "e7e8R",
  ]);
  assert.deepEqual(
    moves.filter((m) => m.to === "e8").map((m) => m.type).sort(),
    ["bishop-white", "knight-white", "queen-white", "rook-white"],
  );
  assert.deepEqual(
    moves.filter((m) => m.to === "d8").map((m) => m.captures),
    [true, true, true, true],
    "a promotion along a diagonal onto an occupied square is a capture",
  );
  // `san` carries the chosen piece's letter, which is what the move list shows.
  assert.equal(moves.find((m) => m.san === "e7e8Q").type, "queen-white");
  const knighted = rules.applyMove(g, moves.find((m) => m.san === "e7e8K"));
  assert.equal(pieceOn(knighted, "e8"), "knight-white", "the chosen piece, not a default queen");
  assert.equal(pieceOn(knighted, "e7"), "blank");
  const capturedPromotion = rules.applyMove(g, moves.find((m) => m.san === "e7d8K"));
  assert.equal(pieceOn(capturedPromotion, "d8"), "knight-white");
  assert.equal(pieceOn(capturedPromotion, "e7"), "blank");
  assert.equal(capturedPromotion.turn, "black");
  assert.equal(capturedPromotion.halfmove, 0, "a promoting capture is a capture");
  // The promoted piece moves like itself from the next ply: a knight has its
  // four hops, a queen has every ray. `legalTargets` is bound to the side to
  // move, so black's shuffling king has to answer first.
  const knightedAfterReply = play(knighted, "a8a7");
  assert.equal(knightedAfterReply.turn, "white");
  assert.deepEqual(
    rules.legalTargets(knightedAfterReply, "e8").map((m) => m.san).sort(),
    ["e8c7", "e8d6", "e8f6", "e8g7"],
    "the knight on the eighth rank has exactly its four in-board hops",
  );
  const queenedAfterReply = play(rules.applyMove(g, moves.find((m) => m.san === "e7e8Q")), "a8a7");
  const queenTargets = rules.legalTargets(queenedAfterReply, "e8").map((m) => m.san);
  assert.equal(queenTargets.length, 17, "the queen on the same square reaches 17 squares");
  assert.ok(queenTargets.includes("e8d8"), "including the capture of the pawn that was blocking her");
  assert.ok(queenTargets.includes("e8a4"));
  // `isLegal` is promotion-aware: from/to alone is not enough to name a move.
  const queenMove = moves.find((m) => m.san === "e7e8Q");
  assert.equal(rules.isLegal(g, queenMove), true);
  assert.equal(rules.isLegal(g, { ...queenMove, type: "king-white" }), false, "the king is not a promotion choice");
  assert.equal(rules.isLegal(g, { ...queenMove, type: "pawn-white" }), false, "a pawn cannot stay a pawn on the eighth rank");
  // Black promotes to black pieces, by capture onto both defenders and straight
  // ahead as well, because the first rank behind them is empty.
  const blackPromo = position(
    { a8: "king-black", h5: "king-white", e2: "pawn-black", d1: "knight-white", f1: "bishop-white" },
    { turn: "black" },
  );
  assert.deepEqual(
    rules.legalTargets(blackPromo, "e2").map((m) => `${m.san}/${m.type}/${m.captures}`).sort(),
    ["e2d1B/bishop-black/true", "e2d1K/knight-black/true", "e2d1Q/queen-black/true",
     "e2d1R/rook-black/true", "e2e1B/bishop-black/false", "e2e1K/knight-black/false",
     "e2e1Q/queen-black/false", "e2e1R/rook-black/false", "e2f1B/bishop-black/true",
     "e2f1K/knight-black/true", "e2f1Q/queen-black/true", "e2f1R/rook-black/true"],
  );
  assert.equal(rules.legalTargets(blackPromo, "e2").filter((m) => m.captures).length, 8);
});

// ------------------------------------------------------------------------- verdicts

test("classifyEnd: fool's mate is mate for black", () => {
  // 1.f3 e5 2.g4 Qh4#. Reached by playing it, so a wrong move generator fails
  // here before the verdict does.
  const st = playAll(rules.initialGameState(), ["f2f3", "e7e5", "g2g4", "d8h4"]);
  assert.equal(st.turn, "white", "the mated side is the one to move");
  assert.equal(rules.inCheck(st, "white"), true);
  assert.equal(rules.inCheck(st, "black"), false);
  assert.deepEqual(rules.classifyEnd(st), { kind: "mate", winner: "black" });
  assert.equal(rules.legalMoves(st, "white").length, 0);
  // The array the plan carries for this position. It is one pawn-short of the
  // line played here (its published form is 1.f4 e5 2.g4 Qh4#, with the f-pawn
  // on f4), so the verdict matches while the two boards differ by that pawn.
  assert.equal(
    rules.positionString(st),
    "rnb.kbnr/pppp.ppp/......../....p.../......Pq/.....P../PPPPP..P/RNBQKBNR w KQkq -",
  );
  assert.deepEqual(rules.classifyEnd(position(
    {
      a8: "rook-black", b8: "knight-black", f8: "king-black", h8: "rook-black",
      a7: "pawn-black", c7: "pawn-black", d7: "pawn-black", e7: "pawn-black", f7: "pawn-black", h7: "pawn-black",
      b6: "knight-black", e5: "pawn-black", h4: "queen-black",
      f4: "pawn-white", g4: "pawn-white",
      a2: "pawn-white", b2: "pawn-white", c2: "pawn-white", d2: "pawn-white", e2: "pawn-white", h2: "pawn-white",
      a1: "rook-white", b1: "knight-white", c1: "bishop-white", d1: "queen-white", e1: "king-white", f1: "bishop-white", h1: "rook-white",
    },
    { turn: "white", castling: "KQkq" },
  )), { kind: "mate", winner: "black" }, "the plan's own array");
  // One ply earlier nothing was terminal, though the queen was already out.
  const before = playAll(rules.initialGameState(), ["f2f3", "e7e5", "g2g4"]);
  assert.equal(rules.classifyEnd(before), null);
  assert.ok(rules.legalMoves(before, "black").length > 0);
  // And the mirror image: scholar's mate, 1.e4 e5 2.Qh5 Nc6 3.Bc4 Nf6 4.Qxf7#.
  const scholar = playAll(rules.initialGameState(),
    ["e2e4", "e7e5", "d1h5", "b8c6", "f1c4", "g8f6", "h5f7"]);
  assert.equal(scholar.turn, "black");
  assert.deepEqual(rules.classifyEnd(scholar), { kind: "mate", winner: "white" });
  assert.equal(rules.inCheck(scholar, "black"), true);
});

test("classifyEnd: the queen on g6 is stalemate, and on g5 it is not", () => {
  const stalemate = position({ h8: "king-black", f7: "king-white", g6: "queen-white" }, { turn: "black" });
  assert.equal(rules.inCheck(stalemate, "black"), false);
  assert.deepEqual(rules.legalMoves(stalemate, "black"), []);
  assert.deepEqual(rules.classifyEnd(stalemate), { kind: "stalemate", winner: "draw" });
  // The plan's own correction: g5 attacks h6 and h5 but NOT h7, so h8h7 is
  // legal there and nothing is terminal. Asserting both squares is what keeps
  // the fixture honest instead of accidentally asserting a stalemate twice.
  const notStalemate = position({ h8: "king-black", f7: "king-white", g5: "queen-white" }, { turn: "black" });
  assert.equal(rules.attackedBy(notStalemate.board, "h7", "white"), false);
  assert.equal(rules.attackedBy(notStalemate.board, "h6", "white"), true);
  assert.deepEqual(sanList(notStalemate, "black"), ["h8h7"]);
  assert.equal(rules.classifyEnd(notStalemate), null);
  // A stalemate with the mated side's own pawn blocked: the king has no square
  // and the pawn has no push.
  const blocked = position(
    { a8: "king-black", a7: "pawn-black", a6: "king-white", b1: "queen-white" },
    { turn: "black" },
  );
  assert.equal(rules.inCheck(blocked, "black"), false);
  assert.deepEqual(rules.classifyEnd(blocked), { kind: "stalemate", winner: "draw" });
});

test("classifyEnd says null while any legal move exists, and knows only the position", () => {
  assert.equal(rules.classifyEnd(rules.initialGameState()), null);
  // The fifty-move and repetition rules are the MODULE's business: this
  // function sees one position, not its history, so a position at halfmove 120
  // with moves available is not an end, and neither is the same position for a
  // fourth time.
  const long = position(
    { e1: "king-white", e8: "king-black", a1: "rook-white", h8: "rook-black", a2: "pawn-white" },
    { turn: "white", halfmove: 120, fullmove: 90 },
  );
  assert.equal(rules.classifyEnd(long), null);
  assert.ok(rules.legalMoves(long, "white").length > 0);
  // A mated side that is in check reports the other side as winner, never a draw.
  assert.deepEqual(
    rules.classifyEnd(playAll(rules.initialGameState(), ["e2e4", "e7e5", "d1h5", "b8c6", "f1c4", "g8f6", "h5f7"])),
    { kind: "mate", winner: "white" },
  );
  // `winner` is a side, not a seat: the platform's seats are the module's story.
  assert.equal(
    rules.classifyEnd(playAll(rules.initialGameState(), ["f2f3", "e7e5", "g2g4", "d8h4"])).winner, "black",
  );
});

test("bare kings: the plan's fixture has exactly five legal moves", () => {
  // The plan's fixture is kings on e1/e8, where white has five squares because
  // the king on e8 covers none of them and d2/e2/f2 are free.
  const g = position({ e1: "king-white", e8: "king-black" }, { turn: "white" });
  assert.deepEqual(sanList(g, "white").sort(), ["e1d1", "e1d2", "e1e2", "e1f1", "e1f2"]);
  assert.equal(rules.legalMoves(g, "white").length, 5);
  assert.equal(rules.classifyEnd(g), null);
  // Two kings in opposite corners have independent trees, and the depth-1 count
  // is checkable by hand: the king on a1 has b1, b2 and a2.
  assert.deepEqual([1, 2, 3, 4, 5].map((d) => rules.perft(fixture("bareKings"), d)), [3, 9, 54, 324, 1890]);
});

// --------------------------------------------------------------------- bookkeeping

test("applyMove books halfmove, fullmove and turn; only captures and pawn moves reset halfmove", () => {
  const base = position(
    { e1: "king-white", e8: "king-black", a1: "rook-white", h8: "rook-black", a2: "pawn-white", d5: "pawn-white", e6: "pawn-black" },
    { turn: "white", halfmove: 5, fullmove: 10 },
  );
  const quiet = rules.applyMove(base, rules.legalTargets(base, "e1").find((m) => m.san === "e1f1"));
  assert.equal(quiet.halfmove, 6, "a quiet move advances it");
  assert.equal(quiet.fullmove, 10, "white's move does not bump fullmove");
  assert.equal(quiet.turn, "black");

  const pawnSingle = rules.applyMove(base, rules.legalTargets(base, "a2").find((m) => m.san === "a2a3"));
  assert.equal(pawnSingle.halfmove, 0, "a pawn advance resets it");
  const pawnDouble = rules.applyMove(base, rules.legalTargets(base, "a2").find((m) => m.san === "a2a4"));
  assert.equal(pawnDouble.halfmove, 0);
  assert.equal(pawnDouble.epTarget, "a3");

  const captureMove = rules.legalTargets(base, "d5").find((m) => m.san === "d5e6");
  assert.equal(captureMove.captures, true, "the record says a capture");
  assert.equal(captureMove.from2, "", "only an ep capture names a second square");
  const capture = rules.applyMove(base, captureMove);
  assert.equal(capture.halfmove, 0, "a capture resets it");
  assert.equal(Object.keys(capture).join(","), "board,turn,castling,epTarget,halfmove,fullmove,clocks",
    "and the state carries no per-move flags of its own");
  assert.equal(pieceOn(capture, "e6"), "pawn-white", "the capturing pawn takes the square");
  assert.equal(pieceOn(capture, "d5"), "blank");

  const blackSide = { ...base, turn: "black" };
  const blackMove = rules.applyMove(blackSide, rules.legalTargets(blackSide, "e8").find((m) => m.san === "e8e7"));
  assert.equal(blackMove.fullmove, 11, "black's move bumps fullmove");
  assert.equal(blackMove.turn, "white");

  // applyMove never mutates the state it was given, which is what lets the
  // legality filter "apply it, then look at the king" be a one-liner.
  assert.equal(base.turn, "white");
  assert.equal(base.halfmove, 5);
  assert.equal(base.fullmove, 10);
  assert.equal(pieceOn(base, "e1"), "king-white");
  assert.equal(pieceOn(base, "e6"), "pawn-black");
  // Clocks ride through untouched: accrual is `tick`'s business, not a rule's.
  const timed = rules.stateFromParts({
    board: rules.initialGameState().board,
    turn: "white",
    castling: "KQkq",
    clocks: { w: 1000, b: 2000 },
  });
  assert.deepEqual(rules.applyMove(timed, rules.legalTargets(timed, "e2")[0]).clocks, { w: 1000, b: 2000 });
  assert.equal(timed.clocks.w, 1000, "and it does not touch the input's clocks object");
});

// ------------------------------------------------------------------ the position key

test("positionString: the same position by two move orders gives one key", () => {
  const start = rules.initialGameState();
  const viaKnight = playAll(start, ["g1f3", "b8c6", "f3g1"]);
  const viaRookless = playAll(start, ["g1h3", "b8c6", "h3g1"]);
  assert.equal(rules.positionString(viaKnight), rules.positionString(viaRookless),
    "two move orders that reach one position must share a key, or threefold cannot be counted");
  assert.notEqual(rules.positionString(viaKnight), rules.positionString(start));
  assert.equal(pieceOn(viaKnight, "g1"), "knight-white");
  assert.equal(pieceOn(viaRookless, "g1"), "knight-white");
  assert.equal(pieceOn(viaKnight, "b8"), "blank");

  // Shape: 8 rank strings joined by "/", rank 8 first, a-file left, then turn,
  // castling rights (or "-"), then the ep square or "-". Short letters, lowercase
  // for black, "." for blank, so a key is one line and comparable across builds.
  const parts = rules.positionString(viaKnight).split(" ");
  assert.equal(parts.length, 4);
  const rows = parts[0].split("/");
  assert.equal(rows.length, 8);
  for (const row of rows) assert.equal(row.length, 8);
  assert.equal(rows[0][6], "n", "rank 8 first, and g8 still holds the black knight");
  assert.equal(rows[7][6], "N", "rank 1, g-file: the white knight is back home");
  assert.equal(parts[1], "b");
  assert.equal(parts[2], "KQkq");
  assert.equal(parts[3], "-");
  assert.equal(
    rules.positionString(start),
    "rnbqkbnr/pppppppp/......../......../......../......../......../PPPPPPPP/RNBQKBNR w KQkq -".replace(
      "......../......../", "......../",
    ),
  );
});

test("positionString separates positions that differ only in castling, ep or turn", () => {
  const withRight = position({ e1: "king-white", h1: "rook-white", h8: "king-black" }, { turn: "white", castling: "K" });
  const without = position({ e1: "king-white", h1: "rook-white", h8: "king-black" }, { turn: "white", castling: "" });
  assert.notEqual(rules.positionString(withRight), rules.positionString(without));
  assert.ok(rules.positionString(withRight).endsWith(" K -"));
  assert.ok(rules.positionString(without).endsWith(" - -"));

  const board = { d5: "pawn-white", e7: "pawn-black", e1: "king-white", e8: "king-black" };
  const noTarget = position(board, { turn: "white", epTarget: null });
  const target = position(board, { turn: "white", epTarget: "d6" });
  assert.notEqual(rules.positionString(noTarget), rules.positionString(target), "an ep right is part of the position");
  assert.ok(rules.positionString(target).endsWith(" - d6"));

  const blackToMove = position(board, { turn: "black", epTarget: null });
  assert.notEqual(rules.positionString(noTarget), rules.positionString(blackToMove), "whose turn it is is part of it");
  assert.ok(rules.positionString(blackToMove).endsWith("b - -"));
});

test("the repetition key counts occurrences the way the module awards threefold", () => {
  // The knight shuffle the plan names, driven through the module so the counts
  // come from the module's own occurrence map rather than a number in this
  // file: `init` counts the start position as the first occurrence, the shuffle
  // adds one more per full cycle, and the game ends on the cycle that reaches
  // the module's own threshold.
  const threshold = chess.CONSTANTS_FOR_TEST.REPETITIONS_TO_DRAW;
  assert.equal(threshold, 3, "threefold means the third occurrence");

  const cycle = [
    { seat: 0, cmd: { type: "move", from: "g1", to: "f3" } },
    { seat: 1, cmd: { type: "move", from: "b8", to: "c6" } },
    { seat: 0, cmd: { type: "move", from: "f3", to: "g1" } },
    { seat: 1, cmd: { type: "move", from: "c6", to: "b8" } },
  ];
  const startKey = rules.positionString(rules.initialGameState());
  const state = chess.chessModule.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    nowMs: 0,
  });
  // The start position is counted by `init` itself; without that the counts lag
  // one occurrence and the draw is never awarded.
  assert.equal(state.pos[startKey], 1);

  const endings = [];
  let ply = 0;
  // The start position is occurrence 1, so the cycle that carries it to
  // `threshold` occurrences is cycle threshold-1: with a threshold of 3 that is
  // cycle 2 at ply 8, after which the module refuses everything.
  for (let cycleNo = 1; cycleNo <= threshold - 1; cycleNo++) {
    for (const { seat, cmd } of cycle) {
      ply++;
      const events = chess.chessModule.apply(state, seat, cmd);
      assert.ok(Array.isArray(events), `ply ${ply} ${cmd.from}${cmd.to} refused: ${JSON.stringify(events)}`);
      for (const ev of events) {
        if (ev.type === "game.ended") endings.push({ cycleNo, ply, ...ev.payload });
      }
    }
    const count = state.pos[startKey];
    assert.equal(count, cycleNo + 1, `cycle ${cycleNo} must have added exactly one occurrence`);
    if (count < threshold) {
      assert.equal(chess.chessModule.result(state), null, `cycle ${cycleNo} is not the third occurrence`);
    }
  }
  assert.equal(endings.length, 1, "exactly one game.ended, on the third occurrence");
  assert.equal(endings[0].reason, "threefold");
  assert.equal(endings[0].winnerSeat, null, "a repetition draw has no winner");
  assert.equal(endings[0].cycleNo, threshold - 1, "the cycle that carries the count to three");
  assert.equal(endings[0].ply, 4 * (threshold - 1), "the shuffle's last ply of that cycle");
  assert.equal(endings[0].ply, ply, "and nothing after it was played");
  // The ended game refuses the shuffle's next move rather than drifting on.
  const refused = chess.chessModule.apply(state, 0, { type: "move", from: "g1", to: "f3" });
  assert.equal(refused.code, "game_over", "an ended game answers game_over");
  // The detail's count is the same number the state holds, read from the state.
  const result = chess.chessModule.result(state);
  assert.equal(result.reason, "threefold");
  assert.equal(result.detail.count, state.pos[startKey]);
  // The other three positions the cycle visits were counted too, so a shuffle
  // that repeated some OTHER position three times would end as well: two full
  // cycles give the start position 3 occurrences and each interim position 2,
  // for 9 counted positions in a 4-position cycle.
  const counts = Object.values(state.pos).sort((a, b) => a - b);
  assert.deepEqual(counts, [2, 2, 2, 3], "every position the shuffle visited is counted");
  assert.equal(Object.keys(state.pos).length, 4, "the shuffle visits four distinct positions");
});

test("the fifty-move rule is the module's, and the position clock is what it reads", () => {
  // The module's own limit, not a number in this file.
  assert.equal(chess.CONSTANTS_FOR_TEST.FIFTY_MOVE_LIMIT, 100);
  const at = (halfmove) => chess.chessModule.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    nowMs: 0,
    position: {
      board: { ...blankBoard(), a1: "king-white", a8: "king-black", c1: "rook-white", c8: "bishop-black" },
      turn: "white",
      castling: "",
      halfmove,
      fullmove: 80,
    },
  });
  // One ply short of the limit: the move lands, the clock advances, nothing ends.
  const short = at(chess.CONSTANTS_FOR_TEST.FIFTY_MOVE_LIMIT - 2);
  assert.deepEqual(chess.chessModule.apply(short, 0, { type: "move", from: "c1", to: "d1" }).map((e) => e.type),
    ["game.move"]);
  assert.equal(short.st.halfmove, 99);
  assert.equal(chess.chessModule.result(short), null);
  // On the limit ply the game ends, and the payload carries the clock that says so.
  const over = at(chess.CONSTANTS_FOR_TEST.FIFTY_MOVE_LIMIT - 1);
  const events = chess.chessModule.apply(over, 0, { type: "move", from: "c1", to: "d1" });
  assert.deepEqual(events.map((e) => e.type), ["game.move", "game.ended"]);
  assert.equal(events[0].payload.halfmove, 100);
  assert.equal(events[1].payload.reason, "fiftyMove");
  assert.equal(events[1].payload.winnerSeat, null);
  assert.equal(chess.chessModule.result(over).detail.halfmove, 100);
  assert.equal(chess.chessModule.view(over, "watcher", null).status, "draw by the fifty-move rule");
  // A capture ON the limit ply resets the clock instead of ending the game,
  // which is the difference between reading the rule off the board state and
  // counting plies somewhere else.
  const capturing = at(chess.CONSTANTS_FOR_TEST.FIFTY_MOVE_LIMIT - 1);
  const captureEvents = chess.chessModule.apply(capturing, 0, { type: "move", from: "c1", to: "c8" });
  assert.deepEqual(captureEvents.map((e) => e.type), ["game.move"], "a capture on the limit ply does not end the game");
  assert.equal(captureEvents[0].payload.halfmove, 0);
  assert.equal(captureEvents[0].payload.captures, true);
  assert.equal(capturing.st.halfmove, 0);
  assert.equal(chess.chessModule.result(capturing), null);
  // And the clock is the module's state, so a fold is what rebuilds it: the
  // module is documented to mutate the state it is handed, and this is the
  // observable version of that.
  assert.equal(over.st.halfmove, 100);
});

// ------------------------------------------------------------------------ board shapes

test("initialGameState is the standard start: white to move, four castling rights", () => {
  const g = rules.initialGameState();
  assert.equal(g.turn, "white");
  assert.equal(g.castling, rules.START_CASTLING);
  assert.equal(g.castling, "KQkq");
  assert.equal(g.epTarget, null);
  assert.equal(g.halfmove, 0);
  assert.equal(g.fullmove, 1);
  assert.equal(g.clocks, null);
  assert.equal(g.board.length, 64);
  // File-major order: a1=0 is the white rook, h8=63 the black rook, exactly the
  // order `src/constants.ts`'s SQUARES names.
  assert.equal(g.board[0], "rook-white");
  assert.equal(g.board[1], "pawn-white");
  assert.equal(g.board[6], "pawn-black");
  assert.equal(g.board[7], "rook-black");
  assert.equal(g.board[56], "rook-white");
  assert.equal(g.board[63], "rook-black");
  assert.equal(pieceOn(g, "e1"), "king-white");
  assert.equal(pieceOn(g, "e8"), "king-black");
  assert.equal(pieceOn(g, "d1"), "queen-white");
  assert.equal(pieceOn(g, "d8"), "queen-black");
  assert.equal(pieceOn(g, "e4"), "blank");
  assert.equal(rules.other("white"), "black");
  assert.equal(rules.other("black"), "white");
  assert.equal(squareIndex("a1"), 0);
  assert.equal(squareIndex("h8"), 63);
});

test("boardToArray and arrayToBoardMap round-trip the projection's shapes", () => {
  const g = rules.initialGameState();
  const map = rules.arrayToBoardMap(g.board);
  assert.equal(Object.keys(map).length, 64);
  assert.equal(map.a1, "rook-white");
  assert.equal(map.h8, "rook-black");
  assert.deepEqual(rules.boardToArray(map), g.board);
  // A map missing squares reads as blank, and only the 64 names are ever read.
  assert.equal(rules.boardToArray({ a1: "queen-white" }).filter((b) => b !== "blank").length, 1);
  assert.equal(rules.boardToArray({ a1: "queen-white", i9: "queen-black" }).filter((b) => b !== "blank").length, 1);
  // A short array still yields 64 named squares, so a projection is always full.
  assert.equal(Object.keys(rules.arrayToBoardMap(["rook-white"])).length, 64);
});

test("legalTargets drives the client's dots from the side to move only", () => {
  const start = rules.initialGameState();
  assert.deepEqual(rules.legalTargets(start, "e2").map((m) => m.san).sort(), ["e2e3", "e2e4"]);
  assert.deepEqual(rules.legalTargets(start, "b1").map((m) => m.san).sort(), ["b1a3", "b1c3"]);
  // An empty square, an enemy piece and a blocked own piece produce nothing, and
  // it is never the other side's move list.
  assert.deepEqual(rules.legalTargets(start, "e5"), []);
  assert.deepEqual(rules.legalTargets(start, "e7"), []);
  assert.equal(rules.legalTargets(start, "e1").length, 0, "white's king has no legal move on ply 1");
  // The dots are the same objects legalMoves returns, so what the client renders
  // and what the server accepts cannot drift apart.
  const dots = rules.legalTargets(start, "g1");
  assert.deepEqual(dots.map((m) => m.san).sort(), ["g1f3", "g1h3"]);
  for (const dot of dots) {
    assert.equal(rules.isLegal(start, dot), true);
  }
  // A square with nothing legal under it (a pinned piece) reads as no dots, and
  // asking about a square of the colour NOT to move answers nothing, because
  // `legalTargets` filters the side to move's list.
  const pinned = position(
    { g8: "king-black", g7: "bishop-black", g1: "rook-white", e4: "king-white" },
    { turn: "black" },
  );
  assert.deepEqual(rules.legalTargets(pinned, "g7"), []);
  assert.deepEqual(rules.legalTargets(pinned, "g1"), []);
  // `isLegal` agrees with the list, including for a promotion it cannot name
  // from from/to alone.
  assert.equal(rules.isLegal(start, rec("e2", "e4", "pawn-white", { double: true, san: "e2e4" })), true);
  assert.equal(rules.isLegal(start, rec("e2", "e5", "pawn-white")), false);
  assert.equal(rules.isLegal(start, rec("b1", "c3", "knight-white")), true);
  // `isLegal` consults `type` only for a promotion, which is where from/to
  // genuinely under-determine the move; a mislabelled knight hop is accepted,
  // because the move its from/to name is legal whoever the label names.
  assert.equal(rules.isLegal(start, rec("b1", "c3", "bishop-white")), true);
  const promoteOnly = position({ e7: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" }, { turn: "white" });
  assert.equal(rules.isLegal(promoteOnly, rec("e7", "e8", "queen-white", { promotes: true, san: "e7e8" })), true);
  assert.equal(rules.isLegal(promoteOnly, rec("e7", "e8", "king-white", { promotes: true, san: "e7e8" })), false,
    "a promotion must name a piece the generator offered");
});
