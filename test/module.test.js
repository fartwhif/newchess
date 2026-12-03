"use strict";

/**
 * The `GameModule` contract (plan §2.1 and §5), driven only through the chess
 * module: the registry that resolves it, `init`'s refusals, `apply`'s verdict
 * codes and event payloads, `view`'s redaction, `tick`'s clocks, `fold`'s
 * equivalence with `apply`, and `result` after each end reason.
 *
 * The contract is exercised through the registry's own error codes
 * (`MODULE_ERROR_CODES`) rather than strings invented here: a code is part of
 * the wire protocol, so a module that invented one would answer the client with
 * a word the client cannot switch on.
 *
 * Where a test needs a command judged at a particular instant it calls
 * `applyAt` (the module's own entry point for that). See the test at the end of
 * the clocks section for what `chessModule.apply` does with the instant its
 * fourth argument names.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const registry = require("../dist/games/index.js");
// The composition-root leaf is what puts chess INTO the registry; requiring
// games/index alone is an empty registry by design.
require("../dist/games/chess.js");
const chess = require("../dist/chess/module.js");
const rules = require("../dist/chess/rules.js");

const m = chess.chessModule;

const FILES = "abcdefgh";

function blankBoard() {
  const board = {};
  for (const f of FILES) {
    for (let rank = 1; rank <= 8; rank++) board[f + rank] = "blank";
  }
  return board;
}

/** A module state from named squares, with the seat map a real actor passes. */
function state(pieces, opts) {
  const o = opts || {};
  return m.init({
    variant: "standard",
    seatColor: o.seatColor ?? { 0: "white", 1: "black" },
    nowMs: o.nowMs ?? 0,
    clock: o.clock ?? null,
    ...(o.position === false
      ? {}
      : {
          position: {
            board: { ...blankBoard(), ...pieces },
            turn: o.turn ?? "white",
            castling: o.castling ?? "",
            epTarget: o.epTarget ?? null,
            halfmove: o.halfmove ?? 0,
            fullmove: o.fullmove ?? 1,
          },
        }),
  });
}

/** A position where white can promote on e8. Built fresh on each call: the ply
 *  after a promotion belongs to black, so every accepted promotion needs its
 *  own state. */
function freshPromo() {
  return state({ e7: "pawn-white", d8: "pawn-black", e1: "king-white", a8: "king-black" });
}

/** Play one command, asserting it was accepted, and return its events. */
function run(st, seat, cmd, nowMs) {
  const out = chess.applyAt(st, seat, cmd, nowMs ?? 0);
  if (!Array.isArray(out)) {
    throw new Error(`${cmd.type} refused: ${JSON.stringify(out)} in ply ${st.ply}`);
  }
  return out;
}

/** Assert a command is refused, with the code the protocol names. */
function refuse(st, seat, cmd, code, nowMs) {
  const out = chess.applyAt(st, seat, cmd, nowMs ?? 0);
  assert.ok(!Array.isArray(out), `${JSON.stringify(cmd)} was accepted`);
  assert.equal(out.code, code, JSON.stringify(cmd));
  assert.ok(registry.MODULE_ERROR_CODES.includes(out.code), `${out.code} is not a protocol code`);
  assert.equal(out.events, undefined, "a refusal carries no event list");
  return out;
}

/** Play a list of [seat, from, to] moves, each judged 1000 ms after the last. */
function playMoves(st, moves) {
  const events = [];
  moves.forEach(([seat, from, to], i) => {
    events.push(...run(st, seat, { type: "move", from, to }, 1000 * (i + 1)));
  });
  return events;
}

/** A comparable digest of a whole module state, for fold equivalence. */
function stateDigest(s) {
  return JSON.stringify({
    board: s.st.board,
    turn: s.st.turn,
    castling: s.st.castling,
    epTarget: s.st.epTarget,
    halfmove: s.st.halfmove,
    fullmove: s.st.fullmove,
    clocks: s.st.clocks,
    clockAtMs: s.clockAtMs,
    ply: s.ply,
    pos: s.pos,
    proposals: s.proposals,
    result: s.result,
    lastMove: s.lastMove,
  });
}

/** Deep-clone committed event payloads, as the database hands them back. */
function asStored(events) {
  return events.map((e) => ({ type: e.type, payload: JSON.parse(JSON.stringify(e.payload)) }));
}

const START_CONFIG = { variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: 0 };
const TIMED_CONFIG = { ...START_CONFIG, clock: { wMs: 100000, bMs: 100000 } };

// ------------------------------------------------------------------------- registry

test("the registry resolves chess, and only chess/standard", () => {
  assert.equal(registry.getModule("chess"), m, "the leaf registered the module");
  assert.deepEqual(registry.listModules(), [{ id: "chess", variants: { standard: "Standard" } }]);
  assert.equal(registry.getModule("go"), null);

  const ok = registry.resolveModule("chess", "standard");
  assert.equal(ok.module, m);
  // A variant the module does not list is refused by the REGISTRY with its own
  // code, so the front door and `init` cannot answer the same mistake two ways.
  const bad = registry.resolveModule("chess", "atomic");
  assert.equal(bad.code, "unknown_variant");
  assert.equal(registry.resolveModule("go", "standard").code, "unknown_variant");
  assert.ok(registry.isModuleError(bad));
  assert.equal(registry.isModuleError({ code: "not_a_code", message: "x" }), false);
  assert.equal(registry.isModuleError("nope"), false);
  assert.equal(registry.isModuleError(null), false);
  assert.deepEqual([...registry.MODULE_ERROR_CODES], [
    "unknown_variant", "bad_config", "game_over", "not_your_turn", "not_your_seat",
    "illegal_move", "bad_promotion", "bad_command", "unknown_command",
  ]);
});

test("the module's shape is the contract's shape", () => {
  assert.equal(m.id, "chess");
  assert.deepEqual(m.variants, { standard: "Standard" });
  for (const fn of ["init", "apply", "view", "result", "fold", "tick"]) {
    assert.equal(typeof m[fn], "function", `${fn} is implemented`);
  }
  // The platform owns the snapshot cadence; the module says a fold is worth one.
  assert.equal(m.snapshotEvery, 50);
  assert.equal(chess.CONSTANTS_FOR_TEST.REPETITIONS_TO_DRAW, 3);
  assert.equal(chess.CONSTANTS_FOR_TEST.FIFTY_MOVE_LIMIT, 100);
  assert.equal(chess.CONSTANTS_FOR_TEST.CLOCK_EVENT_MS, 1000);
  assert.equal(chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS, 60_000);
  // `perft` travels through the module so the suite proves a generator over the
  // interface a real game runs on.
  assert.equal(typeof chess.perft, "function");
  assert.equal(chess.perft(rules.initialGameState(), 3), 8902);
});

// --------------------------------------------------------------------------- init

test("init refuses an unknown variant with the registry's code", () => {
  const bad = m.init({ variant: "atomic" });
  assert.ok(registry.isModuleError(bad));
  assert.equal(bad.code, "unknown_variant");
  assert.equal(bad.events, undefined, "a refusal carries no event list");
  // A variant that is not a string at all falls back to the one the module has,
  // which is what lets a table row with no variant in its config still play.
  assert.equal(m.init({ variant: undefined }).variant, "standard");
  assert.equal(m.init({}).variant, "standard");
});

test("init refuses a config it cannot honour, and says which part", () => {
  const empty64 = blankBoard();
  const cases = [
    [{ seatColor: { 0: "white", 1: "white" } }, "the two seats cannot both hold the same colour"],
    [{ seatColor: { 0: "white" } }, 'seatColor."1"'],
    [{ seatColor: { 1: "black" } }, 'seatColor."0"'],
    [{ seatColor: { 0: "white", 1: "brown" } }, 'seatColor."1"'],
    [{ clock: { wMs: 0, bMs: 100 } }, "both be positive"],
    [{ clock: { wMs: 100, bMs: Number.NaN } }, "both be positive"],
    [{ clock: { wMs: 100 } }, "both be positive"],
    [{ position: { board: { a1: "rook-white" }, turn: "white" } }, "position.board.a2 is not a piece name"],
    [{ position: { board: { ...empty64, a1: "castle-white" }, turn: "white" } }, "position.board.a1 is not a piece name"],
    [{ position: { board: { ...empty64, a1: "king-white", h8: "king-black" }, turn: "white", castling: "Kx" } }, "subset of KQkq"],
    [{ position: { board: { ...empty64, a1: "king-white", h8: "king-black" }, turn: "white", epTarget: "z9" } }, 'epTarget "z9" is not a square'],
  ];
  for (const [config, want] of cases) {
    const bad = m.init(config);
    assert.ok(registry.isModuleError(bad), `${JSON.stringify(config)} should be refused`);
    assert.equal(bad.code, "bad_config", JSON.stringify(config));
    assert.ok(bad.message.includes(want), `${bad.message} should mention ${want}`);
    assert.equal(bad.events, undefined);
  }
});

