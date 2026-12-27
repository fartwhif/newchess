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

import test from "node:test";
import assert from "node:assert/strict";

import * as registry from "../dist/games/index.js";
// The composition-root leaf is what puts chess INTO the registry; requiring
// games/index alone is an empty registry by design.
import "../dist/games/chess.js";
import * as chess from "../dist/chess/module.js";
import * as rules from "../dist/chess/rules.js";
import * as fen from "../dist/chess/fen.js";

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

test("the registry resolves chess, and lists the variants chess ships", () => {
  assert.equal(registry.getModule("chess"), m, "the leaf registered the module");
  // F1 added `dark`, so this pins the registry's own inventory: the variants the
  // module declares, and no module it does not have.
  assert.deepEqual(registry.listModules(), [{ id: "chess", variants: { standard: "Standard", dark: "Dark" } }]);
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
  assert.deepEqual(m.variants, { standard: "Standard", dark: "Dark" });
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
  // A bank is two numbers or none; one chair with no clock is a typo, not a handicap.
  [{ clock: { wMs: 100 } }, "both be set or both absent"],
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

  // A fractional bank is a typo, not a truncation: refusing it is what stops
  // `Math.trunc` from seating a table at zero (see the sub-ms test below).
  const timed = m.init({ clock: { wMs: 5000, bMs: 3000 }, nowMs: 42 });
  assert.deepEqual(timed.st.clocks, { w: 5000, b: 3000 }, "whole-ms banks pass through");
  assert.equal(timed.clockAtMs, 42, "nowMs is the instant the clocks were true at");
  const frac = m.init({ clock: { wMs: 5000.9, bMs: 3000 }, nowMs: 42 });
  assert.ok("code" in frac, "a fractional bank is refused");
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
  refuse(st, 0, { type: "move" }, "bad_command");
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
    "epTarget", "fide", "from", "from2", "fullmove", "halfmove", "mate", "piece",
    "ply", "posKey", "promotes", "san", "seat", "stalemate", "to", "to2", "uci",
  ]);
  assert.equal(p.ply, 1);
  assert.equal(p.seat, 0, "the seat, not the colour: the platform does not know colours");
  assert.equal(p.san, "e4");
  assert.equal(p.fide, "e2e4");
  assert.equal(p.uci, "e2e4");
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
  assert.equal(JSON.parse(JSON.stringify(p)).san, "e4", "the payload is plain JSON");
});

test("move commands accept SAN, FIDE and UCI as distinct input forms", () => {
  const cases = [
    [{ type: "move", san: "Nf3" }, "g1", "f3", "knight-white"],
    [{ type: "move", san: "Ng1f3" }, "g1", "f3", "knight-white"],
    [{ type: "move", fide: "Ng1f3" }, "g1", "f3", "knight-white"],
    [{ type: "move", fide: "g1f3" }, "g1", "f3", "knight-white"],
    [{ type: "move", uci: "g1f3" }, "g1", "f3", "knight-white"],
  ];
  for (const [cmd, from, to, piece] of cases) {
    const st = state({}, { position: false });
    const p = run(st, 0, cmd, 0)[0].payload;
    assert.equal(p.from, from);
    assert.equal(p.to, to);
    assert.equal(p.piece, piece);
  }
  const mixed = state({}, { position: false });
  refuse(mixed, 0, { type: "move", san: "Nf3", uci: "g1f3" }, "bad_command");
  refuse(mixed, 0, { type: "move", from: "g1", to: "f3", san: "Nf3" }, "bad_command");
});

test("text promotion commands preserve the chosen piece", () => {
  for (const [field, text] of [["san", "e8=N"], ["fide", "e7e8N"], ["uci", "e7e8n"]]) {
    const p = run(freshPromo(), 0, { type: "move", [field]: text }, 0)[0].payload;
    assert.equal(p.piece, "knight-white", `${field}:${text}`);
    assert.equal(p.san, "e8=N");
    assert.equal(p.fide, "e7e8N");
    assert.equal(p.uci, "e7e8n");
  }
  refuse(freshPromo(), 0, { type: "move", uci: "e8=N" }, "illegal_move");
  refuse(freshPromo(), 0, { type: "move", uci: "e7e8" }, "bad_promotion");
});

