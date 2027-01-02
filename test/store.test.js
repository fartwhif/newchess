import { fileURLToPath } from "node:url";
import path from "node:path";
const __dirname_compat = path.dirname(fileURLToPath(import.meta.url));
"use strict";

/**
 * The store (plan §4, §6): the real `src/store.ts` functions over a real SQLite
 * file created for this file alone. Idempotent `cmdId`, the seq guard, the
 * table-vs-game stream counters, snapshot + fold equivalence, and the expiry
 * sweep.
 *
 * Isolation: `src/db.ts` builds its PrismaClient from `process.env.DATABASE_URL`
 * at import time, so the temp file is chosen, pushed to, and pointed at BEFORE
 * `dist/db.js` is required. Nothing here assumes a shared database or that test
 * files run in any order, and nothing here opens a TCP port.
 */

import test from "node:test";
import {  before, after  } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import {  execFileSync  } from "node:child_process";

const ROOT = path.join(__dirname_compat, "..");

// Test key material for the credential model, named so it reads as a fixture and
// not as a deployment secret.
const PLACEHOLDER_CODE_KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "newchess-store-"));
const DB_FILE = path.join(TMP, "game.db");
process.env.DATABASE_URL = `file:${DB_FILE}`;
process.env.CODE_LOOKUPS_KEY = PLACEHOLDER_CODE_KEY_HEX;
process.env.CODE_SEAL_KEY = PLACEHOLDER_CODE_KEY_HEX;

// The schema this build's store talks to, applied to the fresh file by the same
// tool the container's entrypoint uses. the generated
// client is already in the tree.
execFileSync(process.execPath, [
  path.join(ROOT, "node_modules", "prisma", "build", "index.js"),
  "db", "push", "--accept-data-loss",
  "--schema", path.join(ROOT, "prisma", "schema.prisma"),
], { cwd: ROOT, stdio: "pipe", env: { ...process.env, PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: "yes - this pushes a throwaway test database the file just created, never a real one" } });
const store = await import("../dist/store.js");
const codes = await import("../dist/codes.js");
const chess = await import("../dist/chess/module.js");

const { prisma, initDb } = await import("../dist/db.js");

const m = chess.chessModule;
const DAY_MS = 86_400_000;

/** A fresh joinable table, with a real (base32) id and no codes to speak of. */
async function newTable(opts) {
  const o = opts || {};
  const id = o.id ?? codes.makeTableId();
  await store.createTable({
    id,
    name: o.name ?? "store test",
    gameId: o.gameId ?? "chess",
    variant: o.variant ?? "standard",
    config: { seatColor: { 0: "white", 1: "black" } },
    status: o.status ?? "lobby",
    format: o.format ?? "single",
    seriesLen: 1,
    sides: "white",
    clockWMs: null,
    clockBMs: null,
    // No deadline either: `createTable` truncates this into a BigInt, so a fixture that
    // means "no pace" must name the key rather than leave it undefined.
    clockPMs: null,
    // Default: a week out, so the sweep leaves it alone unless a test says so.
    expiresAt: o.expiresAt ?? Date.now() + 7 * DAY_MS,
    codes: [],
    // A fixture table is on the directory like every real one, so a sweep test that
    // counts directory rows is counting its own fixtures rather than the sweep.
    listed: o.listed,
  });
  return id;
}

/** A table row and its created event, written directly so legacy stored shapes can be tested. */
async function storedTable(variant, createdPayload) {
  const id = codes.makeTableId();
  const payload = createdPayload ?? { tableId: id, game: "chess", variant };
  await newTable({ id, gameId: payload.game ?? "chess", variant });
  await store.appendEvents(id, store.tableStream(id), 1, [ev("table.created", payload)]);
  return id;
}

/** Commit events on a table stream at the actor's own belief about the head. */
async function commitTable(id, cmdId, events, expectedSeq, ack) {
  return store.commitCommand({
    tableId: id,
    streamId: store.tableStream(id),
    cmdId,
    expectedSeq,
    events,
    ack: ack ?? { ok: true },
  });
}

function ev(type, payload) {
  return { actor: "test", type, payload };
}

/** Reject on purpose, returning the error (or null when it resolved). */
async function failure(promise) {
  return promise.then(() => null, (e) => e);
}

/** The JSON-round-tripped form of a module state, as the DB would hold it. */
function asStoredJson(v) {
  return JSON.parse(JSON.stringify(v));
}

before(async () => {
  // WAL, busy_timeout and the column/PK shape asserts, exactly as the container
  // runs them at startup. A `db push` that failed to make a PK would die here.
  await initDb();
});