test("init defaults are the platform's: seats to colours, no clocks, start counted", () => {
  const plain = m.init({});
  assert.deepEqual(plain.seatColor, { 0: "white", 1: "black" });
  assert.equal(plain.st.clocks, null, "clocks are off unless the table says otherwise");
  assert.equal(plain.ply, 0);
  assert.equal(plain.result, null);
  assert.equal(plain.lastMove, null);
  assert.deepEqual(plain.proposals, []);
  assert.equal(plain.clockAtMs, 0);
  // The start position is the first occurrence of its key, which is what makes
  // threefold reachable at all.
  const key = rules.positionString(plain.st);
  assert.deepEqual(plain.pos, { [key]: 1 });

  const swapped = m.init({ seatColor: { 0: "black", 1: "white" } });
  assert.deepEqual(swapped.seatColor, { 0: "black", 1: "white" });
  assert.equal(swapped.st.turn, "white", "the colour to move does not change with the seat map");

  const timed = m.init({ clock: { wMs: 5000.9, bMs: 3000 }, nowMs: 42 });
  assert.deepEqual(timed.st.clocks, { w: 5000, b: 3000 }, "clocks are truncated to whole ms");
  assert.equal(timed.clockAtMs, 42, "nowMs is the instant the clocks were true at");
});

// --------------------------------------------------------------------------- apply

test("apply refuses a seat that may not move, and emits nothing", () => {
  const st = state({}, { position: false });
  const before = stateDigest(st);

  const unclaimed = refuse(st, null, { type: "move", from: "e2", to: "e4" }, "not_your_seat");
  assert.equal(unclaimed.message, "this seat is not claimed, so nobody may move");

  // seat 0 holds black here, so it may not open with a white move.
  const swapped = state({}, { position: false, seatColor: { 0: "black", 1: "white" } });
  const wrong = refuse(swapped, 0, { type: "move", from: "e2", to: "e4" }, "not_your_turn");
  assert.equal(wrong.message, "black is seated here and it is white to move");
  assert.equal(swapped.ply, 0, "a refusal mutated nothing");
  assert.equal(stateDigest(swapped), stateDigest(state({}, { position: false, seatColor: { 0: "black", 1: "white" } })));

  // The right seat of the swapped table does get its colour's move, and the
  // refusal above did not spend it.
  const ok = run(swapped, 1, { type: "move", from: "e2", to: "e4" }, 0);
  assert.deepEqual(ok.map((e) => e.type), ["game.move"]);
  assert.equal(ok[0].payload.seat, 1, "the seat that moved, not the colour");
  assert.equal(swapped.ply, 1);
  assert.equal(stateDigest(st), before, "and a different state is untouched");
  // After black's pawn has moved, seat 0 (black) is the seat with the move.
  refuse(swapped, 1, { type: "move", from: "d2", to: "d4" }, "not_your_turn");
  assert.equal(run(swapped, 0, { type: "move", from: "e7", to: "e5" }, 0)[0].payload.seat, 0);
});

test("apply refuses an illegal move with illegal_move, and a non-square with the same code", () => {
  const st = state({}, { position: false });
  const cases = [
    [{ type: "move", from: "e2", to: "e6" }, "e2 to e6 is not a legal target"],
    [{ type: "move", from: "b1", to: "c5" }, "b1 to c5 is not a legal target"],
    [{ type: "move", from: "e7", to: "e5" }, "e7 to e5 is not a legal target"],
    [{ type: "move", from: "e9", to: "e5" }, "is not a pair of squares"],
    [{ type: "move", from: "a0", to: "a3" }, "is not a pair of squares"],
    [{ type: "move", from: 5, to: "e4" }, "from and to must be square names"],
    [{ type: "move", from: "e2", to: null }, "from and to must be square names"],
  ];
  for (const [cmd, want] of cases) {
    const bad = refuse(st, 0, cmd, "illegal_move");
    assert.ok(bad.message.includes(want), `${bad.message} should mention ${want}`);
  }
  assert.equal(st.ply, 0, "seven refusals wrote nothing");
  assert.deepEqual(Object.keys(st.pos).length, 1, "and spent no repetition count");
  // A pinned piece's move is illegal by the rules, and the module sees it.
  const pinned = state({ g8: "king-black", g7: "bishop-black", g1: "rook-white", e4: "king-white" }, { turn: "black" });
  refuse(pinned, 1, { type: "move", from: "g7", to: "h6" }, "illegal_move");
  assert.equal(pinned.ply, 0);
});

test("apply refuses table commands and commands it does not implement", () => {
  const st = state({}, { position: false });
  for (const type of ["ready", "leave"]) {
    const bad = refuse(st, 0, { type }, "unknown_command");
    assert.ok(bad.message.includes("table command"), bad.message);
  }
  const clock = refuse(st, 0, { type: "clock" }, "unknown_command");
  assert.equal(clock.message, 'the chess module does not implement "clock"');
  assert.equal(st.ply, 0);
});

test("a legal move returns game.move carrying everything a viewer needs", () => {
  const st = state({}, { position: false, clock: { wMs: 5000, bMs: 5000 }, nowMs: 0 });
  const events = run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  assert.deepEqual(events.map((e) => e.type), ["game.move"]);
  const p = events[0].payload;
  // The field list plan §4.2 names, plus the fold's accrual base (`at`) and the
  // repetition key. Asserted as a set, so a rename cannot slip through.
  assert.deepEqual(Object.keys(p).sort(), [
    "at", "captures", "castle", "castling", "check", "clocks", "double", "ep",
    "epTarget", "from", "from2", "fullmove", "halfmove", "mate", "piece",
    "ply", "posKey", "promotes", "san", "seat", "stalemate", "to", "to2",
  ]);
  assert.equal(p.ply, 1);
  assert.equal(p.seat, 0, "the seat, not the colour: the platform does not know colours");
  assert.equal(p.san, "e2e4");
  assert.equal(p.piece, "pawn-white");
  assert.equal(p.double, true);
  assert.equal(p.check, false, "no one is in check after 1.e4");
  assert.equal(p.mate, false);
  assert.equal(p.stalemate, false);
  assert.equal(p.captures, false);
  assert.equal(p.ep, false);
  assert.equal(p.castle, false);
  assert.equal(p.promotes, false);
  assert.equal(p.halfmove, 0);
  assert.equal(p.fullmove, 1);
  assert.equal(p.castling, "KQkq");
  assert.equal(p.epTarget, "e3", "the target the double push left, so a fold needs no rule table");
  assert.deepEqual(p.clocks, { w: 5000, b: 5000 }, "both seats' remaining ms ride on every ply");
  assert.equal(p.at, 1000, "the instant those clocks were true at");
  assert.equal(p.posKey, rules.positionString(st.st), "the key the repetition counter uses");
  assert.equal(p.from2, "");
  assert.equal(p.to2, "");
  assert.equal(JSON.parse(JSON.stringify(p)).san, "e2e4", "the payload is plain JSON");
});