test("castle, en passant and promotion payloads name both pieces and both squares", () => {
  const castle = state(
    { a1: "rook-white", h1: "rook-white", e1: "king-white", a8: "rook-black", h8: "rook-black", e8: "king-black" },
    { castling: "KQkq" },
  );
  const cs = run(castle, 0, { type: "move", from: "e1", to: "g1" }, 0)[0].payload;
  assert.equal(cs.castle, true);
  assert.equal(cs.san, "O-O");
  assert.equal(cs.fide, "0-0");
  assert.equal(cs.uci, "e1g1");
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
  assert.equal(pp.san, "e8=N");
  assert.equal(pp.fide, "e7e8N");
  assert.equal(pp.uci, "e7e8n");
  assert.equal(pp.captures, false);
  // A black pawn promotes on rank 1, which is also the capture-promotion case:
  // the captured piece sits ON the promotion square, and `piece` names what
  // arrives, not what left.
  const captured = state({ e2: "pawn-black", d1: "knight-white", e1: "king-white", a8: "king-black" }, { turn: "black" });
  const cp = run(captured, 1, { type: "move", from: "e2", to: "d1", promoteTo: "N" }, 0)[0].payload;
  assert.equal(cp.piece, "knight-black", "the command chose a knight, so a knight is what lands");
  assert.equal(cp.promotes, true);
  assert.equal(cp.captures, true);
  // SAN names the arriving piece: knight promotion is `N`, never a king.
  assert.equal(cp.san, "exd1=N");
  assert.equal(cp.fide, "e2xd1N");
  assert.equal(cp.uci, "e2d1n");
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
  // promotion needs its own state, because the next ply belongs to black.
  const letters = { Q: ["queen-white", "e8=Q"], r: ["rook-white", "e8=R"], B: ["bishop-white", "e8=B"], n: ["knight-white", "e8=N"] };
  for (const [letter, [want, sanSuffix]] of Object.entries(letters)) {
    const promo = freshPromo();
    const pl = run(promo, 0, { type: "move", from: "e7", to: "e8", promoteTo: letter }, 0)[0].payload;
    assert.equal(pl.piece, want, `promoteTo ${JSON.stringify(letter)}`);
    assert.equal(pl.promotes, true);
    assert.equal(pl.san, sanSuffix);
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
    // F5/F6 gave every offer an `arg`; a draw's holds nothing, and the key travels.
    proposalId: offer[0].payload.proposalId, kind: "draw", bySeat: 1, openedAt: 6500, arg: undefined,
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
    ["captures", "castle", "ep", "fide", "from", "promotes", "san", "to", "uci"]);
  assert.deepEqual(mover.legalTargets.find((t) => t.uci === "e2e4"), {
    from: "e2", to: "e4", san: "e4", fide: "e2e4", uci: "e2e4", captures: false, ep: false, castle: false, promotes: false,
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
  assert.deepEqual(m.view(alive, "player", 1).lastMove, { from: "a5", to: "e5", san: "Re5+", fide: "Ra5e5+", uci: "a5e5", ply: 1 });
  assert.equal(m.view(alive, "player", 1).legalTargets.length,
    rules.legalMoves(alive.st, "black").length, "checked: the king's steps plus the rook's block");
  assert.equal(m.view(alive, "player", 1).legalTargets.every((t) => t.uci.startsWith("e8") || t.uci.startsWith("a8")),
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
  assert.deepEqual(opened[0].payload, { proposalId: id, kind: "draw", bySeat: 0, openedAt: 5000, arg: undefined });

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

test("the chess module offers draw, takeback, extend and shorten, and one open offer per side", () => {
  const st = state({}, { position: false });
  // F5 and F6 made `takeback`, `extend` and `shorten` real offers; these are the
  // kinds still refused, and the sentence names the four the module does accept.
  for (const kind of ["swapSides", "endSeries", "rematch"]) {
    const bad = refuse(st, 0, { type: "propose", kind }, "bad_command", 1000);
    assert.ok(bad.message.includes("takeback"), bad.message);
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

test("fold derives notation from legacy coordinate rows", () => {
  const live = m.init(START_CONFIG);
  const [event] = asStored(run(live, 0, { type: "move", from: "g1", to: "f3" }, 0));
  const { fide, uci, ...payload } = event.payload;
  const folded = m.fold(m.init(START_CONFIG), {
    ...event,
    payload: { ...payload, san: event.payload.uci },
  });
  assert.deepEqual(folded.lastMove, {
    from: "g1", to: "f3", san: "Nf3", fide: "Ng1f3", uci: "g1f3", ply: 1,
  });
  assert.deepEqual(folded.st.board, live.st.board);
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

// ------------------------------------------------------------------ F1 dark vision

/** A `dark` game from named squares: F1's variant is one flag on the fixture
 *  builder the standard tests use, so a vision test cannot be the wrong variant
 *  by accident. */
function darkState(pieces, opts) {
  const o = opts || {};
  return m.init({
    variant: "dark",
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

/** `view`'s `lit` for one viewer, sorted, so a failure names the square that
 *  differs instead of failing on an ordering nobody chose. */
function lit(st, role, seat) {
  const v = m.view(st, role, seat);
  assert.ok(Array.isArray(v.lit), "a dark projection carries lit");
  return v.lit.slice().sort();
}

test("a dark board's lit list: each piece class's own squares", () => {
  // Every name here is this engine's own geometry, measured from the shipped
  // `litSquares` rather than derived by hand, and recorded as the regression
  // baseline the plan asks for. The rule has two geometries because the pieces do:
  // a slider (rook, bishop, queen) walks a direction until something stands in it,
  // and a knight's or a king's offsets ARE the move - one step each, so each hop
  // names exactly one square and there is no "further along the line" to block.
  // A king's vision is therefore its eight neighbours plus its own square (9), NOT
  // a queen's 28: seeing as far as you may move is the same line for both, and a
  // king may move one step. Recorded because the 28-square answer is the one a
  // reader guesses from "rays are the legality geometry".
  assert.deepEqual(lit(darkState({ d4: "knight-white" }), "player", 0), [
    "b3", "b5", "c2", "c6", "d4", "e2", "e6", "f3", "f5",
  ], "a knight lights its own square and the eight squares it may jump to");
  assert.deepEqual(lit(darkState({ d4: "bishop-white" }), "player", 0), [
    "a1", "a7", "b2", "b6", "c3", "c5", "d4", "e3", "e5", "f2", "f6", "g1", "g7", "h8",
  ]);
  assert.deepEqual(lit(darkState({ d4: "rook-white" }), "player", 0), [
    "a4", "b4", "c4", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "e4", "f4", "g4", "h4",
  ]);
  assert.deepEqual(lit(darkState({ d4: "queen-white" }), "player", 0), [
    "a1", "a4", "a7", "b2", "b4", "b6", "c3", "c4", "c5", "d1", "d2", "d3", "d4", "d5",
    "d6", "d7", "d8", "e3", "e4", "e5", "f2", "f4", "f6", "g1", "g4", "g7", "h4", "h8",
  ]);
  const king = lit(darkState({ d4: "king-white" }), "player", 0);
  assert.deepEqual(king, ["c3", "c4", "c5", "d3", "d4", "d5", "e3", "e4", "e5"]);
  assert.equal(king.length, 9, "a king sees 9 squares, not a queen's 28");
  assert.deepEqual(lit(darkState({ d4: "king-black" }), "player", 1), king, "and the same for either colour");
});

test("a ray stops AT the first occupied square, and that square is visible", () => {
  // The spec's clause, in both directions and for both colours of blocker: the
  // piece sitting in the way IS seen (that is the point of a blocking ray) and the
  // square behind it is one the viewer has no evidence about - `null`, and never
  // an omitted key, because a client paints an absent square the way it paints an
  // empty one.
  const own = m.view(darkState({ a4: "rook-white", a6: "pawn-white" }), "player", 0);
  assert.equal(own.board.a6, "pawn-white", "the blocker's own square carries the piece wire");
  assert.equal(own.board.a7, null, "the square behind it is fog: null, not blank, not absent");
  assert.ok(!own.lit.includes("a7"), "and it is out of lit too");
  assert.equal(Object.keys(own.board).length, 64, "fog is a null key, so the map is still all 64 squares");
  assert.equal(own.board.b7, "blank", "the blocker's own capture square is known empty, which proves the blocker is being seen as a piece and not as a wall");

  const enemy = m.view(darkState({ a4: "rook-white", a6: "knight-black" }), "player", 0);
  assert.equal(enemy.board.a6, "knight-black", "an enemy piece in the way is visible");
  assert.equal(enemy.board.a7, null, "and the square behind it is not");

  // A knight's hops have nothing beyond them, so a blocker on a hop square changes
  // what that square SAYS and not how many are lit: the count is 9 either way, and
  // the difference is the piece wire on e6. Sliders are the ones the "stops at the
  // first occupied square" clause bites; both colours of blocker are covered above
  // and in the queen case below.
  const bare = lit(darkState({ d4: "knight-white" }), "player", 0);
  const hop = m.view(darkState({ d4: "knight-white", e6: "pawn-black" }), "player", 0);
  assert.deepEqual(hop.lit.slice().sort(), bare, "an enemy on a knight's hop square adds no fog");
  assert.equal(hop.board.e6, "pawn-black", "and that square carries the piece it holds");

  // Both blockers in one projection: an own pawn on the queen's d-file ray and an
  // enemy knight on its rank ray, so d7 (behind a friendly) and g4 (behind an
  // enemy) are both fog while the blockers themselves are known.
  const both = m.view(darkState({ d4: "queen-white", d6: "pawn-white", f4: "knight-black" }), "player", 0);
  assert.equal(both.board.d6, "pawn-white");
  assert.equal(both.board.f4, "knight-black");
  assert.equal(both.board.d7, null, "behind the own pawn: fog");
  assert.equal(both.board.g4, null, "behind the enemy knight: fog");
});

test("both pawn rays: the capture diagonals are visible, the square straight ahead is not", () => {
  // A pawn's rays are its two capture squares, whether or not anything stands on
  // them (the spec says so and `rules.ts`'s comment says so), and its forward
  // squares are NOT rays. That asymmetry is the pawn half of the variant and it is
  // what players argue about: "I could have taken it" is a claim about a square the
  // server did say was empty.
  const lone = m.view(darkState({ e4: "pawn-white" }), "player", 0);
  assert.deepEqual(lone.lit.slice().sort(), ["d5", "e4", "f5"]);
  assert.equal(lone.board.e5, null, "the pawn's own forward square is fog");
  assert.equal(lone.board.e3, null, "and the square behind the pawn, on the same file, is fog");
  assert.equal(lone.board.d5, "blank", "an empty capture square is blank, not null: the pawn knows it is empty");

  // A blocked pawn sees the same three squares, because the square ahead was never
  // a ray: the blocker is invisible to the piece it blocks.
  const blocked = m.view(darkState({ e4: "pawn-white", e5: "pawn-black" }), "player", 0);
  assert.deepEqual(blocked.lit.slice().sort(), ["d5", "e4", "f5"]);
  assert.equal(blocked.board.e5, null);

  // A capture square holding an enemy piece IS lit - it is a ray's first occupied
  // square - which is the case a player has to be able to trust before clicking.
  const capture = m.view(darkState({ e4: "pawn-white", d5: "knight-black" }), "player", 0);
  assert.equal(capture.board.d5, "knight-black");

  // The board's edge, and black's rays pointing DOWN: a pawn on the a-file has one
  // capture square, not two, and a black pawn's rays are the rank below it.
  assert.deepEqual(m.view(darkState({ a2: "pawn-white" }), "player", 0).lit.slice().sort(), ["a2", "b3"]);
  assert.deepEqual(m.view(darkState({ a7: "pawn-black" }), "player", 1).lit.slice().sort(), ["a7", "b6"]);
  assert.deepEqual(m.view(darkState({ h7: "pawn-black" }), "player", 1).lit.slice().sort(), ["g6", "h7"]);
});

test("the same dark state answers seat 0 and seat 1 with different boards", () => {
  // F1's whole promise, proved on one state: two views of one board must differ,
  // or the fog is decoration. The position is the standard start, so the lists are
  // the ones a player can reason about. Measured, and worth saying out loud: at the
  // standard start a side's vision is exactly its own back three RANKS - the two
  // knights' hops and the rank-2 pawns' capture diagonals cover rank 3 completely,
  // and every slider is blocked by its own rank-2 wall, so neither side sees a
  // single square in the middle of the board. 24 and 24, with an empty overlap.
  const st = darkState({}, { position: false });
  const white = m.view(st, "player", 0);
  const black = m.view(st, "player", 1);
  assert.deepEqual(white.lit.slice().sort(), [
    "a1", "a2", "a3", "b1", "b2", "b3", "c1", "c2", "c3", "d1", "d2", "d3", "e1", "e2",
    "e3", "f1", "f2", "f3", "g1", "g2", "g3", "h1", "h2", "h3",
  ]);
  assert.deepEqual(black.lit.slice().sort(), [
    "a6", "a7", "a8", "b6", "b7", "b8", "c6", "c7", "c8", "d6", "d7", "d8", "e6", "e7",
    "e8", "f6", "f7", "f8", "g6", "g7", "g8", "h6", "h7", "h8",
  ]);
  assert.notDeepEqual(white.lit, black.lit, "the two chairs do not see the same board");
  assert.deepEqual(white.lit.filter((sq) => black.lit.includes(sq)), [],
    "at the standard start there is no square either side can see");
  // A piece in the fog is `null` on that viewer's map, and every lit square carries
  // its wire: the board map and `lit` are one fact, not two answers that can drift.
  for (const [name, v] of [["white", white], ["black", black]]) {
    const known = Object.keys(v.board).filter((sq) => v.board[sq] !== null).sort();
    assert.deepEqual(known, v.lit.slice().sort(), `${name}'s board carries a piece exactly where lit says it can see`);
  }
  assert.equal(white.board.e2, "pawn-white", "your own pieces are on your board");
  // Measured: at the standard start white's rays reach no enemy piece at all, so
  // the whole enemy half of the board is fog on every one of its squares. What a
  // ray DOES buy - that a lit square is empty, and that the first occupied square
  // on it is visible - is the two tests above this one, with a rook's-ray fixture.
  assert.equal(white.board.d3, "blank", "a lit square carries its wire: rank 3 is empty, and white is told so");
  assert.equal(white.board.d7, null, "the enemy back rank is fog: white's rays stop at its own rank-2 wall");
  assert.equal(white.board.d4, null, "the fourth rank is fog to white");
  assert.equal(black.board.e5, null, "and it is fog to black too");
});

test("a dark watcher sees exactly the side to move, and follows it", () => {
  // The promise the tournament spec cares about: watching buys you nothing a player
  // did not have. "Exactly" is provable only against the mover's own projection,
  // so that is what is compared - board map, lit list, dots and all - before and
  // after a move, because a watcher who froze on white's eyes after white moved
  // would know more than the player now thinking.
  const st = darkState({ ...blankBoard() }, { position: false });
  const before = { mover: m.view(st, "player", 0), other: m.view(st, "player", 1), watcher: m.view(st, "watcher", null) };
  assert.deepEqual(before.watcher.lit, before.mover.lit, "while white is to move the watcher is white");
  assert.deepEqual(before.watcher.board, before.mover.board);
  assert.deepEqual(before.watcher.legalTargets, before.mover.legalTargets);
  assert.notDeepEqual(before.watcher.lit, before.other.lit);
  assert.equal(before.watcher.status, "spectator", "and it is still a spectator, not a seat");

  run(st, 0, { type: "move", from: "e2", to: "e4" }, 100);
  const after = { mover: m.view(st, "player", 1), other: m.view(st, "player", 0), watcher: m.view(st, "watcher", null) };
  assert.deepEqual(after.watcher.lit, after.mover.lit, "after white's move the watcher has black's eyes");
  assert.deepEqual(after.watcher.board, after.mover.board);
  assert.deepEqual(after.watcher.legalTargets, after.mover.legalTargets);
  // Vision is recomputed from where the pieces stand NOW - no cumulative memory,
  // which the spec calls load-bearing because it is what keeps a fold exact.
  // Measured after 1.e4: the square straight ahead of the moved pawn is still fog
  // (a pawn's rays are its capture diagonals, not its march), the square it now
  // attacks is lit and empty, and e3 - the square behind it - is lit too, by the
  // pawns still standing on d2 and f2, not by the pawn that used to stand on e2.
  assert.equal(after.other.board.e5, null, "the square straight ahead of a pawn is not lit by it");
  assert.equal(after.other.board.d5, "blank", "the square the moved pawn now attacks is lit, and empty");
  assert.equal(after.other.board.e3, "blank", "e3 is lit by d2 and f2, not by the pawn that left it");
  // An unclaimed seat is treated like a watcher: the mover's eyes, never a union.
  const unclaimed = m.view(st, "player", null);
  assert.deepEqual(unclaimed.lit, after.mover.lit, "a seat nobody sits in sees the mover's board");
});

test("an old v1 snapshot upgrades lastMove when replay context exists", () => {
  const st = state({}, { position: false });
  run(st, 0, { type: "move", from: "g1", to: "f3" }, 100);
  st.lastMove = { from: "g1", to: "f3", san: "g1f3", ply: 1 };
  const view = m.view(st, "watcher", null);
  assert.deepEqual(view.lastMove, {
    from: "g1", to: "f3", san: "Nf3", fide: "Ng1f3", uci: "g1f3", ply: 1,
  });
});

test("dark lastMove keeps SAN/FIDE with the player who made the move", () => {
  const st = darkState({}, { position: false });
  run(st, 0, { type: "move", from: "g1", to: "f3" }, 100);
  const white = m.view(st, "player", 0);
  const black = m.view(st, "player", 1);
  const watcher = m.view(st, "watcher", null);
  assert.equal(white.lastMove?.san, "Nf3");
  assert.equal(white.lastMove?.fide, "Ng1f3");
  for (const view of [black, watcher]) {
    assert.equal(view.lastMove?.san, null);
    assert.equal(view.lastMove?.fide, null);
    assert.equal(view.lastMove?.uci, "g1f3");
  }

  run(st, 1, { type: "resign" }, 200);
  assert.equal(m.view(st, "player", 0).lastMove?.san, "Nf3", "the mover keeps the notation after the end");
  for (const view of [m.view(st, "player", 1), m.view(st, "watcher", null)]) {
    assert.equal(view.lastMove?.san, null, "the projection's existing dark boundary is unchanged");
    assert.equal(view.lastMove?.fide, null);
    assert.equal(view.lastMove?.uci, "g1f3");
  }
});

test("dark tells check only to the mover and to watchers", () => {
  // A player told their OPPONENT is in check has been told where an attacker stands,
  // which is the information dark chess exists to withhold. `null` is the house's
  // word for "not telling you", never a quiet `false`, because `false` is a claim a
  // client would paint as "no check".
  const st = m.init({
    variant: "dark",
    seatColor: { 0: "white", 1: "black" },
    nowMs: 0,
    start: "3k4/8/8/R7/8/8/8/7K w - - 0 1",
  });
  const mv = run(st, 0, { type: "move", from: "a5", to: "a8" }, 500);
  assert.equal(mv[0].payload.check, true, "the row says the mover is in check");
  assert.equal(mv[0].payload.mate, false, "and it is check, not mate: black has three squares to step to");
  assert.equal(m.view(st, "player", 1).check, true, "black (to move) is told");
  assert.equal(m.view(st, "player", 0).check, null, "white (not to move) is told nothing");
  assert.equal(m.view(st, "watcher", null).check, true, "a watcher is told");
  assert.equal(m.view(st, "player", null).check, true, "an unclaimed seat gets the mover's eyes");
  assert.equal(m.view(st, "player", 1).status, "black to move - in check");
  assert.equal(m.view(st, "player", 0).status, "black to move", "the non-mover's status line says nothing about check");
  // The same rule for the dots: it is not your turn to aim, and in dark the mover's
  // targets are the mover's information. A watcher gets them, because a watcher has
  // the mover's eyes.
  assert.equal(m.view(st, "player", 1).legalTargets.length, 3);
  assert.deepEqual(m.view(st, "player", 0).legalTargets, []);
  assert.deepEqual(m.view(st, "watcher", null).legalTargets, m.view(st, "player", 1).legalTargets);
  // standard chess hides nothing, so every viewer is told, exactly as before F1.
  const lit_game = state({ d8: "king-black", a5: "rook-white", h1: "king-white" }, { turn: "white" });
  run(lit_game, 0, { type: "move", from: "a5", to: "a8" }, 500);
  assert.deepEqual([m.view(lit_game, "player", 1).check, m.view(lit_game, "player", 0).check, m.view(lit_game, "watcher", null).check], [true, true, true]);
});

test("a capture dot on an unlit square answers null, and a lit one answers the truth", () => {
  // `captures` is a claim about an occupant. On a square the viewer cannot see the
  // honest answer is "the server is not telling you" (`null`), because a `false`
  // there would be the server asserting the square is empty on the strength of a
  // ray it does not have. This is this engine's own reading, derived from the
  // geometry: `view` nulls `captures` exactly where the target is out of `lit`, so
  // a NON-capture onto an unlit square is null too - the pair below is the pair to
  // read, not the value alone.
  const FEN = "4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1";
  const dark = m.view(m.init({ variant: "dark", seatColor: { 0: "white", 1: "black" }, nowMs: 0, start: FEN }), "player", 0);
  const plain = m.view(state({ e8: "king-black", d5: "pawn-black", e4: "pawn-white", e1: "king-white" }), "player", 0);
  const dot = (v, from, to) => v.legalTargets.find((d) => d.from === from && d.to === to);
  assert.equal(dot(dark, "e4", "d5").captures, true, "d5 is lit, so the mover is told the pawn there is capturable");
  assert.equal(dot(dark, "e4", "e5").captures, null, "e5 is fog, so the server claims nothing about it");
  assert.equal(dot(plain, "e4", "d5").captures, true, "standard says the same thing about d5");
  assert.equal(dot(plain, "e4", "e5").captures, false, "and standard says false about e5: nothing is hidden there");
  assert.deepEqual(dark.lit.includes("e5"), false, "the null is about the square being unlit, not about the move");
  // `promotes` and `castle` stay whatever they were, because they name the mover's
  // own pieces and a mover always knows where its own pieces stand. A promotion off
  // a foggy square therefore still says what it promotes to.
  const promo = m.view(m.init({ variant: "dark", seatColor: { 0: "white", 1: "black" }, nowMs: 0, start: "7k/4P3/8/8/8/8/8/4K3 w - - 0 1" }), "player", 0);
  assert.deepEqual(promo.lit.includes("e8"), false, "the promotion square is fog");
  assert.equal(dot(promo, "e7", "e8").promotes, true, "and the dot still says it is a promotion");
  assert.equal(dot(promo, "e7", "e8").captures, null, "and it still claims nothing about the foggy square it lands on");
});

test("dark costs a viewer knowledge, not moves", () => {
  // The dot LIST is the same 20 entries for the dark start and the standard start:
  // fog hides what is on a square, it does not make the move unplayable. A client
  // that dropped unlit dots would be refusing clicks the server accepts, which is
  // the mistake `docs/spec-gap.md` records the platform already made about `hints`.
  const dark = m.view(darkState({}, { position: false }), "player", 0);
  const plain = m.view(state({}, { position: false }), "player", 0);
  assert.equal(dark.legalTargets.length, plain.legalTargets.length, "the same dots");
  assert.deepEqual(dark.legalTargets.map((d) => d.from + d.to), plain.legalTargets.map((d) => d.from + d.to));
  // And the nulls are exactly the eight double pushes, whose targets sit on the
  // fourth rank - the rank no white piece's ray reaches from the start. Every
  // single push lands on the third rank, which the pusher's own pawn lights.
  const nulled = dark.legalTargets.filter((d) => d.captures === null).map((d) => d.from + d.to).sort();
  assert.deepEqual(nulled, ["a2a4", "b2b4", "c2c4", "d2d4", "e2e4", "f2f4", "g2g4", "h2h4"]);
  assert.equal(dark.legalTargets.filter((d) => d.captures === false).length, 12, "the other twelve dots are known-empty");
});

test("standard chess's projection carries no lit key at all", () => {
  // `lit` is ABSENT for standard - not empty, not null - so a bank-only standard
  // table answers with the bytes it always did and any client can ask "is this game
  // foggy?" with one `Array.isArray` test instead of a list of variant names. The
  // `in` test is the assertion; a `null` here would be a different answer.
  const plain = state({ e4: "pawn-white", e1: "king-white", e8: "king-black" });
  for (const role of [["player", 0], ["player", 1], ["watcher", null], ["player", null]]) {
    const v = m.view(plain, role[0], role[1]);
    assert.equal("lit" in v, false, `${role[0]}/${role[1]}: no lit key on a standard projection`);
    assert.equal(Object.keys(v.board).length, 64, "and the board map is the whole board");
    assert.equal(v.board.e4, "pawn-white");
  }
  // The counterpart: dark ships `lit` for every role, including a watcher and an
  // unclaimed seat, so the client's one test never has to guess.
  const dark = darkState({ e4: "pawn-white", e1: "king-white", e8: "king-black" });
  for (const role of [["player", 0], ["player", 1], ["watcher", null], ["player", null]]) {
    assert.ok(Array.isArray(m.view(dark, role[0], role[1]).lit), `${role[0]}/${role[1]}: dark carries lit`);
  }
});

test("the module declares which variant hides information, and which fields it hides", () => {
  // `hidesInformation` is the platform's single read of "should this game's log be
  // redacted", so getting it wrong redacts a game that hides nothing (a standard
  // game's log rendered as fog) or leaks one that hides everything. Both directions
  // are asserted because both are a bug the wire would not notice.
  assert.equal(m.hidesInformation("dark"), true);
  assert.equal(m.hidesInformation("standard"), false);
  assert.equal(m.hidesInformation("atomic"), false, "a variant this module does not even have is not a hidden-information game");
  // `hiddenLogFields` names the keys the log read nulls. The kept set is a move's
  // skeleton - ply, at, from, to, from2, to2, halfmove, fullmove, clocks - which is
  // enough to follow a game and never enough to rebuild a board, so this list is
  // the boundary of the variant's safety and is pinned exactly, in the module's own
  // order. `restored` AND `pos` are both here because a takeback's checkpoint row
  // carries the same position twice: `restored` as a board map, `pos` as the
  // repetition map whose KEYS are themselves full position strings. Nulling one and
  // keeping the other would still hand a reader every position the game passed
  // through, each one named - so a one-key fix here would be a leak, not a tightening.
  assert.deepEqual(m.hiddenLogFields("dark"), [
    "piece", "san", "fide", "captures", "ep", "castle", "promotes", "double", "check", "mate",
    "stalemate", "posKey", "castling", "epTarget", "restored", "pos",
  ]);
  assert.deepEqual(m.hiddenLogFields("standard"), [], "a standard game's log is redacted by nothing");
  // The two lists are consistent with each other, because a field list on a variant
  // that hides nothing would be redaction of a game the flag says is open.
  for (const variant of ["standard", "dark"]) {
    assert.equal(m.hiddenLogFields(variant).length > 0, m.hidesInformation(variant),
      `${variant}: the flag and the field list agree`);
  }
});

// ---------------------------------------------------------------- F3 start position

/** `normalizeStart` as a vector table: the canonical string, or `code|message`. */
function startVector(text) {
  const out = m.normalizeStart(text);
  return "canonical" in out ? out.canonical : `${out.code}|${out.message}`;
}

test("normalizeStart writes the standard start from every spelling of it", () => {
  // `create` stores what this function returns and `init` reads it back with
  // `reparse`, so the normalized string is the one spelling a table's games, its
  // `table.created` row and its export file must all agree on. These are the
  // shapes a human actually pastes: the canonical six fields, the four-field form
  // another site hands you with the counters dropped, one with trailing whitespace
  // and a newline from a text box, and one with the board in upper case.
  const STANDARD = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const vectors = [
    STANDARD,
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0",
    "  rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1  \n",
    "\trnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1\n",
    // Castling rights in whatever order the site that wrote them chose: the
    // canonical string sorts them, so two spellings of one position become one row.
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w kqKQ - 0 1",
    // FEN letters are CASE, not decoration: lower-case is a black piece, upper is
    // white, so this is a real position - a white knight missing from b1, white
    // pawns already on rank 7, a black knight on c6 - spelled the way a study is.
    // Case IS the colour, so the canonical string carries it back exactly; an
    // all-caps board is not a spelling of the start, it is a board of 32 white
    // pieces, and that one is refused (below).
    "r1bqkbnr/Pppp1ppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  ];
  for (const text of vectors.slice(0, 6)) {
    assert.equal(startVector(text), STANDARD, JSON.stringify(text));
  }
  assert.equal(startVector(vectors[6]), vectors[6],
    "a mixed-case FEN is a real position, and its case is its colours, so the canonical spelling keeps it verbatim");
  // The pinned constant is the same string, spelled the same way: the module and
  // the reader must not have two answers for "the standard start".
  assert.equal(STANDARD, fen.STANDARD_START_FEN);
  assert.equal(startVector(fen.STANDARD_START_FEN), fen.STANDARD_START_FEN, "and it reads its own writing");
});

test("normalizeStart refuses a FEN that spells a position chess cannot be", () => {
  // The substance of the feature: the server owns the board, so a position nobody
  // can sit down and argue about must be refused at the door, with a sentence that
  // names the field it got wrong. Each of these is a FEN that PARSES as six fields
  // and is refused for a rules reason, and each refusal is asserted by the words
  // the door would show. This is this engine's own wording, pinned as a regression
  // baseline; the codes are the protocol's.
  const cases = [
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq4 - 0 1",
      'bad_config|start.castling must be "-" or a subset of KQkq (got "KQkq4")'],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR x KQkq - 0 1",
      'bad_config|start.turn must be w or b (got "x")'],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR W KQkq - 0 1",
      'bad_config|start.turn must be w or b (got "W")'],
    // An ep target must be a square a pawn of the side NOT to move just double-
    // pushed into: rank 6 for a white-to-move position, rank 3 for black's, with
    // the pushed pawn still standing behind it and the target itself empty.
    ["rnbqkbnr/ppp1pppp/8/3p4/8/8/PPPPPPPP/RNBQKBNR w KQkq e6 0 1",
      "bad_config|epTarget e6 cannot follow any last move (the square it names, or the square the pawn stood on behind it, is occupied)"],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq e3 0 1",
      "bad_config|epTarget e3 cannot follow any last move (the square it names, or the square the pawn stood on behind it, is occupied)"],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq e7 0 1",
      "bad_config|epTarget e7 cannot follow any last move (a white to move needs it on rank 6)"],
    ["4k3/8/8/8/8/8/8/4K3 b - c3 0 1",
      "bad_config|epTarget c3 cannot follow any last move"],
    ["rnbqkbnr/ppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "bad_config|rank 7 names 7 squares, not 8"],
    ["rnbqkbnr/pppppppp/8/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "bad_config|a FEN names 8 ranks (got 9)"],
    ["4k3/8/8/8/8/8/4K3 w - - 0 1", "bad_config|a FEN names 8 ranks (got 7)"],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBXR w KQkq - 0 1", 'bad_config|"X" is not a piece in rank 1'],
    ["4k3/8/8/8/8/8/8/4K3 w - - 0 1 x", "bad_config|a FEN has at most six fields (got 7)"],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq",
      "bad_config|a FEN needs four fields: the pieces, the side to move, castling rights and the ep target"],
    ["rnbqkbnr", "bad_config|a FEN needs four fields: the pieces, the side to move, castling rights and the ep target"],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKKNR w KQkq - 0 1", "bad_config|white has 2 kings"],
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQ1BNR w KQkq - 0 1", "bad_config|white has no king"],
    ["4k3/8/8/8/8/8/8/P3K3 w - - 0 1", "bad_config|a white pawn on a1 cannot exist"],
    ["3pK3/8/8/8/8/8/8/4k3 w - - 0 1", "bad_config|a black pawn on d8 cannot exist"],
    ["4k3/8/8/8/8/8/8/r3K3 w - - 0 1",
      "bad_config|white is to move but is in check - the move that got it there has to be in the game, not in the position"],
    ["4k3/8/8/8/8/8/8/4K3 w K - 0 1", "bad_config|white has kingside castling rights and no rook on h1"],
    ["4k3/8/8/8/8/8/8/4K3 w q - 0 1", "bad_config|black has queenside castling rights and no rook on a8"],
    ["3k4/8/8/8/8/8/8/r3R2K w KQkq - 0 1", "bad_config|white has kingside castling rights and no king on e1"],
    ["4k3/8/8/8/8/8/8/4K3 w - - 100 1", "bad_config|halfmove 100 is a drawn game already"],
    ["4k3/8/8/8/8/8/8/4K3 w - - 0 0", "bad_config|fullmove 0 is not a move number"],
    ["4k3/8/8/8/8/8/8/4K3 w - - -1 1", "bad_config|start.halfmove and start.fullmove must be whole numbers"],
    ["4k3/8/8/8/8/8/8/4K3 w - - 1e3 1", "bad_config|start.halfmove and start.fullmove must be whole numbers"],
    ["8/8/8/8/8/8/8/8 w - - 0 1", "bad_config|white has no king"],
    ["4k3/8/8/8/8/8/8/9 w - - 0 1", 'bad_config|"9" is not a piece in rank 1'],
    // Every piece spelled upper case is a WHITE piece: 32 whites, two of them kings.
    ["RNBQKBNR/PPPPPPPP/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "bad_config|white has 2 kings"],
  ];
  for (const [text, want] of cases) {
    assert.equal(startVector(text), want, JSON.stringify(text));
  }
  // Not-a-string inputs are the create body's own mistakes, and they answer with
  // the same code the door already knows.
  assert.equal(startVector(""), "bad_config|a FEN needs four fields: the pieces, the side to move, castling rights and the ep target");
  for (const notText of [null, undefined, 42, {}, []]) {
    assert.equal(startVector(notText), "bad_config|start must be a FEN string", JSON.stringify(notText));
  }
  // The empty string means "no start was given" at the wire layer (`init` treats an
  // empty `start` as absent), so it must not be a canonical position here either.
  assert.equal("canonical" in m.normalizeStart(""), false);
});

test("normalizeStart caps the field at the byte the door states", () => {
  // MAX_FEN_BYTES is 512 (fen.ts states the number and the reason: a full board is
  // 101 characters, so 512 is far more FEN than anybody needs and far less than a
  // paste accident). The cap is measured on the TRIMMED body, so the boundary is
  // asserted at 511/512/513 with the padding placed INSIDE the field - trailing
  // whitespace is gone before the length is read, which is why a padded paste of a
  // real FEN is accepted.
  const base = "4k3/8/8/8/8/8/8/4K3 w - - 0 1";
  const padTo = (n) => base.slice(0, 28) + " ".repeat(n - base.length) + base.slice(28);
  assert.equal(padTo(511).length, 511);
  assert.equal(padTo(512).length, 512);
  assert.equal(padTo(513).length, 513);
  assert.equal(startVector(padTo(511)), base, "511 is one character of padding inside the counters");
  assert.equal(startVector(padTo(512)), base, "512 is the cap, inclusive");
  assert.match(startVector(padTo(513)), /^bad_config\|a start position is at most 512 characters$/, "and 513 names 512");
  assert.equal(m.normalizeStart(base).canonical, base, "the unpadded body is 31 characters and canonical");
});

test("a legal non-standard position comes back in the canonical six-field spelling", () => {
  // The canonical string is the module's OWN writer's spelling (`positionOf` in
  // fen.ts, which the takeback row also uses), so these are this engine's own
  // numbers, recorded as the pinned round-trip: each input is a legal position,
  // each output is what the writer says about the same board.
  const vectors = [
    ["4k3/8/8/3p4/8/8/8/4K3 w - d6 0 1", "4k3/8/8/3p4/8/8/8/4K3 w - d6 0 1"],
    ["r3k2r/8/8/3p4/8/8/8/R3K2R w KQkq d6 17 44", "r3k2r/8/8/3p4/8/8/8/R3K2R w KQkq d6 17 44"],
    ["r1bqkbnr/pppppppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1", "r1bqkbnr/pppppppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1"],
    // A position a FEN spells that no game reached: kings on one edge, both rooks on
    // the other. Unreachable is not illegal, and the reader refuses none of these.
    ["6k1/5ppp/8/8/8/8/8/R6K w - - 0 1", "6k1/5ppp/8/8/8/8/8/R6K w - - 0 1"],
    // Counters dropped, castling spelled with only two of its four letters, and a
    // halfmove clock at the last number before the fifty-move rule bites.
    ["4k3/8/8/3p4/8/8/8/4K3 w - d6", "4k3/8/8/3p4/8/8/8/4K3 w - d6 0 1"],
    ["r3k2r/8/8/8/8/8/8/R3K2R w Kq - 0 44", "r3k2r/8/8/8/8/8/8/R3K2R w Kq - 0 44"],
    ["4k3/8/8/8/8/8/8/4K3 w - - 99 1", "4k3/8/8/8/8/8/8/4K3 w - - 99 1"],
    // The reader's own round-trip promise, asserted at the module boundary: read a
    // canonical string, write it again, get the same bytes.
    ["8/8/8/8/8/8/8/K6k b - - 99 1", "8/8/8/8/8/8/8/K6k b - - 99 1"],
  ];
  for (const [text, want] of vectors) {
    assert.equal(startVector(text), want, JSON.stringify(text));
    const out = m.normalizeStart(text);
    // And it survives the trip back through the reader `init` uses, unchanged: a
    // stored start is read verbatim, with no second opinion.
    assert.equal(startVector(out.canonical), out.canonical, `${text} is idempotent`);
  }
});

test("init honours a start config key, and outranks the position override", () => {
  // The table's chosen start is a table fact: every game of its series opens from
  // it, so `init` reads the stored string verbatim through `reparse` - a second
  // opinion about a FEN is how a table's games and its file could disagree. The
  // counters are part of the position, and so is the repetition key the start
  // establishes: a game that began on this board has already "seen" it once.
  const st = m.init({
    ...START_CONFIG,
    start: "r3k2r/8/8/3p4/8/8/8/R3K2R w KQkq d6 17 44",
  });
  assert.equal(st.st.turn, "white");
  assert.equal(st.st.castling, "KQkq");
  assert.equal(st.st.epTarget, "d6");
  assert.equal(st.st.halfmove, 17, "the halfmove clock is part of what was stored");
  assert.equal(st.st.fullmove, 44, "and so is the move number");
  assert.equal(st.st.board[28], "pawn-black", "d5 holds the pasted pawn (28 is d5 in the array this module's writer uses)");
  assert.equal(st.st.board[0], "rook-white", "a1 holds the pasted rook");
  assert.equal(st.ply, 0, "a start position is ply 0, not a played move");
  assert.equal(Object.keys(st.pos).length, 1, "and the start counts as its first occurrence");
  assert.deepEqual(Object.values(st.pos), [1]);
  assert.deepEqual(Object.keys(st.pos)[0], rules.positionString(st.st), "under the same key the rows write");

  // `start` wins over the `position` override because the override is a replay
  // artifact and `start` is the organizer's choice.
  const both = m.init({
    ...START_CONFIG,
    start: "4k3/8/8/8/8/8/8/4K3 w - - 0 1",
    position: { board: { ...blankBoard(), d4: "queen-white", e1: "king-white", e8: "king-black" }, turn: "white" },
  });
  assert.equal(both.st.board[27], "blank", "the override's queen is not on the board");
  assert.equal(both.st.board[32], "king-white", "the start position is what opened (32 is e1)");

  // A start string this server did not write is a corrupt row, not a position to
  // argue about, and the sentence says which. The test is "does `normalizeStart`
  // refuse it": these parse as six fields and fail for a rules reason, so no row of
  // this server's could ever have held them.
  // (the middle one is a square this server's writer could never have put in that
  // slot: `e9` is off the board, so the row does not read at all - that is the
  // difference between a corrupt row and a legal position a table chose.)
  for (const bad of ["junk", "4k3/8/8/8/8/8/8/4K3 w - e9 0 1", "4k3/8/8/8/8/8/8/4K3 w - - 0 1 x"]) {
    const out = m.init({ ...START_CONFIG, start: bad });
    assert.ok(registry.isModuleError(out), JSON.stringify(bad));
    assert.equal(out.code, "bad_config");
    assert.equal(out.message, "the stored start position is not one this server wrote");
  }

  // And the deliberate other way round: a position that is LEGAL but could not have
  // been reached from the standard start is stored and read back untouched. Measured
  // - an ep target on rank 6 with the counters at 0 and 1 is unreachable (no pawn has
  // double-pushed in move 1) but legal, so `init` keeps it. The server audits the
  // position, never its history, which is the F3 decision the door hint states.
  const odd = m.init({ ...START_CONFIG, start: "4k3/8/8/8/8/8/8/4K3 w - h6 0 1" });
  assert.equal(odd.st.epTarget, "h6", "an unreachable-but-legal start is played, not refused");
  assert.equal(m.view(odd, "watcher", null).epTarget, "h6");
  // An empty string is "no start given" (the actor stores null for a standard
  // table), and a non-string is ignored rather than fatal, exactly as the other
  // config keys behave.
  assert.equal(m.init({ ...START_CONFIG, start: "" }).st.board[0], "rook-white");
  assert.equal(m.init({ ...START_CONFIG, start: 42 }).st.board[0], "rook-white");
});

test("a game played from a pasted mate-in-one reaches mate on ply 1", () => {
  // The feature's proof, end to end and with no HTTP: a position somebody pasted
  // opens the game, one move ends it, and the verdict travels in the row the log
  // keeps. The position is the oldest mate-in-one there is - a rook to the back
  // rank with the black king boxed in by its own pawns - so `a1a8` is the only
  // move a reader would try, and ply 1 is the number the spec names.
  const st = m.init({ ...START_CONFIG, start: "6k1/5ppp/8/8/8/8/8/R6K w - - 0 1" });
  const events = run(st, 0, { type: "move", from: "a1", to: "a8" }, 500);
  assert.deepEqual(events.map((e) => e.type), ["game.move", "game.ended"]);
  assert.equal(events[0].payload.ply, 1);
  assert.equal(events[0].payload.check, true);
  assert.equal(events[0].payload.mate, true);
  assert.equal(events[0].payload.san, "Ra8#");
  assert.equal(events[0].payload.fide, "Ra1a8#");
  assert.equal(events[0].payload.uci, "a1a8");
  assert.equal(events[1].payload.reason, "mate");
  assert.equal(events[1].payload.winnerSeat, 0);
  assert.deepEqual(m.result(st), { reason: "mate", winnerSeat: 0, detail: { winner: "white" } });
  assert.equal(m.view(st, "watcher", null).status, "checkmate - white wins");
  // A start position is a position, so the rules that read it are the ordinary
  // ones: black's pawns on f7/g7/h7 are what make a8 mate, and the ply after a
  // mated position refuses play like any finished game does.
  refuse(st, 1, { type: "move", from: "g8", to: "h8" }, "game_over");
  refuse(st, 0, { type: "propose", kind: "takeback", arg: { plies: 1 } }, "game_over", 1000);
  // And in dark, the same pasted position is the same game: fog changes what a
  // viewer is told, never what the position is.
  const dark = m.init({ variant: "dark", seatColor: { 0: "white", 1: "black" }, nowMs: 0, start: "6k1/5ppp/8/8/8/8/8/R6K w - - 0 1" });
  const dmv = run(dark, 0, { type: "move", from: "a1", to: "a8" }, 500);
  assert.equal(dmv[1].payload.reason, "mate", "dark mates on the same move");
  // Measured: fog hides the attacker, never the verdict. The mated seat is told it
  // is mated, told the winner, and is in check - and the square the mate came from
  // is still fog, because no black piece's ray reaches a1 to a8.
  assert.equal(m.view(dark, "player", 1).status, "checkmate - white wins", "the mated seat is told, in dark too");
  assert.equal(m.view(dark, "player", 1).check, true, "and told it is check");
  assert.equal(m.view(dark, "player", 1).board.a8, null, "but the rook that mated it is fog");
  assert.deepEqual(m.view(dark, "player", 1).legalTargets, [], "with no dot to aim");
  assert.equal(m.view(dark, "watcher", null).status, "checkmate - white wins", "and the watcher agrees");
});

// ------------------------------------------------------------------ F5 takeback

/** Play [from,to] pairs as the seat whose colour is to move, 1000 ms apart. The
 *  takeback tests need a real game, not a hand-built state, because an undo is
 *  defined against the plies a game actually played. */
function playLine(st, line, startMs) {
  let at = startMs ?? 0;
  for (const [from, to] of line) {
    const seat = st.st.turn === "white" ? 0 : 1;
    at += 1000;
    run(st, seat, { type: "move", from, to }, at);
  }
  return at;
}

/** Offer, from the seat named, and return the offer's own row. */
function offer(st, seat, kind, arg, at) {
  return run(st, seat, { type: "propose", kind, ...(arg === undefined ? {} : { arg }) }, at)[0].payload;
}

test("an accepted takeback writes one game.undone row holding the position it erased", () => {
  // F5's decision, stated in the spec because it is the one that makes the log
  // honest: the log GROWS. A takeback is a checkpoint row, not an edit, so the row
  // has to carry everything a re-fold needs to land on the same board - board,
  // turn, castling rights, the ep square, both counters, and the repetition map -
  // in exactly the shape `init`'s position override takes. The fixture is a pasted
  // position whose every field a plain "restore the board" fold would lose: castling
  // rights that two rook moves then erase, an ep target that the first move clears,
  // and counters that are 17 and 44 rather than 0 and 1.
  const st = m.init({
    ...START_CONFIG,
    start: "r3k2r/8/8/3p4/8/8/8/R3K2R w KQkq d6 17 44",
  });
  assert.equal(st.st.castling, "KQkq");
  const plies = playLine(st, [["a1", "a2"], ["a8", "a7"]], 0);
  assert.equal(plies, 2000);
  assert.equal(st.ply, 2);
  // The plies the undo must undo, as the rows recorded them: each rook leaving its
  // home square took its side's queenside right, and the ep target died with the
  // first non-double-push.
  assert.equal(st.st.castling, "Kk", "a1a2 took white's Q right and a8a7 took black's q right");
  assert.equal(st.st.epTarget, null, "the ep target is gone");
  assert.equal(st.st.halfmove, 19, "17 + 2 quiet moves");
  assert.equal(st.st.fullmove, 45, "and the move number rolled after black's reply");
  const before = Object.entries(st.pos);
  assert.equal(before.length, 3, "start, after ply 1, after ply 2");

  const opened = offer(st, 1, "takeback", { plies: 2 }, 3000);
  assert.equal(opened.kind, "takeback");
  assert.match(opened.proposalId, /^[0-9a-z]{7}$/);
  assert.deepEqual(opened.arg, { plies: 2 }, "the offer carries the ply count, so the answerer consents to a number");
  assert.deepEqual(m.view(st, "watcher", null).proposals[0].arg, { plies: 2 }, "and the projection echoes it");

  const events = run(st, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, 3500);
  assert.deepEqual(events.map((e) => e.type), ["proposal.resolved", "game.undone"], "one row, on the game stream");
  const p = events[1].payload;
  assert.deepEqual(Object.keys(p).sort(), ["bySeat", "clockAtMs", "clocks", "ply", "pos", "restored", "taken"],
    "the payload is the spec's field list, no more (the position rides in `restored`, not in a second `board`)");
  assert.equal(p.taken, 2);
  assert.equal(p.ply, 0, "the ply counter after the undo, not the number undone");
  assert.equal(p.bySeat, 0, "the answerer owns the row, like every accepted offer");
  assert.equal(p.restored.turn, "white");
  assert.equal(p.restored.castling, "KQkq", "both sides' rights are back, which no board-only restore could say");
  assert.equal(p.restored.epTarget, "d6", "and so is the ep square");
  assert.equal(p.restored.halfmove, 17);
  assert.equal(p.restored.fullmove, 44);
  assert.equal(p.restored.board.a1, "rook-white");
  assert.equal(p.restored.board.a8, "rook-black");
  assert.equal(p.restored.board.e2, "blank", "and the square a1 vacated is blank again");
  assert.deepEqual(Object.keys(p.restored).sort(), ["board", "castling", "epTarget", "fullmove", "halfmove", "turn"],
    "restored is exactly init's position-override shape");

  // The live state agrees with the row, and the fold agrees with both: the row is a
  // checkpoint, so a reloaded table lands on the same position off the same numbers.
  assert.equal(st.st.castling, p.restored.castling);
  assert.equal(st.st.epTarget, p.restored.epTarget);
  assert.equal(st.st.halfmove, 17);
  assert.equal(st.st.fullmove, 44);
  assert.equal(st.ply, 0);
  assert.equal(st.lastMove, null, "the undone plies leave no last move for a client to paint");
  assert.equal(m.result(st), null, "and no result");
  let folded = m.init({
    ...START_CONFIG,
    start: "r3k2r/8/8/3p4/8/8/8/R3K2R w KQkq d6 17 44",
  });
  for (const e of asStored(events)) folded = m.fold(folded, e);
  assert.deepEqual(m.view(folded, "watcher", null).board, m.view(st, "watcher", null).board, "the fold lands on the restored board");
  assert.equal(folded.st.castling, "KQkq");
  assert.equal(folded.st.epTarget, "d6");
  assert.equal(folded.ply, 0);

  // The row is also a start position: `init` reads `restored` with no edit and gets
  // the same board back, which is what makes a recording of a game with a takeback
  // re-openable from its own rows.
  const replay = m.init({ ...START_CONFIG, position: JSON.parse(JSON.stringify(p.restored)) });
  assert.deepEqual(m.view(replay, "watcher", null).board, m.view(st, "watcher", null).board, "restored feeds init verbatim");
  assert.equal(replay.st.castling, "KQkq");
  assert.equal(replay.st.fullmove, 44);
});

test("a takeback steps the repetition map back by exactly the plies it erased", () => {
  // The reason `pos` rides the row at all (the spec's "repetition coupling"): after
  // undoing two plies the restored position's count must be the count it had BEFORE
  // those plies, or the restored board reads as "seen twice" and the next move into
  // it awards a draw the shuffle never earned. Decrement-per-erased-ply, and a key
  // at zero is deleted rather than left saying "seen zero times".
  const st = m.init({
    ...START_CONFIG,
    start: "r3k2r/8/8/3p4/8/8/8/R3K2R w KQkq d6 17 44",
  });
  playLine(st, [["a1", "a2"], ["a8", "a7"]], 0);
  const erased = [st.pos, null];
  const opened = offer(st, 1, "takeback", { plies: 2 }, 3000);
  const p = run(st, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, 3500)[1].payload;
  const sum = (pos) => Object.values(pos).reduce((a, n) => a + n, 0);
  assert.equal(sum(erased[0]), 3, "three occurrences were counted");
  assert.equal(sum(p.pos), 1, "two were stepped back");
  assert.equal(sum(st.pos), 1, "and the state holds the map the row names");
  // The map shrinks to the one position that is still standing, at its pre-takeback
  // count of 1; the two positions that only existed inside the erased window are
  // GONE, not zero-valued.
  assert.deepEqual(Object.entries(p.pos), [[rules.positionString(st.st), 1]]);
  assert.ok(!Object.values(p.pos).includes(0), "a key at zero is deleted, not left behind");
});

test("a takeback refunds no clock, and moves the accrual base to its own instant", () => {
  // The spec calls this a fairness rule worth stating because a player will argue
  // about it: undoing a blunder and getting the thinking time back is buying a
  // second try with somebody else's patience (and F6's `extend` is the consensual
  // way to ask for it). So the row's `clocks` are the values the state ALREADY had
  // and `clockAtMs` is the takeback's instant. The fixture is the case that goes
  // wrong if either half is: black thinks 6500 ms over a blunder, the undo hands
  // play back to white, and the next tick must charge white from the takeback, not
  // black a second time for a move that no longer exists.
  const st = m.init({ ...START_CONFIG, clock: { wMs: 30000, bMs: 20000 } });
  const move = run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  assert.deepEqual(move[0].payload.clocks, { w: 30000, b: 20000 }, "1.e4 landed at its own instant, so nothing had run yet");
  assert.equal(st.clockAtMs, 1000, "and the accrual base is the move's instant");
  const ticked = m.tick(st, 6500, null);
  assert.deepEqual(ticked.map((e) => [e.type, e.payload.clocks, e.payload.at]),
    [["clock.tick", { w: 30000, b: 14500 }, 6500]], "black is charged the 5500 ms it thought");

  const openRows = run(st, 1, { type: "propose", kind: "takeback", arg: { plies: 1 } }, 7000);
  const undoRows = run(st, 0, { type: "respond", proposalId: openRows[0].payload.proposalId, accept: true }, 7500);
  const undone = undoRows[1].payload;
  // The row carries the clocks `accruedClocks` says are true at the takeback's own
  // instant - charged for what ran since the last row, and NOT refunded: black's
  // erased ply keeps the time it spent, and the further 1000 ms of thought after
  // the last tick row is charged too (14500 - 1000 = 13500).
  assert.deepEqual(undone.clocks, { w: 30000, b: 13500 }, "no time back to the chair whose blunder was erased");
  assert.equal(undone.clockAtMs, 7500, "and accrual restarts from the takeback's instant");
  assert.deepEqual(st.st.clocks, { w: 30000, b: 13500 }, "the live state agrees with the row");
  assert.equal(st.st.turn, "white", "white has the move back");

  // The double-charge case, measured: the next tick charges the NEW mover (white)
  // for the 1000 ms since the takeback and leaves black's bank alone.
  const after = m.tick(st, 8500, null);
  assert.deepEqual(after.map((e) => [e.type, e.payload.clocks, e.payload.at]),
    [["clock.tick", { w: 29000, b: 13500 }, 8500]]);

  // A fold of the same rows lands on the same state, which is what makes the
  // checkpoint claim true for a reloaded table and not only for the live one.
  let folded = m.init({ ...START_CONFIG, clock: { wMs: 30000, bMs: 20000 } });
  for (const e of asStored([...move, ...ticked, ...openRows, ...undoRows, ...after])) folded = m.fold(folded, e);
  assert.deepEqual([folded.st.clocks, folded.clockAtMs, folded.ply, folded.st.turn],
    [st.st.clocks, st.clockAtMs, st.ply, st.st.turn],
    "the fold of the live table's own rows IS the live table");
});

test("a takeback hands the deadline to the new mover at the same instant", () => {
  // F5 meets F6 here, and the code states the rule: an undo changes WHOSE move it
  // is, not WHEN that move is due. So `dueAtMs` is not stepped back and not pushed,
  // and the chair that gets the move back inherits a deadline that may already be
  // closer than its own budget - which is the honest consequence of correspondence
  // pace, and the reason the deadline cannot be a per-seat thing.
  const st = m.init({ ...START_CONFIG, clock: { perMoveMs: 9000 } });
  playLine(st, [["e2", "e4"]], 100);
  assert.deepEqual([st.dueAtMs, st.st.turn], [10100, "black"], "1.e4 at 100 put black's due instant at 10100");
  const opened = offer(st, 1, "takeback", { plies: 1 }, 2100);
  run(st, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, 2100);
  assert.deepEqual([st.dueAtMs, st.st.turn], [10100, "white"], "the deadline did not move; white now owns it");
  assert.equal(st.perMove, 9000, "and the budget the view publishes is still one budget");
  assert.equal(m.tick(st, 10099, null).length, 0, "one ms early nobody has flagged");
  const ended = m.tick(st, 10100, null);
  assert.deepEqual(ended.map((e) => [e.type, e.payload.reason, e.payload.flagged, e.payload.winnerSeat]),
    [["game.ended", "timeout", "white", 1]], "white flagged on the inherited instant and black wins");
  assert.deepEqual(m.result(st), { reason: "timeout", winnerSeat: 1, detail: { flagged: "white" } });
});

test("an eight-ply takeback lands on the position the same eight plies played to", () => {
  // The checkpoint claim at its deepest: TAKEBACK_MAX_PLIES (8) against a game of
  // twice that, which is also the case the truncated undo history exists for
  // (`PAST_HISTORY_LIMIT` is 2 * TAKEBACK_MAX_PLIES, so a 16-ply game keeps exactly
  // the window an 8-ply undo needs). The comparison is the one that matters: the
  // restored position must be indistinguishable from a game that only ever played
  // the surviving plies, counters and repetition map included.
  const SHUFFLE = [
    ["g1", "f3"], ["b8", "c6"], ["f3", "g1"], ["c6", "b8"],
    ["h2", "h3"], ["a7", "a6"], ["h3", "h4"], ["a6", "a5"],
    ["g1", "f3"], ["b8", "c6"], ["f3", "g1"], ["c6", "b8"],
    ["h4", "h5"], ["a5", "a4"], ["g1", "f3"], ["b8", "c6"],
  ];
  const long = m.init({ ...START_CONFIG });
  const at = playLine(long, SHUFFLE, 0);
  assert.equal(long.ply, 16);
  assert.equal(m.result(long), null, "a knight shuffle does not end itself");
  assert.equal(long.past.length, 16, "the undo window is full, not truncated");
  // 8 is TAKEBACK_MAX_PLIES (`src/chess/module.ts`): the ceiling the refusal test
  // asserts against, and half of PAST_HISTORY_LIMIT, which is the undo window.
  const opened = offer(long, 1, "takeback", { plies: 8 }, at + 1000);
  assert.deepEqual(opened.arg, { plies: 8 }, "the deepest takeback the module allows");
  const undone = run(long, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, at + 2000)[1].payload;
  assert.deepEqual([undone.taken, undone.ply], [8, 8]);

  const parallel = m.init({ ...START_CONFIG });
  playLine(parallel, SHUFFLE.slice(0, 8), 0);
  assert.equal(parallel.ply, 8);
  assert.deepEqual(m.view(long, "watcher", null).board, m.view(parallel, "watcher", null).board,
    "eight plies back is the board the eight-ply game stands on");
  assert.equal(long.st.castling, parallel.st.castling, "both sides still have both rights");
  assert.deepEqual([long.st.turn, long.st.halfmove, long.st.fullmove], [parallel.st.turn, parallel.st.halfmove, parallel.st.fullmove],
    "turn and both counters match the parallel game");
  assert.deepEqual(undone.pos, parallel.pos, "and so does the repetition map, count for count");
  assert.deepEqual(undone.restored.halfmove, parallel.st.halfmove, "the row's own counters say the same");
});

test("a takeback of 2 then a different move reaches a position the game had never seen", () => {
  // The spec's own proof line, and the one that shows an undo is not a no-op: after
  // undoing 1.e4 e5 2.Nf3 Nc6 and playing something else instead, the new position
  // is a key the pre-takeback game never held, while the two erased positions have
  // left the map. A fold that left the counts alone would pass the board test and
  // fail this one, because the counts here are what a draw is later scored from.
  const st = m.init({ ...START_CONFIG });
  const at = playLine(st, [["e2", "e4"], ["e7", "e5"], ["g1", "f3"], ["b8", "c6"]], 0);
  const before = Object.keys(st.pos);
  assert.equal(before.length, 5, "start plus four plies");
  const opened = offer(st, 1, "takeback", { plies: 2 }, at + 1000);
  const undone = run(st, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, at + 2000)[1].payload;
  assert.deepEqual(undone.pos, st.pos, "the state holds the map the row wrote");
  assert.equal(Object.keys(undone.pos).length, 3, "the two erased positions are out of it");
  for (const key of before.slice(3)) assert.ok(!(key in undone.pos), `the erased position ${key} is gone, not zeroed`);

  playLine(st, [["d2", "d4"]], at + 2000);
  const fresh = Object.keys(st.pos).filter((k) => !before.includes(k));
  assert.equal(fresh.length, 1, "the different move reached exactly one position the pre-takeback game never held");
  assert.equal(fresh[0], rules.positionString(st.st), "and it is the position the state is in");
  assert.equal(st.pos[fresh[0]], 1, "counted once, which is the only honest count for a first visit");
});

test("either chair may offer a takeback, and only the other chair may answer it", () => {
  // A takeback is a request, not a rewind button: the chair whose move is being
  // erased does not get to erase it alone, and the chair that erases it does not get
  // to answer its own request. Black offering to undo the pair it is unhappy with
  // (which is the ordinary case: "my opponent's last move ruined my position, and
  // mine too") is as proposable as the reverse.
  const twoPly = () => {
    const st = m.init({ ...START_CONFIG });
    playLine(st, [["e2", "e4"], ["e7", "e5"]], 0);
    return st;
  };
  const st = twoPly();
  const opened = offer(st, 1, "takeback", { plies: 2 }, 3000);
  assert.deepEqual([opened.kind, opened.bySeat], ["takeback", 1], "the black chair offered");
  const undone = run(st, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, 3500);
  assert.deepEqual(undone.map((e) => e.type), ["proposal.resolved", "game.undone"]);
  assert.deepEqual([undone[0].payload.bySeat, undone[1].payload.bySeat], [0, 0], "the answerer owns both rows");
  assert.equal(st.ply, 0, "and 2 plies of a 2-ply game is an empty board again");
  assert.deepEqual(m.view(st, "watcher", null).legalTargets.length, 20, "the start position's twenty dots");
  refuse(st, 1, { type: "respond", proposalId: opened.proposalId, accept: true }, "bad_command", 3600);

  // A declined takeback undid nothing.
  const declined = twoPly();
  const o2 = offer(declined, 0, "takeback", { plies: 1 }, 3000);
  const rows = run(declined, 1, { type: "respond", proposalId: o2.proposalId, accept: false }, 3500);
  assert.deepEqual(rows.map((e) => [e.type, e.payload.accept]), [["proposal.resolved", false]], "a decline writes one row");
  assert.equal(declined.ply, 2, "and undid nothing");
  assert.equal(declined.st.turn, "white", "the board is where it was: 1.e4 e5 leaves white to move");
  refuse(declined, 1, { type: "respond", proposalId: o2.proposalId, accept: true }, "bad_command", 3600);
});

test("threefold does not re-fire after an undo", () => {
  // The spec's repetition coupling, tested the way it has to be tested: undo two
  // plies of a shuffle, then play the SAME two plies again. If the restored
  // position kept the count it had at the moment of the undo, that replay would be
  // its third occurrence and the server would award a draw out of a position the
  // surviving game visited twice. The counts are the assertion; the draw that does
  // not happen is the consequence.
  const SHUFFLE = [["g1", "f3"], ["b8", "c6"], ["f3", "g1"], ["c6", "b8"]];
  const st = m.init({ ...START_CONFIG });
  const at = playLine(st, SHUFFLE.concat([SHUFFLE[0], SHUFFLE[1]]), 0);
  assert.equal(st.ply, 6);
  assert.equal(m.result(st), null, "a two-fold shuffle is not a draw yet");
  const keyOf = (n) => Object.entries(st.pos).filter(([, count]) => count === n).map(([k]) => k);
  assert.equal(keyOf(3).length, 0, "nothing has been seen three times");
  const opened = offer(st, 1, "takeback", { plies: 2 }, at + 1000);
  const undone = run(st, 0, { type: "respond", proposalId: opened.proposalId, accept: true }, at + 2000)[1].payload;
  assert.equal(st.ply, 4, "the two plies are out of the game");
  // Measured: the restored position IS the start position, and the map had counted
  // it TWICE before the erased plies (at ply 0 and again at ply 4), so it comes
  // back at 2 - the erased plies (Nf3, Nc6) contributed keys of their own, not this
  // one. A board-only restore could not have known either number, and guessing
  // "counted once" here would have handed the replay below its third occurrence.
  const restoredKey = rules.positionString(st.st);
  assert.equal(undone.pos[restoredKey], 2, "the restored position keeps the count the map held when the undo happened");
  assert.equal(undone.pos[restoredKey], st.pos[restoredKey], "and the state holds the row's map");

  // Now the replay the rule exists to make safe.
  playLine(st, [SHUFFLE[0], SHUFFLE[1]], at + 2000);
  assert.equal(st.ply, 6);
  assert.equal(m.result(st), null, "replaying the undone plies does NOT award the draw");
  const replayed = rules.positionString(st.st);
  assert.equal(st.pos[replayed], chess.CONSTANTS_FOR_TEST.REPETITIONS_TO_DRAW - 1,
    "the position is on its second occurrence, one short of the pinned threefold count");
  // And the rule is not a blanket "never again": the honest third occurrence, which
  // needs one more pass of the shuffle, still ends the game.
  playLine(st, [SHUFFLE[2], SHUFFLE[3]], at + 4000);
  assert.equal(st.ply, 8);
  const end = m.result(st);
  assert.equal(end.reason, "threefold", "the third occurrence of the start position is a draw");
  assert.equal(end.detail.count, chess.CONSTANTS_FOR_TEST.REPETITIONS_TO_DRAW);
});

test("the module refuses a takeback it cannot honour, by name", () => {
  // 1..8 plies, with the ceiling named for the constant that owns it
  // (TAKEBACK_MAX_PLIES = 8 in `src/chess/module.ts`, which is also what bounds the
  // undo history the row reads). Each of these is a fresh 2-ply game, so the
  // out-of-range sentences and the out-of-depth sentence are told apart.
  const twoPly = () => {
    const st = m.init({ ...START_CONFIG });
    playLine(st, [["e2", "e4"], ["e7", "e5"]], 0);
    return st;
  };
  const range = [
    [{ plies: 0 }, "a takeback undoes 1 to 8 plies (got 0)"],
    [{ plies: 9 }, "a takeback undoes 1 to 8 plies (got 9)"],
    [{ plies: -1 }, "a takeback undoes 1 to 8 plies (got -1)"],
    [{ plies: 1.5 }, "a takeback undoes 1 to 8 plies (got 1.5)"],
    [{ plies: "x" }, 'a takeback undoes 1 to 8 plies (got "x")'],
    [{ plies: Number.NaN }, "a takeback undoes 1 to 8 plies (got NaN)"],
    [{ plies: 3 }, "that would undo 3 plies and only 2 have been played"],
    [{ plies: 8 }, "that would undo 8 plies and only 2 have been played"],
    // A string number is a refusal, not a coercion: `Number("2")` would accept it,
    // and the door's own box sends numbers, so a body that spells the count as text
    // is somebody's mistake the server should name rather than guess at.
    [{ plies: "2" }, 'a takeback undoes 1 to 8 plies (got "2")'],
  ];
  for (const [arg, want] of range) {
    assert.equal(refuse(twoPly(), 0, { type: "propose", kind: "takeback", arg }, "bad_command", 3000).message, want,
      JSON.stringify(arg));
  }
  // A missing, empty, null-plied or wrong-fielded arg is the DEFAULT (2 plies), not
  // a refusal: the kind says what to undo, the number only says how deep, and the
  // client's button does not send one.
  for (const arg of [undefined, {}, { plies: null }, { days: 1 }]) {
    const st = twoPly();
    const opened = arg === undefined ? run(st, 0, { type: "propose", kind: "takeback" }, 3000)[0].payload : offer(st, 0, "takeback", arg, 3000);
    assert.deepEqual(opened.arg, { plies: 2 }, `${JSON.stringify(arg)} means the default depth`);
  }
  // An unended game has nothing to undo, and an unclaimed chair cannot offer.
  const fresh = m.init({ ...START_CONFIG });
  assert.equal(refuse(fresh, 0, { type: "propose", kind: "takeback", arg: { plies: 2 } }, "bad_command", 1000).message,
    "the game has not started, so there is nothing to take back");
  refuse(fresh, null, { type: "propose", kind: "takeback", arg: { plies: 1 } }, "not_your_seat", 1000);
  // An ended game is a row, not a state to rewind: the gate is the protocol's own
  // `game_over`, and it answers for every command alike.
  const over = m.init({ ...START_CONFIG, start: "6k1/5ppp/8/8/8/8/8/R6K w - - 0 1" });
  run(over, 0, { type: "move", from: "a1", to: "a8" }, 500);
  for (const cmd of [
    { type: "propose", kind: "takeback", arg: { plies: 1 } },
    { type: "propose", kind: "draw" },
    { type: "move", from: "h1", to: "h2" },
  ]) {
    refuse(over, 0, cmd, "game_over", 1000);
  }
  assert.match(refuse(over, 0, { type: "propose", kind: "takeback", arg: { plies: 1 } }, "game_over", 1000).message,
    /this game is over \(mate\)/);
});

test("an open takeback is superseded by a move and lapses on tick", () => {
  // The spec says "exactly as a draw offer is" - so this proves the two halves that
  // matter: a move closes it WITH A REASON on the stream (a client must be able to
  // render why its Decline button vanished), and time closes it even on a table with
  // no clock to tick, which is the case `tick` used to return early on.
  const line = [["e2", "e4"], ["e7", "e5"]];
  const st = m.init({ ...START_CONFIG });
  const at = playLine(st, line, 0);
  const opened = offer(st, 1, "takeback", { plies: 1 }, at + 1000);
  const rows = run(st, 0, { type: "move", from: "g1", to: "f3" }, at + 2000);
  assert.deepEqual(rows.map((e) => [e.type, e.payload.reason ?? null]), [["game.move", null], ["proposal.resolved", "superseded by a move"]]);
  assert.deepEqual(st.proposals, []);
  refuse(st, 1, { type: "respond", proposalId: opened.proposalId, accept: true }, "bad_command", at + 2100);

  const ttl = m.init({ ...START_CONFIG, clock: { perMoveMs: 120000 } });
  const at2 = playLine(ttl, line, 0);
  const open2 = offer(ttl, 1, "takeback", { plies: 1 }, at2 + 1000);
  assert.deepEqual(m.view(ttl, "watcher", null).proposals.map((p) => [p.kind, p.openedAt, p.lapsesAt]),
    [["takeback", at2 + 1000, at2 + 1000 + chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS]],
    "the projection advertises the lapse the module will actually enforce");
  assert.equal(m.tick(ttl, at2 + 1000 + chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS - 1, null).length, 0, "one ms early, it is open");
  const lapsed = m.tick(ttl, at2 + 1000 + chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS, null);
  assert.deepEqual(lapsed.map((e) => [e.type, e.payload.reason, e.payload.accept]), [["proposal.resolved", "expired", false]]);
  assert.deepEqual(ttl.proposals, []);
  assert.equal(ttl.ply, 2, "a lapsed takeback undid nothing");
  refuse(ttl, 0, { type: "respond", proposalId: open2.proposalId, accept: true }, "bad_command", at2 + 1001 + chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS);
});

// ------------------------------------------------- F5 x F4: an undo in the text file

/** Rows 1..n in the shape `exportFile` is handed: the stored payload plus the seq, ts and actor a
 *  committed row carries. Steps are [instant, actor, events], in the order they were committed. */
function exportRows(steps) {
  const rows = [];
  let seq = 0;
  for (const [at, actor, events] of steps) {
    for (const e of asStored(events)) rows.push({ seq: ++seq, ts: at, actor, type: e.type, payload: e.payload });
  }
  return rows;
}

/** The table facts `exportFile` is handed beside the rows. */
function exportCtx(events, extra) {
  const o = extra || {};
  return {
    events,
    gameNo: 1,
    tableId: "EXPORT01",
    tableName: "Export",
    variant: o.variant ?? "standard",
    start: o.start ?? null,
    clock: o.clock ?? null,
    whiteName: "Matt",
    blackName: "Dana",
    site: "http://127.0.0.1/w/EXPORT01",
  };
}

/** The move text alone: the one line the renderer puts after the parenthetical that follows the
 *  headers (a game with no moves has the result token there instead, which this returns too). */
function moveTextOf(file) {
  const body = file.text.split("\n");
  return body[body.indexOf("") + 2];
}

test("the text file derives SAN for a legacy coordinate row", () => {
  const live = m.init(START_CONFIG);
  const [event] = asStored(run(live, 0, { type: "move", from: "g1", to: "f3" }, 0));
  const { fide, uci, ...payload } = event.payload;
  const file = m.exportFile(exportCtx([{
    ...event,
    seq: 1,
    ts: 0,
    payload: { ...payload, san: event.payload.uci },
  }]));
  assert.ok(!Array.isArray(file), JSON.stringify(file));
  assert.equal(moveTextOf(file), "1.Nf3");
});

test("legacy export keeps coordinate text when no replay position is available", () => {
  const live = m.init({ ...START_CONFIG, start: "k7/4P3/8/8/8/8/8/4K3 w - - 0 1" });
  const [event] = asStored(run(live, 0, { type: "move", from: "e7", to: "e8", promoteTo: "n" }, 0));
  const { fide, uci, ...payload } = event.payload;
  const file = m.exportFile(exportCtx([{
    ...event,
    seq: 1,
    ts: 0,
    payload: { ...payload, san: "e7e8K" },
  }], { start: "not-a-fen" }));
  assert.ok(!Array.isArray(file), JSON.stringify(file));
  assert.equal(moveTextOf(file), "1.e7e8K");
});

test("export derives SAN for a coordinate row that already carries FIDE and UCI", () => {
  const live = m.init(START_CONFIG);
  const [event] = asStored(run(live, 0, { type: "move", from: "g1", to: "f3" }, 0));
  const file = m.exportFile(exportCtx([{
    ...event,
    seq: 1,
    ts: 0,
    payload: { ...event.payload, san: "g1f3", fide: "Ng1f3", uci: "g1f3" },
  }]));
  assert.ok(!Array.isArray(file), JSON.stringify(file));
  assert.equal(moveTextOf(file), "1.Nf3");
});

test("legacy export uses stored FIDE and UCI when SAN is absent", () => {
  const live = m.init(START_CONFIG);
  const [event] = asStored(run(live, 0, { type: "move", from: "g1", to: "f3" }, 0));
  const file = m.exportFile(exportCtx([{
    ...event,
    seq: 1,
    ts: 0,
    payload: { ...event.payload, san: null, fide: null, uci: "g1f3" },
  }], { start: "not-a-fen" }));
  assert.ok(!Array.isArray(file), JSON.stringify(file));
  assert.equal(moveTextOf(file), "1.g1f3");
});
test("the text file renders an undo as a comment at the position it restored, with the undone plies gone", () => {
  // F5xF4, the split docs/feature-specs.md asks to be recorded: the JSON export is the history and
  // this file is the outcome. A PGN reader REPLAYS the move text, so a file that still named the
  // three plies a 2-ply undo erased would replay to a board this server no longer holds - and the
  // comment has to stay, because otherwise the file is indistinguishable from a game that only ever
  // played one ply.
  const st = m.init({ ...START_CONFIG, clock: { wMs: 120000, bMs: 120000 } });
  const opened = [];
  const steps = [
    [1000, "seat0", run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000)],
    [2000, "seat1", run(st, 1, { type: "move", from: "e7", to: "e5" }, 2000)],
    [3000, "seat0", run(st, 0, { type: "move", from: "g2", to: "g4" }, 3000)],
  ];
  const offer = run(st, 1, { type: "propose", kind: "takeback", arg: { plies: 2 } }, 4000);
  steps.push([4000, "seat1", offer]);
  steps.push([4500, "seat0", run(st, 0, { type: "respond", proposalId: offer[0].payload.proposalId, accept: true }, 4500)]);
  const rows = exportRows(steps);

  const file = m.exportFile(exportCtx(rows, { clock: { wMs: 120000, bMs: 120000, perMoveMs: null } }));
  assert.ok(!Array.isArray(file), JSON.stringify(file));
  assert.equal(moveTextOf(file), "1.e4 {takeback: 2 plies taken back}",
    "the undone plies leave the move text, and the comment sits with the ply that survived");
  assert.equal(file.text.includes("e5"), false, "the ply the undo erased is not in the file");
  const live = m.view(st, "watcher", null).board;
  assert.equal(live.g2, "pawn-white", "which is the board the live state holds: the pawn is home");
  assert.equal(live.g4, "blank");
  assert.ok(file.text.includes('[Result "*"]'), "the game is still open after the undo");
  assert.ok(file.text.includes('[TimeControl "120"]'), "and its pace is still the bank the table set");

  // The other half of the split, in the same fixture: the JSON export of these very rows keeps every
  // row, in order, including the two plies the file no longer names.
  assert.deepEqual(rows.filter((r) => r.type === "game.move").map((r) => r.payload.san),
    ["e4", "e5", "g4"], "the log keeps what the file drops");
  assert.deepEqual(rows.map((r) => r.type),
    ["game.move", "game.move", "game.move", "proposal.opened", "proposal.resolved", "game.undone"],
    "and nothing was rewritten or removed to make the file");
});

test("two undos in one game each land where their checkpoint put the game, and an undo to ply 0 stands alone", () => {
  // The degenerate cases the easy renderer gets wrong: two undos anchored at different plies, and an
  // undo back to the start position, where no move pair exists to hang a comment on - a comment at
  // the head of a fresh line has to stand as its own token, not become `0.{...}`.
  const st = m.init({ ...START_CONFIG });
  const steps = [
    [1000, "seat0", run(st, 0, { type: "move", from: "e2", to: "e4" }, 1000)],
    [2000, "seat1", run(st, 1, { type: "move", from: "e7", to: "e5" }, 2000)],
    [3000, "seat0", run(st, 0, { type: "move", from: "g2", to: "g4" }, 3000)],
    [4000, "seat1", run(st, 1, { type: "move", from: "g8", to: "f6" }, 4000)],
  ];
  const o1 = run(st, 0, { type: "propose", kind: "takeback", arg: { plies: 2 } }, 5000);
  steps.push([5000, "seat0", o1]);
  steps.push([5100, "seat1", run(st, 1, { type: "respond", proposalId: o1[0].payload.proposalId, accept: true }, 5100)]);
  assert.equal(st.ply, 2, "the first undo leaves 1.e4 e5 standing");
  steps.push([6000, "seat0", run(st, 0, { type: "move", from: "d2", to: "d4" }, 6000)]);
  steps.push([7000, "seat1", run(st, 1, { type: "move", from: "d7", to: "d5" }, 7000)]);
  const o2 = run(st, 1, { type: "propose", kind: "takeback", arg: { plies: 3 } }, 8000);
  steps.push([8000, "seat1", o2]);
  steps.push([8100, "seat0", run(st, 0, { type: "respond", proposalId: o2[0].payload.proposalId, accept: true }, 8100)]);
  const rows = exportRows(steps);

  const mid = m.exportFile(exportCtx(rows.slice(0, 7)));
  assert.ok(!Array.isArray(mid));
  assert.equal(moveTextOf(mid), "1.e4 e5 {takeback: 2 plies taken back}",
    "one undo leaves the pair it did not erase, with the comment inside that pair, where PGN puts a comment");

  const both = m.exportFile(exportCtx(rows));
  assert.ok(!Array.isArray(both));
  assert.equal(moveTextOf(both), "1.e4 {takeback: 2 plies taken back} {takeback: 3 plies taken back}",
    "the 3-ply undo wound back past the pair the 2-ply undo had left standing, and the comments keep the order the undos happened in - no comment renumbers a line and none becomes 0.{...}");
  assert.equal(both.text.includes("d4"), false, "the 3-ply undo erased the d-pair the file had gained");
  const liveD = m.view(st, "watcher", null).board;
  assert.equal(liveD.d2, "pawn-white", "and the live board agrees with the file");
  assert.equal(liveD.d4, "blank");

  const bare = m.init({ ...START_CONFIG });
  const bareMove = run(bare, 0, { type: "move", from: "e2", to: "e4" }, 1000);
  const o3 = run(bare, 1, { type: "propose", kind: "takeback", arg: { plies: 1 } }, 2000);
  const bareAnswer = run(bare, 0, { type: "respond", proposalId: o3[0].payload.proposalId, accept: true }, 2100);
  const zeroed = m.exportFile(exportCtx(exportRows([
    [1000, "seat0", bareMove],
    [2000, "seat1", o3],
    [2100, "seat0", bareAnswer],
  ])));
  assert.ok(!Array.isArray(zeroed));
  assert.equal(moveTextOf(zeroed), "{takeback: 1 plies taken back}",
    "a game wound back to its start position names no moves in the file, only the record that it was wound back");
  assert.equal(bare.ply, 0);
});

// --------------------------------------------------------------------- F6 pace

test("a per-move deadline is a pace of its own: it accrues nothing and flags at its instant", () => {
  // The correspondence table ("move within 30 s, no total") has no bank, so there is
  // nothing to accrue and no `clock.tick` worth writing: a deadline-only table says
  // NOTHING until its deadline arrives, and then ends the game in one row. The
  // silence matters as much as the flag - a `clock.tick` on a table with no bank
  // would be stating "the clocks are THESE" about clocks that do not exist - and
  // `clockAtMs` must not move either, because no time was charged to anybody and a
  // fold has to land on the same instant for the same reason.
  const st = m.init({ ...START_CONFIG, clock: { perMoveMs: 5000 } });
  assert.deepEqual([st.perMove, st.dueAtMs, st.st.clocks], [5000, 5000, null],
    "the first deadline is one budget from the instant the game started, and there is no bank");
  assert.deepEqual([1000, 2000, 3000, 4999].map((at) => [at, m.tick(st, at, null).length]),
    [[1000, 0], [2000, 0], [3000, 0], [4999, 0]],
    "four seconds of ticks write nothing, which is also the one-event-per-second rule");
  assert.equal(st.clockAtMs, 0, "and the accrual base is untouched, because nothing was accrued");
  const ended = m.tick(st, 5000, null);
  assert.deepEqual(ended.map((e) => [e.type, e.payload.reason, e.payload.flagged, e.payload.winnerSeat, e.payload.ply]),
    [["game.ended", "timeout", "white", 1, 0]],
    "the side to move flags, the other chair wins, and no new reason or event type appears");
  assert.deepEqual(m.result(st), { reason: "timeout", winnerSeat: 1, detail: { flagged: "white" } });
  assert.equal(m.view(st, "watcher", null).status, "white flags on time");
  assert.equal(m.tick(st, 9000, null).length, 0, "an ended game ticks no more, deadline or not");

  // The other chair on the same kind of table: after white's move it is BLACK that
  // owns the deadline, so the flag follows the mover rather than the colour.
  const two = m.init({ ...START_CONFIG, clock: { perMoveMs: 5000 } });
  run(two, 0, { type: "move", from: "e2", to: "e4" }, 1100);
  assert.deepEqual([two.dueAtMs, two.st.turn], [6100, "black"], "1.e4 at 1100 made 6100 black's due instant");
  assert.equal(m.tick(two, 6099, null).length, 0, "and nothing is said one ms before it");
  assert.deepEqual(m.tick(two, 6100, null).map((e) => [e.type, e.payload.flagged, e.payload.winnerSeat]),
    [["game.ended", "black", 0]]);
  assert.deepEqual(m.result(two), { reason: "timeout", winnerSeat: 0, detail: { flagged: "black" } });
  assert.equal(m.view(two, "player", 1).status, "black flags on time");
});

test("a move rewrites the deadline to its own instant plus one budget, and the spare is lost", () => {
  // The no-rollover rule, measured twice in a row because a single measurement could
  // still be an off-by-one: `at + perMove`, not `dueAtMs + perMove`. A correspondence
  // player who moved in 100 ms does not bank the 4900 left; the next budget is a
  // whole budget from the instant their move landed. `dueAtMs + perMove` would make a
  // fast player unbeatable on the clock, and `src/chess/module.ts` names this as the
  // rule, so the value AND the lost spare are asserted at named instants.
  const st = m.init({ ...START_CONFIG, clock: { perMoveMs: 5000 } });
  assert.equal(st.dueAtMs, 5000, "init: due at 0 + 5000");
  run(st, 0, { type: "move", from: "e2", to: "e4" }, 1100);
  assert.equal(st.dueAtMs, 6100, "a move at 1100: due at 1100 + 5000, not 5000 + 5000");
  run(st, 1, { type: "move", from: "e7", to: "e5" }, 3100);
  assert.equal(st.dueAtMs, 8100, "a move at 3100 with 3000 ms of its budget spare: due at 8100, the spare is gone");
  run(st, 0, { type: "move", from: "g1", to: "f3" }, 3200);
  assert.equal(st.dueAtMs, 8200, "and a move made 100 ms into a fresh budget does not stack the other 4900");
  assert.equal(st.perMove, 5000, "the budget itself never changes under a move");
  // A bank plus a deadline is the third mode the spec's table names, and it is the
  // one a fold could get wrong: both counters run, and the one that expires first
  // decides who flagged.
  const bankFirst = m.init({ ...START_CONFIG, clock: { wMs: 3000, bMs: 3000, perMoveMs: 9000 } });
  assert.deepEqual(m.tick(bankFirst, 3000, null).map((e) => [e.type, e.payload.reason ?? null, e.payload.flagged ?? e.payload.clocks]),
    [["clock.tick", null, { w: 0, b: 3000 }], ["game.ended", "timeout", "white"]],
    "a bank that runs out first flags, and the accrual row rides with it");
  assert.deepEqual(m.result(bankFirst).detail, { flagged: "white" });
  const deadlineFirst = m.init({ ...START_CONFIG, clock: { wMs: 9000, bMs: 9000, perMoveMs: 3000 } });
  assert.deepEqual(m.tick(deadlineFirst, 3000, null).map((e) => [e.type, e.payload.reason ?? null, e.payload.flagged ?? null]),
    [["clock.tick", null, null], ["game.ended", "timeout", "white"]],
    "a deadline that arrives first flags, with 6000 ms still in the bank");
  assert.deepEqual(m.result(deadlineFirst).detail, { flagged: "white" });
});

test("the deadline travels in the projection beside the budget it was measured from", () => {
  // `moveMs` and `dueAtMs` are ABSENT on a table with no deadline, so a bank-only
  // table's projection is the bytes it always was; and when a deadline exists the
  // view publishes both numbers rather than letting a client compute `at + perMove`,
  // because after an accepted `extend` only the server's own due instant is right.
  const deadline = m.view(m.init({ ...START_CONFIG, clock: { perMoveMs: 7000 } }), "watcher", null);
  assert.deepEqual([deadline.clocks, deadline.moveMs, deadline.dueAtMs], [null, 7000, 7000]);
  const both = m.view(m.init({ ...START_CONFIG, clock: { wMs: 4000, bMs: 5000, perMoveMs: 7000 } }), "player", 0);
  assert.deepEqual([both.clocks, both.moveMs, both.dueAtMs], [{ w: 4000, b: 5000 }, 7000, 7000],
    "a bank and a deadline travel together, in the same projection");
  for (const cfg of [{ wMs: 4000, bMs: 5000 }, null]) {
    const v = m.view(m.init({ ...START_CONFIG, ...(cfg ? { clock: cfg } : {}) }), "watcher", null);
    assert.equal("moveMs" in v, false, `no moveMs key when the table set no deadline (${JSON.stringify(cfg)})`);
    assert.equal("dueAtMs" in v, false, "and no dueAtMs key either");
  }
});

test("an accepted extend grants both chairs the same number of ms, and writes it as a clock row", () => {
  // F6's consensual half, and the row it must write: an accepted pace offer is the
  // one accepted offer that changes the game without ending it, and it writes itself
  // as a `clock.tick` - the same row type an ordinary second-tick writes, because it
  // makes the same statement ("the clocks are THESE, true at THIS instant") with one
  // extra key. Both chairs are extended by the same amount: a pace offer that gave
  // the offerer more than the answerer would be a penalty for saying yes, and the
  // spec's rule is that an extension past the deadline only extends the bank.
  const st = m.init({ ...START_CONFIG, clock: { wMs: 30000, bMs: 20000 } });
  const opened = offer(st, 0, "extend", { ms: 10000 }, 1000);
  assert.deepEqual([opened.kind, opened.arg], ["extend", { ms: 10000 }], "the offer names its amount, so the answerer consents to a number");
  const rows = run(st, 1, { type: "respond", proposalId: opened.proposalId, accept: true }, 2000);
  assert.deepEqual(rows.map((e) => e.type), ["proposal.resolved", "clock.tick"],
    "a pace change writes the row the platform already has, not a new event type");
  assert.deepEqual(rows[1].payload, { clocks: { w: 38000, b: 30000 }, at: 2000 },
    "30000+10000 and 20000+10000: the same 10000 ms for both chairs, true at the answer's instant");
  assert.equal("dueAtMs" in rows[1].payload, false, "a bank-only table's pace row names no deadline, so a fold leaves the deadline alone");
  // A fold of the row is where the grant lands, and the extra key is what tells a
  // fold to assign rather than to leave the deadline as the config set it.
  let folded = m.init({ ...START_CONFIG, clock: { wMs: 30000, bMs: 20000 } });
  for (const e of asStored(rows)) folded = m.fold(folded, e);
  assert.deepEqual(folded.st.clocks, { w: 38000, b: 30000 }, "the fold assigns the granted banks, as it assigns any committed clock");
  assert.equal(folded.clockAtMs, 2000, "and the accrual base moves to the grant's instant, so the next tick charges from it");

  // A decline is one row and no clock row: refusing a pace offer must not change a
  // clock, and must not even be answerable twice.
  const declined = m.init({ ...START_CONFIG, clock: { wMs: 30000, bMs: 20000 } });
  const o2 = offer(declined, 0, "extend", { ms: 10000 }, 1000);
  assert.deepEqual(run(declined, 1, { type: "respond", proposalId: o2.proposalId, accept: false }, 2000).map((e) => [e.type, e.payload.accept]),
    [["proposal.resolved", false]]);
  assert.deepEqual(declined.st.clocks, { w: 30000, b: 20000 }, "a decline changed nothing");
  refuse(declined, 1, { type: "respond", proposalId: o2.proposalId, accept: true }, "bad_command", 2100);
  refuse(declined, 0, { type: "respond", proposalId: o2.proposalId, accept: true }, "bad_command", 2100);
});

test("extend and shorten move both chairs' banks, the deadline, or both, per the table's pace", () => {
  // The three modes the spec's clock table names must each behave, because they are
  // three different games people play. A bank table gets two bigger banks; a
  // deadline-only table gets a later due instant with `clocks: null` (there is no
  // bank to state); a table with both gets both, because a deadline nobody can be
  // charged past their total is already the honest reading of "the clock".
  const deadline = m.init({ ...START_CONFIG, clock: { perMoveMs: 10000 } });
  const o1 = offer(deadline, 0, "extend", { ms: 30000 }, 1000);
  const rows1 = run(deadline, 1, { type: "respond", proposalId: o1.proposalId, accept: true }, 2000);
  assert.deepEqual(rows1[1].payload, { clocks: null, at: 2000, dueAtMs: 40000 },
    "no bank to grant, so the row states the deadline it pushed: 10000 + 30000");
  let folded = m.init({ ...START_CONFIG, clock: { perMoveMs: 10000 } });
  for (const e of asStored(rows1)) folded = m.fold(folded, e);
  assert.equal(folded.dueAtMs, 40000, "the fold assigns the deadline from the row's own key");
  assert.deepEqual(folded.st.clocks, null, "and there is still no bank");
  assert.equal(m.tick(folded, 12000, null).length, 0, "the extended table is not flagged at the old due instant");
  assert.deepEqual(m.tick(folded, 40000, null).map((e) => [e.type, e.payload.flagged]), [["game.ended", "white"]],
    "and it is flagged at the new one");

  // A shorten takes the deadline IN, and refuses to take it past the instant it is
  // offered at: the mover would own a budget that has already run out, which is a
  // flag rather than a pace.
  const short = m.init({ ...START_CONFIG, clock: { perMoveMs: 10000 } });
  const o2 = offer(short, 0, "shorten", { ms: 4000 }, 1000);
  assert.deepEqual(run(short, 1, { type: "respond", proposalId: o2.proposalId, accept: true }, 2000)[1].payload,
    { clocks: null, at: 2000, dueAtMs: 6000 }, "10000 - 4000 of deadline, and still no bank");
  const stranded = m.init({ ...START_CONFIG, clock: { perMoveMs: 3000 } });
  assert.equal(refuse(stranded, 0, { type: "propose", kind: "shorten", arg: { ms: 4000 } }, "bad_command", 1000).message,
    "that would leave white with -2 s", "a deadline cannot be shortened past the present instant");


  // A bank table: a shorten takes the same number off BOTH banks, and refuses to
  // strand either chair at or below zero - the sentence is the same one for a bank
  // and for a deadline, because "40 s on the wrong side of zero" is one fact.
  const bank = m.init({ ...START_CONFIG, clock: { wMs: 9000, bMs: 8000 } });
  const o3 = offer(bank, 0, "shorten", { ms: 3000 }, 1000);
  assert.deepEqual(run(bank, 1, { type: "respond", proposalId: o3.proposalId, accept: true }, 1000)[1].payload,
    { clocks: { w: 5000, b: 5000 }, at: 1000 }, "9000-3000 and 8000-3000: both chairs give up the same 3000 ms");
  const tight = m.init({ ...START_CONFIG, clock: { wMs: 5000, bMs: 5000 } });
  assert.equal(refuse(tight, 0, { type: "propose", kind: "shorten", arg: { ms: 8000 } }, "bad_command", 0).message,
    "that would leave white with -3 s", "more than a chair holds is refused, with the arithmetic shown");
  const zero = m.init({ ...START_CONFIG, clock: { wMs: 5000, bMs: 5000 } });
  assert.equal(refuse(zero, 0, { type: "propose", kind: "shorten", arg: { ms: 5000 } }, "bad_command", 0).message,
    "that would leave white with 0 s", "and taking a chair to exactly zero is refused too: that is a flag, not a pace");
});

test("a pace offer refuses an amount the module could not apply, on any table", () => {
  // The amount is validated when the offer is MADE, so an answerer is never asked to
  // consent to something the module would refuse to apply, and the number in the row
  // is the number that was checked. PACE_MS_MIN (1000) and PACE_MS_MAX (86400000, a
  // day - the async-match ceiling the feature was cut from) are the pinned numbers;
  // the sentence names them.
  const range = [
    [{ ms: 999 }, "ms must be between 1000 and 86400000"],
    [{ ms: 0 }, "ms must be between 1000 and 86400000"],
    [{ ms: -5 }, "ms must be between 1000 and 86400000"],
    [{ ms: 1000.5 }, "ms must be between 1000 and 86400000"],
    [{ ms: 86400001 }, "ms must be between 1000 and 86400000"],
    [{ ms: "1000" }, "ms must be between 1000 and 86400000"],
    [{ ms: Number.NaN }, "ms must be between 1000 and 86400000"],
    [{ ms: Number.POSITIVE_INFINITY }, "ms must be between 1000 and 86400000"],
    [{ ms: Number.NEGATIVE_INFINITY }, "ms must be between 1000 and 86400000"],
    [{ ms: null }, "ms must be between 1000 and 86400000"],
    [{}, "ms must be between 1000 and 86400000"],
    [{ days: 1 }, "ms must be between 1000 and 86400000"],
  ];
  for (const [arg, want] of range) {
    // A fresh state each time: a refused offer must not have opened anything, and a
    // second offer of the same kind at the same instant is the id clash, not the
    // amount, so the two refusals have to be told apart.
    const st = m.init({ ...START_CONFIG, clock: { wMs: 100000000, bMs: 100000000 } });
    assert.equal(refuse(st, 0, { type: "propose", kind: "extend", arg }, "bad_command", 1000).message, want, JSON.stringify(arg));
    assert.deepEqual(st.proposals, [], `a refused amount opened nothing (${JSON.stringify(arg)})`);
  }
  // The two ends of the range are accepted, which is what makes the refusal above a
  // range check rather than a blanket refusal of big numbers.
  const floor = m.init({ ...START_CONFIG, clock: { wMs: 100000000, bMs: 100000000 } });
  assert.deepEqual(offer(floor, 0, "extend", { ms: 1000 }, 1000).arg, { ms: 1000 }, "PACE_MS_MIN exactly");
  const ceiling = m.init({ ...START_CONFIG, clock: { wMs: 100000000, bMs: 100000000 } });
  assert.deepEqual(offer(ceiling, 0, "extend", { ms: 86400000 }, 1000).arg, { ms: 86400000 }, "PACE_MS_MAX exactly");

  // A table with no pace at all cannot be offered one, in either direction: there is
  // nothing to extend and nothing to shorten, and the sentence says which.
  const bare = m.init({ ...START_CONFIG });
  for (const [kind, want] of [["extend", "that table has no clock to extend"], ["shorten", "that table has no clock to shorten"]]) {
    assert.equal(refuse(bare, 0, { type: "propose", kind, arg: { ms: 60000 } }, "bad_command", 1000).message, want);
  }
  // And an offer is the other chair's to answer, whatever its kind.
  const own = m.init({ ...START_CONFIG, clock: { wMs: 100000, bMs: 100000 } });
  const o = offer(own, 0, "extend", { ms: 10000 }, 1000);
  assert.equal(refuse(own, 0, { type: "respond", proposalId: o.proposalId, accept: true }, "bad_command", 1100).message,
    "you cannot answer your own offer");
});

test("a pace offer lapses on a deadline-only table, and lapsing leaves the deadline alone", () => {
  // The case `tick` used to return early on: with no bank there was nothing to
  // accrue, so an unanswered offer sat in the projection past its own advertised
  // `lapsesAt`, answerable forever. Lapsing belongs to the module because the offer
  // lives in the game state, and the deadline must not move when one lapses - a
  // lapsed request changes nobody's clock.
  const st = m.init({ ...START_CONFIG, clock: { perMoveMs: 120000 } });
  const ttl = chess.CONSTANTS_FOR_TEST.PROPOSAL_TTL_MS;
  const opened = offer(st, 0, "extend", { ms: 30000 }, 1000);
  assert.equal(m.tick(st, 1000 + ttl - 1, null).length, 0, "open until the last ms of its ttl");
  assert.deepEqual(m.tick(st, 1000 + ttl, null).map((e) => [e.type, e.payload.reason, e.payload.accept, e.payload.proposalId]),
    [["proposal.resolved", "expired", false, opened.proposalId]], "tick lapses it, with the reason the client renders");
  assert.deepEqual(st.proposals, []);
  assert.equal(st.dueAtMs, 120000, "and the deadline is exactly where init put it");
  refuse(st, 1, { type: "respond", proposalId: opened.proposalId, accept: true }, "bad_command", 1000 + ttl + 1);
  // The window between the lapse instant and the tick that records it is a refusal
  // too, because the client has already been told: an answer must not arrive on an
  // offer the log is about to record as having run out.
  const window = m.init({ ...START_CONFIG, clock: { perMoveMs: 120000 } });
  const o2 = offer(window, 0, "extend", { ms: 30000 }, 1000);
  assert.match(refuse(window, 1, { type: "respond", proposalId: o2.proposalId, accept: true }, "bad_command", 1000 + ttl).message,
    /that offer ran out \d+ s ago \(an offer lapses 60 s after it is made\)/);
});

test("a deadline-only table writes no clock rows, and a banked one writes at most one a second", () => {
  // Two cadence rules in one place, because F6 made them genuinely different rules:
  // a table with a bank writes one `clock.tick` per second of play (CLOCK_EVENT_MS =
  // 1000, the pinned constant, which is also the actor's own heartbeat), and a table
  // with ONLY a deadline writes none until the deadline arrives. The silence is the
  // proof that a pace change cannot be inferred from tick rows: the only row that
  // carries a `dueAtMs` is an accepted offer's row, so a fold can never mistake an
  // ordinary second for somebody being given more time.
  const deadlineOnly = m.init({ ...START_CONFIG, clock: { perMoveMs: 60000 } });
  assert.deepEqual([1000, 2000, 3000, 30000, 59999].map((at) => [at, m.tick(deadlineOnly, at, null).length]),
    [[1000, 0], [2000, 0], [3000, 0], [30000, 0], [59999, 0]],
    "five ticks over a minute of a correspondence game write nothing");
  assert.equal(deadlineOnly.clockAtMs, 0, "and the accrual base is still init's instant: nothing was charged to anybody");
  const bank = m.init({ ...START_CONFIG, clock: { wMs: 100000, bMs: 100000, perMoveMs: 60000 } });
  assert.deepEqual([1000, 2000, 3000, 30000].map((at) => [at, m.tick(bank, at, null).map((e) => e.type)]),
    [[1000, ["clock.tick"]], [2000, ["clock.tick"]], [3000, ["clock.tick"]], [30000, ["clock.tick"]]],
    "the same table with a bank writes exactly one row per second, deadline or no deadline");
  assert.deepEqual(m.tick(bank, 31000, null).map((e) => "dueAtMs" in e.payload), [false],
    "an ordinary tick names no deadline, so a fold never mistakes it for a pace change");
});

// ------------------------------------------------------------------ sub-ms bank (bug hunt 2026-12-12)

test("a sub-millisecond bank is refused, not truncated into an instant flag", () => {
  // 0.5 ms passed `Number.isFinite` and `> 0`, then `Math.trunc` turned both
  // banks into 0: a table that asked for a sub-millisecond clock was seated
  // with clocks already at zero, and the first tick flagged white. The refusal
  // belongs where every other clock number is judged: `init`.
  const st = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    clock: { wMs: 0.5, bMs: 0.5 },
    nowMs: 0,
  });
  assert.ok("code" in st, `init accepted a 0.5 ms bank: ${JSON.stringify(st.st?.clocks ?? null)}`);
  assert.equal(st.code, "bad_config");
  // One side whole, one side fractional: still a typo, still refused.
  const st2 = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    clock: { wMs: 60000, bMs: 60000.25 },
    nowMs: 0,
  });
  assert.ok("code" in st2, "init accepted a 60000.25 ms bank");
  assert.equal(st2.code, "bad_config");
  // Whole numbers still pass, and a deadline keeps its own truncation rule.
  const ok = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    clock: { wMs: 60000, bMs: 60000 },
    nowMs: 0,
  });
  assert.ok(!("code" in ok));
  assert.deepEqual(ok.st.clocks, { w: 60000, b: 60000 });
});

// ------------------------------------------------------------------ fold: banks are a
// property of the TABLE, not of the row (bug hunt 2026-12-12)

test("a clock.tick row never assigns banks to a table that has none", () => {
  // `paceAssign`'s own rule, stated for the fold: banks and their instant are
  // assigned only when the table has banks. The fold's `clock.tick` case checked
  // the ROW (`typeof c.w === "number"`) and not the table, so a row carrying
  // clocks folded onto a no-bank state CREATED them - the state and the fold
  // diverged, and the divergence was persisted by `tickOnce` (the fold result
  // becomes the slot's state), flipping a no-clock table into a clocked one.
  const plain = state({}, { position: false });
  assert.equal(plain.st.clocks, null, "the table starts with no banks");
  const row = { type: "clock.tick", payload: { clocks: { w: 5, b: 5 }, at: 1 } };
  const folded = m.fold(plain, row);
  assert.equal(folded.st.clocks, null, "a row cannot give a no-bank table banks");
  assert.equal(folded.clockAtMs, plain.clockAtMs, "and cannot move its accrual base");
  // The banked table still assigns, as before.
  const timed = state({}, { position: false, clock: { wMs: 9000, bMs: 9000 } });
  const assigned = m.fold(timed, row);
  assert.deepEqual(assigned.st.clocks, { w: 5, b: 5 });
  assert.equal(assigned.clockAtMs, 1);
  // A no-bank table's `tick` emits nothing anyway; this locks the fold side of
  // the same rule so a hand-edited or replayed row cannot smuggle clocks in.
  assert.deepEqual(m.tick(plain, 10_000, null), []);
});

// ------------------------------------------------------------------ bank ceiling (bug hunt 2026-12-12)

test("a bank beyond what the row can hold is refused, not a 500 at create time", () => {
  // `clockWMs`/`clockBMs` are Int columns: Prisma refuses a value outside the
  // 64-bit signed range with "Unable to fit value", which the route answers as
  // an unhandled 500 - AFTER the table row's codes were about to be minted.
  // `perMoveMs` already has its own ceiling (86 400 000); the bank needs one
  // too, or a create body with `wMs: 1e21` takes the request down with a 500.
  const tooBig = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    clock: { wMs: 2 ** 62, bMs: 60000 },
    nowMs: 0,
  });
  assert.ok("code" in tooBig, `init accepted wMs 2^62 (Prisma would 500 on the row)`);
  assert.equal(tooBig.code, "bad_config");
  // A bank that still fits is accepted, right up to the ceiling.
  const fits = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    clock: { wMs: 2 ** 53 - 1, bMs: 60000 },
    nowMs: 0,
  });
  assert.ok(!("code" in fits), "a bank inside the safe-integer range passes");
});