after(async () => {
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ------------------------------------------------------------------- streams

test("stream ids: t: for the table, g: for a game, and nothing else parses", () => {
  const id = "ABCDEFGH";
  assert.equal(store.tableStream(id), `t:${id}`);
  assert.equal(store.gameStream(id, 3), `g:${id}-3`);
  assert.deepEqual(store.parseStream(`t:${id}`), { tableId: id, gameNo: null });
  assert.deepEqual(store.parseStream(`g:${id}-12`), { tableId: id, gameNo: 12 });
  for (const bad of ["", "x:ABCDEFGH", "g:ABCDEFG-1", "t:abcdefgh", "g:ABCDEFGH-x", "t:ABCDEFGH-0x"]) {
    assert.throws(() => store.parseStream(bad), /malformed stream id/, bad);
  }
  // A `t:` id that carries a game suffix parses as that game: the grammar checks
  // the shape, not which verb owns which shape. A `g:` id with NO suffix is
  // refused, because read as a table stream it would take the TABLE's seq
  // counter for a game and corrupt a stream's numbering.
  assert.deepEqual(store.parseStream(`t:${id}-1`), { tableId: id, gameNo: 1 });
  assert.throws(() => store.parseStream(`g:${id}`), /malformed stream id/, "g:<id> with no game");
});

test("a created table is joinable and starts at seq 1 with two seats", async () => {
  const id = await newTable();
  const { table, seats } = await store.loadTable(id);
  assert.equal(table.id, id);
  assert.equal(table.seq, 1, "seq 1 is the next free seq, so event seqs start at 1");
  assert.equal(table.status, "lobby");
  assert.deepEqual(JSON.parse(table.config), { seatColor: { 0: "white", 1: "black" } },
    "config reads back as the JSON string the row holds");
  assert.equal(seats.length, 2);
  assert.deepEqual(seats.map((s) => s.seat), [0, 1]);
  assert.deepEqual(seats.map((s) => s.generation), [1, 1]);
  assert.deepEqual(seats.map((s) => s.claimedAt), [null, null]);
  assert.equal(table.lastPlayerAt, table.createdAt, "a table nobody joined still has a real TTL");

  const stream = store.tableStream(id);
  assert.equal(await store.headSeq(stream), 1);
  assert.equal(await store.lastWrittenSeq(stream), 0, "no events written yet");
  await assert.rejects(() => store.loadSeries(id, 1), store.NotFound);
  await assert.rejects(() => store.headSeq(store.gameStream(id, 4)), store.NotFound);
  await assert.rejects(() => store.loadTable("ABCDEFGH"), store.NotFound);
});

// ------------------------------------------------- legacy stored variants

test("stored chess rows and event payloads normalize their removed variant to standard", async () => {
  const id = await storedTable("dark");
  const loaded = await store.loadTable(id);
  assert.equal(loaded.table.variant, "standard", "an old chess row remains readable as regular chess");
  const listed = await store.listListed(50);
  assert.equal(listed.find((row) => row.id === id).variant, "standard", "the directory uses the same normalization");
  const rows = await store.readEvents(store.tableStream(id), 1, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload.variant, "standard", "the stored table.created payload is normalized on every read");
  assert.equal(rows[0].payload.game, "chess");

  // Normalization is scoped to chess: another game keeps its own variant name.
  const otherId = await storedTable("other", { tableId: "OTHER01", game: "go", variant: "other" });
  assert.equal((await store.loadTable(otherId)).table.variant, "other");
  const otherRows = await store.readEvents(store.tableStream(otherId), 1, 1);
  assert.equal(otherRows[0].payload.variant, "other");
});

// ------------------------------------------------------------------- commits

test("commitCommand appends in seq order and returns what fan-out needs", async () => {
  const id = await newTable();
  const stream = store.tableStream(id);
  const first = await commitTable(id, "cmd-order-1",
    [ev("table.created", { tableId: id }), ev("seat.claimed", { seat: 0 })], 1);
  assert.equal(first.replayed, false);
  assert.equal(first.seq, 2, "the LAST seq this command wrote");
  assert.deepEqual(first.events.map((e) => e.seq), [1, 2]);
  assert.deepEqual(first.events.map((e) => e.type), ["table.created", "seat.claimed"]);
  assert.deepEqual(first.events[0].payload, { tableId: id });
  assert.equal(first.events[0].actor, "test");
  assert.equal(first.events[0].cmdId, "cmd-order-1");
  assert.ok(Number.isFinite(first.events[0].ts) && first.events[0].ts > 0);
  assert.equal(JSON.parse(first.ack).ok, true, "the ack is the stored JSON body");
  assert.equal(await store.headSeq(stream), 3);
  assert.equal(await store.lastWrittenSeq(stream), 2);

  const second = await commitTable(id, "cmd-order-2", [ev("seat.left", { seat: 0 })], 3);
  assert.deepEqual(second.events.map((e) => e.seq), [3], "monotonic, no gap, no reuse");
  assert.equal(await store.headSeq(stream), 4);

  // A command with no events is a programming error, not a silent no-op: an ack
  // for something that wrote nothing would let a client believe it had landed.
  await assert.rejects(() => commitTable(id, "cmd-order-3", [], 4), /at least one event/);
  assert.equal(await store.headSeq(stream), 4, "and it did not move the counter");
  assert.equal((await store.readEvents(stream, 1, 100)).length, 3);
});

test("the same cmdId twice replays the stored ack and writes zero rows", async () => {
  const id = await newTable();
  const stream = store.tableStream(id);
  const events = [ev("game.move", { ply: 1, san: "e2e4" }), ev("game.ended", { reason: "resign" })];
  const first = await commitTable(id, "cmd-repeat-1", events, 1, { ok: true, seq: 2, projection: { ply: 1 } });
  assert.equal(first.replayed, false);

  const again = await commitTable(id, "cmd-repeat-1", events, 1, { ok: true, seq: 2, projection: { ply: 1 } });
  assert.equal(again.replayed, true);
  assert.equal(again.seq, first.seq, "a retry answers with the original seq");
  assert.equal(again.ack, first.ack, "and the original ack, byte for byte");
  assert.deepEqual(again.events.map((e) => e.seq), first.events.map((e) => e.seq));
  assert.deepEqual(again.events.map((e) => e.payload), first.events.map((e) => e.payload));
  assert.equal((await store.readEvents(stream, 1, 100)).length, 2, "and it added no rows");
  assert.equal(await store.headSeq(stream), 3, "nor moved the counter");

  // The retry's own event list and ack are irrelevant: what comes back is what
  // was stored, so a client that lost the ack can resend anything at all.
  const third = await commitTable(id, "cmd-repeat-1", [ev("seat.left", { seat: 1 })], 99, { different: true });
  assert.equal(third.replayed, true);
  assert.equal(third.ack, first.ack, "the ack the client lost, not the one it resent");
  assert.equal(third.events.length, 2, "and not the event it resent");

  // The stored row is readable for the actor's own dedupe path.
  const cmd = await store.findCommand(id, "cmd-repeat-1");
  assert.equal(cmd.cmdId, "cmd-repeat-1");
  assert.equal(cmd.seq, 2);
  assert.equal(cmd.ack, first.ack);
  assert.equal(await store.findCommand(id, "never-sent"), null);

  // A different cmdId is a different command, even with an identical body.
  const other = await commitTable(id, "cmd-repeat-2", [ev("seat.left", { seat: 1 })], 3);
  assert.equal(other.replayed, false);
  assert.equal(other.seq, 3);
  assert.equal((await store.readEvents(stream, 1, 100)).length, 3);

  // `appendEvents` is the cmdId-null path (ticks, presence, sweeps): those never
  // dedupe, store no command row, and their ack is an empty object.
  const tick1 = await store.appendEvents(id, stream, 4, [ev("clock.tick", { at: 1 })]);
  const tick2 = await store.appendEvents(id, stream, 5, [ev("clock.tick", { at: 2 })]);
  assert.equal(tick1.replayed, false);
  assert.equal(tick2.replayed, false, "an unnamed command is not idempotent");
  assert.deepEqual([tick1.seq, tick2.seq], [4, 5]);
  assert.equal(tick1.events[0].cmdId, null);
  assert.deepEqual(JSON.parse(tick1.ack), {}, "and its ack is an empty object");
  assert.equal((await store.readEvents(stream, 1, 100)).filter((e) => e.cmdId === null).length, 2);
});

test("a rival expectedSeq loses with SeqConflict and writes nothing", async () => {
  const id = await newTable();
  const stream = store.tableStream(id);
  await commitTable(id, "cmd-race-1", [ev("seat.claimed", { seat: 0 })], 1);
  const before = await store.readEvents(stream, 1, 100);

  // Two commits holding the same belief: the first wins, the second is a 409.
  const loser = await failure(commitTable(id, "cmd-race-2", [ev("seat.claimed", { seat: 1 })], 1));
  assert.ok(loser instanceof store.SeqConflict, `expected SeqConflict, got ${loser}`);
  assert.equal(loser.name, "SeqConflict");
  assert.match(loser.message, new RegExp(`stream ${stream} expected next seq 1, found 2`));
  const after = await store.readEvents(stream, 1, 100);
  assert.equal(after.length, before.length, "the loser wrote no event");
  assert.equal(await store.headSeq(stream), 2, "nor advanced the counter");
  assert.equal(await store.findCommand(id, "cmd-race-2"), null, "and its cmdId is not recorded");

  // Stale beliefs in both directions are conflicts.
  for (const expected of [0, 5, 99]) {
    const e = await failure(commitTable(id, `cmd-race-stale-${expected}`, [ev("presence.joined", {})], expected));
    assert.ok(e instanceof store.SeqConflict, `expectedSeq ${expected}`);
  }
  assert.equal((await store.readEvents(stream, 1, 100)).length, 1);

  // A commit against a table that does not exist is the same shape of failure:
  // the counter row it needs is simply absent.
  const ghost = await failure(commitTable("ABCDEFGH", "cmd-ghost", [ev("table.created", {})], 1));
  assert.ok(ghost instanceof store.SeqConflict);
  assert.match(ghost.message, /found no counter row/);

  // The winning writer may then continue from its own new head.
  const win = await commitTable(id, "cmd-race-3", [ev("seat.claimed", { seat: 1 })], 2);
  assert.equal(win.seq, 2);
  assert.equal((await store.readEvents(stream, 1, 100)).length, 2);
});

// ----------------------------------------------------- per-stream counters

test("the game stream and the table stream count independently", async () => {
  const id = await newTable();
  const tStream = store.tableStream(id);
  const gStream = store.gameStream(id, 1);
  const START = asStoredJson(m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: 0 }));

  const t1 = await commitTable(id, "cmd-mix-1", [ev("table.created", { tableId: id })], 1);
  assert.equal(t1.seq, 1);
  assert.equal(await store.headSeq(tStream), 2);

  // First command of a game: seeds the series row AND writes its events.
  const st = m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: 111 });
  const mv = chess.applyAt(st, 0, { type: "move", from: "e2", to: "e4" }, 222);
  const g1 = await store.commitCommand({
    tableId: id, streamId: gStream, cmdId: "cmd-game-1", expectedSeq: 1,
    events: mv.map((e) => ev(e.type, e.payload)), ack: { ok: true, seq: 1 },
    game: { gameNo: 1, state: JSON.stringify(st), startedAt: 12345 },
  });
  assert.equal(g1.seq, 1);
  assert.equal(await store.headSeq(gStream), 2, "the game stream counted from 1");
  assert.equal(await store.headSeq(tStream), 2, "the table stream's head did not move");

  const series = await store.loadSeries(id, 1);
  assert.equal(series.seq, 2, "the series row IS the game stream's counter");
  assert.equal(series.startedAt, 12345, "seeded from the envelope");
  assert.equal(series.endedAt, null);
  assert.equal(series.result, null, "a move is not a result");
  assert.equal(m.view(JSON.parse(series.state), "watcher", null).board.e4, "pawn-white",
    "and the state the row describes");

  // The two logs keep their own seq spaces, and a read of one never sees the other.
  const tEvents = await store.readEvents(tStream, 1, 50);
  const gEvents = await store.readEvents(gStream, 1, 50);
  assert.deepEqual(tEvents.map((e) => e.type), ["table.created"]);
  assert.deepEqual(gEvents.map((e) => e.type), ["game.move"]);
  assert.deepEqual(tEvents.map((e) => e.seq), [1]);
  assert.deepEqual(gEvents.map((e) => e.seq), [1]);

  // A second game in the same table is a third stream, counted from 1 too.
  const g2Stream = store.gameStream(id, 2);
  const g2 = await store.commitCommand({
    tableId: id, streamId: g2Stream, cmdId: "cmd-game-2", expectedSeq: 1,
    events: [ev("game.started", { gameNo: 2 })], ack: { ok: true },
    game: { gameNo: 2, state: JSON.stringify(START) },
  });
  assert.equal(g2.seq, 1);
  assert.equal(await store.headSeq(g2Stream), 2);
  assert.equal(await store.headSeq(gStream), 2);
  assert.ok((await store.loadSeries(id, 2)).startedAt > 0, "its own startedAt, defaulted to now");

  // A game commit against a stale series counter conflicts, exactly as a table
  // commit does against the table row.
  const stale = await failure(store.commitCommand({
    tableId: id, streamId: gStream, cmdId: "cmd-game-stale", expectedSeq: 1,
    events: [ev("game.move", { ply: 2 })], ack: { ok: true },
    game: { gameNo: 1, state: JSON.stringify(START) },
  }));
  assert.ok(stale instanceof store.SeqConflict);
  assert.match(stale.message, /expected next seq 1, found 2/);
  assert.equal(await store.headSeq(gStream), 2);

  // ...and a game commit for a series row that does not exist cannot claim a seq.
  const missing = await failure(store.commitCommand({
    tableId: id, streamId: store.gameStream(id, 7), cmdId: "cmd-game-7", expectedSeq: 1,
    events: [ev("game.started", { gameNo: 7 })], ack: { ok: true },
  }));
  assert.ok(missing instanceof store.SeqConflict, "no counter row to guard");
  assert.equal((await failure(store.loadSeries(id, 7))) instanceof store.NotFound, true);
});

