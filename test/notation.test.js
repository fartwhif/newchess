import test from "node:test";
import assert from "node:assert/strict";

import * as rules from "../dist/chess/rules.js";
import * as notation from "../dist/chess/notation.js";

function position(pieces, turn = "white", extra = {}) {
  const board = {};
  for (const file of "abcdefgh") {
    for (let rank = 1; rank <= 8; rank++) {
      board[`${file}${rank}`] = "blank";
    }
  }
  return rules.stateFromParts({
    board: { ...board, ...pieces },
    turn,
    castling: extra.castling ?? "",
    epTarget: extra.epTarget ?? null,
  });
}

function notationFor(state, from, to, promotion) {
  const legal = rules.legalMoves(state, state.turn);
  const move = legal.find((candidate) =>
    candidate.from === from && candidate.to === to &&
    (!promotion || candidate.type.startsWith(`${promotion}-`)),
  );
  assert.ok(move, `missing legal move ${from}${to}${promotion ?? ""}`);
  return notation.moveNotation(state, legal, move);
}

test("SAN, FIDE algebraic and UCI are generated from the same legal move", () => {
  const start = rules.initialGameState();
  assert.deepEqual(notationFor(start, "e2", "e4"), { san: "e4", fide: "e2e4", uci: "e2e4" });
  assert.deepEqual(notationFor(start, "g1", "f3"), { san: "Nf3", fide: "Ng1f3", uci: "g1f3" });
});