test("castle, en passant and promotion payloads name both pieces and both squares", () => {
  const castle = state(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "rook-black", h8: "rook-black", e8: "king-black" },
    { castling: "KQkq" },
  );
  const cs = run(castle, 0, { type: "move", from: "e1", to: "g1" }, 0)[0].payload;
  assert.equal(cs.castle, true);
  assert.equal(cs.san, "e1g1");
  assert.equal(cs.piece, "king-white");
  assert.equal(cs.from2, "h1", "the rook that moved, so a viewer can animate it");
  assert.equal(cs.to2, "f1");
  assert.equal(cs.castling, "kq", "white's rights are gone in the payload too");
  assert.equal(cs.captures, false);
  assert.equal(cs.double, false);
  assert.equal(m.result(castle), null);
  const bc = run(castle, 1, { type: "move", from: "e8", to: "c8" }, 0)[0].payload;
  assert.equal(bc.castle, true, "black to move now, and its queenside castle is its own");
  assert.deepEqual([bc.from, bc.to, bc.from2, bc.to2], ["e8", "c8", "a8", "d8"]);
  assert.equal(bc.castling, "", "and neither side has a right left after both castles");

  const ep = state({ a8: "king-black", e1: "king-white", d2: "pawn-white", e4: "pawn-black" });
  run(ep, 0, { type: "move", from: "d2", to: "d4" }, 0);
  const epPl = run(ep, 1, { type: "move", from: "e4", to: "d3" }, 0)[0].payload;
  assert.equal(epPl.ep, true);
  assert.equal(epPl.captures, true);
  assert.equal(epPl.from2, "d4", "the square the captured pawn is cleared from");
  assert.equal(epPl.halfmove, 0, "and the payload says the fifty-move clock reset");
  assert.equal(epPl.epTarget, null);

  const pp = run(freshPromo(), 0, { type: "move", from: "e7", to: "e8", promoteTo: "n" }, 0)[0].payload;
  assert.equal(pp.promotes, true);
  assert.equal(pp.piece, "knight-white", "the piece the command chose, in the payload");
  assert.equal(pp.san, "e7e8K");
  assert.equal(pp.captures, false);
  // A black pawn promotes on rank 1, which is also the capture-promotion case:
  // the captured piece sits ON the promotion square, and `piece` names what
  // arrives, not what left.
  const captured = state({ e2: "pawn-black", d1: "knight-white", e1: "king-white", a8: "king-black" }, { turn: "black" });
  const cp = run(captured, 1, { type: "move", from: "e2", to: "d1", promoteTo: "N" }, 0)[0].payload;
  assert.equal(cp.piece, "knight-black", "the command chose a knight, so a knight is what lands");
  assert.equal(cp.promotes, true);
  assert.equal(cp.captures, true);
  // The san suffix is the first letter of the arriving piece's wire name, so a
  // knight promotion reads `K` (src/chess/rules.ts:310); no promotion delivers a
  // king, so nothing collides with it.
  assert.equal(cp.san, "e2d1K");
  assert.equal(cp.halfmove, 0, "and a capture resets the fifty-move clock");
});

test("bad_promotion covers missing, unknown and unnecessary promoteTo", () => {
  const promoCases = [
    ["missing promoteTo", { type: "move", from: "e7", to: "e8" }],
    ["empty promoteTo", { type: "move", from: "e7", to: "e8", promoteTo: "" }],
    ["a piece you cannot promote to", { type: "move", from: "e7", to: "e8", promoteTo: "king" }],
    ["a name, not a letter", { type: "move", from: "e7", to: "e8", promoteTo: "knight" }],
    ["not a string", { type: "move", from: "e7", to: "e8", promoteTo: 3 }],
    ["a digit", { type: "move", from: "e7", to: "e8", promoteTo: "0" }],
  ];
  for (const [what, cmd] of promoCases) {
    const promo = state({ e7: "pawn-white", e1: "king-white", a8: "king-black", h8: "rook-black" });
    const bad = refuse(promo, 0, cmd, "bad_promotion", 0);
    assert.ok(bad.message.includes("q, r, b or n"), `${what}: ${bad.message}`);
    assert.equal(promo.ply, 0, `${what} played nothing`);
  }
  // The letter may be upper or lower case; the module normalises it, because the
  // client's picker and the wire use different spellings. Each accepted
  // promotion needs its own state, because the next ply belongs to black. The
  // san suffix is the first letter of the ARRIVING piece's wire name, so a
  // knight promotion reads `K` (src/chess/rules.ts:310) - unambiguous, because
  // the rules never promote to a king.
  const letters = { Q: ["queen-white", "Q"], r: ["rook-white", "R"], B: ["bishop-white", "B"], n: ["knight-white", "K"] };
  for (const [letter, [want, sanSuffix]] of Object.entries(letters)) {
    const promo = freshPromo();
    const pl = run(promo, 0, { type: "move", from: "e7", to: "e8", promoteTo: letter }, 0)[0].payload;
    assert.equal(pl.piece, want, `promoteTo ${JSON.stringify(letter)}`);
    assert.equal(pl.promotes, true);
    assert.equal(pl.san, `e7e8${sanSuffix}`);
  }

  // A promoteTo on a move that is not a one-to-many promotion is a mistake about
  // the position, not a harmless extra field.
  const plain = state({}, { position: false });
  const wrong = refuse(plain, 0, { type: "move", from: "e2", to: "e4", promoteTo: "q" }, "bad_promotion");
  assert.equal(wrong.message, "e2e4 is not a promotion, so promoteTo is wrong");
  assert.equal(plain.ply, 0, "and it wrote nothing");
  // An explicit null or absent promoteTo is the normal case, not a refusal.
  assert.equal(run(plain, 0, { type: "move", from: "e2", to: "e4", promoteTo: null }, 0).length, 1);
});

test("the verdict travels inside the move's payload, and ends the game", () => {
  // Fool's mate played through the module: the payload of the mating ply carries
  // check and mate, and the same commit carries the game.ended event.
  const st = state({}, { position: false });
  playMoves(st, [[0, "f2", "f3"], [1, "e7", "e5"], [0, "g2", "g4"]]);
  assert.equal(m.result(st), null, "nothing terminal before the mate");
  const events = run(st, 1, { type: "move", from: "d8", to: "h4" }, 0);
  assert.deepEqual(events.map((e) => e.type), ["game.move", "game.ended"]);
  assert.equal(events[0].payload.check, true);
  assert.equal(events[0].payload.mate, true);
  assert.equal(events[0].payload.stalemate, false);
  assert.deepEqual(events[1].payload, { reason: "mate", winnerSeat: 1, winner: "black", ply: 4 });
  assert.deepEqual(m.result(st), { reason: "mate", winnerSeat: 1, detail: { winner: "black" } });

  // The seat, not the colour, is the winner: seat 1 holds black in this table.
  const flipped = state({}, { position: false, seatColor: { 0: "black", 1: "white" } });
  playMoves(flipped, [[1, "f2", "f3"], [0, "e7", "e5"], [1, "g2", "g4"]]);
  const mateFlipped = run(flipped, 0, { type: "move", from: "d8", to: "h4" }, 0);
  assert.equal(mateFlipped[1].payload.winnerSeat, 0);

  // A check that is not mate lands as one event with check set.
  const check = state({ e8: "king-black", a1: "king-white", a5: "rook-white" });
  const ck = run(check, 0, { type: "move", from: "a5", to: "a8" }, 0);
  assert.deepEqual(ck.map((e) => e.type), ["game.move"]);
  assert.equal(ck[0].payload.check, true);
  assert.equal(ck[0].payload.mate, false, "the king can take the rook, so it is only a check");
  assert.equal(m.result(check), null);

  // Stalemate is awarded the same way: on the ply that creates it, with the
  // badge in that ply's payload. A position that is ALREADY stalemate at `init`
  // is not a result yet, because a verdict arrives on a move.
  const sm = state({ h8: "king-black", f7: "king-white", g5: "queen-white" });
  assert.equal(m.result(sm), null, "the position is not stalemate yet");
  assert.equal(run(sm, 0, { type: "move", from: "g5", to: "g6" }, 0).length, 0 + 2, "the quieting move ends it");
  assert.deepEqual(m.result(sm), { reason: "stalemate", winnerSeat: null, detail: { winner: "draw" } });
});

test("an ended game refuses play, resign and offers alike", () => {
  const st = state({}, { position: false });
  run(st, 0, { type: "resign" }, 0);
  for (const cmd of [
    { type: "move", from: "e2", to: "e4" },
    { type: "resign" },
    { type: "propose", kind: "draw" },
    { type: "respond", proposalId: "abc", accept: true },
  ]) {
    const bad = refuse(st, 0, cmd, "game_over");
    assert.ok(bad.message.includes("(resign)"), bad.message);
  }
  // `ready` and `leave` are table bookkeeping and are still refused as such,
  // so an ended game does not turn them into a game_over answer.
  assert.equal(refuse(st, 0, { type: "ready" }, "unknown_command").code, "unknown_command");
  assert.equal(st.ply, 0);
  // `tick` is inert once a result exists, so a flagged flag cannot re-end a game.
  assert.deepEqual(m.tick(st, 10_000, null), []);
});

// ------------------------------------------------------------------------ clocks