test("a later game commit stamps state without losing startedAt, endedAt or result", async () => {
  const id = await newTable();
  const gStream = store.gameStream(id, 1);
  const st = m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: 10 });
  const seed = chess.applyAt(st, 0, { type: "move", from: "e2", to: "e4" }, 20);
  const first = await store.commitCommand({
    tableId: id, streamId: gStream, cmdId: "cmd-env-1", expectedSeq: 1,
    events: seed.map((e) => ev(e.type, e.payload)), ack: { ok: true },
    game: { gameNo: 1, state: JSON.stringify(st), startedAt: 555, endedAt: null, result: null },
  });
  assert.equal(first.seq, 1);
  assert.equal((await store.loadSeries(id, 1)).startedAt, 555);

  // A plain continuation: no startedAt, no result. Neither may be blanked.
  const mv2 = chess.applyAt(st, 1, { type: "move", from: "e7", to: "e5" }, 30);
  await store.commitCommand({
    tableId: id, streamId: gStream, cmdId: "cmd-env-2", expectedSeq: 2,
    events: mv2.map((e) => ev(e.type, e.payload)), ack: { ok: true },
    game: { gameNo: 1, state: JSON.stringify(st) },
  });
  let row = await store.loadSeries(id, 1);
  assert.equal(row.startedAt, 555, "COALESCE keeps the original start");
  assert.equal(row.seq, 3);
  assert.equal(JSON.parse(row.state).ply, 2, "while the state itself does advance");

  // The end commit lands result + endedAt, and a later commit that names neither
  // must not wipe them (an intermission or a rematch writes the row again).
  const ended = { reason: "mate", winnerSeat: 1 };
  await store.commitCommand({
    tableId: id, streamId: gStream, cmdId: "cmd-env-3", expectedSeq: 3,
    events: [ev("game.ended", { reason: "mate", winnerSeat: 1 })], ack: { ok: true },
    game: { gameNo: 1, state: JSON.stringify(st), endedAt: 777, result: JSON.stringify(ended) },
  });
  row = await store.loadSeries(id, 1);
  assert.equal(row.endedAt, 777);
  assert.deepEqual(JSON.parse(row.result), ended);
  await store.appendEvents(id, gStream, 4, [ev("presence.left", {})], { gameNo: 1, state: JSON.stringify(st) });
  row = await store.loadSeries(id, 1);
  assert.equal(row.endedAt, 777, "a later append did not clear the end time");
  assert.deepEqual(JSON.parse(row.result), ended, "nor the result");
  assert.equal(row.startedAt, 555);

  // `saveSeriesState` is the checkpoint path the actor uses to stamp a fold
  // without a new event; it writes the same three fields and cannot move seq.
  await store.saveSeriesState(id, 1, JSON.stringify(st), 777, JSON.stringify(ended));
  row = await store.loadSeries(id, 1);
  assert.equal(row.startedAt, 555, "and it leaves the start alone");
  assert.equal(row.seq, 5, "the counter is commitCommand's alone");

  // A checkpoint for a game with no series row is a write failure: the store's
  // UPDATE finds no row and Prisma reports it. Asserted as-measured (this is NOT
  // the store's own NotFound, which is what the matching read answers).
  const err = await failure(store.saveSeriesState(id, 9, "{}", null, null));
  assert.ok(err, "a checkpoint on a missing series row fails");
  assert.match(String(err.message ?? err), /series/i);
  await assert.rejects(() => store.loadSeries(id, 9), store.NotFound);
});

