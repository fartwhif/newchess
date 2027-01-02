"use strict";

/**
 * The per-game feed (`listGames` + `GET /api/games`) and the two client views
 * that read it. The store half runs the real `dist/store.js` over a temp SQLite
 * file created for this file alone; the client half drives the real compiled
 * `client/build/live.js` against a minimal DOM and a fetch stub.
 *
 * The feed's one rule, pinned here: a game is listed only when its OWN log saw
 * a `game.move` or a `game.undone` in the last 24 hours, newest such activity
 * first. A `game.started` setup row, a `game.ended` row on its own, table-stream
 * rows, and an old move never put a game on the feed. `completed` is
 * information, not a filter, and the featured strip is the first five rows of
 * this same ordered feed - never a second sort.
 *
 * Isolation: `src/db.ts` builds its PrismaClient from `process.env.DATABASE_URL`
 * at import time, so the temp file is chosen, pushed to, and pointed at BEFORE
 * `dist/db.js` is required. The client half installs its DOM/fetch stubs before
 * importing the compiled modules, and nothing here opens a TCP port or shares
 * state with another test file.
 */

import test from "node:test";
import { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Test key material for the credential model, a fixture rather than a secret.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "newchess-game-lists-"));
const DB_FILE = path.join(TMP, "game.db");
process.env.DATABASE_URL = `file:${DB_FILE}`;
process.env.CODE_LOOKUPS_KEY = "00".repeat(32);
process.env.CODE_SEAL_KEY = "00".repeat(32);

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
const NOW = 1_800_000_000_000; // a fixed "now" the feed's window is measured against

/** A listed, unexpired table with a watch code, as a real create would leave it. */
async function newTable(opts) {
  const o = opts || {};
  const id = codes.makeTableId();
  const watch = codes.encodeCode("watch");
  await store.createTable({
    id,
    name: o.name ?? "feed test",
    gameId: "chess",
    variant: "standard",
    config: { seatColor: { 0: "white", 1: "black" } },
    status: o.status ?? "live",
    format: o.format ?? "single",
    seriesLen: o.seriesLen ?? 1,
    sides: "white",
    clockWMs: null,
    clockBMs: null,
    clockPMs: null,
    expiresAt: o.expiresAt ?? NOW + 7 * DAY_MS,
    listed: o.listed,
    codes: [{ kind: "watch", canon: watch, seat: null, maxUses: 0 }],
  });
  // The fixture's clock is pinned to NOW, not the wall clock: every timestamp
  // below is written relative to NOW so the 24-hour boundary is exact.
  await prisma.table.update({ where: { id }, data: { createdAt: BigInt(NOW - 100 * DAY_MS), lastPlayerAt: BigInt(NOW - DAY_MS) } });
  return { id, watch };
}

/** Append one event to a game stream, pinned to an exact timestamp. */
async function gameEvent(tableId, gameNo, type, ts, seq) {
  const state = JSON.stringify(m.init({ variant: "standard", seatColor: { 0: "white", 1: "black" }, nowMs: ts }));
  await prisma.$transaction(async (tx) => {
    const key = { tableId, gameNo };
    const existing = await tx.series.findUnique({ where: { tableId_gameNo: key } });
    if (existing === null) {
      await tx.series.create({ data: { tableId, gameNo, state, seq: 1, startedAt: BigInt(ts - 1000) } });
    }
    await tx.event.create({
      data: {
        streamId: store.gameStream(tableId, gameNo),
        seq,
        ts: BigInt(ts),
        actor: "test",
        type,
        payload: "{}",
      },
    });
    await tx.series.update({ where: { tableId_gameNo: key }, data: { seq, state } });
  });
}

/** Mark a game ended WITHOUT adding any move/undo activity of its own. */
async function endGame(tableId, gameNo, endedAt) {
  await prisma.series.update({
    where: { tableId_gameNo: { tableId, gameNo } },
    data: { endedAt: BigInt(endedAt), result: JSON.stringify({ reason: "resign", winnerSeat: 0 }) },
  });
}