test("tick accrues only the side to move, at most one event a second", () => {
  const st = state({}, { position: false, clock: { wMs: 5000, bMs: 5000 }, nowMs: 0 });
  assert.deepEqual(m.tick(st, 0, null), [], "no elapsed time, no event");
  assert.deepEqual(m.tick(st, -5, null), [], "a clock that went backwards is not elapsed time");

  run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  assert.deepEqual(st.st.clocks, { w: 5000, b: 5000 }, "the move itself charged nobody");
  assert.equal(st.clockAtMs, 1000, "and it set the accrual base to its own instant");

  // Sub-second: no event is emitted, and the base is not moved, so the next tick
  // still charges the whole gap.
  assert.deepEqual(m.tick(st, 1500, null), []);
  assert.deepEqual(st.st.clocks, { w: 5000, b: 5000 });
  assert.equal(st.clockAtMs, 1000);

  const tick = m.tick(st, 3000, null);
  assert.deepEqual(tick.map((e) => e.type), ["clock.tick"]);
  assert.deepEqual(tick[0].payload, { clocks: { w: 5000, b: 3000 }, at: 3000 },
    "black spent the 2000 ms since the last event, white spent none");
  assert.deepEqual(st.st.clocks, { w: 5000, b: 3000 });
  assert.equal(st.clockAtMs, 3000, "the base moves with the accrual, so nothing is charged twice");

  // Black moves: white starts spending.
  run(st, 1, { type: "move", from: "e7", to: "e5" }, 4000);
  const t2 = m.tick(st, 6000, null);
  assert.deepEqual(t2[0].payload.clocks, { w: 3000, b: 3000 }, "now it is white's turn to burn");
  assert.deepEqual(st.st.clocks, { w: 3000, b: 3000 });
  assert.equal(m.view(st, "player", 0).clocks.w, 3000, "the projection carries the same numbers");
  assert.equal(m.view(st, "player", 0).clockAtMs, 6000);
});

test("a flag ends the game for the other seat, once", () => {
  const st = state({}, { position: false, clock: { wMs: 5000, bMs: 5000 }, nowMs: 0 });
  run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  const events = m.tick(st, 9000, null);
  assert.deepEqual(events.map((e) => e.type), ["clock.tick", "game.ended"],
    "the flag ships with the tick that caused it, so a viewer never sees a clock at 0 and a live game");
  assert.deepEqual(events[0].payload.clocks, { w: 5000, b: 0 });
  assert.deepEqual(events[1].payload, { reason: "timeout", winnerSeat: 0, flagged: "black", ply: 1 });
  assert.deepEqual(m.result(st), { reason: "timeout", winnerSeat: 0, detail: { flagged: "black" } });
  assert.equal(m.view(st, "watcher", null).status, "black flags on time");
  assert.deepEqual(m.tick(st, 90000, null), [], "a flagged clock does not keep ticking");

  // The flag is detected from the stored base, not from a heartbeat: a gap
  // between two ticks charges exactly the gap, and only the mover.
  const late = state({}, { position: false, clock: { wMs: 1000, bMs: 1000 }, nowMs: 0 });
  assert.deepEqual(m.tick(late, 999, null), [], "under a second of accrual is not an event");
  const flag = m.tick(late, 1500, null);
  assert.equal(flag[1].payload.reason, "timeout");
  assert.equal(flag[1].payload.winnerSeat, 1, "white flagged first, so seat 1 wins");
  assert.equal(flag[1].payload.flagged, "white");
  assert.deepEqual(flag[0].payload.clocks, { w: 0, b: 1000 }, "black's clock is untouched");
});

test("a table with no clocks never ticks, and a finished game stops accruing", () => {
  const plain = state({}, { position: false });
  assert.deepEqual(m.tick(plain, 10_000_000, null), []);
  assert.equal(plain.st.clocks, null);
  assert.equal(m.view(plain, "watcher", null).clocks, null);
  const timed = state({}, { position: false, clock: { wMs: 100, bMs: 100 }, nowMs: 0 });
  run(timed, 0, { type: "resign" }, 0);
  assert.deepEqual(m.tick(timed, 5000, null), []);
});