// -------------------------------------------------------------- event ranges

test("readEvents is inclusive, and empty above the head", async () => {
  const id = await newTable();
  const stream = store.tableStream(id);
  for (let i = 1; i <= 5; i++) {
    await store.appendEvents(id, stream, i, [ev("presence.joined", { n: i })]);
  }
  const head = await store.headSeq(stream);
  assert.equal(head, 6);

  const all = await store.readEvents(stream, 1, 5);
  assert.deepEqual(all.map((e) => e.payload.n), [1, 2, 3, 4, 5]);
  assert.deepEqual((await store.readEvents(stream, 3, 3)).map((e) => e.seq), [3], "to is inclusive");
  assert.deepEqual((await store.readEvents(stream, 3, 4)).map((e) => e.seq), [3, 4]);
  assert.deepEqual((await store.readEvents(stream, 2, 99)).map((e) => e.seq), [2, 3, 4, 5], "a to past the head clamps");
  assert.deepEqual(await store.readEvents(stream, 6, 10), [], "nothing exists at the head");
  assert.deepEqual(await store.readEvents(stream, 7, 6), [], "from above to reads empty, not backwards");
  assert.deepEqual(await store.readEvents(stream, 10, 20), [], "a range wholly above the head");
  assert.deepEqual(await store.readEvents(store.gameStream(id, 3), 1, 5), [], "a stream with no events");

  assert.deepEqual((await store.readEventsFrom(stream, 1)).map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual((await store.readEventsFrom(stream, 4)).map((e) => e.seq), [4, 5]);
  assert.deepEqual((await store.readEventsFrom(stream, 5)).map((e) => e.seq), [5]);
  assert.deepEqual(await store.readEventsFrom(stream, 6), [], "from === head replays nothing");
  assert.deepEqual(await store.readEventsFrom(stream, 9), [], "and from above the head does too");
  // An SSE resume from head-1 gets exactly the one event it had not seen.
  assert.equal((await store.readEventsFrom(stream, head - 1)).length, 1);

  const rows = await store.readEvents(stream, 1, 5);
  assert.deepEqual(rows.map((e) => e.cmdId), [null, null, null, null, null], "appendEvents leaves no command row");
  assert.deepEqual(rows.map((e) => e.actor), ["test", "test", "test", "test", "test"]);
  assert.ok(rows.every((e, i) => i === 0 || e.seq > rows[i - 1].seq), "ascending");
});

// -------------------------------------------------------- snapshot + fold

test("a snapshot plus a fold of the tail equals the live state at the later seq", async () => {
  const id = await newTable();
  const gStream = store.gameStream(id, 1);
  const st = m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: 0 });
  const line = [[0, "e2", "e4"], [1, "e7", "e5"], [0, "g1", "f3"], [1, "b8", "c6"], [0, "f1", "c4"]];

  // Commit each ply as its own command, capturing the module state it produced.
  const states = [];
  const eventSeqOfPly = [];
  for (let i = 0; i < line.length; i++) {
    const [seat, from, to] = line[i];
    const events = chess.applyAt(st, seat, { type: "move", from, to }, 1000 * (i + 1));
    assert.ok(Array.isArray(events), JSON.stringify(events));
    const state = asStoredJson(st);
    const res = await store.commitCommand({
      tableId: id, streamId: gStream, cmdId: `cmd-fold-${i}`, expectedSeq: i + 1,
      events: events.map((e) => ev(e.type, e.payload)), ack: { ok: true },
      game: { gameNo: 1, state: JSON.stringify(state), startedAt: 1000 * (i + 1) },
    });
    states.push(state);
    eventSeqOfPly.push(res.seq);
  }
  const head = await store.headSeq(gStream);
  assert.deepEqual(eventSeqOfPly, [1, 2, 3, 4, 5]);
  assert.equal(head, eventSeqOfPly[4] + 1);

  // Checkpoint at ply 2, the way the actor does every 50 events.
  await store.saveSnapshot(gStream, eventSeqOfPly[1], JSON.stringify(states[1]));
  const snap = await store.loadSnapshot(gStream, head - 1);
  assert.equal(snap.seq, 2, "the newest snapshot at or below the seq asked for");
  assert.deepEqual(JSON.parse(snap.state), states[1]);

  const tail = await store.readEvents(gStream, snap.seq + 1, head - 1);
  assert.deepEqual(tail.map((e) => e.seq), [3, 4, 5]);
  let folded = JSON.parse(snap.state);
  for (const e of tail) folded = m.fold(folded, { type: e.type, payload: e.payload });
  assert.deepEqual(asStoredJson(folded), states[4],
    "snapshot + fold(tail) must equal the state the last commit stamped");
  assert.deepEqual(JSON.parse((await store.loadSeries(id, 1)).state), asStoredJson(folded),
    "including the state the row itself holds");

  // A seq with no snapshot at or below it means fold-from-the-start.
  assert.equal(await store.loadSnapshot(gStream, 1), null);
  let fromStart = m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: 0 });
  for (const e of await store.readEvents(gStream, 1, head - 1)) {
    fromStart = m.fold(fromStart, { type: e.type, payload: e.payload });
  }
  assert.deepEqual(asStoredJson(fromStart), states[4], "folding the whole log lands in the same place");

  // A rewind is the same mechanism at a past seq: snapshot + fold to seq 4.
  let rewound = JSON.parse(snap.state);
  for (const e of await store.readEvents(gStream, snap.seq + 1, 4)) {
    rewound = m.fold(rewound, { type: e.type, payload: e.payload });
  }
  assert.deepEqual(asStoredJson(rewound), states[3], "the state as of ply 4");

  // Snapshots are keyed by (stream, seq) and an upsert replaces the state, so a
  // re-checkpoint of the same seq cannot leave two versions.
  const otherStream = store.gameStream(id, 2);
  await store.saveSnapshot(otherStream, 7, "{}");
  assert.equal((await store.loadSnapshot(otherStream, 9)).state, "{}");
  await store.saveSnapshot(otherStream, 7, '{"v":1}');
  assert.equal((await store.loadSnapshot(otherStream, 7)).state, '{"v":1}');
  assert.equal((await store.loadSnapshot(gStream, 5)).seq, 2, "and it did not leak across streams");
  assert.equal(await store.loadSnapshot(store.tableStream(id), 9), null);
});