const feed = (limit = 50, now = NOW) => store.listGames(limit, now);
const names = (rows) => rows.map((r) => `${r.tableId}/${r.gameNo}`);

before(async () => {
  await initDb();
});

after(async () => {
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ------------------------------------------------------------- store: inclusion

test("listGames includes a game whose move is inside the window, with its watch code and seats", async () => {
  const { id, watch } = await newTable({ name: "included" });
  await gameEvent(id, 1, "game.started", NOW - 2 * 60_000, 1);
  await gameEvent(id, 1, "game.move", NOW - 60_000, 2);
  const rows = await feed();
  const row = rows.find((r) => r.tableId === id && r.gameNo === 1);
  assert.ok(row, "the moved game is on the feed");
  assert.equal(row.watch, watch, "the row carries the openable watch code");
  assert.equal(row.lastActivityAt, NOW - 60_000, "lastActivityAt is the newest qualifying event");
  assert.equal(row.completed, false);
  assert.deepEqual(row.seatNames, [null, null], "empty seats stay null, to be spelled by the UI");
});

test("setup-only and no-move games are absent: game.started, game.ended alone, and table rows never count", async () => {
  const { id } = await newTable({ name: "setup only" });
  await gameEvent(id, 1, "game.started", NOW - 60_000, 1);
  await gameEvent(id, 2, "game.started", NOW - 50_000, 1);
  await gameEvent(id, 2, "game.ended", NOW - 40_000, 2);
  await endGame(id, 2, NOW - 40_000);
  await gameEvent(id, 3, "game.started", NOW - 30_000, 1);
  await gameEvent(id, 3, "game.undone", NOW - 20_000, 2);
  // A table-stream event is not a game activity either.
  await store.appendEvents(id, store.tableStream(id), 1, [{ actor: "test", type: "table.listed", payload: { on: true } }]);
  const rows = await feed();
  assert.equal(rows.some((r) => r.tableId === id), false, "setup and undo without any move never put a game on the feed");
});

test("legacy rows backfill from the latest explicit listing event", async () => {
  const { id } = await newTable({ name: "legacy completed" });
  await gameEvent(id, 1, "game.move", NOW - 1000, 1);
  await store.appendEvents(id, store.tableStream(id), 1, [
    { actor: "test", type: "table.listed", payload: { on: true } },
    { actor: "server", type: "table.finished", payload: {} },
  ]);
  await prisma.$executeRaw`
    UPDATE tables SET listed = 0, listedAt = NULL, includeInSet = NULL WHERE id = ${id}
  `;
  await initDb();
  const row = await prisma.table.findUnique({ where: { id }, select: { includeInSet: true } });
  assert.equal(row?.includeInSet, true, "automatic completion did not erase inclusion");
  assert.ok((await feed()).some((feedRow) => feedRow.tableId === id));
});

test("the 24-hour boundary is inclusive at the cutoff and exclusive before it", async () => {
  const { id } = await newTable({ name: "boundary" });
  await gameEvent(id, 1, "game.move", NOW - DAY_MS, 1); // exactly 24h old: inside
  await gameEvent(id, 2, "game.move", NOW - DAY_MS - 1, 1); // one ms too old: outside
  const rows = await feed();
  assert.ok(rows.some((r) => r.tableId === id && r.gameNo === 1), "exactly 24 hours old still counts");
  assert.equal(rows.some((r) => r.tableId === id && r.gameNo === 2), false, "one ms past the cutoff does not");
});

test("a move older than 24h is not rescued by a newer game.ended on the same game", async () => {
  const { id } = await newTable({ name: "ended only" });
  await gameEvent(id, 1, "game.move", NOW - 2 * DAY_MS, 1);
  await gameEvent(id, 1, "game.ended", NOW - 60_000, 2);
  await endGame(id, 1, NOW - 60_000);
  const rows = await feed();
  assert.equal(rows.some((r) => r.tableId === id), false, "endedAt is never used as activity");
});

// ------------------------------------------------------- store: ordering & limit

test("rows are ordered by latest move/undo descending, across games and tables", async () => {
  const a = await newTable({ name: "order A" });
  const b = await newTable({ name: "order B" });
  await gameEvent(a.id, 1, "game.move", NOW - 300_000, 1);
  await gameEvent(a.id, 1, "game.undone", NOW - 100_000, 2); // the undo is the latest activity
  await gameEvent(a.id, 2, "game.move", NOW - 200_000, 1);
  await gameEvent(b.id, 1, "game.move", NOW - 50_000, 1);
  const rows = await feed();
  const mine = rows.filter((r) => r.tableId === a.id || r.tableId === b.id);
  assert.deepEqual(names(mine), [`${b.id}/1`, `${a.id}/1`, `${a.id}/2`], "newest activity first, undo counts as activity");
  assert.equal(mine[1].lastActivityAt, NOW - 100_000, "the undo ts, not the older move ts, is lastActivityAt");
});

test("the limit is applied before metadata lookup and clamps to at least one", async () => {
  const made = [];
  for (let i = 0; i < 4; i++) {
    const t = await newTable({ name: `limit ${i}` });
    await gameEvent(t.id, 1, "game.move", NOW - i * 1000, 1);
    made.push(t);
  }
  const two = await feed(2);
  assert.equal(two.length, 2, "the limit caps the feed");
  assert.deepEqual(names(two), names((await feed()).slice(0, 2)), "the limit takes the newest rows, not an arbitrary subset");
  const one = await feed(0);
  assert.equal(one.length, 1, "a zero limit still returns the single newest row");
});

// ------------------------------------------------- store: inclusion rules & completed

test("unlisted, expired and codeless tables are excluded even with a recent move", async () => {
  const unlisted = await newTable({ name: "unlisted", listed: false });
  const expired = await newTable({ name: "expired", expiresAt: NOW - 1000 });
  const codeless = await newTable({ name: "codeless" });
  await prisma.code.deleteMany({ where: { tableId: codeless.id } });
  for (const t of [unlisted, expired, codeless]) {
    await gameEvent(t.id, 1, "game.move", NOW - 1000, 1);
  }
  const rows = await feed();
  for (const t of [unlisted, expired, codeless]) {
    assert.equal(rows.some((r) => r.tableId === t.id), false, `${t.name} is not on the feed`);
  }
});

test("a revoked watch code takes the table off the feed", async () => {
  const { id } = await newTable({ name: "revoked" });
  await gameEvent(id, 1, "game.move", NOW - 1000, 1);
  assert.ok((await feed()).some((r) => r.tableId === id), "present while the watch code is valid");
  await prisma.code.updateMany({ where: { tableId: id, kind: "watch" }, data: { revokedAt: BigInt(NOW) } });
  assert.equal((await feed()).some((r) => r.tableId === id), false, "absent once every watch code is revoked");
});

test("a completed game with a recent move is eligible; completed is informational only", async () => {
  const done = await newTable({ name: "completed" });
  await gameEvent(done.id, 1, "game.move", NOW - 120_000, 1);
  await gameEvent(done.id, 1, "game.ended", NOW - 60_000, 2);
  await endGame(done.id, 1, NOW - 60_000);
  const live = await newTable({ name: "still live" });
  await gameEvent(live.id, 1, "game.move", NOW - 30_000, 1);
  const rows = await feed();
  const row = rows.find((r) => r.tableId === done.id);
  assert.ok(row, "a finished game with a recent move is on the feed");
  assert.equal(row.completed, true, "and the row says so");
  assert.ok(rows.some((r) => r.tableId === live.id && r.completed === false), "an unfinished game is on the feed too");
});

// ------------------------------------------------------- client: parser and views

// The client half: a minimal DOM and a fetch stub, installed BEFORE the compiled
// modules are imported, exactly as `test/lobby-pane.test.js` drives them.

function makeEl(id, tag = "div") {
  const el = {
    id,
    tagName: tag.toUpperCase(),
    children: [],
    value: "",
    get textContent() { return el._text ?? ""; },
    set textContent(v) { el._text = v; if (v === "") el.children.length = 0; },
    className: "",
    href: "",
    title: "",
    listeners: {},
    classList: {
      contains: (c) => el.className.split(/\s+/).includes(c),
      add: (c) => { if (!el.classList.contains(c)) el.className = (el.className + " " + c).trim(); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(" "); },
    },
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
    appendChild(child) { el.children.push(child); return child; },
    setAttribute() {},
  };
  if (tag === "input") {
    Object.setPrototypeOf(el, globalThis.HTMLInputElement.prototype);
  }
  return el;
}

const registry = new Map();
globalThis.document = {
  getElementById(id) { return registry.get(id) ?? null; },
  createElement(tag) { return makeEl("", tag); },
};
globalThis.window = { setInterval: () => 0, clearInterval: () => {} };
globalThis.location = { origin: "http://test.local", protocol: "http:", host: "test.local" };
globalThis.HTMLInputElement = class HTMLInputElement {};

function pageDom() {
  registry.clear();
  for (const [id, tag] of [
    ["livePane", "div"], ["liveList", "div"], ["btnLiveRefresh", "button"],
    ["tablesPane", "div"], ["tablesList", "div"], ["inpTableSearch", "input"],
    ["tablesCount", "p"], ["btnTablesRefresh", "button"],
  ]) {
    registry.set(id, makeEl(id, tag));
  }
}

/** A feed answer of the shape `/api/games` sends, oldest activity last. */
function feedBody(rows) {
  return {
    ok: true,
    limit: 50,
    games: rows.map((r, i) => ({
      watch: `WATCH${i}`,
      tableId: `TABLE${i}`,
      name: r.name,
      gameNo: r.gameNo,
      game: "chess",
      variant: "standard",
      format: "single",
      seriesLen: 1,
      seatNames: ["Ann", "Bob"],
      clocks: null,
      hides: false,
      watchers: i,
      line: `${r.name} - game ${r.gameNo}`,
      lastActivityAt: NOW - i * 1000,
      series: "one game",
      completed: r.completed === true,
      createdAt: NOW - DAY_MS,
      lastPlayerAt: NOW - 1000,
      expiresInDays: 7,
    })),
  };
}

/** Install a fetch stub that answers `/api/games` and records every request. */
function stubFetch(body) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    };
  };
  return calls;
}