test("apply honours the nowMs its fourth argument names", () => {
  // The plan's contract (§2.1) gives `apply` an optional nowMs, and
  // `src/actors.ts` calls `st.module.apply(candidate, seat, cmd, nowMs())`. That
  // fourth argument is the server's verdict on WHEN the ply happened, and it has
  // to reach three facts the server owns: the move's `at`, a proposal's
  // `openedAt`, and the clock's accrual base. It used to be dropped at the module
  // boundary (`apply: (state, seat, cmd) => apply(...)`), leaving every command
  // judged at the state's last-known instant - `applyAt` was the only way to say
  // "now", so the path the actor actually takes could not.
  const st = m.init({ ...TIMED_CONFIG, clock: { wMs: 10000, bMs: 10000 } });
  const events = m.apply(st, 0, { type: "move", from: "e2", to: "e4" }, 5000);
  assert.ok(Array.isArray(events));
  assert.equal(events[0].payload.at, 5000, "the ply is timestamped at the instant the caller named");
  assert.equal(st.clockAtMs, 5000, "and the accrual base moves to it");
  const offer = m.apply(st, 1, { type: "propose", kind: "draw" }, 6500);
  assert.ok(Array.isArray(offer));
  assert.deepEqual(offer[0].payload, {
    proposalId: offer[0].payload.proposalId, kind: "draw", bySeat: 1, openedAt: 6500,
  });
  assert.equal(m.view(st, "watcher", null).proposals[0].openedAt, 6500);
  assert.equal(m.view(st, "watcher", null).proposals[0].lapsesAt, 6500 + chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS);

  // The consequence, end to end. `tick` charges the interval since the accrual base to
  // whoever is to move when the accrual is taken, and the fourth argument is what
  // advances that base on every move. White plays at 1000 and black replies at 2000, so
  // an accrual taken at 12000 charges the 10000 ms since black's reply to white - the
  // side to move - and white flags with its clock at exactly zero.
  const flagged = m.init({ ...TIMED_CONFIG, clock: { wMs: 10000, bMs: 10000 } });
  m.apply(flagged, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  m.apply(flagged, 1, { type: "move", from: "e7", to: "e5" }, 2000);
  const verdict = m.tick(flagged, 12000, null);
  assert.deepEqual(verdict.map((e) => e.type), ["clock.tick", "game.ended"]);
  assert.deepEqual(verdict[0].payload, { clocks: { w: 0, b: 10000 }, at: 12000 });
  assert.deepEqual(verdict[1].payload, { reason: "timeout", winnerSeat: 1, flagged: "white", ply: 2 });
  assert.deepEqual(m.result(flagged), { reason: "timeout", winnerSeat: 1, detail: { flagged: "white" } });

  // Read 1000 ms sooner, the same line is where the dropped argument showed up: 9000 ms
  // have elapsed since black's reply, so white keeps 1000 ms and nobody flags. With the
  // base stranded at the game's start - which is what every command the actor committed
  // used to produce, because the argument was dropped at the module boundary - that
  // tick charged white the whole 11000 ms since the game began, black's 1000 ms of
  // thinking included, and flagged a player who was inside their time. (It also shows
  // why the actor accrues every second rather than only on a move: the 1000 ms white
  // spent before its own move is chargeable only by an accrual landing inside it.)
  const alive = m.init({ ...TIMED_CONFIG, clock: { wMs: 10000, bMs: 10000 } });
  m.apply(alive, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  m.apply(alive, 1, { type: "move", from: "e7", to: "e5" }, 2000);
  const accrual = m.tick(alive, 11000, null);
  assert.deepEqual(accrual.map((e) => e.type), ["clock.tick"], "9000 ms of a 10000 ms clock flags nobody");
  assert.deepEqual(accrual[0].payload, { clocks: { w: 1000, b: 10000 }, at: 11000 });

  // A bare call with no instant falls back to the state's own, which is what makes
  // `apply` and `applyAt` the same function - and what kept the dropped fourth
  // argument invisible to a caller that never set one.
  const bare = m.init({ ...START_CONFIG, nowMs: 4242 });
  const offered = m.apply(bare, 0, { type: "propose", kind: "draw" });
  assert.ok(Array.isArray(offered));
  assert.equal(offered[0].payload.openedAt, 4242, "no argument: the state's own instant, as documented");
  // The same command on a fresh state, judged through the explicit entry point, is the
  // same event: `apply` and `applyAt` differ only in whether the instant is named.
  const named = chess.applyAt(m.init({ ...START_CONFIG, nowMs: 4242 }), 0, { type: "propose", kind: "draw" }, 4242);
  assert.deepEqual(named, offered, "the explicit entry point and the contract method now agree");
});

// -------------------------------------------------------------------------- view

test("view redacts: the side not to move gets no dots, the watcher gets the mover's", () => {
  const st = state({}, { position: false });
  const mover = m.view(st, "player", 0);
  const waiting = m.view(st, "player", 1);
  const watcher = m.view(st, "watcher", null);
  const unclaimed = m.view(st, "player", null);

  assert.equal(mover.legalTargets.length, 20, "the seat to move gets the full move list");
  assert.equal(waiting.legalTargets.length, 0, "the other seat has nothing to aim: this is the redaction");
  assert.equal(watcher.legalTargets.length, 20, "a watcher sees the mover's dots, so the board still renders");
  assert.equal(unclaimed.legalTargets.length, 0, "an unclaimed seat is not the mover's seat");
  assert.deepEqual(watcher.legalTargets.map((t) => t.san).sort(),
    mover.legalTargets.map((t) => t.san).sort());

  // A target record is a dot, not a whole move: no board, no fold needed.
  assert.deepEqual(Object.keys(mover.legalTargets[0]).sort(),
    ["captures", "castle", "ep", "from", "promotes", "san", "to"]);
  assert.deepEqual(mover.legalTargets.find((t) => t.san === "e2e4"), {
    from: "e2", to: "e4", san: "e2e4", captures: false, ep: false, castle: false, promotes: false,
  });

  // Status lines, verbatim from the carried-over list, and seat-scoped.
  assert.equal(mover.status, "white to move");
  assert.equal(waiting.status, "white to move");
  assert.equal(watcher.status, "spectator");
  assert.equal(unclaimed.status, "white to move");
  assert.equal(mover.myColor, "white");
  assert.equal(waiting.myColor, "black");
  assert.equal(watcher.myColor, null);
  assert.equal(watcher.mySeat, null);
  assert.equal(mover.turn, "white");
  assert.equal(watcher.check, false);
  assert.equal(Object.keys(watcher.board).length, 64, "every viewer gets a full board");
  assert.equal(watcher.board.a1, "rook-white");
  assert.deepEqual(watcher.seatColor, { 0: "white", 1: "black" },
    "colours are public: what is hidden in chess is credentials, not the board");
  assert.equal(watcher.game, "chess");
  assert.equal(watcher.variant, "standard");
  assert.deepEqual(Object.keys(mover).sort(), [
    "board", "castling", "check", "clockAtMs", "clocks", "epTarget", "fullmove", "game",
    "halfmove", "lastMove", "legalTargets", "myColor", "mySeat", "ply", "proposals",
    "result", "seatColor", "status", "turn", "variant",
  ]);
});

test("the projection marks the mover in check and shows the last move", () => {
  // A check the mated-side can answer, so the status line is the thing asserted.
  const alive = state({ e8: "king-black", a1: "king-white", a5: "rook-white", h8: "rook-black" });
  assert.equal(m.view(alive, "player", 0).status, "white to move", "white is not the one in check");
  run(alive, 0, { type: "move", from: "a5", to: "e5" }, 0);
  assert.equal(m.view(alive, "player", 1).status, "black to move - in check");
  assert.equal(m.view(alive, "player", 0).status, "black to move", "the other seat sees no badge");
  assert.equal(m.view(alive, "watcher", null).status, "spectator");
  assert.equal(m.view(alive, "player", 1).check, true);
  assert.deepEqual(m.view(alive, "player", 1).lastMove, { from: "a5", to: "e5", san: "a5e5", ply: 1 });
  assert.equal(m.view(alive, "player", 1).legalTargets.length,
    rules.legalMoves(alive.st, "black").length, "checked: the king's steps plus the rook's block");
  assert.equal(m.view(alive, "player", 1).legalTargets.every((t) => t.san.startsWith("e8") || t.san.startsWith("a8")),
    true, "every reply is a king step or the rook's block on e8");
  assert.equal(m.view(alive, "player", 0).legalTargets.length, 0, "and white has nothing to aim until black answers");
});

test("status lines for every end reason come from the module's own list", () => {
  const cases = [
    ["mate", { winnerSeat: 0, detail: { winner: "white" } }, "checkmate - white wins"],
    ["stalemate", { winnerSeat: null }, "stalemate - draw"],
    ["agreement", { winnerSeat: null }, "draw by agreement"],
    ["threefold", { winnerSeat: null }, "draw by threefold repetition"],
    ["fiftyMove", { winnerSeat: null }, "draw by the fifty-move rule"],
    ["resign", { winnerSeat: 1, detail: { by: "white" } }, "white resigns"],
    ["timeout", { winnerSeat: 1, detail: { flagged: "black" } }, "black flags on time"],
    ["abandoned", { winnerSeat: 0 }, "series claimed by the present seat"],
    ["override", { winnerSeat: 1 }, "game over - override"],
  ];
  for (const [reason, result, want] of cases) {
    const st = state({}, { position: false });
    st.result = { reason, ...result };
    assert.equal(m.view(st, "watcher", null).status, want, reason);
    assert.equal(m.view(st, "player", 0).status, want, `${reason} for seat 0`);
    assert.equal(m.view(st, "player", 1).status, want, `${reason} for seat 1`);
    assert.deepEqual(m.view(st, "player", 0).result, st.result, "the result rides in the projection");
    assert.equal(chess.statusText(st, "watcher", null), want, reason);
    // An ended game offers no dots to anyone, and a name the list does not know
    // still says something readable, because M2 adds reasons this build has
    // never seen.
    assert.deepEqual(m.view(st, "watcher", null).legalTargets, [], reason);
  }
  // A resign/timeout line with no detail at all still reads, rather than
  // printing "undefined resigns".
  const bare = state({}, { position: false });
  bare.result = { reason: "resign", winnerSeat: 1 };
  assert.equal(m.view(bare, "watcher", null).status, "a player resigns");
  bare.result = { reason: "timeout", winnerSeat: 1 };
  assert.equal(m.view(bare, "watcher", null).status, "a player flags on time");
});

// --------------------------------------------------------------------- proposals

test("a draw offer opens, is answerable once, and lapses in the projection", () => {
  const st = state({}, { position: false });
  const opened = run(st, 0, { type: "propose", kind: "draw" }, 5000);
  assert.deepEqual(opened.map((e) => e.type), ["proposal.opened"]);
  const id = opened[0].payload.proposalId;
  assert.match(id, /^[0-9a-z]{7}$/, "a deterministic short id derived from the state");
  assert.deepEqual(opened[0].payload, { proposalId: id, kind: "draw", bySeat: 0, openedAt: 5000 });

  const listed = m.view(st, "watcher", null).proposals;
  assert.deepEqual(listed, [{
    proposalId: id, kind: "draw", bySeat: 0, byColor: "white",
    openedAt: 5000, lapsesAt: 65000, mine: false,
  }]);
  assert.equal(listed[0].lapsesAt - listed[0].openedAt, chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS);
  assert.equal(m.view(st, "player", 0).proposals[0].mine, true, "the offerer sees it as theirs");
  assert.equal(m.view(st, "player", 1).proposals[0].mine, false);

  // Only the other seat may answer, and only once.
  refuse(st, 0, { type: "respond", proposalId: id, accept: true }, "bad_command", 6000);
  refuse(st, 1, { type: "respond", proposalId: "missing", accept: true }, "bad_command", 6000);
  const rejected = run(st, 1, { type: "respond", proposalId: id, accept: false }, 6000);
  assert.deepEqual(rejected.map((e) => e.type), ["proposal.resolved"]);
  assert.deepEqual(rejected[0].payload, { proposalId: id, accept: false, bySeat: 1 });
  assert.equal(m.result(st), null, "a refused offer is not a result");
  assert.deepEqual(st.proposals, []);
  assert.deepEqual(m.view(st, "player", 1).proposals, []);
  refuse(st, 1, { type: "respond", proposalId: id, accept: true }, "bad_command", 7000);
});

test("an accepted offer ends the game as agreement, by the seat that said yes", () => {
  const st = state({}, { position: false });
  const id = run(st, 0, { type: "propose", kind: "draw" }, 1000)[0].payload.proposalId;
  const events = run(st, 1, { type: "respond", proposalId: id, accept: true }, 1200);
  assert.deepEqual(events.map((e) => e.type), ["proposal.resolved", "game.ended"]);
  assert.deepEqual(events[1].payload, {
    reason: "agreement", winnerSeat: null, ply: 0, acceptedBy: "black", proposedBy: "white",
  });
  assert.deepEqual(m.result(st), {
    reason: "agreement", winnerSeat: null, detail: { acceptedBy: "black", proposedBy: "white" },
  });
  assert.equal(m.view(st, "player", 0).status, "draw by agreement");
  assert.equal(m.view(st, "player", 1).status, "draw by agreement");
  // An unclaimed seat may neither offer nor answer.
  const other = state({}, { position: false });
  refuse(other, null, { type: "propose", kind: "draw" }, "not_your_seat");
  refuse(other, null, { type: "respond", proposalId: "abc", accept: true }, "not_your_seat");
});

test("the chess module accepts only a draw proposal, and one open offer per side", () => {
  const st = state({}, { position: false });
  for (const kind of ["takeback", "extend", "shorten", "swapSides", "endSeries", "rematch"]) {
    const bad = refuse(st, 0, { type: "propose", kind }, "bad_command", 1000);
    assert.ok(bad.message.includes("draw"), bad.message);
  }
  assert.deepEqual(st.proposals, [], "a refused proposal opened nothing");

  const id = run(st, 0, { type: "propose", kind: "draw" }, 1000)[0].payload.proposalId;
  // The OTHER seat may not stack a second offer on top of an open one.
  refuse(st, 1, { type: "propose", kind: "draw" }, "bad_command", 2000);
  // Re-offering your own open offer replaces it, because the plan lets a new
  // move supersede an offer and a re-offer is the same bookkeeping.
  const re = run(st, 0, { type: "propose", kind: "draw" }, 2000);
  assert.notEqual(re[0].payload.proposalId, id, "a new instant is a new id");
  assert.equal(st.proposals.length, 1, "and it replaced the old one rather than adding to it");
  assert.notEqual(m.view(st, "watcher", null).proposals[0].proposalId, id);
  // ...which means the id the other seat would have answered is gone.
  refuse(st, 1, { type: "respond", proposalId: id, accept: true }, "bad_command", 2100);
  assert.equal(m.result(st), null, "an offer is for the other seat to answer, not the offerer's result");
});

test("a move supersedes every open offer, with the reason in the event", () => {
  // 1.e4 by seat 0, then seat 1 offers a draw: the next move, by either side,
  // closes the open offer because a draw must be offered and answered between
  // moves (the plan's §5 rule, FIDE's claim rules alike).
  const st = state({}, { position: false });
  run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  const id = run(st, 1, { type: "propose", kind: "draw" }, 1500)[0].payload.proposalId;
  refuse(st, 0, { type: "propose", kind: "draw" }, "bad_command", 1600);
  const moved = run(st, 1, { type: "move", from: "e7", to: "e5" }, 2000);
  assert.deepEqual(moved[1].payload, { proposalId: id, accept: false, reason: "superseded by a move" });
  assert.deepEqual(st.proposals, []);
  assert.deepEqual(m.view(st, "watcher", null).proposals, []);
  assert.equal(m.result(st), null, "a superseded offer is not a result");
  // A mover superseding its OWN offer gets the same treatment.
  const own = state({}, { position: false });
  const ownId = run(own, 0, { type: "propose", kind: "draw" }, 1000)[0].payload.proposalId;
  const ownMove = run(own, 0, { type: "move", from: "e2", to: "e4" }, 2000);
  assert.deepEqual(ownMove.map((e) => e.type), ["game.move", "proposal.resolved"]);
  assert.deepEqual(ownMove[1].payload, { proposalId: ownId, accept: false, reason: "superseded by a move" });
  // A resignation clears an open offer too, with its own reason.
  const res = state({}, { position: false });
  const resId = run(res, 0, { type: "propose", kind: "draw" }, 1000)[0].payload.proposalId;
  const ended = run(res, 1, { type: "resign" }, 2000);
  assert.deepEqual(ended.map((e) => e.type), ["proposal.resolved", "game.ended"]);
  assert.deepEqual(ended[0].payload, { proposalId: resId, accept: false, reason: "the game ended" });
  // The offer never reached a result, so the reason is the resignation's.
  assert.equal(m.result(res).reason, "resign");
});

test("an unanswered game offer lapses from tick, on a table with no clocks", () => {
  // `view` has advertised `lapsesAt` for every open offer, and `docs/protocol.md`
  // says an unanswered offer becomes `proposal.resolved {reason:"expired"}` on its
  // own stream. Nothing produced that row for a GAME offer: the module lapsed the
  // proposals in its own state only inside `tick`, and `tick` returned as soon as
  // it decided there was no clock to accrue. On a clockless table - the default,
  // and the kind where a draw offer is worth lapsing - the offer therefore stayed
  // in `projection.proposals` past its own `lapsesAt`, answerable forever, while
  // the projection said it had run out. The lapse now runs BEFORE the clock branch,
  // so it needs no clock, and the module does it: the offer lives in the game
  // state, and only this module can take it out.
  const st = state({}, { position: false });
  const id = run(st, 0, { type: "propose", kind: "draw" }, 0)[0].payload.proposalId;
  assert.deepEqual(m.view(st, "watcher", null).proposals.map((p) => p.lapsesAt), [60000]);
  // One millisecond short of `lapsesAt` the offer is still open, and still
  // answerable - the half of the rule a lapse test must not assume, because only
  // the lapse is allowed to close an offer before its deadline.
  assert.deepEqual(m.tick(st, 59999, null), []);
  assert.equal(m.view(st, "watcher", null).proposals.length, 1);
  const early = structuredClone(st);
  assert.ok(
    Array.isArray(m.apply(early, 1, { type: "respond", proposalId: id, accept: true }, 59999)),
    "the other seat may still answer at lapsesAt - 1 ms",
  );
  assert.equal(m.result(early).reason, "agreement");
  // The window the heartbeat necessarily leaves: `tick` runs once a second, so
  // between the instant an offer ran out and the instant its `proposal.resolved` row
  // exists the state still holds an offer the projection has already drawn as
  // expired. Answering inside that window is a refusal, not a draw - the log is
  // about to record the offer as having run out, and a game cannot end by agreement
  // on an offer that is over. Refusing also leaves the offer where `tick` can still
  // write its lapse, so the row always exists rather than silently never arriving.
  const windowed = structuredClone(st);
  const lateAnswer = m.apply(windowed, 1, { type: "respond", proposalId: id, accept: true }, 61000);
  assert.ok(!Array.isArray(lateAnswer), `an answer 1 s past lapsesAt was accepted: ${JSON.stringify(lateAnswer)}`);
  assert.equal(lateAnswer.code, "bad_command", "the code a client can switch on");
  assert.match(lateAnswer.message, /ran out 1 s ago/, "and a message that says which");
  assert.equal(m.result(windowed), null, "and refused means the game is still playing");
  assert.equal(windowed.proposals.length, 1, "the offer stays put for the tick to lapse it");

  // The instant it lapses: exactly `lapsesAt`, and nothing else is emitted.
  const before = structuredClone(st);
  const lived = structuredClone(st);
  const lapsed = m.tick(st, 60000, null);
  assert.deepEqual(lapsed, [{
    type: "proposal.resolved",
    payload: { proposalId: id, accept: false, reason: "expired", bySeat: 0 },
  }], "no clock.tick, because there is no clock");
  assert.deepEqual(st.proposals, []);
  assert.deepEqual(m.view(st, "watcher", null).proposals, [], "so the projection agrees with the lapse");
  assert.equal(m.result(st), null, "an expired offer is not a result");
  const afterLapse = structuredClone(st);
  refuse(st, 1, { type: "respond", proposalId: id, accept: true }, "bad_command", 61000);
  assert.ok(
    Array.isArray(m.apply(st, 1, { type: "propose", kind: "draw" }, 61000)),
    "and a seat may offer again once the old one is resolved",
  );

  // Fold equivalence, which is what makes logging the lapse safe: replaying this
  // one event onto the state that produced it lands on the state that resulted, so
  // a reconnect from a snapshot at the lapse sees the offer gone. `tickOnce` is
  // exactly this fold path (it folds the tick's events onto the slot's state), and
  // `loadGame` rebuilds a reloaded table from a snapshot plus the rows after it.
  // `fold` mutates the state it is given (that is how `tickOnce` and `loadGame` use
  // it), so the comparison needs a copy that was never folded into.
  let folded = lived;
  for (const e of lapsed) {
    folded = m.fold(folded, asStored([e])[0]);
  }
  assert.equal(stateDigest(folded), stateDigest(afterLapse), "fold(lapse) == the state the tick produced");
  assert.notEqual(stateDigest(folded), stateDigest(before), "and the lapse is a real change, not a no-op");
});

// -------------------------------------------------------------------------- resign

test("resign ends the game for the other seat and never for the resigner", () => {
  const st = state({}, { position: false });
  refuse(st, null, { type: "resign" }, "not_your_seat");
  const events = run(st, 1, { type: "resign" }, 1000);
  assert.deepEqual(events, [{
    type: "game.ended",
    payload: { reason: "resign", winnerSeat: 0, by: "black", ply: 0 },
  }]);
  assert.deepEqual(m.result(st), { reason: "resign", winnerSeat: 0, detail: { by: "black" } });
  assert.equal(m.view(st, "player", 0).status, "black resigns");
  assert.equal(m.view(st, "player", 1).status, "black resigns");

  // resign after some play carries the ply count, and seat 0 resigning flips the winner.
  const played = state({}, { position: false });
  playMoves(played, [[0, "e2", "e4"], [1, "e7", "e5"], [0, "g1", "f3"]]);
  const r0 = run(played, 0, { type: "resign" }, 0);
  assert.deepEqual(r0[0].payload, { reason: "resign", winnerSeat: 1, by: "white", ply: 3 });
});

// ---------------------------------------------------------------------------- fold

test("fold reproduces apply exactly from committed payloads, clocks included", () => {
  const line = [
    [0, "e2", "e4"], [1, "e7", "e5"], [0, "g1", "f3"], [1, "b8", "c6"],
    [0, "f1", "c4"], [1, "g8", "f6"], [0, "d2", "d3"], [1, "d7", "d6"],
    [0, "c1", "g5"],
  ];
  const live = m.init(TIMED_CONFIG);
  const committed = [];
  line.forEach(([seat, from, to], i) => {
    committed.push(...asStored(run(live, seat, { type: "move", from, to }, 2000 * (i + 1))));
  });
  assert.equal(m.result(live), null);
  assert.equal(live.ply, 9);

  // A fold from a fresh init over the stored payloads must land on the live
  // state: board, turn, rights, clocks, the accrual base, the repetition map and
  // the last-move marker. A fold that drifts turns a reconnect into another board.
  let folded = m.init(TIMED_CONFIG);
  for (const ev of committed) {
    folded = m.fold(folded, ev);
  }
  assert.equal(stateDigest(folded), stateDigest(live), "fold(all) != apply(all)");
  assert.deepEqual(folded.st.clocks, live.st.clocks, "the clocks come from the payloads, not the wall clock");
  assert.equal(folded.clockAtMs, live.clockAtMs, "and so does the accrual base");
  assert.deepEqual(folded.pos, live.pos);

  // Folding half the log lands on the state half-way, which is what a snapshot
  // at that point must have held; resuming the tail from there reaches the same
  // end state. That is exactly the reconnect path.
  const halfLive = m.init(TIMED_CONFIG);
  const halfCommitted = [];
  line.slice(0, 5).forEach(([seat, from, to], i) => {
    halfCommitted.push(...asStored(run(halfLive, seat, { type: "move", from, to }, 2000 * (i + 1))));
  });
  let halfFolded = m.init(TIMED_CONFIG);
  for (const ev of halfCommitted) {
    halfFolded = m.fold(halfFolded, ev);
  }
  assert.equal(stateDigest(halfFolded), stateDigest(halfLive), "fold(first half) != live(first half)");
  let resumed = halfFolded;
  for (const ev of committed.slice(halfCommitted.length)) {
    resumed = m.fold(resumed, ev);
  }
  assert.equal(stateDigest(resumed), stateDigest(live), "fold(snapshot)+fold(tail) == fold(all)");

  // The fold ignores table-level events rather than stopping at them, because
  // the game log and the table log are interleaved by the actor.
  const fresh = stateDigest(m.init(TIMED_CONFIG));
  for (const ev of [{ type: "seat.claimed", payload: { seat: 0 } },
                   { type: "presence.joined", payload: {} },
                   { type: "table.created", payload: { tableId: "ABCDEFGH" } }]) {
    assert.equal(stateDigest(m.fold(m.init(TIMED_CONFIG), ev)), fresh, ev.type);
  }
});

test("fold replays every end reason to the verdict and board the live state holds", () => {
  // The payloads travel through the database as JSON, so an `undefined`-valued
  // key in a payload or a detail object does not survive the round trip. Compare
  // the shapes a client actually sees after a reload, not the in-memory objects.
  const wireNorm = (v) => JSON.parse(JSON.stringify(v));
  const mk = {
    mate: () => state({}, { position: false }),
    stalemate: () => state({ h8: "king-black", f7: "king-white", g5: "queen-white" }),
    resign: () => state({}, { position: false }),
    agreement: () => state({}, { position: false }),
    timeout: () => state({}, { position: false, clock: { wMs: 5000, bMs: 5000 } }),
    threefold: () => state({}, { position: false }),
    fiftyMove: () => state({ a1: "king-white", a8: "king-black", c1: "rook-white", c8: "bishop-black" }, { halfmove: 99, fullmove: 80 }),
  };
  const drive = {
    mate: (st) => {
      const events = playMoves(st, [[0, "f2", "f3"], [1, "e7", "e5"], [0, "g2", "g4"]]);
      return events.concat(run(st, 1, { type: "move", from: "d8", to: "h4" }, 0));
    },
    stalemate: (st) => run(st, 0, { type: "move", from: "g5", to: "g6" }, 0),
    resign: (st) => run(st, 1, { type: "resign" }, 0),
    agreement: (st) => {
      const id = run(st, 0, { type: "propose", kind: "draw" }, 1000)[0].payload.proposalId;
      return run(st, 1, { type: "respond", proposalId: id, accept: true }, 1200);
    },
    timeout: (st) => run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000).concat(m.tick(st, 9000, null)),
    threefold: (st) => {
      const events = [];
      for (let i = 0; i < 2; i++) {
        for (const [seat, from, to] of [[0, "g1", "f3"], [1, "b8", "c6"], [0, "f3", "g1"], [1, "c6", "b8"]]) {
          events.push(...run(st, seat, { type: "move", from, to }, 0));
        }
      }
      return events;
    },
    fiftyMove: (st) => run(st, 0, { type: "move", from: "c1", to: "d1" }, 0),
  };
  const expectedStatus = {
    mate: "checkmate - black wins",
    stalemate: "stalemate - draw",
    resign: "black resigns",
    agreement: "draw by agreement",
    threefold: "draw by threefold repetition",
    fiftyMove: "draw by the fifty-move rule",
    // The fold rebuilds `result.detail` from the payload for every reason, so a
    // reloaded table names the side that flagged exactly as the live one does.
    timeout: "black flags on time",
  };
  for (const reason of Object.keys(drive)) {
    const live = mk[reason]();
    const events = asStored(drive[reason](live));
    const got = m.result(live);
    assert.ok(got, `${reason} did not end the live game`);
    assert.equal(got.reason, reason);

    let folded = mk[reason]();
    for (const ev of events) folded = m.fold(folded, ev);
    const gotFolded = m.result(folded);
    assert.ok(gotFolded, `fold(${reason}) produced no verdict`);
    assert.equal(gotFolded.reason, reason, `fold(${reason}) reason`);
    assert.equal(gotFolded.winnerSeat, got.winnerSeat, `fold(${reason}) winnerSeat`);
    // The verdict a viewer acts on is `reason` + `winnerSeat` (that is what the
    // status line and the score read), and those round-trip for every reason.
    // `detail` survives only where the payload names it, so it is asserted
    // separately per reason below rather than lumped in here.
    const foldedView = wireNorm(m.view(folded, "watcher", null).result);
    assert.deepEqual({ reason: foldedView.reason, winnerSeat: foldedView.winnerSeat },
      { reason: got.reason, winnerSeat: got.winnerSeat }, `fold(${reason}) projection verdict`);
    assert.equal(m.view(folded, "watcher", null).status, expectedStatus[reason], `fold(${reason}) status line`);
    // The state a snapshot holds must equal the live state at the same seq on
    // EVERY field: the payload carries each verdict's own detail fields, so a
    // fold has nothing left to lose. The clocks and the accrual base are then
    // asserted on their own too, rather than blanked out of the comparison.
    assert.equal(stateDigest(folded), stateDigest(live),
      `fold(${reason}): the board, ply, turn, clocks, repetition map, proposals and verdict must match`);
    assert.deepEqual(folded.st.clocks, live.st.clocks, `fold(${reason}) clocks`);
    assert.equal(folded.clockAtMs, live.clockAtMs, `fold(${reason}) accrual base`);
    assert.deepEqual(wireNorm(m.view(folded, "watcher", null).result), wireNorm(m.result(live)),
      `fold(${reason}) projection result, detail included`);
    assert.deepEqual(m.view(folded, "watcher", null).legalTargets, [], reason);
  }

  // Which detail keys a fold can rebuild is decided by the payload shape, so it
  // is asserted per reason rather than left to a "should be fine" assumption:
  // every reason's payload names its own detail fields, so every detail survives.
  const detailAfter = (reason) => {
    const st = mk[reason]();
    const events = asStored(drive[reason](st));
    let folded = mk[reason]();
    for (const ev of events) folded = m.fold(folded, ev);
    return { live: wireNorm(m.result(st).detail), folded: wireNorm(m.result(folded).detail) };
  };

  // The tick that flags a clock writes the flagged clocks back into the state it
  // returns, so the state a snapshot holds at that seq and a client's fold of the
  // very events that same commit emitted are the same state: a flagged clock reads
  // 0 ms from both the snapshot and the fold, and the status line names the side.
  const liveT = mk.timeout();
  const evT = asStored(drive.timeout(liveT));
  let foldT = mk.timeout();
  for (const e of evT) foldT = m.fold(foldT, e);
  assert.deepEqual(liveT.st.clocks, { w: 5000, b: 0 }, "the persisted state holds the flagged clocks");
  assert.equal(liveT.clockAtMs, 9000);
  assert.deepEqual(m.view(liveT, "watcher", null).clocks, { w: 5000, b: 0 },
    "so a reconnect from the snapshot shows the flag, not the pre-flag time");
  assert.deepEqual(foldT.st.clocks, { w: 5000, b: 0 }, "and so does the fold of the same events");
  assert.equal(foldT.clockAtMs, 9000);
  assert.deepEqual(m.view(foldT, "watcher", null).clocks, { w: 5000, b: 0 });
  assert.deepEqual(m.view(foldT, "watcher", null).status, m.view(liveT, "watcher", null).status,
    "the status line a reloaded table paints is the live one's");
  const foldVerdict = m.view(foldT, "watcher", null).result;
  const liveVerdict = m.view(liveT, "watcher", null).result;
  assert.deepEqual({ reason: foldVerdict.reason, winnerSeat: foldVerdict.winnerSeat },
    { reason: liveVerdict.reason, winnerSeat: liveVerdict.winnerSeat }, "the flag verdict round-trips");
  for (const reason of ["mate", "stalemate", "resign", "agreement", "timeout", "threefold", "fiftyMove"]) {
    const { live, folded } = detailAfter(reason);
    assert.ok(Object.keys(live).length > 0, `${reason} live detail`);
    assert.deepEqual(folded, live, `fold(${reason}) detail`);
  }

  // A proposal event alone folds to an open offer, at the id the payload named,
  // and resolving it closes it again.
  const agreed = mk.agreement();
  const offerEvents = run(agreed, 0, { type: "propose", kind: "draw" }, 1000);
  const acceptEvents = asStored(run(agreed, 1, {
    type: "respond", proposalId: offerEvents[0].payload.proposalId, accept: true,
  }, 1200));
  let foldP = mk.agreement();
  foldP = m.fold(foldP, asStored(offerEvents)[0]);
  assert.equal(foldP.proposals.length, 1);
  assert.equal(foldP.proposals[0].id, offerEvents[0].payload.proposalId);
  assert.deepEqual(m.view(foldP, "player", 1).proposals[0].kind, "draw");
  assert.equal(m.view(foldP, "player", 1).proposals[0].mine, false, "the folder sees the offer as the other seat's");
  foldP = m.fold(foldP, acceptEvents[0]);
  assert.equal(foldP.proposals.length, 0);
});

test("a folded clock.tick restores the exact clocks and the accrual base", () => {
  const config = { ...TIMED_CONFIG, clock: { wMs: 9000, bMs: 9000 } };
  const live = m.init(config);
  const moveEvents = asStored(run(live, 0, { type: "move", from: "e2", to: "e4" }, 1000));
  const tick1 = asStored(m.tick(live, 4000, null));
  assert.deepEqual(tick1.map((e) => e.type), ["clock.tick"]);
  const tick2 = asStored(m.tick(live, 6000, null));
  assert.deepEqual(tick2.map((e) => e.type), ["clock.tick"]);

  let folded = m.init(config);
  for (const ev of [...moveEvents, ...tick1, ...tick2]) folded = m.fold(folded, ev);
  assert.deepEqual(folded.st.clocks, live.st.clocks);
  assert.equal(folded.clockAtMs, live.clockAtMs);

  // Folding a SUBSET of ticks cannot lose time, because each one is absolute
  // (ms left, plus the ms it was true at): skipping the intermediate tick and
  // applying only the last lands on the same clocks.
  let skipped = m.init(config);
  for (const ev of [...moveEvents, ...tick2]) skipped = m.fold(skipped, ev);
  assert.deepEqual(skipped.st.clocks, live.st.clocks, "a throttled stream loses no time");
  assert.equal(skipped.clockAtMs, live.clockAtMs);

  // And a tick event carries no move, so folding it does not advance the ply or
  // the repetition map: it is a display frame, not a ply.
  const plyBefore = m.init(config).ply;
  const onlyTicks = m.fold(m.fold(m.init(config), tick1[0]), tick2[0]);
  assert.equal(onlyTicks.ply, plyBefore);
  assert.deepEqual(Object.keys(onlyTicks.pos).length, 1);
});

// ----------------------------------------------------------------------- result

test("result is null until something ends the game, then names a reason and a seat", () => {
  const playing = state({}, { position: false });
  assert.equal(m.result(playing), null);
  playMoves(playing, [[0, "e2", "e4"], [1, "e7", "e5"]]);
  assert.equal(m.result(playing), null);

  const drive = {
    mate: (st) => {
      playMoves(st, [[0, "f2", "f3"], [1, "e7", "e5"], [0, "g2", "g4"]]);
      run(st, 1, { type: "move", from: "d8", to: "h4" }, 0);
    },
    stalemate: (st) => run(st, 0, { type: "move", from: "g5", to: "g6" }, 0),
    resign: (st) => run(st, 0, { type: "resign" }, 0),
    agreement: (st) => {
      const id = run(st, 0, { type: "propose", kind: "draw" }, 0)[0].payload.proposalId;
      run(st, 1, { type: "respond", proposalId: id, accept: true }, 0);
    },
    timeout: (st) => {
      run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000);
      m.tick(st, 9000, null);
    },
    threefold: (st) => {
      for (let i = 0; i < 2; i++) {
        for (const [seat, from, to] of [[0, "g1", "f3"], [1, "b8", "c6"], [0, "f3", "g1"], [1, "c6", "b8"]]) {
          run(st, seat, { type: "move", from, to }, 0);
        }
      }
    },
    fiftyMove: (st) => run(st, 0, { type: "move", from: "c1", to: "d1" }, 0),
  };
  const expectedWinner = {
    mate: 1, stalemate: null, resign: 1, agreement: null, timeout: 0, threefold: null, fiftyMove: null,
  };
  for (const reason of Object.keys(drive)) {
    const st =
      reason === "stalemate"
        ? state({ h8: "king-black", f7: "king-white", g5: "queen-white" })
        : reason === "fiftyMove"
          ? state({ a1: "king-white", a8: "king-black", c1: "rook-white", c8: "bishop-black" }, { halfmove: 99, fullmove: 80 })
          : state({}, { position: false, clock: reason === "timeout" ? { wMs: 5000, bMs: 5000 } : null });
    drive[reason](st);
    const got = m.result(st);
    assert.ok(got, `${reason} did not end the game`);
    assert.equal(got.reason, reason, JSON.stringify(got));
    assert.equal(got.winnerSeat, expectedWinner[reason], `${reason}: ${JSON.stringify(got)}`);
    // Winner is a seat (0, 1) or null for a draw, never a colour or -1.
    assert.ok(got.winnerSeat === null || got.winnerSeat === 0 || got.winnerSeat === 1);
    assert.ok(got.detail, `${reason} carries no detail`);
    // Every end reason the module can award renders a status line and no dots.
    assert.notEqual(m.view(st, "watcher", null).status, "spectator", reason);
    assert.deepEqual(m.view(st, "watcher", null).legalTargets, [], reason);
    // And the reason is not a module error code, so a client's switch on
    // `ack.code` never has to read a verdict.
    assert.equal(registry.MODULE_ERROR_CODES.includes(got.reason), false, reason);
  }

  // A position that is ALREADY stalemate at `init` is not a result: a verdict
  // arrives on the ply that creates it, so a game whose start position is
  // terminal plays on until somebody moves. Asserted as-measured.
  const terminalStart = state({ h8: "king-black", f7: "king-white", g6: "queen-white" }, { turn: "black" });
  assert.equal(rules.classifyEnd(terminalStart.st).kind, "stalemate", "the rule knows");
  assert.equal(m.result(terminalStart), null, "the module awards it on a move, so init alone does not end it");
  assert.deepEqual(m.view(terminalStart, "watcher", null).legalTargets, [], "black has no legal move in it");
  assert.equal(m.view(terminalStart, "watcher", null).check, false, "and is not in check");
  assert.equal(
    refuse(terminalStart, 1, { type: "move", from: "h8", to: "h7" }, "illegal_move").message,
    "h8 to h7 is not a legal target",
  );
});