// ------------------------------------------------------------------ sweep

test("sweepExpired tombstones a past-expiry table and leaves a live one alone", async () => {
  const gone = await newTable({ expiresAt: Date.now() - 1000 });
  const live = await newTable({ expiresAt: Date.now() + 2 * DAY_MS });

  // Give both a log, seats, a session, a code and a command row to lose.
  for (const id of [gone, live]) {
    const stream = store.tableStream(id);
    await store.appendEvents(id, stream, 1, [ev("table.created", { tableId: id })]);
    await store.commitCommand({
      tableId: id, streamId: store.gameStream(id, 1), cmdId: "cmd-sweep-game", expectedSeq: 1,
      events: [ev("game.started", { gameNo: 1 })], ack: { ok: true },
      game: { gameNo: 1, state: '{"v":1}', startedAt: 1 },
    });
    await store.saveSnapshot(store.gameStream(id, 1), 1, '{"v":1}');
    await store.claimSeat(id, 0, "Matt");
    await store.sessionCreate({
      tokenHash: "hash-" + id, tableId: id, role: "player", seat: 0,
      generation: 1, idleExpiresAt: Date.now() + DAY_MS,
    });
    await store.insertCode({ canon: codes.encodeCode("resume"), tableId: id, kind: "resume", seat: 0, generation: 1, maxUses: 1 });
    // List the doomed table so the sweep has a listing to take away, and list it the way
    // the server does - on a table-stream commit, because a listing IS a row. The live
    // table gets one too, so "the sweep cleared every listing" cannot pass this test.
    await store.commitCommand({
      tableId: id, streamId: stream, cmdId: "cmd-sweep-list", expectedSeq: 2,
      events: [ev("table.listed", { on: true, bySeat: 0 })], ack: { ok: true },
      listed: { on: true, at: 1_700_000_000_000 },
    });
  }
  assert.equal((await store.readEvents(store.tableStream(gone), 1, 9)).length, 2,
    "the doomed table's log holds its created row AND the listing row");
  assert.equal((await store.loadTable(gone)).table.listed, true, "both fixtures are listed going in");
  assert.equal((await store.loadTable(live)).table.listed, true, "including the one that survives");
  // The doomed fixture is on the directory by its ROW and not by the query: its TTL
  // ran out, so `listListed`'s `expiresAt > now` has already passed it by while its
  // row still says `listed:true`. That gap is the whole point of clearing the flag in
  // the tombstone write - the row is what a later reader trusts, and a row that lies
  // about the list is a row that will be listed again the day somebody adds a second
  // way to read the directory.
  assert.equal((await store.listListed(50)).some((r) => r.id === live), true, "the live fixture is on it");
  assert.equal((await store.listListed(50)).some((r) => r.id === gone), false, "and the expired one is not");

  const swept = await store.sweepExpired();
  assert.deepEqual(swept.expired, [gone], "only the table whose TTL ran out");
  assert.equal(swept.dropped.length, 0, "and no tombstone is old enough to drop yet");

  const tomb = (await store.loadTable(gone)).table;
  assert.equal(tomb.status, "expired", "a tombstone, not a deletion: an old code must answer expired");
  assert.ok(tomb.expiresAt > Date.now() + 89 * DAY_MS, "and it survives the 90-day tombstone window");
  // The claim that makes this a property of the ROW rather than of the list query: the
  // tombstone itself says `listed:false`, so no future query has to remember to filter on
  // status to keep a dead table out of the directory.
  assert.equal(tomb.listed, false, "a tombstone is off the list in its OWN row, not merely filtered out");
  assert.equal(tomb.listedAt, null, "and it leaves no ordering stamp behind for a sorter to trip on");
  assert.equal((await store.listListed(50)).some((r) => r.id === gone), false,
    "so the directory query cannot return it");
  assert.equal((await store.readEvents(store.tableStream(gone), 1, 9)).length, 0, "its table log is gone");
  assert.equal((await store.loadTable(gone)).seats.length, 0, "its seats are gone");
  assert.equal(await store.findCommand(gone, "cmd-sweep-game"), null, "its command rows are gone");
  await assert.rejects(() => store.loadSeries(gone, 1), store.NotFound, "its series rows are gone");
  assert.equal(await store.sessionFind("hash-" + gone), null, "and its sessions are gone");

  // The code rows are what a tombstone KEEPS: they are the only thing left that
  // can answer a door question ("expired", not "unknown") for a code somebody
  // still holds, so they survive until the tombstone itself is dropped below.
  const keptCode = await store.findCodeByHmac((await store.listCodes(gone))[0].lookupHmac);
  assert.equal(keptCode.tableId, gone);
  assert.notEqual(store.revealCode(keptCode.sealedCode), null, "and it still reveals its own code");

  const kept = (await store.loadTable(live)).table;
  assert.equal(kept.status, "lobby", "a live table is untouched");
  assert.ok(kept.expiresAt > Date.now() + DAY_MS, "and its TTL is not shortened by the sweep");
  assert.equal(kept.listed, true, "including its listing: the sweep is not a listing sweep");
  assert.equal((await store.listListed(50)).some((r) => r.id === live), true,
    "and it is still in the directory, so what disappeared was the tombstone, not the list");
  assert.equal((await store.readEvents(store.tableStream(live), 1, 9)).length, 2,
    "its log survives - both rows of it, the created one and the listing the sweep left alone");
  assert.equal((await store.listCodes(live)).length, 1, "its code survives");
  assert.equal((await store.loadTable(live)).seats.length, 2);
  assert.equal((await store.loadSeries(live, 1)).state, '{"v":1}');
  assert.notEqual(await store.sessionFind("hash-" + live), null);
  assert.equal((await store.loadSnapshot(store.gameStream(live, 1), 5)).state, '{"v":1}');

  // A sweep is idempotent and does not re-tombstone what it already tombstoned.
  const again = await store.sweepExpired();
  assert.deepEqual(again.expired, [], "the tombstone is out of the sweep's status filter");
  assert.deepEqual(again.dropped, []);

  // A finished table whose TTL ran out is swept too: its log is cleared the same
  // way, so a completed series nobody reads any more does not outlive everything.
  const done = await newTable({ status: "finished", expiresAt: Date.now() - 10_000 });
  await store.appendEvents(done, store.tableStream(done), 1, [ev("table.finished", {})]);
  assert.equal((await store.readEvents(store.tableStream(done), 1, 9)).length, 1);
  assert.deepEqual((await store.sweepExpired()).expired, [done], "a finished table is tombstoned");
  assert.equal((await store.loadTable(done)).table.status, "expired");
  assert.equal((await store.readEvents(store.tableStream(done), 1, 9)).length, 0, "and its log goes");

  // Both stream shapes go, not just the table's: the filter used to be
  // `startsWith("t:" + id)`, which cannot match `g:<id>-<n>`, so a swept table
  // kept its game events and game snapshots forever while its series rows were
  // deleted.
  assert.equal((await store.readEvents(store.gameStream(gone, 1), 1, 9)).length, 0,
    "the swept table's game-stream event rows are gone");
  assert.equal(await store.loadSnapshot(store.gameStream(gone, 1), 5), null,
    "and so are its game-stream snapshot rows");

  // Dropping the tombstone takes the code rows with it: nothing looks for a code
  // of a table that no longer exists, so the answer becomes "unknown" - which is
  // honest, and is why the tombstone window exists at all.
  await prisma.table.update({ where: { id: gone }, data: { expiresAt: Date.now() - 1 } });
  const dropped = await store.sweepExpired();
  assert.deepEqual(dropped.dropped, [gone], "the tombstone aged out");
  assert.deepEqual(dropped.expired, [], "and nothing else swept in the same pass");
  await assert.rejects(() => store.loadTable(gone), store.NotFound, "so the answer is unknown now");
  assert.equal((await prisma.code.findMany({ where: { tableId: gone } })).length, 0, "no orphan code rows");
  assert.deepEqual(await store.sweepExpired(), { expired: [], dropped: [] }, "and the sweep settles");
});

