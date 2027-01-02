import test from "node:test";
import assert from "node:assert/strict";

import { foldEventInto } from "../client/build/history.js";
import { foldTableEvent, startGame } from "../client/build/results.js";
import { gameInPlay } from "../client/build/types.js";

const base = {
  seatColor: { 0: "white", 1: "black" },
  turn: "white",
  board: {},
  table: {
    tableId: "TEST0001",
    name: "test",
    game: "chess",
    variant: "standard",
    status: "live",
    format: "single",
    seriesLen: 1,
    sides: "fixed",
    clocks: null,
    gameNo: 1,
    games: [],
    wins: { 0: 0, 1: 0 },
    seriesResult: null,
    intermission: false,
    offer: null,
    seatNames: ["player", "Auto"],
    seatReady: [false, false],
    seatPresent: [true, true],
    steppedAway: [false, false],
    absentSince: [null, null],
    abandonAfterMs: 604800000,
    expiresAt: 0,
    expiresInDays: 30,
    serverTime: 0,
    headline: "player vs Auto - game 1",
    lastNudge: null,
    start: null,
    listed: true,
    hints: [true, true],
  },
};

function event(type, payload, seq = 1) {
  return { seq, ts: seq, actor: "server", type, payload };
}

test("the leave warning applies only to a seated player in a live game", () => {
  const seated = { ...base, myRole: "player", mySeat: 0 };
  assert.equal(gameInPlay(seated), true);
  assert.equal(gameInPlay({ ...seated, myRole: "watcher", mySeat: null }), false);
  assert.equal(gameInPlay({ ...seated, mySeat: null }), false);
  assert.equal(gameInPlay({ ...seated, table: { ...base.table, status: "lobby" } }), false);
  assert.equal(gameInPlay({ ...seated, table: { ...base.table, status: "intermission", intermission: true } }), false);
  assert.equal(gameInPlay({ ...seated, table: { ...base.table, status: "finished", seriesResult: { reason: "seriesComplete", winnerSeat: 0 } } }), false);
  assert.equal(gameInPlay(foldEventInto(seated, event("game.ended", { reason: "resign", winnerSeat: 1 }))), false);
  assert.equal(gameInPlay(foldTableEvent(seated, event("game.started", { gameNo: 2 }))), true);
});

test("the mating mover is the winner for either colour mapping", () => {
  for (const [seat, colors] of [[0, { 0: "white", 1: "black" }], [1, { 0: "black", 1: "white" }]]) {
    const p = { ...base, seatColor: colors };
    const next = foldEventInto(p, event("game.move", {
      seat,
      from: "d8",
      to: "h4",
      piece: "queen-black",
      mate: true,
      stalemate: false,
      check: true,
      ply: 4,
      uci: "d8h4",
    }));
    assert.equal(next.result?.reason, "mate");
    assert.equal(next.result?.winnerSeat, seat);
  }
});

test("game.ended applies every verdict and preserves detail used by status", () => {
  const cases = [
    [{ reason: "mate", winnerSeat: 1, winner: "black" }, "checkmate - black wins"],
    [{ reason: "stalemate", winnerSeat: null, winner: "draw" }, "stalemate - draw"],
    [{ reason: "agreement", winnerSeat: null, acceptedBy: "black", proposedBy: "white" }, "draw by agreement"],
    [{ reason: "threefold", winnerSeat: null, posKey: "start", count: 3 }, "draw by threefold repetition"],
    [{ reason: "fiftyMove", winnerSeat: null, halfmove: 100 }, "draw by the fifty-move rule"],
    [{ reason: "resign", winnerSeat: 1, by: "white" }, "white resigns"],
    [{ reason: "timeout", winnerSeat: 0, flagged: "black" }, "black flags on time"],
  ];
  for (const [payload, status] of cases) {
    const next = foldEventInto(base, event("game.ended", payload));
    assert.equal(next.status, status);
    assert.equal(next.result?.reason, payload.reason);
    assert.equal(next.result?.winnerSeat, payload.winnerSeat);
    assert.deepEqual(next.legalTargets, []);
  }
});

test("table.finished updates games, wins, series result and headline", () => {
  const ended = foldEventInto(base, event("game.ended", {
    gameNo: 1,
    reason: "mate",
    winnerSeat: 1,
    winner: "black",
    ply: 4,
  }));
  const next = foldTableEvent(ended, event("table.finished", {
    reason: "seriesComplete",
    winnerSeat: 1,
    wins: { 0: 0, 1: 1 },
    games: [{ gameNo: 1, reason: "mate", winnerSeat: 1 }],
  }));
  assert.equal(next.table.status, "finished");
  assert.deepEqual(next.table.wins, { 0: 0, 1: 1 });
  assert.deepEqual(next.table.games, [{ gameNo: 1, reason: "mate", winnerSeat: 1 }]);
  assert.deepEqual(next.table.seriesResult, { reason: "seriesComplete", winnerSeat: 1 });
  assert.equal(next.table.headline, "player vs Auto - Auto wins (0-1)");
  assert.equal(next.status, "checkmate - black wins");
});

test("a win after a draw does not inherit the previous game's result", () => {
  const drawn = foldTableEvent(base, event("game.ended", {
    gameNo: 1,
    reason: "stalemate",
    winnerSeat: null,
    winner: "draw",
  }));
  const started = foldTableEvent(drawn, event("game.started", {
    gameNo: 2,
    seatColor: { 0: "black", 1: "white" },
  }));
  const ended = foldTableEvent(started, event("game.ended", {
    gameNo: 2,
    reason: "mate",
    winnerSeat: 0,
    winner: "black",
  }));
  assert.equal(ended.result?.reason, "mate");
  assert.equal(ended.result?.winnerSeat, 0);
  assert.equal(ended.status, "checkmate - black wins");
  assert.deepEqual(ended.table.games, [
    { gameNo: 1, reason: "stalemate", winnerSeat: null },
    { gameNo: 2, reason: "mate", winnerSeat: 0 },
  ]);
});

test("a new game clears the old result and uses the new seat colours", () => {
  const previous = foldEventInto(base, event("game.ended", {
    gameNo: 1,
    reason: "stalemate",
    winnerSeat: null,
    winner: "draw",
  }));
  const next = startGame(previous, { gameNo: 2, seatColor: { 0: "black", 1: "white" } });
  assert.equal(next.result, null);
  assert.equal(next.table.gameNo, 2);
  assert.equal(next.table.seriesResult, null);
  assert.deepEqual(next.seatColor, { 0: "black", 1: "white" });
});

test("replaying the same end event does not count the game twice", () => {
  const once = foldTableEvent(base, event("game.ended", {
    gameNo: 1,
    reason: "mate",
    winnerSeat: 1,
    winner: "black",
  }));
  const twice = foldTableEvent(once, event("game.ended", {
    gameNo: 1,
    reason: "mate",
    winnerSeat: 1,
    winner: "black",
  }));
  assert.deepEqual(twice.table.games, [{ gameNo: 1, reason: "mate", winnerSeat: 1 }]);
  assert.deepEqual(twice.table.wins, { 0: 0, 1: 1 });
});