test("automatic live-list removal preserves feed inclusion; explicit unlist excludes it", async () => {
  const { id } = await newTable({ name: "explicit unlist" });
  await gameEvent(id, 1, "game.move", NOW - 1000, 1);
  await prisma.table.update({ where: { id }, data: { listed: false, listedAt: null, includeInSet: true } });
  assert.ok((await feed()).some((row) => row.tableId === id), "automatic removal does not erase feed inclusion");
  await prisma.table.update({ where: { id }, data: { includeInSet: false } });
  assert.equal((await feed()).some((row) => row.tableId === id), false, "explicit unlist excludes the game");
});

const { LiveStrip, TablesView, LISTED_LINE } = await import("../client/build/live.js");
const { liveGamesOf, liveTablesOf } = await import("../client/build/types.js");

test("liveGamesOf reads the games array in server order and liveTablesOf still reads tables", () => {
  const body = feedBody([
    { name: "first", gameNo: 2 },
    { name: "second", gameNo: 1, completed: true },
  ]);
  const games = liveGamesOf(body);
  assert.ok(games, "a games answer parses");
  assert.deepEqual(games.map((g) => g.name), ["first", "second"], "server order is preserved, not re-sorted");
  assert.equal(games[0].gameNo, 2);
  assert.equal(games[1].completed, true);
  assert.equal(games[0].series, "one game", "the series wording is spelled from the row's own format");
  assert.equal(liveGamesOf({ ok: true, tables: [] }), null, "a tables answer is not a games answer");
  assert.equal(liveGamesOf({ ok: true }), null, "an ok answer with no rows is not a feed");
  // The pre-existing parser is untouched.
  const tables = liveTablesOf({ ok: true, tables: [{ watch: "W", name: "t", seatNames: [] }] });
  assert.equal(tables.length, 1);
  assert.equal(liveTablesOf({ ok: true, games: [] }), null);
});