test("markPlayerActive slides the TTL, which is what sweepExpired reads", async () => {
  const id = await newTable({ expiresAt: Date.now() + 1000 });
  const before = (await store.loadTable(id)).table;
  assert.ok(before.expiresAt < Date.now() + 60_000);
  await store.markPlayerActive(id, 30 * DAY_MS);
  const afterRow = (await store.loadTable(id)).table;
  assert.ok(afterRow.expiresAt > Date.now() + 29 * DAY_MS, "the sliding window moved");
  assert.ok(afterRow.lastPlayerAt >= before.lastPlayerAt);
  // The sweep is whole-database, so this asserts about THIS table rather than about
  // an empty list: every other fixture in the file is a live table with a week of
  // TTL left, and one of them is a second past this test's own slide.
  assert.equal((await store.sweepExpired()).expired.includes(id), false, "an active table is not swept");

  // A second slide re-reads the same window rather than stacking on the first.
  await store.markPlayerActive(id, 10 * DAY_MS);
  const slid = (await store.loadTable(id)).table;
  assert.ok(slid.expiresAt < afterRow.expiresAt, "the TTL is set from now, not added to it");
  assert.ok(slid.expiresAt > Date.now() + 9 * DAY_MS);
});

test("a claim-once invite closes itself on its last use", async () => {
  const id = await newTable();
  const invite = codes.encodeCode("invite");
  await store.insertCode({ canon: invite, tableId: id, kind: "invite", seat: null, generation: 1, maxUses: 1 });
  const hmac = codes.hmacLookup(invite);
  const row0 = await store.findCodeByHmac(hmac);
  assert.equal(row0.uses, 0);
  assert.equal(row0.revokedAt, null);
  assert.equal(store.revealCode(row0.sealedCode), invite, "the holder can re-read its own code");
  assert.notEqual(row0.sealedCode, invite, "the row does not hold the code in the clear");
  assert.notEqual(hmac, invite, "the lookup key is not the code");

  assert.equal(await store.claimCode(hmac), true, "the first claimer wins");
  const row1 = await store.findCodeByHmac(hmac);
  assert.equal(row1.uses, 1);
  assert.ok(row1.usedAt > 0, "and the row records when it was claimed");
  assert.notEqual(row1.revokedAt, null, "a maxUses-1 code closes on its last use");
  assert.equal(await store.claimCode(hmac), false, "the second claimer loses");
  assert.equal((await store.findCodeByHmac(hmac)).uses, 1, "and a failed claim spends nothing");
  assert.equal(await store.claimCode(codes.hmacLookup(codes.encodeCode("invite"))), false, "an unknown hmac claims nothing");

  // Seats: an empty seat claims, the same name re-entering is not a rival, and a
  // different name is told the seat is taken.
  assert.equal(await store.claimSeat(id, 0, "Matt"), "claimed");
  assert.equal(await store.claimSeat(id, 0, "Matt"), "same", "re-entering your own seat is not a rival claim");
  assert.equal(await store.claimSeat(id, 0, "Dana"), "taken");
  assert.equal((await store.loadTable(id)).seats[0].displayName, "Matt", "and a lost claim did not rename it");
  await store.clearSeat(id, 0);
  assert.equal((await store.loadTable(id)).seats[0].displayName, null, "leaving drops the seat, keeps the table");
  assert.equal(await store.claimSeat(id, 0, "Dana"), "claimed", "and it is claimable again");

  // A rotate revokes the old generation's rows and issues at the new one.
  const resume = codes.encodeCode("resume");
  await store.insertCode({ canon: resume, tableId: id, kind: "resume", seat: 0, generation: 1, maxUses: 1 });
  const fresh = codes.encodeCode("resume");
  await store.rotateCode(id, "resume", 0, fresh, 2);
  const old = await store.findCodeByHmac(codes.hmacLookup(resume));
  const now = await store.findCodeByHmac(codes.hmacLookup(fresh));
  assert.notEqual(old.revokedAt, null, "the code the client no longer holds is revoked");
  assert.equal(now.generation, 2);
  assert.equal(now.revokedAt, null);
  assert.equal(store.revealCode(now.sealedCode), fresh);
  assert.equal((await store.listCodes(id)).length, 3, "invite, the rotated resume and the new one all remain");
  assert.equal(await store.bumpSeatGeneration(id, 0), 2, "the seat's generation is what a session must match");

  await store.sessionCreate({
    tokenHash: "hash-gen", tableId: id, role: "player", seat: 0, generation: 1, idleExpiresAt: Date.now() + 1000,
  });
  assert.notEqual(await store.sessionFind("hash-gen"), null);
  assert.ok((await store.lastSessionSeenAt(id, 0)) > 0);
  await store.sessionKillSeat(id, 0);
  assert.equal(await store.sessionFind("hash-gen"), null, "the old generation's session is dead");
});