// ------------------------------------------------------------------ perMoveMs whole ms (bug hunt 2026-12-12)

test("a fractional per-move budget is refused, not truncated", () => {
  // The bank already refuses fractions (a truncated bank is a bank nobody
  // asked for, and below 1 ms it truncates to zero); `perMoveMs` had the same
  // hole: 1500.5 passed the range check and was stored as 1500, so the table
  // ran a budget it was never given. The refusal belongs in `init`, where the
  // bank's is.
  const st = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    clock: { perMoveMs: 1500.5 },
    nowMs: 0,
  });
  assert.ok("code" in st, `init accepted perMoveMs 1500.5: perMove=${st.perMove}`);
  assert.equal(st.code, "bad_config");
  // Whole numbers still pass, at both ends of the range.
  const lo = m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, clock: { perMoveMs: 1000 }, nowMs: 0 });
  assert.ok(!("code" in lo));
  const hi = m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, clock: { perMoveMs: 86_400_000 }, nowMs: 0 });
  assert.ok(!("code" in hi));
});

// ------------------------------------------------------------------ date headers (bug hunt 2026-12-13)

test("a row outside the Date range is refused, not rendered as an invalid date", () => {
  // `dateHeaders` renders `rows[0].ts` through `new Date(ts)`. A ts past
  // `Date`'s own bound (±8.64e15) is an Invalid Date: its fields are NaN and
  // `toISOString()` THROWS. Every server-written ts is `Date.now()` (in range),
  // so the honest answer for a row the process could not have written is a
  // refusal - a file dated `NaN.NaN.NaN`, or a 500, is neither.
  const st = m.init({ ...START_CONFIG, clock: { wMs: 100000, bMs: 100000 } });
  const steps = [[Date.now(), "seat0", run(st, 0, { type: "move", from: "e2", to: "e4" }, Date.now())]];
  const outOfRange = 8.64e15 + 1; // just past the largest representable instant
  const rows = exportRows(steps).map((r) => ({ ...r, ts: outOfRange }));
  const file = m.exportFile(exportCtx(rows));
  assert.ok("code" in file, `exportFile rendered an out-of-range row instead of refusing: ${String(file.text).slice(0, 80)}`);
  assert.equal(file.code, "bad_config");
  // The instant itself is the refusal's subject, and a negative out-of-range ts
  // is the same refusal (its `[Date]` fields are NaN too, and its `toISOString`
  // does not throw - which is exactly the case that would silently ship junk).
  const neg = exportRows(steps).map((r) => ({ ...r, ts: -outOfRange }));
  const negFile = m.exportFile(exportCtx(neg));
  assert.ok("code" in negFile, "a negative out-of-range ts must be refused too");
  assert.equal(negFile.code, "bad_config");
  // In-range extremes still render: the bound is the Date's, not a tighter one.
  const edge = exportRows(steps).map((r) => ({ ...r, ts: 8.64e15 }));
  const edgeFile = m.exportFile(exportCtx(edge));
  assert.ok(!("code" in edgeFile), `the largest representable instant must still render: ${JSON.stringify(edgeFile)}`);
  assert.ok(edgeFile.text.includes('[Date "275760.09.13"]'), "and it renders as the date it is");
});