test("castling, checkmate, promotion and en passant use their canonical forms", () => {
  const castle = position({
    a1: "rook-white", h1: "rook-white", e1: "king-white",
    a8: "rook-black", h8: "rook-black", e8: "king-black",
  }, "white", { castling: "KQkq" });
  assert.deepEqual(notationFor(castle, "e1", "g1"), { san: "O-O", fide: "0-0", uci: "e1g1" });
  assert.deepEqual(notationFor(castle, "e1", "c1"), { san: "O-O-O", fide: "0-0-0", uci: "e1c1" });

  let mate = rules.initialGameState();
  for (const [from, to] of [["f2", "f3"], ["e7", "e5"], ["g2", "g4"], ["d8", "h4"]]) {
    const legal = rules.legalMoves(mate, mate.turn);
    const move = legal.find((candidate) => candidate.from === from && candidate.to === to);
    assert.ok(move);
    if (from === "d8") {
      assert.deepEqual(notation.moveNotation(mate, legal, move), { san: "Qh4#", fide: "Qd8h4#", uci: "d8h4" });
    }
    mate = rules.applyMove(mate, move);
  }

  const promotion = position({ e7: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" });
  assert.deepEqual(notationFor(promotion, "e7", "e8", "queen"), { san: "e8=Q+", fide: "e7e8Q+", uci: "e7e8q" });
  assert.deepEqual(notationFor(promotion, "e7", "e8", "knight"), { san: "e8=N", fide: "e7e8N", uci: "e7e8n" });

  const ep = position({ a8: "king-black", e1: "king-white", d2: "pawn-white", e4: "pawn-black" });
  const afterDouble = rules.applyMove(ep, rules.legalMoves(ep, ep.turn).find((move) => move.from === "d2" && move.to === "d4"));
  assert.deepEqual(notationFor(afterDouble, "e4", "d3"), { san: "exd3", fide: "e4xd3 e.p.", uci: "e4d3" });
});

test("SAN parsing accepts SAN, FIDE algebraic and UCI aliases", () => {
  const start = rules.initialGameState();
  for (const text of ["e4", "e2e4"]) {
    const result = notation.parseMoveText(start, text, "auto");
    assert.ok("move" in result, `${text}: ${JSON.stringify(result)}`);
    assert.equal(result.move.from, "e2");
    assert.equal(result.move.to, "e4");
  }
  for (const text of ["Nf3", "Ng1f3", "g1f3"]) {
    const result = notation.parseMoveText(start, text, "auto");
    assert.ok("move" in result, `${text}: ${JSON.stringify(result)}`);
    assert.equal(result.move.from, "g1");
    assert.equal(result.move.to, "f3");
  }
  for (const [field, text] of [["san", "Ng1f3"], ["fide", "e2e4"], ["uci", "g1f3"]]) {
    const result = notation.parseMoveText(start, text, field);
    assert.ok("move" in result, `${field}:${text}: ${JSON.stringify(result)}`);
  }
  assert.equal(notation.parseMoveText(start, "e8", "san").code, "illegal_move");
  assert.equal(notation.parseMoveText(start, "Nf3", "fide").code, "illegal_move");
  assert.equal(notation.parseMoveText(start, "Nf3", "uci").code, "illegal_move");
 });

test("promotion input distinguishes all four pieces and reports missing pieces", () => {
  const promotion = position({ e7: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" });
  for (const [text, piece] of [["e8=Q", "queen"], ["e8=N", "knight"], ["e7e8q", "queen"], ["e7e8n", "knight"], ["e7e8K", "knight"]]) {
    const result = notation.parseMoveText(promotion, text, "auto");
    assert.ok("move" in result, `${text}: ${JSON.stringify(result)}`);
    assert.equal(result.move.type, `${piece}-white`);
  }
  for (const text of ["e8", "e7e8"]) {
    const result = notation.parseMoveText(promotion, text, "auto");
    assert.equal(result.code, "bad_promotion");
  }
  assert.equal(notation.parseMoveText(promotion, "e8=N", "uci").code, "illegal_move");
  assert.equal(notation.parseMoveText(promotion, "e7e8", "uci").code, "bad_promotion");
  assert.equal(notation.parseMoveText(promotion, "e8=N", "fide").code, "illegal_move");
  const fidePromotion = notation.parseMoveText(promotion, "e7e8=N", "fide");
  assert.ok("move" in fidePromotion);
  assert.equal(fidePromotion.move.type, "knight-white");
  const capture = position({ e2: "pawn-black", d1: "knight-white", e1: "king-white", h8: "king-black" }, "black");
  for (const text of ["exd1", "e2xd1"]) {
    const result = notation.parseMoveText(capture, text, "san");
    assert.equal(result.code, "bad_promotion");
  }
  assert.equal(notation.parseMoveText(capture, "exd1=P", "san").code, "bad_promotion");
  for (const text of ["e8=QR", "e8=NQ", "e8=Qfoo"]) {
    assert.equal(notation.parseMoveText(promotion, text, "san").code, "bad_promotion", text);
  }
});
test("a promotion shared by two origins remains ambiguous", () => {
  const shared = position({ d7: "pawn-white", f7: "pawn-white", e8: "rook-black", e1: "king-white", h8: "king-black" });
  for (const text of ["e8", "e8=Q", "d7e8", "f7e8", "d7xe8", "f7xe8"]) {
    const result = notation.parseMoveText(shared, text, "san");
    assert.ok("error" in result, `${text}: ${JSON.stringify(result)}`);
  }
  const d7 = notation.parseMoveText(shared, "d7xe8=N", "san");
  assert.ok("move" in d7);
  assert.equal(d7.move.from, "d7");
  assert.equal(d7.move.type, "knight-white");
});

test("SAN disambiguation uses file, then rank, then full origin", () => {
  const fileCase = position({ e1: "king-white", a8: "king-black", g1: "knight-white", d2: "knight-white", d4: "pawn-white" });
  const fileLegal = rules.legalMoves(fileCase, fileCase.turn);
  const g1 = fileLegal.find((move) => move.from === "g1" && move.to === "f3");
  const d2 = fileLegal.find((move) => move.from === "d2" && move.to === "f3");
  assert.ok(g1 && d2);
  assert.equal(notation.moveNotation(fileCase, fileLegal, g1).san, "Ngf3");
  assert.equal(notation.moveNotation(fileCase, fileLegal, d2).san, "Ndf3");

  const rankCase = position({ e1: "king-white", a8: "king-black", g5: "knight-white", g1: "knight-white", d2: "pawn-white" });
  const rankLegal = rules.legalMoves(rankCase, rankCase.turn);
  const g5 = rankLegal.find((move) => move.from === "g5" && move.to === "f3");
  const rankG1 = rankLegal.find((move) => move.from === "g1" && move.to === "f3");
  assert.ok(g5 && rankG1);
  assert.equal(notation.moveNotation(rankCase, rankLegal, g5).san, "N5f3");
  assert.equal(notation.moveNotation(rankCase, rankLegal, rankG1).san, "N1f3");

  const fullCase = position({ h1: "king-white", a8: "king-black", a1: "knight-white", a3: "knight-white", e1: "knight-white" });
  const fullLegal = rules.legalMoves(fullCase, fullCase.turn);
  const fullA1 = fullLegal.find((move) => move.from === "a1" && move.to === "c2");
  const fullA3 = fullLegal.find((move) => move.from === "a3" && move.to === "c2");
  const fullE1 = fullLegal.find((move) => move.from === "e1" && move.to === "c2");
  assert.ok(fullA1 && fullA3 && fullE1);
  assert.equal(notation.moveNotation(fullCase, fullLegal, fullA1).san, "Na1c2");
  assert.equal(notation.moveNotation(fullCase, fullLegal, fullA3).san, "N3c2");
  assert.equal(notation.moveNotation(fullCase, fullLegal, fullE1).san, "Nec2");
});