// ------------------------------------------------------- the envelope commit

test("a table commit stamps the envelope and the list columns in the same guard that moves the counter", async () => {
  const id = await newTable();
  const stream = store.tableStream(id);
  const env = (extra) => Object.assign({
    v: 1, colorSeed: "seed", gameNo: 1, games: [], seriesOffset: 0,
    intermission: false, seriesResult: null, offer: null,
    absentSince: [null, null], lastNudge: null, organizerTokens: [],
  }, extra);

  const ENDED = { gameNo: 1, reason: "mate", winnerSeat: 0 };
  const after = env({ games: [ENDED], intermission: true });
  const committed = await store.commitCommand({
    tableId: id, streamId: stream, cmdId: "cmd-env-atomic-1", expectedSeq: 1,
    events: [ev("game.ended", ENDED)], ack: { ok: true },
    pending: after, listed: { on: true, at: 1_700_000_000_000 },
  });
  assert.equal(committed.seq, 1, "the row is seq 1, as the guard promised");
  let row = (await store.loadTable(id)).table;
  assert.equal(row.seq, 2, "the counter moved with the rows");
  assert.deepEqual(JSON.parse(row.pending), after, "and so did the envelope the rows describe");
  assert.equal(row.listed, true, "the directory's column too");
  assert.equal(row.listedAt, 1_700_000_000_000);

  // The half that makes it a guarantee rather than an ordering: a commit that lands on a
  // seq conflict may not stamp ANY of the three things it decided. Somebody else wrote
  // seq 2 first (appendEvents is that path - a clock tick, a presence row), so this
  // writer's belief is stale and its envelope and its list change stay unwritten with it.
  await store.appendEvents(id, stream, 2, [ev("clock.tick", { atMs: 5 })]);
  const stale = await failure(store.commitCommand({
    tableId: id, streamId: stream, cmdId: "cmd-env-atomic-stale", expectedSeq: 1,
    events: [ev("table.finished", { reason: "abandoned" })], ack: { ok: true },
    pending: env({ seriesResult: { reason: "abandoned", winnerSeat: null } }),
    listed: { on: false, at: 0 },
  }));
  assert.ok(stale instanceof store.SeqConflict, "the counter is what guards the whole statement");
  assert.match(stale.message, /expected next seq 1, found 3/, stale.message);
  row = (await store.loadTable(id)).table;
  assert.equal(row.seq, 3, "the loser did not touch the counter");
  assert.deepEqual((await store.readEvents(stream, 1, 9)).map((e) => e.type),
    ["game.ended", "clock.tick"], "nor the log - only the append that won the race is in it");
  assert.deepEqual(JSON.parse(row.pending), env({ games: [ENDED], intermission: true }),
    "nor the envelope - a refused commit cannot leave the row ahead of the log");
  assert.equal(row.listed, true, "nor the list columns");
});