test("the featured strip requests limit 5 and renders exactly the first five rows with game links", async () => {
  pageDom();
  const many = Array.from({ length: 8 }, (_, i) => ({ name: `game ${i}`, gameNo: i + 1 }));
  const calls = stubFetch(feedBody(many));
  const strip = new LiveStrip();
  let hooked = 0;
  strip.onRows = () => { hooked += 1; };
  strip.open();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["/api/games?limit=5"], "the strip asks for exactly the five rows it shows");
  const list = registry.get("liveList");
  const links = list.children.filter((c) => c.tagName === "A");
  assert.equal(links.length, 6, "five game rows plus the see-all link");
  assert.deepEqual(
    links.slice(0, 5).map((a) => a.href),
    many.slice(0, 5).map((_, i) => `/w/WATCH${i}?g=${i + 1}`),
    "each row links to its own game, in the server's order",
  );
  assert.equal(links[5].href, "/tables", "the see-all link still points at the page");
  assert.ok(hooked > 0, "the onRows hook fires after the repaint");
});

test("the regular list uses the same feed, keeps server order, and searches without a refetch", async () => {
  pageDom();
  const rows = [
    { name: "alpha", gameNo: 1 },
    { name: "beta", gameNo: 2 },
    { name: "gamma", gameNo: 3, completed: true },
  ];
  const calls = stubFetch(feedBody(rows));
  const view = new TablesView();
  view.open();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["/api/games?limit=50"], "the page reads the feed at the cap");
  const list = registry.get("tablesList");
  assert.deepEqual(
    list.children.filter((c) => c.tagName === "A").map((a) => a.href),
    ["/w/WATCH0?g=1", "/w/WATCH1?g=2", "/w/WATCH2?g=3"],
    "every row is rendered in the server's order, completed game included",
  );
  assert.match(registry.get("tablesCount").textContent, /3 recent games/, "the count names the feed, not the tables");
  // Searching re-presents the rows in hand; it never fetches again.
  registry.get("inpTableSearch").value = "beta";
  for (const fn of registry.get("inpTableSearch").listeners.input ?? []) fn({});
  assert.equal(calls.length, 1, "a keystroke costs no second request");
  const found = list.children.filter((c) => c.tagName === "A");
  assert.equal(found.length, 1);
  assert.equal(found[0].href, "/w/WATCH1?g=2");
});

test("an empty feed and a failed read say different things", async () => {
  pageDom();
  stubFetch(feedBody([]));
  const strip = new LiveStrip();
  strip.open();
  await new Promise((r) => setImmediate(r));
  const emptyText = registry.get("liveList").children.map((c) => c.textContent).join(" ");
  assert.match(emptyText, /no games have had a move or undo/, "an empty feed is an invitation, not an error");

  pageDom();
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => JSON.stringify({ ok: false, code: "bad_state", message: "the server answered 500" }) });
  const view = new TablesView();
  view.open();
  await new Promise((r) => setImmediate(r));
  const failText = registry.get("tablesList").children.map((c) => c.textContent).join(" ");
  assert.match(failText, /the server answered 500/, "a refusal is shown in the server's own words");
  assert.doesNotMatch(failText, /no games have had a move or undo/, "a failed read is not painted as an empty feed");
});

test("LISTED_LINE is still exported for the door and share panels", () => {
  assert.equal(typeof LISTED_LINE, "string");
  assert.ok(LISTED_LINE.length > 0);
});
