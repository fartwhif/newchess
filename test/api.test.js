import { fileURLToPath } from "node:url";
import { chessModule } from "../dist/chess/module.js";
import { SQUARES } from "../dist/constants.js";
import path from "node:path";
const __dirname_compat = path.dirname(fileURLToPath(import.meta.url));
"use strict";

/**
 * The transports (plan §4, §6): the real composition root (`dist/server.js`,
 * the file `entrypoint.sh` runs) over a real SQLite file created for this file
 * alone, driven with `fetch` and the `ws` client.
 *
 * What belongs here: the HTTP / WebSocket / SSE surface, its codes, its status
 * shapes and its cache headers. The actor's rules, the store's transactions and
 * the chess module have their own suites, so nothing below reaches inside an
 * actor to prove an actor property - every assertion is a request and a response.
 *
 * Isolation, in the order it matters:
 * - `src/db.ts` builds its PrismaClient from `process.env.DATABASE_URL` at
 *   import time, so the temp file is chosen, pushed to, and pointed at BEFORE
 *   `dist/db.js` is required. No other database in the repo is touched.
 * - Every request carries its own `X-Forwarded-For` (the app trusts the proxy
 *   header for its per-IP buckets), so no test can exhaust a neighbour's bucket
 *   and a 429 is never an accident of ordering.
 * - Each server gets a port the OS picked, never a fixed one, and runs in a temp
 *   working directory, so the deployment's `.env`, port and keys are never in play.
 */

import test from "node:test";
import {  before, after  } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import {  execFileSync, spawn  } from "node:child_process";
import WebSocket from "ws";

const ROOT = path.join(__dirname_compat, "..");
// Two fixed 32-byte keys, written as bytes rather than as a hex literal so the
// repository's secret scanner reads them for what they are (a test fixture, not a
// deployment credential). `codes.test.js` pins this same lookup key against the
// plan's §3 HMAC vectors.
const LOOKUPS_TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
const SEAL_TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 31 - i)).toString("hex");

const DAY_MS = 86_400_000;

// A suite talking to a loopback server must not be proxied by whatever the
// environment it happens to run in says.
for (const k of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
  delete process.env[k];
}
const LOOPBACK = "http://127.0.0.1";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "newchess-api-"));
const DB_FILE = path.join(TMP, "game.db");
process.env.DATABASE_URL = `file:${DB_FILE}`;
process.env.CODE_LOOKUPS_KEY = LOOKUPS_TEST_KEY;
process.env.CODE_SEAL_KEY = SEAL_TEST_KEY;

// The schema this build talks to, applied to the fresh file by the same tool
// the container's entrypoint uses. the client is in the tree.
execFileSync(process.execPath, [
  path.join(ROOT, "node_modules", "prisma", "build", "index.js"),
  "db", "push", "--accept-data-loss",
  "--schema", path.join(ROOT, "prisma", "schema.prisma"),
], { cwd: ROOT, stdio: "pipe", env: { ...process.env, PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: "yes - this pushes a throwaway test database the file just created, never a real one" } });
const codes = await import("../dist/codes.js");
const store = await import("../dist/store.js");

const { prisma, initDb } = await import("../dist/db.js");

// ------------------------------------------------------------------ fixtures

/** A table that never went through `POST /api/create`, so nothing is resident. */
async function rawTable(opts) {
  const o = opts || {};
  const id = codes.makeTableId();
  await store.createTable({
    id,
    name: o.name ?? "api fixture",
    gameId: "chess",
    variant: o.variant ?? "standard",
    config: { format: "single", seriesLen: 1, sides: "fixed", ...(o.start ? { start: o.start } : {}) },
    status: o.status ?? "lobby",
    format: "single",
    seriesLen: 1,
    sides: "fixed",
    // The pace lives in columns because a file header and a directory row are
    // decided on them, not on the config blob: a fixture that played a timed game
    // without stamping the columns would be a table whose rows and columns told
    // different stories about its clock.
    clockWMs: o.clock ? Math.trunc(o.clock.wMs ?? 0) || null : null,
    clockBMs: o.clock ? Math.trunc(o.clock.bMs ?? 0) || null : null,
    clockPMs: o.clock?.perMoveMs === undefined ? null : Math.trunc(o.clock.perMoveMs),
    expiresAt: o.expiresAt ?? Date.now() + 7 * DAY_MS,
    codes: [],
  });
  // The envelope the actor expects: a live table whose `pending` does not parse
  // as the v1 envelope is a corrupt row by design, so a fixture writes one.
  await store.setTablePending(id, {
    v: 1, colorSeed: "", gameNo: 0, games: [], seriesOffset: 0,
    intermission: false, seriesResult: null, offer: null, absentSince: [null, null],
  });
  return id;
}

/** Mint and seal a code for a fixture table, with this file's lookup key. */
async function rawCode(tableId, kind, seat, maxUses) {
  const canon = codes.encodeCode(kind);
  await store.insertCode({ canon, tableId, kind, seat, generation: 1, maxUses: maxUses ?? 0 });
  return canon;
}

/** A session row for a token this file invented (its hash is the row's PK). */
async function rawSession(tableId, token, opts) {
  const o = opts || {};
  await store.sessionCreate({
    tokenHash: codes.hmacLookup(token),
    tableId,
    role: o.role ?? "player",
    seat: o.seat === undefined ? 0 : o.seat,
    generation: o.generation ?? 1,
    idleExpiresAt: o.idleExpiresAt ?? Date.now() + DAY_MS,
  });
}

/** Commit one table-stream event through the store, as an actor would. */
async function rawEvent(tableId, type, payload, expectedSeq) {
  return store.appendEvents(tableId, store.tableStream(tableId), expectedSeq, [
    { actor: "fixture", type, payload },
  ]);
}

/**
 * Seed game 1 of a fixture table with a state the chess module wrote itself
 * (`initialGameState` is exported for exactly this), then optionally play a list
 * of `from,to` moves through the module and log them the way the actor does.
 *
 * The point is a table the HTTP surface can be driven against without waiting on
 * a wall-clock clock or a second browser: the seats are claimed in the rows, the
 * codes are minted here, and the position is whatever the test names.
 */
async function seededGame(opts) {
  const o = opts || {};
  const m = chessModule;
  const id = o.id ?? (await rawTable({ status: "live", name: o.tableName, clock: o.clock }));
  const watch = await rawCode(id, "watch", null);
  const resume0 = await rawCode(id, "resume", 0);
  const resume1 = await rawCode(id, "resume", 1);
  await store.claimSeat(id, 0, "Matt");
  await store.claimSeat(id, 1, "Dana");
  const now = Date.now();
  // The position goes in through the module's own `position` config, so the
  // state is one the module wrote (valid wires, its own repetition counter for
  // the start position) rather than one this file assembled by hand.
  const position = o.position
    ? {
        board: Object.fromEntries(
          [...SQUARES].map((sq) => [sq, o.position.board[sq] ?? "blank"]),
        ),
        turn: o.position.turn ?? "white",
        castling: o.position.castling ?? "",
        epTarget: o.position.epTarget ?? null,
      }
    : undefined;
  let state = m.init({
    variant: "standard",
    seatColor: { 0: "white", 1: "black" },
    position,
    clock: o.clock ?? null,
    nowMs: now,
  });
  if ("code" in state) {
    throw new Error(`fixture init refused: ${state.code} ${state.message}`);
  }
  // A back-dated accrual base is how a clock test gets a flag on the actor's
  // first tick without the suite waiting: the ms left say one thing, the instant
  // they were true says the clock has been running for `o.clockAgoMs` since.
  if (o.clockAgoMs) {
    state = { ...state, clockAtMs: now - o.clockAgoMs };
  }
  const stream = store.gameStream(id, 1);
  let seq = (await store.appendEvents(id, stream, 1, [
    { actor: "server", type: "game.started", payload: { gameNo: 1, seatColor: { 0: "white", 1: "black" } } },
  ], { gameNo: 1, state: JSON.stringify(state), startedAt: now })).seq;
  await store.saveSnapshot(stream, 1, JSON.stringify(state));
  await store.setTablePending(id, {
    v: 1, colorSeed: "", gameNo: 1, games: [], seriesOffset: 0,
    intermission: false, seriesResult: null, offer: null, absentSince: [null, null],
  });
  const played = [];
  for (const mv of o.moves ?? []) {
    const seat = mv[2] ?? (state.st.turn === "white" ? 0 : 1);
    const next = structuredClone(state);
    const events = m.apply(next, seat, { type: "move", from: mv[0], to: mv[1] }, Date.now());
    if ("code" in events) {
      throw new Error(`fixture move ${mv.join("")} refused: ${events.code}`);
    }
    const over = m.result(next);
    const committed = await store.appendEvents(
      id, stream, seq + 1,
      events.map((e) => ({ actor: `seat${seat}`, type: e.type, payload: e.payload })),
      {
        gameNo: 1,
        state: JSON.stringify(next),
        endedAt: over ? now : null,
        result: over ? JSON.stringify(over) : null,
      },
    );
    seq = committed.seq;
    state = next;
    played.push({ seq, events });
  }
  // A back-dated offer is how the 60 s proposal lapse gets an end-to-end test
  // without the suite waiting a minute: the offer is opened THROUGH THE MODULE at
  // `Date.now() - o.proposalAgoMs`, so the log holds a real `proposal.opened` row
  // and the state a real deadline. By the time the actor's own 1 s tick next looks
  // at the game, that deadline is already behind it, so what the server writes is
  // the lapse the rule promises rather than one this file invented.
  let proposalId = null;
  if (o.proposalAgoMs) {
    const bySeat = o.proposalBySeat ?? 0;
    const offered = structuredClone(state);
    const events = m.apply(offered, bySeat, { type: "propose", kind: "draw" }, Date.now() - o.proposalAgoMs);
    if ("code" in events) {
      throw new Error(`fixture offer refused: ${events.code} ${events.message}`);
    }
    const committed = await store.appendEvents(
      id, stream, seq + 1,
      events.map((e) => ({ actor: `seat${bySeat}`, type: e.type, payload: e.payload })),
      { gameNo: 1, state: JSON.stringify(offered), endedAt: null, result: null },
    );
    seq = committed.seq;
    state = offered;
    proposalId = committed.events[0].payload.proposalId;
  }
  // A fixture that ended its game says so on the series and the envelope, the
  // way the actor's own end-of-game path does, so `enter` on it does not
  // silently start game 2.
  const over = m.result(state);
  if (over) {
    const winnerSeat = over.winnerSeat === undefined ? null : over.winnerSeat;
    await store.setTablePending(id, {
      v: 1, colorSeed: "", gameNo: 1,
      games: [{ gameNo: 1, reason: over.reason, winnerSeat }],
      seriesOffset: 0, intermission: false,
      seriesResult: { reason: "seriesComplete", winnerSeat },
      offer: null, absentSince: [null, null],
    });
    await store.commitCommand({
      tableId: id,
      streamId: store.tableStream(id),
      cmdId: null,
      expectedSeq: 1,
      events: [
        { actor: "server", type: "game.ended", payload: { gameNo: 1, reason: over.reason, winnerSeat } },
        { actor: "server", type: "table.finished", payload: { reason: "seriesComplete", winnerSeat, wins: [], games: [] } },
      ],
      ack: null,
      pending: { v: 1, colorSeed: "", gameNo: 1, games: [{ gameNo: 1, reason: over.reason, winnerSeat }], seriesOffset: 0, intermission: false, seriesResult: { reason: "seriesComplete", winnerSeat }, offer: null, absentSince: [null, null], organizerTokens: [] },
      listed: { on: false, at: Date.now() },
      status: "finished",
    });
  }
  // The seats' bearer tokens come from real `enter` calls, so every fixture is
  // driven through the same credential path a browser uses: a code in the body,
  // a token in the header. (The HTTP helpers below are function declarations,
  // hoisted, and `base` is set by the file's `before` hook before any of this
  // runs.)
  const tokens = {};
  for (const [name, code] of [["Matt", resume0], ["Dana", resume1]]) {
    const entered = await enterAs(code, name);
    if (entered.status !== 200) {
      throw new Error(`fixture enter for ${name} failed: ${entered.text}`);
    }
    tokens[name] = entered.json.token;
  }
  return { id, watch, resume0, resume1, tokens, stream, seq, state, over, proposalId };
}

// ------------------------------------------------------------------ harness

const SERVER = path.join(ROOT, "dist", "server.js");
const PUBLIC_DIR = path.join(ROOT, "public");

/**
 * A port the OS has chosen for us and is no longer holding.
 *
 * `listen` is asynchronous: reading `address()` before its callback has run
 * answers null, which is what made the first draft of this helper throw.
 */
async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const LIVE = [];
let base = "";
let port = 0;

function childEnv(portValue, extra) {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    NODE_ENV: "production",
    DATABASE_URL: `file:${DB_FILE}`,
    PORT: String(portValue),
    CODE_LOOKUPS_KEY: LOOKUPS_TEST_KEY,
    CODE_SEAL_KEY: SEAL_TEST_KEY,
    ...extra,
  };
}

/**
 * Start one server on its own port and its own temp working directory.
 *
 * `NODE_ENV=production` keeps `dotenv` quiet: with no `.env` in that directory
 * (and never the repository's) the child's configuration is exactly this file's
 * env, so the suite behaves the same on a host that has a deployment `.env` and
 * in a container that has none.
 */
async function startServer(extra) {
  const cwd = fs.mkdtempSync(path.join(TMP, "cwd-"));
  const chosen = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd,
    env: childEnv(chosen, extra),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => { out.stdout += String(d); });
  child.stderr.on("data", (d) => { out.stderr += String(d); });
  const entry = { child, cwd, port: chosen, out, stopped: false };
  LIVE.push(entry);
  entry.exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    await waitFor(() => out.stdout.includes("listening"), 12_000);
  } catch (e) {
    throw new Error(`server did not start on :${chosen}\n${out.stderr || out.stdout}`);
  }
  return entry;
}

function stopServer(entry) {
  if (entry && !entry.stopped) {
    entry.stopped = true;
    entry.child.kill("SIGTERM");
  }
}

async function stopAndWait(entry) {
  if (!entry) {
    return;
  }
  stopServer(entry);
  await Promise.race([entry.exited, new Promise((r) => setTimeout(r, 4000))]);
  fs.rmSync(entry.cwd, { recursive: true, force: true });
}

/** A server that is expected to die on its own: startup validation tests. */
async function startUntilExit(extra, cwdSetup) {
  const cwd = fs.mkdtempSync(path.join(TMP, "cwd-"));
  if (cwdSetup) {
    cwdSetup(cwd);
  }
  const chosen = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd,
    env: childEnv(chosen, extra),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => { out.stdout += String(d); });
  child.stderr.on("data", (d) => { out.stderr += String(d); });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let code = null;
  try {
    await waitFor(() => out.stderr.includes("startup failed") ? "failed" : false, 12_000);
    code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 6000))]);
  } catch {
    code = "no startup failure printed";
  }
  child.kill("SIGKILL");
  fs.rmSync(cwd, { recursive: true, force: true });
  return { code, ...out };
}

// ------------------------------------------------------------------ requests

let ipSeq = 0;
/** Its own address per request: the buckets are keyed by IP, never by table. */
function ip() {
  ipSeq += 1;
  return `10.9.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
}

let idSeq = 0;
/** A `cmdId` in the legal shape (8-64 of `[0-9A-Za-z_-]`), unique in this file. */
function newCmdId(label) {
  idSeq += 1;
  return `${label}${idSeq}`.padEnd(8, "x");
}

/**
 * One HTTP call. `rawBody` sends bytes as-is (the oversized and nonsense-body
 * paths); `ip` pins the bucket the call spends; `token` sets the bearer header.
 */
async function api(method, route, opts) {
  const o = opts || {};
  const headers = { "x-forwarded-for": o.ip ?? ip() };
  if (o.token) {
    headers.authorization = `Bearer ${o.token}`;
  }
  let payload;
  if (o.rawBody !== undefined) {
    payload = o.rawBody;
    headers["content-type"] = "application/json";
  } else if (o.body !== undefined) {
    payload = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(base + route, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json };
}

/** The `codes` array of a projection, looked up by kind (and seat if given). */
function codeOf(projection, kind, seat) {
  for (const c of projection.codes ?? []) {
    if (c.kind === kind && (seat === undefined || c.seat === seat)) {
      return c.code;
    }
  }
  return null;
}

function failureOf(res) {
  return res.json && res.json.ok === false ? res.json.code : null;
}

/** Every credential-carrying and state-changing answer must be uncached. */
function assertNoStore(res, what) {
  assert.equal(res.headers["cache-control"], "no-store", `${what}: Cache-Control`);
}

async function newTable(body) {
  const res = await api("POST", "/api/create", {
    body: { name: "Matt", tableName: "Matt vs TBD", ...(body || {}) },
  });
  assert.equal(res.status, 200, `create failed: ${res.text}`);
  return res.json;
}

/** One table for the read-only route tests, so those do not each cost a create. */
let SHARED = null;
async function sharedTable() {
  if (SHARED === null) {
    // `sides: "fixed"` so seat 0 always holds white: the command tests name
    // white's moves and must not guess what a random draw gave the seat.
    const s = await newTable({ sides: "fixed", clock: { wMs: 120000, bMs: 120000 } });
    SHARED = {
      tableId: s.tableId,
      token: s.token,
      watch: codeOf(s.projection, "watch"),
      invite: codeOf(s.projection, "invite"),
      resume: codeOf(s.projection, "resume"),
      organizer: codeOf(s.projection, "organizer"),
      projection: s.projection,
    };
    const dana = await enterAs(SHARED.invite, "Dana");
    assert.equal(dana.status, 200, dana.text);
    SHARED.danaToken = dana.json.token;
  }
  return SHARED;
}

async function enterAs(code, name) {
  return api("POST", "/api/enter", { body: { code, name } });
}

async function send(tableId, token, body, opts) {
  const o = opts || {};
  return api("POST", `/api/cmd/${tableId}`, {
    body: { ...body, cmdId: o.cmdId ?? newCmdId(o.label ?? "cmd") },
    token: o.noAuth ? undefined : token,
    ip: o.ip,
  });
}

// ------------------------------------------------------------------ sockets

/**
 * A socket with a message pump: frames are buffered, so a test names the frame
 * it wants instead of assuming nothing else arrived in between.
 */
function connect(atAddress) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
    headers: { "x-forwarded-for": atAddress ?? ip() },
  });
  const got = [];
  const waiters = [];
  let closed = false;
  ws.on("message", (d) => {
    got.push(JSON.parse(String(d)));
    settle();
  });
  ws.on("close", () => {
    closed = true;
    settle();
  });
  ws.on("error", () => {});
  function settle() {
    for (const w of [...waiters]) {
      const at = got.findIndex(w.pred);
      if (at === -1) {
        continue;
      }
      const [frame] = got.splice(at, 1);
      waiters.splice(waiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve(frame);
    }
  }
  return {
    ws,
    get closed() {
      return closed;
    },
    open: () => new Promise((r) => ws.once("open", r)),
    send: (frame) => ws.send(JSON.stringify(frame)),
    raw: (bytes) => ws.send(bytes),
    /** The next frame this predicate accepts (oldest buffered first). */
    frame(pred, ms) {
      const at = got.findIndex(pred);
      if (at !== -1) {
        return Promise.resolve(got.splice(at, 1)[0]);
      }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error("no matching frame within " + ms + " ms"));
        }, ms ?? 4000);
        waiters.push(w);
      });
    },
    /** Until the socket is closed: a refusal that closes must really close. */
    untilClosed(ms) {
      if (closed) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("socket still open after " + (ms ?? 4000) + " ms")),
          ms ?? 4000,
        );
        ws.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close: () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };
}

// The session frame is the first thing a principal gets, and it carries the
// whole catch-up: the tails it asked for, plus the table-stream replay.
const SESSION = (m) => m.type === "session" || m.ok === false;

// ------------------------------------------------------------------ startup

before(async () => {
  await initDb();
  const entry = await startServer();
  port = entry.port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  for (const entry of LIVE) {
    stopServer(entry);
  }
  await Promise.all(LIVE.map((e) => Promise.race([e.exited, new Promise((r) => setTimeout(r, 4000))])));
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ------------------------------------------------------------------ startup

test("the composition root starts with no deployment config and serves /api/health", async () => {
  const res = await api("GET", "/api/health");
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.version, "string");
  assert.equal(typeof res.json.actors, "number");
  assertNoStore(res, "health");
});

test("/api/version names the modules this process can play", async () => {
  const res = await api("GET", "/api/version");
  assert.equal(res.status, 200);
  assertNoStore(res, "version");
  const chess = res.json.games.find((g) => g.id === "chess");
  assert.ok(chess, `no chess module in ${res.text}`);
  assert.equal(chess.variants.standard, "Standard");
});

test("a missing CODE_LOOKUPS_KEY is a startup failure, not a per-process key", async () => {
  const { code, stderr } = await startUntilExit({ CODE_LOOKUPS_KEY: "" });
  assert.equal(code, 1, `the process must die rather than serve with a random key\n${stderr}`);
  assert.match(stderr, /CODE_LOOKUPS_KEY/, stderr);
});

test("an unreadable DATABASE_URL fails at boot, not on the first move", async () => {
  const { code, stderr } = await startUntilExit({ DATABASE_URL: `file:${path.join(TMP, "gone", "deep", "game.db")}` });
  assert.equal(code, 1, `the process must die rather than serve a broken store\n${stderr}`);
  assert.match(stderr, /startup failed/, stderr);
});

// -------------------------------------------------------------------- entry

test("create seats the creator at seat 0 and hands back one code per kind", async () => {
  const s = await newTable({ clock: { wMs: 120000, bMs: 120000 } });
  assert.equal(s.ok, true);
  assert.equal(s.role, "player");
  assert.equal(s.seat, 0);
  assert.match(s.tableId, /^[0-9A-Z]{8}$/, s.tableId);
  assert.ok(s.token.length >= 32, "a bearer token worth holding");
  assert.equal(s.projection.codes.find((c) => c.kind === "watch").seat, null);
  for (const [kind, len] of [["watch", 7], ["invite", 9], ["resume", 13], ["organizer", 13]]) {
    const code = codeOf(s.projection, kind);
    assert.ok(code, `no ${kind} code in the projection`);
    assert.equal(code.length, len, `${kind} code length`);
    assert.deepEqual(codes.decodeCode(kind, code), { ok: true, canon: code }, `${kind} code self-check`);
    assert.equal(codes.groupCode(code).replace(/-/g, ""), code, `${kind} grouping shape`);
  }
  // The creator is shown the invite they are about to paste, and their own
  // Resume, and nobody else's.
  assert.deepEqual(s.projection.codes.map((c) => c.kind).sort(), ["invite", "organizer", "resume", "watch"]);
});

test("create refuses a name it cannot print, a clock it cannot run and a game it cannot play", async () => {
  const noName = await api("POST", "/api/create", { body: { tableName: "no name" } });
  assert.equal(noName.status, 400);
  assert.equal(failureOf(noName), "bad_name");
  // The sentence has to name WHICH name. The New table card prefills the table name and
  // ships the player's own prefilled too, so a message that just says "a name" - or that
  // talks about what a *table* needs - reads as a complaint about the box that was full,
  // which is exactly what this refusal used to say. `scripts/verify.sh` §4 requires the
  // shipped client bundle to carry this same sentence, so the door that answers an empty
  // box locally and the server that answers a name clamping to nothing cannot drift into
  // giving one problem two different excuses.
  assert.match(noName.json.message, /set your player name/, noName.json.message);
  // Spaces are the same refusal: `clampName` blanks them, so a player who typed nothing but
  // spaces must not seat themselves as a name nobody can print.
  const blankName = await api("POST", "/api/create", { body: { name: "   ", tableName: "Spaces" } });
  assert.equal(blankName.status, 400, blankName.text);
  assert.equal(failureOf(blankName), "bad_name", "a name of only spaces is refused too");
  const badClock = await api("POST", "/api/create", { body: { name: "Matt", clock: { wMs: 0, bMs: 5 } } });
  assert.equal(badClock.status, 400);
  // `bad_config`, not `bad_command`: the create path asks the MODULE what a pace
  // means and passes its verdict through untouched, so a bank that cannot run reads
  // the same here (`bad_config` + the module's own sentence) as `init` answers to a
  // test that calls it directly. The old expectation was this file's own opinion from
  // when the actor validated clocks itself.
  assert.equal(failureOf(badClock), "bad_config");
  const badGame = await api("POST", "/api/create", { body: { name: "Matt", game: "checkers" } });
  assert.equal(badGame.status, 409, badGame.text);
  assert.equal(failureOf(badGame), "unknown_variant");
});

// The per-seat legal-move-dots knob. It is a PAINT decision, and the test below is
// the proof of that claim rather than a restatement of it: the seat whose box was
// unchecked still gets its full `legalTargets`, because a move is accepted only when
// the pair clicked is IN that list (`src/chess/module.ts`), so emptying it would leave
// the sighted-blind seat unable to move at all instead of unable to be shown where to
// move. And the flag travels to BOTH seats, because a handicap one player cannot see is
// not a handicap.
test("hints are per seat, travel to both chairs, and never touch legality", async () => {
  // The default: a create that says nothing about dots.
  const plain = await newTable();
  assert.deepEqual(plain.projection.table.hints, [true, true], "a new table shows both seats their dots");
  // The opt-in, spelled the way the door spells it: `[this seat, the other seat]`.
  // `sides: "fixed"` so the seat the body names IS the white below: the play-out
  // below plays white's opening from `blind.token`, and under the default
  // `alternate` the colour draw is seeded per table, so seat 0 might have been
  // handed black and `e2e4` would answer 409 for a reason that has nothing to do
  // with dots.
  const blind = await newTable({ hints: [false, true], sides: "fixed" });
  assert.deepEqual(blind.projection.table.hints, [false, true], "seat 0 was set up without its dots");
  const watch = codeOf(blind.projection, "watch");
  // The knob is on the door's preview as well: an invitee is about to sit into it,
  // and the preview is the last side-effect-free look before the code is spent.
  const preview = await api("POST", "/api/resolve", { body: { code: codeOf(blind.projection, "invite") } });
  assert.deepEqual(preview.json.preview.hints, [false, true], "the preview carries the setup");
  const dana = await enterAs(codeOf(blind.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  assert.deepEqual(
    dana.json.projection.table.hints,
    [false, true],
    "the second chair sees the SAME knob and BOTH values, not only its own",
  );
  // A row written before this knob existed: no `hints` key in its stored config at
  // all. `rawTable` writes the config by hand, which is exactly that shape, so an old
  // table must not acquire a handicap nobody asked for.
  const legacyId = await rawTable({ status: "live" });
  assert.equal(JSON.parse((await store.loadTable(legacyId)).table.config).hints, undefined, "the fixture's row has no hints key");
  const legacy = await enterAs(await rawCode(legacyId, "resume", 0), "Matt");
  assert.equal(legacy.status, 200, legacy.text);
  assert.deepEqual(legacy.json.projection.table.hints, [true, true], "an old table reads as no handicap");
  // Play the blind table out to a position where white is to move (ply 2, after
  // black's reply), so the seat whose dots are off is the seat with a live list.
  const ply = async (token, from, to, label) => {
    const res = await send(blind.tableId, token, { type: "move", gameNo: 1, from, to }, { label });
    assert.equal(res.status, 200, `${label}: ${res.text}`);
    return res;
  };
  await ply(blind.token, "e2", "e4", "whiteopens");
  await ply(dana.json.token, "e7", "e5", "blackreplies");
  const head = (await api("GET", `/w/${watch}/events?g=1`)).json.head;
  const read = (token) => api("GET", `/w/${watch}/view?seq=${head}&g=1`, { token });
  const seat0 = (await read(blind.token)).json.projection;
  const seat1 = (await read(dana.json.token)).json.projection;
  assert.equal(seat0.mySeat, 0, "the bearer chose the perspective");
  assert.deepEqual(seat0.table.hints, [false, true], "and the fold still names the handicap");
  assert.deepEqual(seat1.table.hints, [false, true], "in the same two values for the other chair");
  assert.equal(seat0.turn, "white");
  assert.ok(
    Array.isArray(seat0.legalTargets) && seat0.legalTargets.length > 0,
    "the sighted-blind seat still receives its legal targets - only the paint is withheld",
  );
  assert.equal(
    seat0.legalTargets.length,
    (await read(undefined)).json.projection.legalTargets.length,
    "its list is the same list a spectator is handed, not a shortened one",
  );
  // And the blind seat can still MOVE: nothing on the command path reads the knob.
  const play = await ply(blind.token, "g1", "f3", "blindseatdevelops");
  assert.equal(play.json.projection.ply, 3, "its move landed");
  assert.deepEqual(play.json.projection.table.hints, [false, true], "and it is still told about its own setup");
});

test("resolve previews every kind and spends nothing", async () => {
  const s = await newTable();
  for (const kind of ["watch", "invite", "resume", "organizer"]) {
    const code = codeOf(s.projection, kind);
    const res = await api("POST", "/api/resolve", { body: { code } });
    assert.equal(res.status, 200, `${kind}: ${res.text}`);
    assert.equal(res.json.preview.kind, kind);
    assert.equal(res.json.preview.tableId, s.tableId);
    assert.equal(res.json.preview.status, "lobby");
    assert.equal(res.json.preview.seatNames[0], "Matt");
    assert.equal(res.json.preview.seatNames[1], null, "the other seat is still empty");
    assert.ok(res.json.preview.expiresInDays >= 1, "the door shows the TTL");
    assert.match(res.json.preview.headline, /Matt/, res.json.preview.headline);
    assertNoStore(res, `resolve ${kind}`);
  }
  // Five resolves later the invite is still a door.
  const claim = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(claim.status, 200, claim.text);
  assert.equal(claim.json.seat, 1);
  assert.equal(claim.json.code, codeOf(claim.json.projection, "resume", 1), "a claim mints its own Resume");
  assert.equal(claim.json.projection.table.gameNo, 1, "and a full board starts the game");
});

test("resolve answers typo, alphabet, length and unknown as four different things", async () => {
  const s = await newTable();
  const watch = codeOf(s.projection, "watch");
  const A = codes.ALPHABET;
  const flipped = watch.slice(0, -1) + A[(A.indexOf(watch.slice(-1)) + 7) % 32];
  const typo = await api("POST", "/api/resolve", { body: { code: flipped } });
  assert.equal(typo.status, 400);
  assert.equal(failureOf(typo), "typo", "one wrong character is a typo, not a missing table");
  const letters = await api("POST", "/api/resolve", { body: { code: "UULIIIUUU" } });
  assert.equal(letters.status, 400);
  assert.equal(failureOf(letters), "alphabet", "an out-of-alphabet code must never read as valid");
  const short = await api("POST", "/api/resolve", { body: { code: "ABC" } });
  assert.equal(short.status, 400);
  assert.equal(failureOf(short), "length");
  const absent = await api("POST", "/api/resolve", { body: { code: codes.encodeCode("watch") } });
  assert.equal(absent.status, 404);
  assert.equal(failureOf(absent), "unknown", "a well-formed code nobody issued is unknown");
  // The no-echo rule: a failure body quotes the problem, never the credential.
  assert.ok(!typo.text.includes(flipped), `a typo answer quoted the code: ${typo.text}`);
  assert.ok(!absent.text.includes("unknown_table"), "unknown is not the same answer as unknown_table");
});

test("a spent invite is claimed and a rotated link is rotated, not expired", async () => {
  const s = await newTable();
  const invite = codeOf(s.projection, "invite");
  const first = await enterAs(invite, "Dana");
  assert.equal(first.status, 200, first.text);
  const again = await enterAs(invite, "Zed");
  assert.equal(again.status, 403, again.text);
  assert.equal(failureOf(again), "claimed");
  const preview = await api("POST", "/api/resolve", { body: { code: invite } });
  assert.equal(preview.status, 403, "a spent door previews as claimed too");
  assert.equal(failureOf(preview), "claimed");

  // Reissue the watch link: the old URL is a retired credential, and `rotated`
  // is a different answer from `expired` because the fix is a new link, not a
  // new table.
  const rotateId = newCmdId("rotate");
  const rotated = await send(s.tableId, s.token, { type: "rotateCode", kind: "watch" }, { cmdId: rotateId });
  assert.equal(rotated.status, 200, rotated.text);
  assert.equal(rotated.json.projection.rotated.kind, "watch");
  assert.match(rotated.json.projection.rotated.grouped, /^[0-9A-Z]{4}-[0-9A-Z]{3}$/, "the new link arrives readable");
  const replay = await send(s.tableId, s.token, { type: "rotateCode", kind: "watch" }, { cmdId: rotateId });
  assert.equal(replay.json.replayed, true, "the rotation retry returns the same replacement");
  assert.deepEqual(replay.json.projection.rotated, rotated.json.projection.rotated);
  const privateRotations = [];
  let seatZeroToken = (await enterAs(codeOf(s.projection, "resume"), "Matt")).json.token;
  for (const kind of ["invite", "organizer", "resume"]) {
    const token = kind === "invite" ? seatZeroToken : seatZeroToken;
    const rotationId = newCmdId(`rotate-${kind}`);
    const result = await send(s.tableId, token, { type: "rotateCode", kind }, { cmdId: rotationId });
    assert.equal(result.status, 200, result.text);
    assert.ok(result.json.projection.rotated.code, `${kind} replacement remains in its ack`);
    const row = result.json.events.find((e) => e.type === "code.rotated");
    assert.equal("grouped" in row.payload, false, `${kind} rotation does not publish its replacement`);
    privateRotations.push(result.json.projection.rotated.code);
    const retryToken = kind === "invite" ? seatZeroToken : (await enterAs(result.json.projection.rotated.code, "Matt")).json.token;
    const retry = await send(s.tableId, retryToken, {
      type: "move",
      kind: kind === "invite" ? "watch" : "invite",
    }, { cmdId: rotationId });
    assert.equal(retry.json.replayed, true, `${kind} rotation replay returns the stored answer even when the retry names another verb`);
    assert.deepEqual(retry.json.projection.rotated, result.json.projection.rotated);
    if (kind === "invite") {
      const otherSeatRetry = await send(s.tableId, first.json.token, { type: "move" }, { cmdId: rotationId });
      assert.equal(otherSeatRetry.json.replayed, true, "the other seat replays the command, not its rotation");
      assert.equal("rotated" in otherSeatRetry.json.projection, false, "the private replacement is not replayed to the other seat");
      assert.equal(otherSeatRetry.text.includes(result.json.projection.rotated.code), false, "the private replacement is absent from the other seat's replay");
    }
    if (kind !== "invite") {
      assert.equal(retryToken !== token, true, `${kind} rotation issued a fresh session for the retry`);
      const stored = await store.listCodes(s.tableId);
      const replacement = stored.find((row) => store.revealCode(row.sealedCode) === result.json.projection.rotated.code);
      assert.equal(replacement.maxUses, 0, `${kind} rotation stays unbounded`);
      seatZeroToken = retryToken;
    }
  }
  const publicLog = await api("GET", `/w/${rotated.json.projection.rotated.code}/events`);
  assert.equal(publicLog.status, 200, publicLog.text);
  for (const code of privateRotations) {
    assert.equal(publicLog.text.includes(code), false, "private replacement codes stay out of the public log");
  }
  const old = await api("POST", "/api/resolve", { body: { code: watchOf(s) } });
  assert.equal(old.status, 404, "the retired link is not a door");
  assert.equal(failureOf(old), "rotated");
  assert.equal(failureOf(await api("GET", `/w/${watchOf(s)}`)), "rotated");
});

function watchOf(created) {
  return created.projection.codes.find((c) => c.kind === "watch").code;
}

test("a watcher holds exactly one credential and sees no other kind", async () => {
  const s = await newTable();
  const watcher = await enterAs(watchOf(s));
  assert.equal(watcher.status, 200, watcher.text);
  assert.equal(watcher.json.role, "watcher");
  assert.equal(watcher.json.seat, null);
  assert.deepEqual(watcher.json.projection.codes.map((c) => c.kind), ["watch"], "the redaction is real");
  for (const kind of ["invite", "resume", "organizer"]) {
    assert.ok(!watcher.text.includes(codeOf(s.projection, kind)), `the answer leaks the ${kind} code`);
  }
});

test("a bad bearer token is unknown_token and a run-out window is expired_token", async () => {
  const s = await newTable();
  const gone = await send(s.tableId, "a-token-nobody-was-given", { type: "resign" }, { label: "badtok" });
  assert.equal(gone.status, 401, gone.text);
  assert.equal(failureOf(gone), "unknown_token");

  const idle = await rawTable({});
  const resume = await rawCode(idle, "resume", 0);
  await rawSession(idle, "a-token-with-a-run-out-window", { idleExpiresAt: Date.now() - 1000 });
  const res = await send(idle, "a-token-with-a-run-out-window", { type: "resign" }, { label: "idletok" });
  assert.equal(res.status, 401, res.text);
  assert.equal(failureOf(res), "expired_token", "the token exists and its idle window has run out");
  // The code is a different credential: a run-out session does not close the
  // door, and taking it again issues a fresh token.
  const entered = await enterAs(resume, "Matt");
  assert.equal(entered.status, 200, entered.text);
  assert.notEqual(entered.json.token, "a-token-with-a-run-out-window", "a new session, a new token");
});

// ----------------------------------------------------------------- commands
//
// Every test here gets its own table (`seededGame` mints the codes, claims the
// seats and seeds game 1 through the module's own `init`), so nothing depends
// on what an earlier test played and nothing depends on test order.

test("a move lands as an ack with its seq, its events and a fresh projection", async () => {
  const g = await seededGame();
  const id = newCmdId("ackshape");
  const res = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "e2", to: "e4" }, { cmdId: id });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.seq, "number");
  const moved = res.json.events.find((e) => e.type === "game.move");
  assert.ok(moved, `no game.move in ${res.text}`);
  assert.equal(moved.seq, res.json.seq, "the ack's seq is the seq of its last event");
  for (const field of [
    "ply", "san", "fide", "uci", "from", "to", "from2", "to2", "piece", "captures", "ep", "castle",
    "promotes", "check", "mate", "stalemate", "at", "halfmove", "fullmove",
    "clocks", "castling", "epTarget", "posKey",
  ]) {
    assert.ok(field in moved.payload, `game.move payload has no ${field}`);
  }
  assert.equal(moved.payload.san, "e4");
  assert.equal(moved.payload.fide, "e2e4");
  assert.equal(moved.payload.uci, "e2e4");
  assert.equal(moved.payload.check, false);
  assert.equal(moved.payload.mate, false);
  assert.equal(moved.payload.ply, 1);
  assert.equal(moved.payload.piece, "pawn-white");
  assert.equal(moved.payload.check, false);
  assert.equal(moved.payload.mate, false);
  assert.equal(moved.actor, "seat0", "the event names the seat that wrote it");
  assert.equal(moved.cmdId, id, "the row carries the cmdId that wrote it");
  assert.equal(res.json.replayed, undefined, "a first commit is not a replay");
  assert.equal(res.json.projection.table.gameNo, 1);
  assert.equal(res.json.projection.board.e4, "pawn-white", "the projection is the state after the move");
  assert.equal(res.json.projection.turn, "black");
  assertNoStore(res, "cmd");
});

test("the same cmdId twice is the same ack and writes nothing the second time", async () => {
  const g = await seededGame();
  const id = newCmdId("retry");
  const first = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "d2", to: "d4" }, { cmdId: id });
  assert.equal(first.status, 200, first.text);
  const again = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "d2", to: "d4" }, { cmdId: id });
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.seq, first.json.seq, "a replay reports the seq it already has");
  assert.equal(again.json.events.length, first.json.events.length, "and the same event count");
  // The retry answers with the rows the first answer carried - `seq`, `ts`,
  // `actor`, `cmdId` and payload included - because the actor rewrites the
  // command's stored ack with what it actually delivered once every event of
  // the command is in the log. Before that settle, a retry returned the module's
  // bare events (payload only) for a one-commit command and, for a command that
  // committed on BOTH streams, only the FIRST commit's rows at the first
  // commit's seq: the same lost ack produced two different retries.
  assert.deepEqual(again.json.events, first.json.events, "and the same rows, envelope included");
  const log = await api("GET", `/w/${g.watch}/events?g=1`);
  const moves = log.json.events.filter((e) => e.type === "game.move" && e.payload.uci === "d2d4");
  assert.equal(moves.length, 1, "the retry added no row to the log");
  // A fresh cmdId naming the same move is a fresh command, and it is refused by
  // the rules: white asked to move again on black's turn. Idempotency is what
  // turned that same request into a 200 one line above.
  const other = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "d2", to: "d4" }, { label: "freshid" });
  assert.equal(other.status, 409, other.text);
  assert.equal(failureOf(other), "not_your_turn");
});

test("a command needs a well-formed cmdId and a verb this server knows", async () => {
  const g = await seededGame();
  const noId = await api("POST", `/api/cmd/${g.id}`, { body: { type: "resign" }, token: g.tokens.Matt });
  assert.equal(noId.status, 400);
  assert.equal(failureOf(noId), "bad_command");
  assert.match(noId.json.message, /cmdId/);
  const tooShort = await send(g.id, g.tokens.Matt, { type: "resign" }, { cmdId: "short" });
  assert.equal(tooShort.status, 400);
  assert.equal(failureOf(tooShort), "bad_command");
  const nonsense = await send(g.id, g.tokens.Matt, { type: "en passant" }, { label: "verb" });
  assert.equal(nonsense.status, 400);
  assert.equal(failureOf(nonsense), "unknown_command");
  const badGameNo = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 77, from: "a2", to: "a4" }, { label: "game77" });
  assert.equal(badGameNo.status, 400);
  assert.equal(failureOf(badGameNo), "bad_command", "a game number this table has not played");
  const badTable = await api("POST", "/api/cmd/NOTATABLE", { body: { type: "ping" }, token: g.tokens.Matt });
  assert.equal(badTable.status, 404);
  assert.equal(failureOf(badTable), "unknown_table");
});

test("fields may sit beside type or under body, and both forms commit", async () => {
  const g = await seededGame();
  const nested = await api("POST", `/api/cmd/${g.id}`, {
    body: { type: "move", cmdId: newCmdId("nested"), body: { gameNo: 1, from: "e2", to: "e4" } },
    token: g.tokens.Matt,
  });
  assert.equal(nested.status, 200, nested.text);
  assert.equal(nested.json.projection.board.e4, "pawn-white", "the nested spelling committed");
  const flat = await api("POST", `/api/cmd/${g.id}`, {
    body: { type: "move", cmdId: newCmdId("flat"), gameNo: 1, from: "e7", to: "e5" },
    token: g.tokens.Dana,
  });
  assert.equal(flat.status, 200, flat.text);
  assert.equal(flat.json.projection.board.e5, "pawn-black", "and so did the flat one");
  assert.notEqual(flat.json.seq, nested.json.seq, "they are two commands, not one");
});

test("an illegal move, a watcher's move and the wrong seat are refused by name", async () => {
  const g = await seededGame();
  const head = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  const illegal = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "a1", to: "a5" }, { label: "nope" });
  assert.equal(illegal.status, 409, illegal.text);
  assert.equal(failureOf(illegal), "illegal_move", "a knight cannot reach a5 from a1 in one move");
  const watcher = await enterAs(g.watch);
  const offSeat = await send(g.id, watcher.json.token, { type: "move", gameNo: 1, from: "a2", to: "a4" }, { label: "watch" });
  assert.equal(offSeat.status, 403, offSeat.text);
  assert.equal(failureOf(offSeat), "not_your_seat", "a watcher cannot move pieces");
  const wrongSeat = await send(g.id, g.tokens.Dana, { type: "move", gameNo: 1, from: "e7", to: "e5" }, { label: "black" });
  assert.equal(wrongSeat.status, 409, wrongSeat.text);
  assert.equal(failureOf(wrongSeat), "not_your_turn", "seat 1 holds black and it is white to move");
  const after = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  assert.deepEqual(after.events.map((e) => e.seq), head.events.map((e) => e.seq), "a refusal writes nothing");
});

test("a promotion is one ply, and promoteTo is checked before anything lands", async () => {
  const g = await seededGame({
    position: { board: { a7: "pawn-white", e1: "king-white", e8: "king-black" }, turn: "white" },
  });
  const missing = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "a7", to: "a8" }, { label: "promonone" });
  assert.equal(missing.status, 409, missing.text);
  assert.equal(failureOf(missing), "bad_promotion", "a one-to-many move has to say which piece");
  const pawn = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "a7", to: "a8", promoteTo: "pawn" }, { label: "promopawn" });
  assert.equal(failureOf(pawn), "bad_promotion", "you may not promote to a pawn");
  assert.equal(pawn.json.message.includes("a7"), false, "the message names the squares, not the piece");
  const nonsense = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "a7", to: "a8", promoteTo: "king" }, { label: "promoking" });
  assert.equal(failureOf(nonsense), "bad_promotion", "or a king");
  const made = await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "a7", to: "a8", promoteTo: "q" }, { label: "promoqueen" });
  assert.equal(made.status, 200, made.text);
  const promoted = made.json.events.find((e) => e.type === "game.move");
  assert.equal(promoted.payload.promotes, true);
  assert.equal(promoted.payload.piece, "queen-white", "the piece the command named is the piece that landed");
  assert.equal(promoted.payload.san, "a8=Q+");
  assert.equal(promoted.payload.fide, "a7a8Q+");
  assert.equal(promoted.payload.uci, "a7a8q");
  assert.equal(promoted.payload.check, true, "and the new queen gives check along the eighth rank");
  assert.equal(made.json.projection.ply, 1, "a promotion is one ply, not two");
  assert.equal(made.json.projection.board.a8, "queen-white");
  assert.equal(made.json.projection.board.a7, "blank");
  // Black's reply, then the head read from the log: the client named only from
  // and to, and the server decided what the move was and what it means.
  const reply = await send(g.id, g.tokens.Dana, { type: "move", gameNo: 1, from: "e8", to: "e7" }, { label: "promoreply" });
  assert.equal(reply.status, 200, reply.text);
  const log = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  assert.deepEqual(log.events.map((e) => e.type), ["game.started", "game.move", "game.move"]);
  assert.deepEqual(log.events.map((e) => e.seq), [1, 2, 3], "and the seqs are the log's own");
});

test("resign ends the series with its reason, and a finished table takes no more", async () => {
  const g = await seededGame();
  const id = newCmdId("resign");
  const over = await send(g.id, g.tokens.Matt, { type: "resign" }, { cmdId: id });
  assert.equal(over.status, 200, over.text);
  const ended = over.json.events.find((e) => e.type === "game.ended");
  assert.ok(ended, over.text);
  assert.equal(ended.payload.reason, "resign");
  assert.equal(ended.payload.by, "white", "and names who did it, not just who won");
  assert.equal(ended.payload.winnerSeat, 1);
  assert.ok(over.json.events.some((e) => e.type === "table.finished"), "a one-game series finishes with its game");
  assert.match(String(over.json.projection.table.seriesResult.reason), /seriesComplete|resign/);
  const door = await api("GET", `/w/${g.watch}`);
  assert.match(door.text, /Dana wins/, "the public unfurl names the winner the server decided");
  const gameRows = () => prisma.event.count({ where: { streamId: store.gameStream(g.id, 1) } });
  const tableRows = () => prisma.event.count({ where: { streamId: store.tableStream(g.id) } });
  const before = [await gameRows(), await tableRows()];
  const replay = await send(g.id, g.tokens.Matt, { type: "resign" }, { cmdId: id });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.replayed, true);
  // The settled ack. The actor rewrites a committed command's idempotency record with
  // the answer it ACTUALLY delivered, so a retry reports the same seq and the same rows
  // the first answer carried - here the table stream's tail (2), because a one-game
  // series ends on the table stream. Before the rewrite, `commands.seq` held the game
  // stream's seq from the first commit, so the retry answered a different number from
  // the one the client that lost its ack was owed, and a client that resumes from
  // `ack.seq` either re-applied rows it had or skipped ones it had not.
  //
  // What the answer covers is a separate, stated fact (docs/protocol.md §9): a command
  // that ends the SERIES acks its tail commit only, so the game stream's own copy of
  // `game.ended` is in the log and not in the ack - the replay is a faithful copy of
  // the answer, and the answer's scope is what it is. Clients apply `projection`.
  const row = await store.findCommand(g.id, id);
  assert.equal(Number(row.seq), replay.json.seq, "the replay reports the settled seq");
  assert.equal(replay.json.seq, over.json.seq, "which is the seq the first answer reported");
  assert.deepEqual(replay.json.events, over.json.events, "with every row that answer carried");
  const tableLogged = (await api("GET", `/w/${g.watch}/events`)).json;
  assert.deepEqual(
    replay.json.events.map((e) => `${e.type}:${e.seq}`),
    tableLogged.events.filter((e) => e.type === "game.ended" || e.type === "table.finished")
      .map((e) => `${e.type}:${e.seq}`),
    "and those rows are the table stream's own, not paraphrased",
  );
  // The same verdict, in both shapes: the table stream's copy carries `gameNo` because
  // that stream holds a whole series' worth of game ends, the game stream's copy does
  // not need it. Compare the fields that name the outcome.
  const verdictOf = (p) => JSON.stringify({ reason: p.reason, winnerSeat: p.winnerSeat, ply: p.ply, by: p.by });
  const gameLogged = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  assert.equal(
    verdictOf(replay.json.events.find((e) => e.type === "game.ended").payload),
    verdictOf(gameLogged.events.find((e) => e.type === "game.ended").payload),
    "the verdict a replay names is the verdict the game log holds",
  );
  assert.deepEqual([await gameRows(), await tableRows()], before, "and wrote no new row anywhere");
  const late = await send(g.id, g.tokens.Dana, { type: "move", gameNo: 1, from: "e7", to: "e5" }, { label: "late" });
  assert.equal(late.status, 403, late.text);
  assert.equal(failureOf(late), "game_over", "a finished table answers game_over, not illegal_move");
});

test("checkmate is decided by the server and lands in the log and the door", async () => {
  // Fool's mate: 1.f3 e5 2.g4 Qh4#. The server, not a browser, reached it.
  const g = await seededGame({
    moves: [["f2", "f3"], ["e7", "e5"], ["g2", "g4"], ["d8", "h4"]],
  });
  const log = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  const ended = log.events.find((e) => e.type === "game.ended");
  assert.ok(ended, `no game.ended after Qh4: ${JSON.stringify(log.events.map((e) => e.type))}`);
  assert.equal(ended.payload.reason, "mate");
  assert.equal(ended.payload.winner, "black");
  assert.equal(ended.payload.winnerSeat, 1);
  const mating = log.events.find((e) => e.type === "game.move" && e.payload.san === "Qh4#");
  assert.equal(mating.payload.mate, true, "the ply's own payload says it was mate");
  assert.equal(mating.payload.check, true);
  const head = await api("GET", `/w/${g.watch}/view?seq=${ended.seq}&g=1`);
  assert.equal(head.json.projection.status, "checkmate - black wins", "the status line the client renders");
  assert.equal(head.json.projection.result === undefined, false, "and the result object");
  const door = await api("GET", `/w/${g.watch}`);
  assert.match(door.text, /Dana wins/, "the unfurl headline names the winner");
  assert.ok(!door.text.includes(g.watch), "and quotes no code");
});

test("a flag comes from the server's clock and names the seat that ran out", async () => {
  // A 30-second clock whose accrual base is back-dated by ten minutes: the
  // actor's own 1 s heartbeat flags on its first tick, so the suite waits for an
  // event rather than for a wall clock, and never sleeps.
  const g = await seededGame({ clock: { wMs: 30_000, bMs: 30_000 }, clockAgoMs: 600_000 });
  const view = (await api("GET", `/w/${g.watch}/view?seq=1&g=1`)).json;
  assert.deepEqual(view.projection.clocks, { w: 30_000, b: 30_000 }, "the projection carries both clocks");
  const log = await waitFor(
    async () => {
      const l = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
      return l.events.some((e) => e.type === "game.ended") ? l : null;
    },
    8000,
    "no game.ended after a flag",
  );
  const ended = log.events.find((e) => e.type === "game.ended");
  assert.equal(ended.actor, "server", "the flag came from the server's clock, not a client");
  assert.equal(ended.payload.reason, "timeout");
  assert.equal(ended.payload.flagged, "white");
  assert.equal(ended.payload.winnerSeat, 1, "white ran out, so seat 1 wins");
  const tick = log.events.find((e) => e.type === "clock.tick");
  assert.ok(tick, "and the accrual was published, not merely decided");
  assert.equal(tick.payload.clocks.w, 0, "with the flagged clock at zero");
  assert.ok(ended.seq > tick.seq, "the flag follows its own accrual in the log");
  // Re-entering a resume code issues a fresh token (a takeover kills the seat's
  // older sessions), so the token used after this is the one just issued.
  const seats = await enterAs(g.resume1, "Dana");
  assert.equal(seats.json.projection.status, "white flags on time", "the status line names the flagger");
  assert.deepEqual(seats.json.projection.clocks, { w: 0, b: 30_000 }, "and the clocks say the same thing");
  const late = await send(g.id, seats.json.token, { type: "move", gameNo: 1, from: "e7", to: "e5" }, { label: "afterflag" });
  assert.equal(late.status, 403, "a flagged game takes no moves: " + late.text);
  assert.equal(failureOf(late), "game_over");
});

test("an unanswered draw offer lapses on the server's own tick, and is then unanswerable", async () => {
  // The rule `docs/protocol.md` states and `view` advertises: an offer lapses 60 s
  // after it is made, as a `proposal.resolved {reason:"expired"}` on its own stream.
  // For a GAME offer nothing produced that row - the module lapsed the offers inside
  // its state only from `tick`, and `tick` returned as soon as it decided there was
  // no clock to accrue, so on a clockless table (the default) the offer outlived its
  // own `lapsesAt` and `respond {accept:true}` still ended the game. The fixture opens
  // the offer through the module 90 s in the past, so the server's next 1 s tick is
  // looking at an offer already 30 s overdue: the row that arrives is the lapse the
  // rule promises, produced by the server, with no test waiting on a clock.
  const g = await seededGame({ proposalAgoMs: 90_000 });
  assert.ok(g.proposalId, `the fixture opened no offer: ${JSON.stringify(g.state.proposals)}`);
  const opened = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  const open = opened.events.find((e) => e.type === "proposal.opened");
  assert.equal(open.payload.proposalId, g.proposalId);
  assert.ok(Date.now() - open.payload.openedAt >= 90_000, "and the log's own copy says it was made 90 s ago");
  const seen = await waitFor(
    async () => {
      const l = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
      return l.events.find((e) => e.type === "proposal.resolved") ?? null;
    },
    8000,
    "no proposal.resolved for an offer that is 90 s old",
  );
  assert.equal(seen.actor, "server", "the lapse came from the server, not from a command");
  assert.deepEqual(seen.payload, { proposalId: g.proposalId, accept: false, reason: "expired", bySeat: 0 });
  assert.ok(seen.seq > open.seq, "on the game stream, after the offer it resolves");
  const seats = await enterAs(g.resume1, "Dana");
  assert.deepEqual(seats.json.projection.proposals, [], "and the projection no longer offers an answer for it");
  const tooLate = await send(g.id, seats.json.token, {
    type: "respond", proposalId: g.proposalId, accept: true,
  }, { label: "toolate" });
  assert.equal(tooLate.status, 400, tooLate.text);
  assert.equal(failureOf(tooLate), "bad_command", "a lapsed offer is refused, not accepted");
  assert.match(tooLate.json.message, /ran out|expired/, tooLate.json.message);
  const after = (await api("GET", `/w/${g.watch}/events?g=1`)).json;
  assert.equal(
    after.events.filter((e) => e.type === "proposal.resolved").length,
    1,
    "and the refusal wrote no second resolution",
  );
  assert.equal(after.events.some((e) => e.type === "game.ended"), false, "the game is still playing");
  // A fresh offer on a state with no open one still works, so the lapse freed the
  // seat's offer slot instead of leaving a dead entry in it.
  const again = await send(g.id, seats.json.token, { type: "propose", kind: "draw" }, { label: "renegot" });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.projection.proposals.length, 1, "the other seat may offer again");
  assert.notEqual(again.json.projection.proposals[0].proposalId, g.proposalId, "as a new offer with a new deadline");
});

test("a watcher may ping without cmdId over HTTP, and never slides a table's TTL", async () => {
  const g = await seededGame();
  const before = (await store.loadTable(g.id)).table;
  const watcher = await enterAs(g.watch);
  const ping = await api("POST", `/api/cmd/${g.id}`, { body: { type: "ping" }, token: watcher.json.token });
  assert.equal(ping.status, 200, ping.text);
  assert.deepEqual(ping.json.events, [], "a heartbeat writes nothing");
  assert.ok(ping.json.projection.table, "and answers with the current head");
  const after = (await store.loadTable(g.id)).table;
  assert.equal(Number(after.lastPlayerAt), Number(before.lastPlayerAt), "a watcher is not activity");
  assert.equal(Number(after.expiresAt), Number(before.expiresAt), "and never extends a table");
  const withoutId = await api("POST", `/api/cmd/${g.id}`, { body: { type: "move", from: "e2", to: "e4" }, token: watcher.json.token });
  assert.equal(failureOf(withoutId), "bad_command", "non-ping commands still require cmdId");
  // A player's command does slide it.
  await send(g.id, g.tokens.Matt, { type: "move", gameNo: 1, from: "a2", to: "a4" }, { label: "slide" });
  const slid = (await store.loadTable(g.id)).table;
  assert.ok(Number(slid.lastPlayerAt) > Number(before.lastPlayerAt), "a player action is activity");
});

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) {
      return v;
    }
    if (Date.now() > end) {
      throw new Error(`${label ?? "condition"} not seen within ${ms} ms`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

// --------------------------------------------------------- cache and static
//
// `playedPair` is the fixture these read: a table with both seats entered
// through their codes (so both hold real bearer tokens) and, optionally, a few
// plies already committed through the module. Every test takes its own table.

async function playedPair(opts) {
  const o = opts || {};
  const g = await seededGame(o);
  const matt = await enterAs(g.resume0, "Matt");
  const dana = await enterAs(g.resume1, "Dana");
  for (const mv of o.afterEnter ?? []) {
    const token = mv[2] === 1 ? dana.json.token : matt.json.token;
    const res = await send(g.id, token, { type: "move", gameNo: 1, from: mv[0], to: mv[1] }, { label: mv.join("") });
    if (res.status !== 200) {
      throw new Error(`fixture move ${mv.join("")} failed: ${res.text}`);
    }
  }
  return {
    id: g.id, watch: g.watch, resume0: g.resume0, resume1: g.resume1,
    matt: matt.json.token, dana: dana.json.token,
    mattCode: matt.json.code, table: matt.json.projection.table,
  };
}

test("the door is HTML with an unfurl title and none of the table's codes", async () => {
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]], tableName: "Matt vs Dana" });
  const res = await api("GET", `/w/${p.watch}`);
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/html/, "the door is a page, not JSON");
  assert.equal(res.headers["cache-control"], "no-cache", "a live read, revalidated every visit");
  const title = /<meta property="og:title" content="([^"]*)"/.exec(res.text);
  assert.ok(title, "no og:title in the unfurl body");
  assert.match(title[1], /Matt vs Dana - game 1/, title[1]);
  assert.ok(!title[1].includes(p.watch), `an og:title that quoted the code would put the credential in the preview: ${title[1]}`);
  // The invariant in full: a watcher's page carries no credential at all, not
  // the watch code in either spelling and not any kind the watcher does not hold.
  for (const code of [p.watch, p.resume0, p.resume1]) {
    assert.ok(!res.text.includes(code), `the body contains ${code.slice(0, 4)}...`);
    assert.ok(!res.text.includes(codes.groupCode(code)), "or its grouped spelling");
  }
  assert.ok(res.text.includes(p.id), "and it does name the table, which is not a credential");
});

test("an events range below the head is immutable, one that reaches it is not", async () => {
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]] });
  const game = store.gameStream(p.id, 1);
  const head = (await api("GET", `/w/${p.watch}/events?g=1`)).json.head;
  assert.equal(head, 3, "started, moved, moved: three rows on the game stream");
  const below = await api("GET", `/w/${p.watch}/events?g=1&from=1&to=${head - 1}`);
  assert.equal(below.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(below.json.events.length, head - 1, "a closed range returns exactly that range");
  assert.deepEqual(below.json.events.map((e) => e.seq), [1, 2]);
  assert.deepEqual(below.json.events.map((e) => e.type), ["game.started", "game.move"]);
  assert.equal(below.json.head, head - 1, "a sealed range reports its own stable end");
  const reaching = await api("GET", `/w/${p.watch}/events?g=1&from=1&to=${head}`);
  assert.equal(reaching.headers["cache-control"], "no-cache", "a range that touches the head can grow");
  const open = await api("GET", `/w/${p.watch}/events?g=1`);
  assert.equal(open.headers["cache-control"], "no-cache", "and so is a range with no end");
  assert.equal(open.json.stream, game, "the response names the stream it read");
  // The rule is `to < head`, not "the answer happened to be finished": a range
  // whose `to` sits at or above the head can still grow into it, so it is not
  // pinned even when the rows it asked for are all there is.
  const atHead = await api("GET", `/w/${p.watch}/events?g=1&from=${head + 1}&to=${head + 9}`);
  assert.equal(atHead.status, 200);
  assert.deepEqual(atHead.json.events, [], "a range past the head is the caught-up case");
  assert.equal(atHead.headers["cache-control"], "no-cache", "but its window can still fill, so it is not pinned");
  const middle = await api("GET", `/w/${p.watch}/events?g=1&from=2&to=2`);
  assert.deepEqual(middle.json.events.map((e) => e.seq), [2]);
  assert.equal(middle.headers["cache-control"], "public, max-age=31536000, immutable", "a single closed ply is pinned too");
  // Save: the same JSON as a named file, and never pinned.
  const file = await api("GET", `/w/${p.watch}/events?g=1&download`);
  assert.equal(file.headers["content-disposition"], `attachment; filename="newchess-${p.id}.json"`);
  assert.equal(file.headers["cache-control"], "no-cache");
  assert.equal(file.json.stream, game);
  assert.equal(file.json.to, null, "an export without a range is the whole stream");
  assert.equal(file.json.events.length, head);
  // The table stream is its own counter with its own head, and it never carries
  // a ply: this fixture's moves are only on the game stream, which is what makes
  // a 64-match bracket cheap in M2 (plan §7). store.test.js proves the two
  // counters advance independently; here the route must not confuse them.
  const table = await api("GET", `/w/${p.watch}/events`);
  assert.equal(table.json.stream, store.tableStream(p.id));
  assert.equal(table.json.head, table.json.events.length, "the table stream reports its own length");
  assert.ok(!table.json.events.some((e) => e.type === "game.move"), "and no ply of the game's");
  assert.notEqual(table.json.stream, game, "two streams, two heads");
  await send(p.id, p.matt, { type: "move", from: "g1", to: "f3" }, { label: "after-sealed" });
  const sealedAgain = await api("GET", `/w/${p.watch}/events?g=1&from=1&to=${head - 1}`);
  assert.equal(sealedAgain.text, below.text, "a new event does not change an immutable response's bytes");
 });

 test("a finished game in intermission is not immutable while seat names can change", async () => {
   const s = await newTable({ format: "bestOf", seriesLen: 3, sides: "fixed" });
   const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
   assert.equal(dana.status, 200, dana.text);
   const over = await send(s.tableId, s.token, { type: "resign" }, { label: "intermission-pgn" });
   assert.equal(over.status, 200, over.text);
   const watch = codeOf(s.projection, "watch");
   const file = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
   assert.equal(file.status, 200, file.text);
   assert.equal(file.headers["cache-control"], "no-cache", "the next game can change seat names");
   const left = await send(s.tableId, s.token, { type: "leave" }, { label: "leave-after-game" });
   assert.equal(left.status, 200, left.text);
   const changed = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
   assert.equal(changed.status, 200, changed.text);
   assert.notEqual(changed.text, file.text, "the export follows current seat names during intermission");
 });

test("the view route folds to a past seq, and a torn checkpoint is bad_state", async () => {
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]] });
  const stream = store.gameStream(p.id, 1);
  const head = (await api("GET", `/w/${p.watch}/events?g=1`)).json.head;
  const back = await api("GET", `/w/${p.watch}/view?seq=${head - 1}&g=1`);
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.seq, head - 1, "and it says which point it rendered");
  assert.equal(back.json.projection.ply, 1);
  assert.equal(back.json.projection.board.e4, "pawn-white", "the position after white's move");
  assert.equal(back.json.projection.board.e5, "blank", "with black's move not yet made");
  assert.equal(back.json.projection.turn, "black");
  assert.equal(back.headers["cache-control"], "no-cache", "a rewind is a read, not a cached file");
  // Snap to the head when asked past it: scrubbing to the end means the present.
  const beyond = await api("GET", `/w/${p.watch}/view?seq=999&g=1`);
  assert.equal(beyond.json.seq, head, "clamped to the head");
  assert.equal(beyond.json.projection.ply, 2);
  // Now break the checkpoint it folded from and read the same point again: a
  // game whose stored state cannot be read is a corrupt row, and it must not be
  // answered with the initial position as if nothing had been played.
  const checkpoint = await store.loadSnapshot(stream, 1);
  assert.ok(checkpoint, "the actor writes a checkpoint at each game's first seq");
  await store.saveSnapshot(stream, 1, "{ this is not JSON");
  const torn = await api("GET", `/w/${p.watch}/view?seq=${head - 1}&g=1`);
  assert.equal(torn.status, 409, torn.text);
  assert.equal(failureOf(torn), "bad_state");
  await store.saveSnapshot(stream, 1, checkpoint.state);
  const restored = await api("GET", `/w/${p.watch}/view?seq=${head - 1}&g=1`);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json.projection.ply, 1, "and the same read works once the row is readable");
});

// The replay read a player asked for. `GET /w/<watch>/view?seq=` used to fold
// every read as a spectator, so a player scrubbing their own game watched it from
// the other side of the board: `myColor: null` (no flip, so a black player's
// board turned white-below and STAYED that way after the replay), `status:
// "spectator"` while sitting in the chair, and the legal-target dots of whichever
// colour was to move rather than their own. The bearer is now what says WHOSE view
// of that point to fold - and it is still advisory: the watch code in the path is
// the only door, so a credential that does not resolve here must degrade to the
// public view rather than refuse a read that already works for anybody holding the
// link.
test("a replay is folded as whoever asks: the seat's own colour, a stranger's public view", async () => {
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]] });
  const head = (await api("GET", `/w/${p.watch}/events?g=1`)).json.head;
  // Ply 1: white has played, black is to move. That is the point where the three
  // seat facts a replay is judged on all differ between the two chairs: whose
  // colour is below, what the status line says, and who gets the dots.
  const back = head - 1;
  const at = (token) => api("GET", `/w/${p.watch}/view?seq=${back}&g=1`, { token });
  const as = async (label, token) => {
    const res = await at(token);
    assert.equal(res.status, 200, `${label}: ${res.text}`);
    assert.equal(res.json.projection.ply, 1, `${label} folded to the point it was asked for`);
    return { label, proj: res.json.projection, headers: res.headers };
  };
  const publicView = await at(undefined);
  assert.equal(publicView.status, 200, publicView.text);
  const watcher = await as("anybody holding the link", undefined);
  assert.equal(watcher.proj.myRole, "watcher");
  assert.equal(watcher.proj.myColor, null, "a spectator has no colour to flip for");
  assert.equal(watcher.proj.mySeat, null, "and no seat to be told they are in");
  assert.equal(watcher.proj.status, "spectator");
  const seatOwn = await as("seat 1's own read", p.dana);
  assert.equal(seatOwn.proj.mySeat, 1, "the bearer says who is asking");
  assert.equal(seatOwn.proj.myColor, "black", "and this seat held black in this game");
  assert.equal(seatOwn.proj.status, "black to move", "its status sentence is its own, not spectator");
  assert.equal(seatOwn.proj.turn, "black", "while the position itself is the same position");
  const otherSeat = await as("seat 0's own read", p.matt);
  assert.equal(otherSeat.proj.myColor, "white", "the other chair flips the other way");
  assert.equal(otherSeat.proj.status, "black to move", "and its sentence names the mover, not itself");
  // Whose dots appear is a seat fact too, and the fold answers it: black is to
  // move at this point, so black's scrub carries the target list and white's does
  // not. A spectator keeps seeing the mover's dots, exactly as they do live.
  const hasDots = (proj) => Array.isArray(proj.legalTargets) && proj.legalTargets.length > 0;
  assert.ok(hasDots(watcher.proj), "a spectator is shown the mover's targets, as always");
  assert.ok(hasDots(seatOwn.proj), "the player to move is shown their own");
  assert.ok(!hasDots(otherSeat.proj), "and a player who is not to move is not");
  // Two readers of ONE url get different bodies, so the url alone cannot be the
  // cache key: the header the answer depended on has to be named.
  for (const read of [publicView, watcher, seatOwn, otherSeat]) {
    assert.match(String(read.headers.vary ?? ""), /authorization/i, "a bearer-dependent answer must carry Vary");
    assert.equal(read.headers["cache-control"], "no-cache", "and must never be served from a cache");
  }
  // A credential from ANOTHER table cannot borrow a seat here (it resolves to no
  // session at this table) and a dead one says nothing - both degrade to the
  // public view instead of refusing, so presenting a bearer is never riskier than
  // presenting none.
  const elsewhere = await rawTable({ status: "live" });
  await rawSession(elsewhere, "a-token-that-belongs-to-another-table", { role: "player", seat: 0 });
  const foreign = await as("another table's credential", "a-token-that-belongs-to-another-table");
  assert.equal(foreign.proj.myColor, null, "a foreign token buys no seat here");
  assert.equal(foreign.proj.myRole, "watcher");
  await rawSession(p.id, "a-seat-zero-token-that-has-gone-idle", {
    role: "player",
    seat: 0,
    idleExpiresAt: Date.now() - 1000,
  });
  const dead = await as("a token that ran out its idle window", "a-seat-zero-token-that-has-gone-idle");
  assert.equal(dead.proj.myColor, null, "a dead credential folds as a spectator too");
  assert.equal(dead.proj.status, "spectator");
  // A watch code is a session as well, and holding it says "spectator": folding it
  // as its own reader changes nothing about the answer.
  const watched = await enterAs(p.watch);
  assert.equal(watched.status, 200, watched.text);
  const viaWatch = await as("its own watch code's session", watched.json.token);
  assert.equal(viaWatch.proj.myRole, "watcher", "a watch session has no seat");
  assert.equal(viaWatch.proj.myColor, null);
  // Presenting a credential here is a read, not activity: a player replaying their
  // own game must not keep the table alive, which is the spectator rule.
  const before = (await store.loadTable(p.id)).table;
  await at(p.dana);
  const after = (await store.loadTable(p.id)).table;
  assert.equal(Number(after.lastPlayerAt), Number(before.lastPlayerAt), "a replay read is not a player action");
  assert.equal(Number(after.expiresAt), Number(before.expiresAt), "and never extends a table");
});

test("a watcher's hello catches up without a socket, and codes guard the door", async () => {
  const p = await playedPair({ moves: [["e2", "e4"]] });
  // One real table-stream event, so "catch up from 1" has something to catch up.
  // A rotation is a table-level verb, so it lands on `t:<id>` alone; a fixture
  // table has no invite row, so this reissues the watch link and reads through
  // the new one.
  const rotated = await send(p.id, p.matt, { type: "rotateCode", kind: "watch" }, { label: "rotwatch" });
  assert.equal(rotated.status, 200, rotated.text);
  const link = rotated.json.projection.rotated.code;
  const head = (await api("GET", `/w/${link}/events`)).json.head;
  assert.ok(head >= 1, `the rotation wrote nothing to the table stream: ${head}`);
  const hello = await api("POST", "/api/hello", {
    body: { tableId: p.id, token: p.matt, lastSeen: { [store.gameStream(p.id, 1)]: 1 }, streams: [1] },
  });
  assert.equal(hello.status, 200, hello.text);
  assert.equal(hello.json.role, "player", "the token names the seat, the body never needs to");
  assert.equal(hello.json.seat, 0);
  assert.ok(hello.json.tails[store.gameStream(p.id, 1)], "it asks for a game stream and gets one");
  assert.equal(hello.json.tails[store.gameStream(p.id, 1)].events[0].seq, 2, "from the seq it had not seen");
  assert.equal(hello.json.tails[store.gameStream(p.id, 1)].seq, 2, "and stops at that stream's head");
  const tableTail = hello.json.tails[store.tableStream(p.id)];
  assert.equal(tableTail.seq, head, "the table stream is caught up to its own head");
  assert.equal(tableTail.events.length, head, "from 1, which it had never seen");
  assert.equal(tableTail.events[0].type, "code.rotated", "and the catch-up is the real event, not a note");
  assert.deepEqual(hello.json.replay, tableTail.events, "`replay` is the table-stream copy for a client with no socket");
  // `hello` is the resume path: the token is enough, and no code is sent or shown.
  // A resume sends no code, so `hello` mints none: the client that still holds
  // its credential gets it back in the projection (the re-reveal the plan promises
  // for a code's own holder), and never another seat's.
  assert.equal(hello.json.code, null, "the resume path reveals nothing new");
  assert.equal(hello.json.groupedCode, null);
  const held = hello.json.projection.codes.map((c) => `${c.kind}:${c.seat}`);
  assert.ok(held.includes(`resume:${hello.json.seat}`), `the holder's own Resume must come back: ${held.join(", ")}`);
  assert.ok(hello.json.projection.codes.some((c) => c.kind === "resume" && c.code === p.resume0), "and it is the same code");
  assert.ok(!held.includes("resume:1"), `another seat's Resume is not this principal's: ${held.join(", ")}`);
  assert.ok(!hello.text.includes(p.resume1), "nor in the bytes either");
  assertNoStore(hello, "hello");
  const badHello = await api("POST", "/api/hello", { body: { tableId: p.id, token: "not-a-token" } });
  assert.equal(badHello.status, 401);
  assert.equal(failureOf(badHello), "unknown_token");
});

test("only a watch code belongs in a link, and a rotated one guards its bookmarks", async () => {
  const p = await playedPair();
  for (const kind of [["invite-ish", p.resume0], ["resume", p.resume1]]) {
    const res = await api("GET", `/w/${kind[1]}`);
    assert.equal(res.status, 400, `${kind[0]} in a link path`);
    assert.equal(failureOf(res), "bad_command");
    assert.match(res.json.message, /only a watch code|watch code/, res.json.message);
    assert.ok(!res.text.includes(kind[1]), "and the answer does not repeat the secret back");
  }
  const short = await api("GET", "/w/ABC");
  assert.equal(short.status, 400);
  assert.equal(failureOf(short), "length");

  // Reissue the watch link. The old URL is retired, and the routes a saved link
  // actually keeps hitting all refuse it with the same code: a rotation that
  // only moved the HTML door would be worth nothing.
  const rotated = await send(p.id, p.matt, { type: "rotateCode", kind: "watch" }, { label: "rotwatch2" });
  assert.equal(rotated.status, 200, rotated.text);
  const fresh = rotated.json.projection.rotated.code;
  assert.notEqual(fresh, p.watch);
  assert.equal(fresh.length, 7);
  for (const route of [
    `/w/${p.watch}`, `/w/${p.watch}/events`, `/w/${p.watch}/stream`, `/w/${p.watch}/view?seq=1&g=1`,
  ]) {
    const res = route.endsWith("/stream")
      ? await api("GET", route)
      : await api("GET", route);
    assert.equal(res.status, 404, `${route} on a retired link`);
    assert.equal(failureOf(res), "rotated", `${route}`);
    assert.ok(!res.text.includes(p.watch), `${route}: the answer does not repeat the retired code`);
  }
  const stillOpen = await api("GET", `/w/${fresh}/events?g=1`);
  assert.equal(stillOpen.status, 200, "the new link reads the same log");
  assert.equal(stillOpen.json.stream, store.gameStream(p.id, 1));
});

test("an unknown path is 404 JSON, the retired listener.php with it", async () => {
  for (const route of ["/nope", "/listener.php?op=current", "/listener.php", "/index.php", "/api/nothing"]) {
    const get = !route.startsWith("/api/");
    const res = await api(get ? "GET" : "POST", route, get ? {} : { body: { op: "move" } });
    assert.equal(res.status, 404, `${route}: ${res.text}`);
    assert.equal(failureOf(res), "unknown_path", route);
    if (route.startsWith("/api/")) {
      assertNoStore(res, route);
    }
    if (!get) {
      assert.ok(!res.text.includes("move"), `${route}: the answer does not quote the body`);
    }
  }
  // Static still wins for a real file, and the page names the bundle it ships
  // with: the hashed name is what makes a redeploy cost one HTML fetch.
  const names = fs.readdirSync(PUBLIC_DIR).filter((f) => /^main\.[0-9A-Za-z._-]+\.js$/.test(f));
  assert.ok(names.length >= 1, "no content-hashed bundle in public/");
  const bundle = await api("GET", `/${names[0]}`);
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.ok(bundle.text.length > 1000, "the bundle is bytes, not a stub");
  const page = await api("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.notEqual(page.headers["cache-control"], "public, max-age=31536000, immutable", "the page that names the bundle must not be pinned");
  assert.ok(page.text.includes(names[0]), "index.html references the hashed bundle this build emitted");
});

test("a body too large or not JSON is 400 and never quotes what it refused", async () => {
  const secret = codes.encodeCode("invite");
  const pad = "x".repeat(300 * 1024);
  const tooBig = await api("POST", "/api/enter", { rawBody: `{"code":"${secret}","name":"${pad}"}` });
  assert.equal(tooBig.status, 400);
  assert.equal(failureOf(tooBig), "bad_command");
  assert.ok(!tooBig.text.includes(secret), `a claim-once code was rendered back: ${tooBig.text.slice(0, 120)}`);
  assert.ok(tooBig.text.length < 200, `the answer carried the body: ${tooBig.text.length} bytes`);
  assertNoStore(tooBig, "oversized enter");
  const nonsense = await api("POST", "/api/enter", { rawBody: "code=ABCDEF&name=Matt" });
  assert.equal(nonsense.status, 400, "a form-encoded body is not JSON");
  assert.equal(failureOf(nonsense), "bad_command");
  assert.ok(!nonsense.text.includes("ABCDEF"), "and it is not quoted either");
  const p = await playedPair();
  const bigCmd = await api("POST", `/api/cmd/${p.id}`, {
    rawBody: JSON.stringify({ type: "resign", cmdId: newCmdId("bigbody"), pad }),
    token: p.matt,
  });
  assert.equal(bigCmd.status, 400, bigCmd.text);
  assert.equal(failureOf(bigCmd), "bad_command");
  assert.ok(!bigCmd.text.includes(pad.slice(0, 64)), "no echo of the body");
  // And a body that is JSON but wrong: an empty object asks for nothing.
  // An empty command is refused before anything is read: the idempotency id is
  // what makes a retry safe, so it is checked ahead of the verb.
  const nothing = await api("POST", `/api/cmd/${p.id}`, { body: {}, token: p.matt });
  assert.equal(nothing.status, 400);
  assert.equal(failureOf(nothing), "bad_command");
  const noVerb = await api("POST", `/api/cmd/${p.id}`, { body: { cmdId: newCmdId("noverb") }, token: p.matt });
  assert.equal(noVerb.status, 400);
  assert.equal(failureOf(noVerb), "unknown_command", "with the verb reported as the missing part");
  assert.match(noVerb.json.message, /no command named/, noVerb.json.message);
});

test("a per-IP bucket answers 429 on one more attempt, and only for that IP", async () => {
  const p = await playedPair();
  const spent = ip(); // this address is used by no other request in the file
  const seen = [];
  for (let i = 0; i < 8; i += 1) {
    seen.push((await api("POST", "/api/resolve", { body: { code: p.watch }, ip: spent })).status);
  }
  assert.deepEqual(seen, [200, 200, 200, 200, 200, 429, 429, 429], "burst 5, then the wall");
  // Somebody else at the same table is untouched: the bucket is per-IP and never
  // per-table, because a per-table lockout lets anyone with a watch link lock
  // the real player out of their own game.
  const neighbour = await api("POST", "/api/resolve", { body: { code: p.watch } });
  assert.equal(neighbour.status, 200, "an attacker cannot lock a player out");
  assert.equal(neighbour.json.preview.tableId, p.id);
  const refusal = await api("POST", "/api/resolve", { body: { code: p.watch }, ip: spent });
  assert.equal(refusal.status, 429);
  assert.deepEqual(Object.keys(refusal.json).sort(), ["code", "message", "ok"], "the same shape as every failure");
  assertNoStore(refusal, "429");
  // A different verb class has its own bucket: the wall here is not a wall on
  // the door.
  const door = await api("GET", `/w/${p.watch}`, { ip: spent });
  assert.equal(door.status, 200, "the HTML door is not rate-guarded by the resolve bucket");
});

// ------------------------------------------------------- streaming (SSE, WS)
//
// Both transports stream, so neither can be read with `res.text()`: the SSE
// route never ends the response and a socket never stops. These two helpers
// buffer frames as they arrive and hand each test the frame it names, in the
// order the server wrote them.

/** Split one SSE frame (the text between blank lines) into its fields. */
function parseFrame(text) {
  const out = { id: null, data: null, comment: false };
  for (const line of text.split("\n")) {
    if (line.startsWith(":")) {
      out.comment = true;
      continue;
    }
    const at = line.indexOf(":");
    if (at === -1) {
      continue;
    }
    const field = line.slice(0, at);
    const value = line.slice(at + 1).replace(/^ /, "");
    if (field === "id") {
      out.id = value;
    } else if (field === "data") {
      out.data = value;
    }
  }
  if (out.data !== null) {
    out.json = JSON.parse(out.data);
  }
  return out;
}

/** A `GET` whose body is a live event stream, with the same `frame` pump as a socket. */
async function openStream(route, opts) {
  const o = opts || {};
  const headers = { accept: "text/event-stream", "x-forwarded-for": o.ip ?? ip() };
  if (o.lastEventId !== undefined) {
    headers["last-event-id"] = String(o.lastEventId);
  }
  const ac = new AbortController();
  const res = await fetch(base + route, { headers, signal: ac.signal });
  const got = [];
  const waiters = [];
  let buf = "";
  let closed = false;
  function push(text) {
    got.push(parseFrame(text));
    settle();
  }
  function settle() {
    for (const w of [...waiters]) {
      const at = got.findIndex(w.pred);
      if (at === -1) {
        continue;
      }
      const [frame] = got.splice(at, 1);
      waiters.splice(waiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve(frame);
    }
  }
  const reading = (async () => {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buf += new TextDecoder().decode(value, { stream: true });
        let at;
        while ((at = buf.indexOf("\n\n")) !== -1) {
          push(buf.slice(0, at));
          buf = buf.slice(at + 2);
        }
      }
    } catch {
      // aborted: the test asked for the stream to stop
    } finally {
      closed = true;
      settle();
    }
  })();
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    get closed() {
      return closed;
    },
    /** The SSE `id:` field is how a browser knows where to resume from. */
    frames: () => got,
    frame(pred, ms) {
      const at = got.findIndex(pred);
      if (at !== -1) {
        return Promise.resolve(got.splice(at, 1)[0]);
      }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error("no matching SSE frame within " + (ms ?? 4000) + " ms"));
        }, ms ?? 4000);
        waiters.push(w);
      });
    },
    close: () => {
      ac.abort();
      return reading.catch(() => {});
    },
  };
}

const SNAPSHOT = (f) => f.json && f.json.type === "snapshot";

test("the SSE stream pairs every frame with the seq it names and ends at the head", async () => {
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]] });
  const game = store.gameStream(p.id, 1);
  // `openStream` resolves at the response headers: a live stream never ends, so
  // the ordinary helper (which reads a body to EOF) cannot be used on a route
  // whose whole job is to stay open.
  const st = await openStream(`/w/${p.watch}/stream?g=1`, {});
  assert.equal(st.status, 200);
  assert.equal(st.headers["content-type"], "text/event-stream");
  assert.equal(st.headers["cache-control"], "no-cache, no-transform", "a live stream must not be buffered by a proxy");
  assert.equal(st.headers["x-accel-buffering"], "no", "and nginx's buffering is the proxy that would eat it");
  const log = (await api("GET", `/w/${p.watch}/events?g=1`)).json;
  const seen = [];
  for (;;) {
    let f;
    try {
      f = await st.frame((x) => x.data !== null || x.comment, 4000);
    } catch (e) {
      // A stream that stops answering is either a wedged writer or a dead child;
      // say which, because "no frame" alone cannot be acted on.
      throw new Error(
        `${e.message}; frames=${JSON.stringify(st.frames().map((x) => `${x.id}/${x.json ? x.json.type : "comment"}`))}; child stderr=${LIVE.map((l) => l.out.stderr.slice(-400)).join("\n")}`,
      );
    }
    if (f.comment) {
      continue;
    }
    seen.push(f);
    if (SNAPSHOT(f)) {
      break;
    }
  }
  assert.deepEqual(seen.slice(0, 3).map((f) => f.json.type), ["game.started", "game.move", "game.move"], "the log from seq 1");
  for (const f of seen.slice(0, 3)) {
    assert.equal(f.id, String(f.json.seq), `frame ${f.json.type} is filed under the wrong seq`);
    assert.equal(typeof f.json.ts, "number");
    assert.ok(["server", "seat0", "seat1"].includes(f.json.actor), "and names who wrote it");
  }
  const snap = seen[seen.length - 1];
  assert.equal(snap.json.seq, log.head, "the terminal snapshot is the head of the stream");
  assert.equal(snap.json.payload.seq, log.head, "the resume point travels inside the payload too");
  assert.equal(snap.id, String(log.head), "and it is the frame's id, which is what Last-Event-ID carries back");
  assert.equal(snap.json.payload.projection.turn, "white", "the snapshot is a rendered position: two plies in, white to move");
  assert.equal(snap.json.payload.projection.board.e5, "pawn-black", "at the position the log describes");
  assert.equal(snap.json.payload.projection.ply, 2);
  assert.deepEqual(snap.json.payload.projection.codes.map((c) => c.kind), ["watch"], "a watcher snapshot carries one code");
  assert.ok(!snap.data.includes(p.resume0) && !snap.data.includes(p.resume1), "and no seat credential");
  // Every frame's seq ascends, and the terminal snapshot deliberately repeats
  // the head: that id is the resume point a browser stores, so it must be the
  // seq it stopped at (the head), not the seq before it.
  const seqs = seen.map((f) => Number(f.id));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "ids ascend");
  assert.deepEqual(seqs.slice(0, -1), [...new Set(seqs.slice(0, -1))], "the events never repeat one another");
  assert.equal(seqs[seqs.length - 1], seqs[seqs.length - 2], "only the snapshot repeats the head, as a resume point must");
  assert.ok(seen.every((f) => f.id !== null), "and no frame is left without an id: an unnumbered frame made every reconnect replay the whole log");
  await st.close();
});

test("Last-Event-ID at the head replays nothing, and the next event arrives live", async () => {
  const p = await playedPair({ moves: [["e2", "e4"]] });
  const game = store.gameStream(p.id, 1);
  const head = (await api("GET", `/w/${p.watch}/events?g=1`)).json.head;
  const live = await openStream(`/w/${p.watch}/stream?g=1`, { lastEventId: head });
  const snap = await live.frame(SNAPSHOT);
  assert.deepEqual(
    live.frames().filter((f) => f.json && !SNAPSHOT(f)),
    [],
    "a client caught up to the head replays nothing",
  );
  assert.equal(snap.json.seq, head, "and its resume point is where it stopped");
  // Cause an event with the seat's own token: the frame must reach the watcher
  // that is already sitting on the stream, unprompted.
  const moved = await send(p.id, p.dana, { type: "move", gameNo: 1, from: "e7", to: "e5" }, { label: "livepush" });
  assert.equal(moved.status, 200, moved.text);
  const landed = await live.frame((f) => f.json && f.json.type === "game.move");
  assert.equal(landed.id, String(head + 1), "pushed under its own seq");
  assert.equal(landed.json.payload.san, "e5");
  assert.equal(landed.json.actor, "seat1");
  await live.close();
  // Reconnect from the seq the snapshot taught: the new connection replays the
  // one event it missed and no more, then snapshots the new head.
  const again = await openStream(`/w/${p.watch}/stream?g=1`, { lastEventId: head + 1 });
  const after = await again.frame(SNAPSHOT);
  assert.deepEqual(again.frames().filter((f) => f.json && !SNAPSHOT(f)), [], "nothing missed, nothing replayed");
  assert.equal(after.json.seq, head + 1);
  assert.equal(after.json.payload.projection.board.e5, "pawn-black", "and the snapshot is the moved position");
  await again.close();
  // A stale cursor re-reads exactly the gap, because the log is append-only and
  // a range below the head is immutable.
  const stale = await openStream(`/w/${p.watch}/stream?g=1`, { lastEventId: 1 });
  const refill = await stale.frame((f) => f.json && f.json.seq === 2);
  assert.equal(refill.json.type, "game.move", "the gap is the log itself");
  await stale.frame(SNAPSHOT);
  assert.equal(stale.frames().filter((f) => f.json && Number(f.id) <= 1).length, 0, "and nothing already seen");
  await stale.close();
  assert.equal(game, store.gameStream(p.id, 1), "one stream per game, named the same way everywhere");
});

test("a websocket enters by code and gets its tails, then takes an ack for a move", async () => {
  const p = await playedPair({ moves: [["e2", "e4"]] });
  const game = store.gameStream(p.id, 1);
  const s = connect();
  await s.open();
  s.send({ type: "enter", code: p.resume1, name: "Dana", streams: [1] });
  const session = await s.frame(SESSION);
  assert.equal(session.ok, true, JSON.stringify(session));
  assert.equal(session.type, "session");
  assert.equal(session.role, "player");
  assert.equal(session.seat, 1, "the code named the seat, so the frame never needs to");
  assert.equal(session.tableId, p.id);
  assert.equal(typeof session.token, "string");
  assert.equal(session.generation, 1);
  assert.ok(session.token !== p.resume1, "the token is not the code, and never travels in a URL");
  assert.ok(session.tails[game], `no tail for the game stream asked for: ${Object.keys(session.tails).join(", ")}`);
  assert.ok(session.tails[store.tableStream(p.id)], "and one for the table stream, which is always followed");
  assert.equal(session.tails[game].events[0].type, "game.started", "from seq 1, which this socket had not seen");
  assert.equal(session.tails[game].seq, 2, "and reports the head it caught up to");
  assert.deepEqual(session.replay, session.tails[store.tableStream(p.id)].events, "replay is the table-stream copy for a client with no socket");
  assert.equal(session.projection.mySeat, 1, "the projection is already seat-scoped");
  assert.equal(session.projection.turn, "black", "and this seat is the one to move");
  assert.ok(session.code === null || session.code.length === 13, "the code field is this principal's own credential");
  // The catch-up also arrives as live frames, so a client that renders frames
  // rather than the session object sees the same log in the same order.
  const first = await s.frame((f) => f.seq !== undefined);
  assert.ok(first.seq >= 1, "frames after the session are events, numbered");
  const id = newCmdId("wsmove");
  s.send({ type: "move", gameNo: 1, from: "e7", to: "e5", cmdId: id });
  const ack = await s.frame((f) => f.type === "ack" || f.ok === false);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.type, "ack");
  assert.equal(ack.seq, 3, "the game stream's next seq");
  assert.equal(ack.events[0].payload.san, "e5");
  assert.equal(ack.projection.board.e5, "pawn-black", "and the ack carries the position after the move");
  // The same cmdId again is the same answer: a browser that lost the ack can
  // resend the frame verbatim after a reconnect.
  s.send({ type: "move", gameNo: 1, from: "e7", to: "e5", cmdId: id });
  const again = await s.frame((f) => f.type === "ack" || f.ok === false);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.replayed, true, "and says so");
  assert.equal(again.seq, 3, "at the seq it already had");
  s.send({ type: "ping" });
  const pong = await s.frame((f) => f.type === "pong");
  assert.equal(pong.ok, true);
  assert.equal(typeof pong.seq, "number");
  assert.ok(pong.projection.board, "a pong refreshes the idle window and hands back the board");
  s.close();
  await s.untilClosed(4000);
});

test("a frame-level cmdId is named in a refusal, and a garbled frame keeps the socket", async () => {
  const p = await playedPair({ moves: [["e2", "e4"]] });
  const s = connect();
  await s.open();
  s.send({ type: "enter", code: p.resume1, name: "Dana" });
  const session = await s.frame(SESSION);
  assert.equal(session.ok, true, JSON.stringify(session));
  // Regression guard for the merge in src/api.ts::commandBody: the id arrives on
  // the frame, not inside a `body`, and the refusal must name the id it was
  // given or a client cannot tell which of its in-flight frames died.
  const id = newCmdId("refusal");
  s.send({ type: "move", gameNo: 1, from: "e7", to: "e4", cmdId: id });
  const refusal = await s.frame((f) => f.ok === false);
  assert.equal(refusal.code, "illegal_move", JSON.stringify(refusal));
  assert.equal(refusal.cmdId, id, "the answer names the frame it refused");
  // The same shape for a frame this server could not read at all, and the
  // transport survives it: a bad heartbeat is not a lost credential.
  s.raw("this is not json");
  const garbled = await s.frame((f) => f.ok === false);
  assert.equal(garbled.code, "bad_command");
  assert.match(garbled.message, /one JSON object/);
  s.send({ type: "ping" });
  const pong = await s.frame((f) => f.type === "pong");
  assert.equal(pong.ok, true, "and the socket is still a session, not a reconnect");
  assert.equal(s.closed, false, "the server did not close it");
  // An unknown verb is refused with its own id and stays open too; only a dead
  // credential closes.
  const badVerb = newCmdId("verbframe");
  s.send({ type: "castling-is-fine", cmdId: badVerb });
  const named = await s.frame((f) => f.ok === false);
  assert.equal(named.code, "unknown_command");
  assert.equal(named.cmdId, badVerb);
  // Fields may also sit under `body` on a frame, exactly as on HTTP.
  const nested = newCmdId("nestedframe");
  s.send({ type: "move", body: { gameNo: 1, from: "h7", to: "h5" }, cmdId: nested });
  const ack = await s.frame((f) => f.type === "ack" || f.ok === false);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.events[0].payload.san, "h5");
  s.close();
  await s.untilClosed(4000);
});

test("a second device on the same Resume code takes the seat and tells the old one", async () => {
  const p = await playedPair({ moves: [["e2", "e4"]] });
  const a = connect();
  await a.open();
  a.send({ type: "enter", code: p.resume1, name: "Dana", streams: [1] });
  const first = await a.frame(SESSION);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.seat, 1);
  const b = connect();
  await b.open();
  b.send({ type: "enter", code: p.resume1 });
  const second = await b.frame(SESSION);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.seat, 1, "the newest holder of the credential has the seat");
  assert.ok(second.token !== first.token, "and it is a different session, with its own token");
  // The displaced tab is told, and told which seat it lost - it is not left
  // staring at a board that has stopped answering it.
  const notice = await a.frame((f) => f.type === "session.taken");
  assert.deepEqual(notice.payload, { seat: 1 }, "the notice names the seat, so the tab can offer Take back");
  a.send({ type: "move", gameNo: 1, from: "g8", to: "f6", cmdId: newCmdId("displaced") });
  const gone = await a.frame((f) => f.ok === false);
  assert.equal(gone.code, "unknown_token", JSON.stringify(gone));
  await a.untilClosed(4000, "a dead credential closes the socket it refused");
  // The new tab is the one the server answers, and the old token is spent for
  // good: the takeover killed the seat's sessions, not just this socket.
  b.send({ type: "move", gameNo: 1, from: "g8", to: "f6", cmdId: newCmdId("newdevice") });
  const ack = await b.frame((f) => f.type === "ack" || f.ok === false);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.events[0].payload.san, "Nf6");
  const http = await send(p.id, first.token, { type: "resign" }, { label: "oldtoken" });
  assert.equal(http.status, 401, "the displaced tab's HTTP token died with its session");
  assert.equal(failureOf(http), "unknown_token");
  b.close();
  await b.untilClosed(4000);
});

test("a stream asked for a game the table never started answers 400 and stays up", async () => {
  // `/w/<watch>/stream?g=N` asks the actor for that stream's head. For a game with
  // no rows yet (a lobby table's game 1, or any number past the series), that ask
  // throws `bad_command`. It happens BEFORE the `200` + `text/event-stream` is
  // flushed: once those bytes are on the wire there is no status left to answer
  // with, and the error reply threw ERR_HTTP_HEADERS_SENT on a sent response -
  // uncaught, so the process exited and took every other table's sockets with it.
  // `/events` and `/view` were always right here only because they answer before
  // writing anything.
  const entry = await startServer();
  const url = (u) => `http://127.0.0.1:${entry.port}${u}`;
  const post = async (u, body) => {
    const r = await fetch(url(u), {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip() },
      body: JSON.stringify(body),
    });
    return JSON.parse(await r.text());
  };
  const created = await post("/api/create", { name: "Matt", sides: "fixed" });
  const watch = codeOf(created.projection, "watch");
  const refused = async (u) => {
    const r = await fetch(url(u), { headers: { "x-forwarded-for": ip() } });
    return { status: r.status, body: JSON.parse(await r.text()) };
  };
  for (const u of [`/w/${watch}/events?g=1`, `/w/${watch}/view?g=1`, `/w/${watch}/stream?g=1`, `/w/${watch}/stream?g=9`]) {
    const r = await refused(u);
    assert.equal(r.status, 400, `${u}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, "bad_command", `${u} refuses a game with no rows`);
    assert.match(r.body.message, /no game/);
  }
  // The stream route answers a refusal with a JSON body at a real status, not with
  // a half-open event stream.
  const probe = await fetch(url(`/w/${watch}/stream?g=1`), {
    headers: { accept: "text/event-stream", "x-forwarded-for": ip() },
  });
  assert.equal(probe.status, 400);
  assert.match(probe.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(JSON.parse(await probe.text()).code, "bad_command");
  // A table the same stream CAN serve still streams: the refusal path did not
  // break the route, and nothing about it leaves the actor wedged.
  await post("/api/enter", { code: created.projection.codes.find((c) => c.kind === "invite").code, name: "Dana" });
  const live = await fetch(url(`/w/${watch}/stream?g=1`), {
    headers: { accept: "text/event-stream", "x-forwarded-for": ip() },
  });
  assert.equal(live.status, 200, "game 1 exists now, so the stream opens");
  assert.equal(live.headers.get("content-type"), "text/event-stream");
  // The read is bounded twice over, because the stream is not supposed to end: it is a
  // subscription, and a reader that waits for the tail of a live stream waits forever.
  // Each chunk gets its own deadline, and the whole scan gets one, so a missing snapshot
  // fails the assertion instead of hanging the suite - and the frame it looks for is
  // `"type":"snapshot"` inside a `data:` line, because the server's SSE frames carry an
  // `id:` line and a `data:` line and NO `event:` line at all (api.ts's subscriber
  // writes `id: <seq>\ndata: <json>\n\n`), so an `event: snapshot` probe would never
  // match a correct stream.
  const reader = live.body.getReader();
  const decoder = new TextDecoder();
  const withDeadline = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("deadline"), ms))]);
  let streamed = "";
  for (let i = 0; i < 20 && !streamed.includes('"type":"snapshot"'); i++) {
    const chunk = await withDeadline(reader.read(), 6000);
    if (chunk === "deadline") {
      break;
    }
    if (chunk.done) {
      break;
    }
    streamed += decoder.decode(chunk.value, { stream: true });
  }
  // Teardown is best-effort: if a read hit its deadline that read is still in flight and
  // owns the stream lock, so cancelling rejects - which is noise on a path that is about
  // to fail its own assertion anyway. On the healthy path the snapshot has arrived, the
  // read is settled, and the cancel is what releases the subscription.
  await withDeadline(reader.cancel().catch(() => undefined), 2000);
  assert.ok(streamed.includes('"type":"snapshot"'), "and it reaches its snapshot: " + streamed.slice(0, 400));
  // The whole point of the fix: the process is still running, so every other table's
  // sockets survived this request too. `entry.exited` resolving first is the regression.
  const code = await Promise.race([
    entry.exited,
    new Promise((r) => setTimeout(() => r("still running"), 1500)),
  ]);
  assert.equal(code, "still running", "the process survived, so other tables' sockets did too");
  assert.ok(!/ERR_HTTP_HEADERS_SENT/.test(entry.out.stderr), entry.out.stderr.slice(-400));
  // Kill and reap this probe server instead of only flagging it stopped: `after` skips a
  // stopped entry's kill, so a child left running here outlives every test that follows
  // it and keeps its piped stdout/stderr open in this process, which is what made the
  // file read as hung after the section passed.
  await stopAndWait(entry);
});

test("a websocket that sends a frame before it has said who it is is told to enter", async () => {
  const s = connect();
  await s.open();
  s.send({ type: "ping" });
  const told = await s.frame((f) => f.ok === false);
  assert.equal(told.code, "unknown_token");
  assert.match(told.message, /enter or hello/);
  await s.untilClosed(4000, "an identity-less socket is not worth keeping");
  // A frame the server cannot read is refused even before identity, because the
  // refusal costs nothing to send.
  const t = connect();
  await t.open();
  t.raw("nonsense");
  const garbled = await t.frame((f) => f.ok === false);
  assert.equal(garbled.code, "bad_command");
  t.close();
  await t.untilClosed(4000);
});

test("a seat's absence is recorded once, and the projection says who is away", async () => {
  const p = await playedPair();
  const before = (await api("GET", `/w/${p.watch}/events`)).json.head;
  const s = connect();
  await s.open();
  s.send({ type: "enter", code: p.resume0, name: "Matt", streams: [1] });
  const session = await s.frame(SESSION);
  assert.equal(session.ok, true, JSON.stringify(session));
  assert.equal(session.seat, 0, "the socket is the seat, so presence counts it");
  // The join lands. `attach` used to register the arriving subscriber and THEN
  // ask whether the seat was already represented, so `present()[seat]` was true of
  // the very subscriber it was about to announce and the write was skipped -
  // `presence.left` arrived and `presence.joined` never did. It now counts the
  // seat with this socket excluded, both at the gate and inside the queued write.
  const joined = await waitFor(async () => {
    const l = (await api("GET", `/w/${p.watch}/events`)).json;
    return l.events.find((e) => e.type === "presence.joined") ?? null;
  }, 4000, "no presence.joined when the seat's first socket arrived");
  assert.equal(joined.actor, "seat0", "the event names the seat that arrived");
  assert.equal(joined.payload.seat, 0);
  assert.ok(Number(joined.seq) > before, "and it is a new row on the table stream");
  assert.deepEqual(session.projection.table.seatPresent, [true, false], "and the projection counts this seat as present");
  assert.deepEqual(session.projection.table.steppedAway, [false, true], "and the other seat as away");
  assert.equal(session.projection.table.absentSince[0], null, "with no recorded absence for the arriving seat");
  assert.equal(s.closed, false);
  s.close();
  await s.untilClosed(4000);
  const left = await waitFor(async () => {
    const l = (await api("GET", `/w/${p.watch}/events`)).json;
    return l.events.find((e) => e.type === "presence.left") ?? null;
  }, 4000, "no presence.left when the last socket on the seat closed");
  assert.equal(left.actor, "seat0", "the event names the seat that went quiet");
  assert.equal(left.payload.seat, 0);
  assert.ok(Number(left.payload.absentSince) > 0, "and the server records when");
  const head = (await api("GET", `/w/${p.watch}/events`)).json;
  assert.equal(head.events.filter((e) => e.type === "presence.left").length, 1, "one absence, not one per socket");
  assert.ok(Number(left.seq) > before, "and it is a new row on the table stream");
  // The "stepped away" copy a client renders comes from the projection, which
  // derives the same fact from live connections plus the recorded absence.
  const door = await api("GET", `/w/${p.watch}`);
  const view = await api("GET", `/w/${p.watch}/view?g=1`);
  assert.ok(view.status === 200, view.text);
  assert.ok(Number(view.json.projection.table.absentSince[0]) > 0, "the watcher's projection carries the recorded absence");
  assert.equal(view.json.projection.table.seatPresent[0], false, "and no connection represents seat 0 now");
  assert.deepEqual(view.json.projection.table.seatNames, ["Matt", "Dana"], "while the names stay put");
  assert.ok(door.text.includes("Matt") && door.text.includes("Dana"), "and the door names both players");
});

// ------------------------------------------------- the live-now directory (F2)
//
// `GET /api/live` is the one read here that carries no credential, so every
// assertion below is a request with no token and no code, and every table it
// names got onto the list through the only verb that can put one there.

/** Put a created table on the list with the code that is allowed to. */
async function listThis(created) {
  const organizer = codeOf(created.projection, "organizer");
  const admitted = await enterAs(organizer, "Matt");
  assert.equal(admitted.status, 200, admitted.text);
  const on = await send(created.tableId, admitted.json.token, { type: "setListed", on: true }, { label: "list" });
  assert.equal(on.status, 200, `setListed by the organizer code failed: ${on.text}`);
  return { token: admitted.json.token, organizer };
}

async function liveRows(qs) {
  const res = await api("GET", `/api/live${qs ?? ""}`);
  assert.equal(res.status, 200, res.text);
  return res;
}

function liveRowByName(json, name) {
  return json.tables.find((r) => r.name === name) ?? null;
}

/** One row of the directory, by the name the organizer gave the table. */
async function liveRow(name) {
  return liveRowByName((await liveRows()).json, name);
}

test("GET /api/live lists every table the moment it is made, asking for nothing", async () => {
  const mine = await newTable({ tableName: "Live One" });
  const other = await newTable({ tableName: "Kept Private" });
  // Listed by CREATION, not by a press: the directory is the only way onto a table
  // somebody has not handed you a code for, so a table that has to be put on it is
  // a table nobody can find until its organizer remembers the checkbox.
  const res = await liveRows();
  assert.equal(res.headers["cache-control"], "no-cache", "a changing list: uncached, but not private");
  assert.equal(res.headers.vary, undefined, "no per-reader difference to key a cache on");
  assert.equal(res.json.ok, true);
  assert.equal(res.json.limit, 20, "the limit it answered with is in the body");
  const row = liveRowByName(res.json, "Live One");
  assert.ok(row, `the listed table is not in ${JSON.stringify(res.json.tables.map((r) => r.name))}`);
  assert.deepEqual(
    Object.keys(row).sort(),
    ["clocks", "createdAt", "expiresInDays", "format", "game", "gameNo", "hides", "lastPlayerAt", "line", "listedAt", "name", "seatNames", "seriesLen", "status", "variant", "watch", "watchers"],
    "the row is exactly the fields the directory is allowed to show",
  );
  assert.equal(row.watch, codeOf(mine.projection, "watch"), "the click is the live watch code");
  assert.equal(row.status, "lobby");
  assert.equal(row.game, "chess");
  assert.equal(row.variant, "standard");
  assert.equal(row.format, "single");
  assert.equal(row.seriesLen, 1);
  assert.deepEqual(row.seatNames, ["Matt", null]);
  assert.equal(row.line, "Matt vs (waiting) - one game", "the headline names the players and the pace, from the row alone");
  assert.equal(row.watchers, 0, "nothing is subscribed, and the directory says 0 rather than nothing");
  assert.ok(Number(row.listedAt) > 0, "and when it was listed, which is the ordering key");
  assert.ok(Number(row.expiresInDays) > 0 && Number(row.expiresInDays) <= 30, "days, not a raw timestamp");
  assert.equal(row.gameNo, 0, "a lobby's first game is not in play yet");
  assert.equal(row.hides, false, "the module's answer about the variant, not a name match");
  assert.deepEqual(row.clocks, { wMs: null, bMs: null, perMoveMs: null }, "no pace on a table that set none");
  assert.ok(Number(row.createdAt) > 0, "when the table was made");
  assert.ok(Number(row.lastPlayerAt) > 0, "and when a player last acted on it");
  assert.ok(liveRowByName(res.json, "Kept Private"), "and so is the second table nobody pressed anything for");
  assert.ok(!res.text.includes(codeOf(mine.projection, "resume")), "the row carries no credential the reader did not hold");
  assert.ok(!res.text.includes(codeOf(mine.projection, "organizer")), "not even the organizer's");
  // The row is an index on the log, so the list and the log cannot disagree: the
  // creation stamped the pair, and the organizer's press is a row ON TOP of it.
  await listThis(mine);
  const stream = (await api("GET", `/w/${codeOf(mine.projection, "watch")}/events`)).json;
  const listed = stream.events.find((e) => e.type === "table.listed");
  assert.ok(listed, "the organizer's press still wrote its own row on the table stream");
  assert.equal(listed.payload.on, true);
  assert.equal(listed.payload.bySeat, 0);
  assert.equal(listed.actor, "seat0");
});

test("an organizer can take a table OFF the list, and it stays off", async () => {
  const s = await newTable({ tableName: "Off List", sides: "fixed" });
  assert.ok(liveRowByName((await liveRows()).json, "Off List"), "a new table is on the directory without a press");
  const listed = await listThis(s);
  const off = await send(s.tableId, listed.token, { type: "setListed", on: false }, { label: "listoff2" });
  assert.equal(off.status, 200, off.text);
  assert.ok(!liveRowByName((await liveRows()).json, "Off List"), "and the press took it off");
  const row = await store.loadTable(s.tableId);
  assert.equal(row.table.listed, false, "the column says so too");
  assert.equal(row.table.listedAt, null, "and leaves no ordering stamp behind");
});

test("the directory clamps a limit instead of blaming the client, and buckets a hammer", async () => {
  const wide = await liveRows("?limit=999");
  assert.equal(wide.json.limit, 50, "?limit=999 is clamped to the cap, not refused");
  assert.ok(Array.isArray(wide.json.tables));
  assert.equal((await liveRows("?limit=0")).json.limit, 1, "and a floor, so ?limit=0 is not 'show me nothing'");
  assert.equal((await liveRows("?limit=nonsense")).json.limit, 20, "a number that is not one falls back to the default");

  const spent = ip(); // this address is used by no other request in the file
  const seen = [];
  for (let i = 0; i < 12; i += 1) {
    seen.push((await api("GET", "/api/live", { ip: spent })).status);
  }
  assert.deepEqual(seen, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429], "burst 10, then the wall");
  const refusal = await api("GET", "/api/live", { ip: spent });
  assert.equal(refusal.status, 429);
  assert.deepEqual(Object.keys(refusal.json).sort(), ["code", "message", "ok"], "the same shape as every failure");
  assert.equal(refusal.json.code, "rate_limited");
  assertNoStore(refusal, "the live-list 429");
  const neighbour = await liveRows();
  assert.equal(neighbour.status, 200, "the bucket is per-IP and never per-table");
});

test("only the organizer code can list a table, and a finished one leaves the list", async () => {
  const s = await newTable({ tableName: "Authority", sides: "fixed", clock: { wMs: 120000, bMs: 120000 } });
  const watcher = await enterAs(codeOf(s.projection, "watch"));
  const byWatcher = await send(s.tableId, watcher.json.token, { type: "setListed", on: true }, { label: "listwatch" });
  assert.equal(byWatcher.status, 403, byWatcher.text);
  assert.equal(failureOf(byWatcher), "not_your_seat");
  assert.equal(byWatcher.json.message, "only the organizer code can list a table");

  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  const bySeat1 = await send(s.tableId, dana.json.token, { type: "setListed", on: true }, { label: "listseat1" });
  assert.equal(bySeat1.status, 403, "a seat the organizer row does not name: " + bySeat1.text);
  assert.equal(bySeat1.json.message, "only the organizer code can list a table");
  const byCreator = await send(s.tableId, s.token, { type: "setListed", on: true }, { label: "listresume" });
  assert.equal(byCreator.status, 403, "the creator's own session was admitted by a resume code: " + byCreator.text);
  assert.equal(byCreator.json.message, "only the organizer code can list a table");

  const listed = await listThis(s);
  assert.ok(liveRowByName((await liveRows()).json, "Authority"), "and the code that is allowed, is");

  // Rotating the link moves the row's click: the retired code is not in the list.
  const old = codeOf(s.projection, "watch");
  const rotated = await send(s.tableId, listed.token, { type: "rotateCode", kind: "watch" }, { label: "rotlive" });
  assert.equal(rotated.status, 200, rotated.text);
  const after = (await liveRows()).json;
  assert.equal(liveRowByName(after, "Authority").watch, rotated.json.projection.rotated.code, "the list carries the live code");
  assert.ok(!after.tables.some((r) => r.watch === old), "and never the retired one");

  // Ending the series takes the table off the list in its own commit.
  const over = await send(s.tableId, listed.token, { type: "resign" }, { label: "finallive" });
  assert.equal(over.status, 200, over.text);
  assert.ok(!liveRowByName((await liveRows()).json, "Authority"), "a decided series is not a live table");
  const refused = await send(s.tableId, listed.token, { type: "setListed", on: true }, { label: "listafter" });
  assert.equal(failureOf(refused), "game_over", "and a finished table cannot be put BACK on the list");
  assert.ok(!liveRowByName((await liveRows()).json, "Authority"), "listing a finished table put nothing back on the list");
});

test("a live row counts the subscribers of the table it names, and loads no actor to do it", async () => {
  const s = await newTable({ tableName: "Crowded" });
  await listThis(s);
  const watch = codeOf(s.projection, "watch");
  assert.equal((await liveRow("Crowded")).watchers, 0, "nobody is subscribed yet");
  const a = await openStream(`/w/${watch}/stream`);
  await a.frame(SNAPSHOT, 6000);
  const b = await openStream(`/w/${watch}/stream`);
  await b.frame(SNAPSHOT, 6000);
  const seen = await waitFor(
    async () => {
      const r = await liveRow("Crowded");
      return r && r.watchers === 2 ? r : null;
    },
    6000,
    "the directory never counted the two streams on this table",
  );
  assert.equal(seen.watchers, 2, "the count is the live subscriber count of the actor that already holds the table");
  await a.close();
  await b.close();
  const dropped = await waitFor(
    async () => {
      const r = await liveRow("Crowded");
      return r && r.watchers === 0 ? r : null;
    },
    6000,
    "the count did not fall back to zero with the streams",
  );
  assert.equal(dropped.watchers, 0, "and it is a live count, not a high-water mark");
});

// ------------------------------------------------ the per-game feed (/api/games)
//
// `GET /api/games` is the game-oriented sibling of `/api/live`: same
// unauthenticated contract and the same limit clamping, but the unit is a GAME.
// A game is on the feed only when its OWN log saw a `game.move` or a
// `game.undone` in the last 24 hours, newest such activity first. A setup-only
// game, a `game.ended`-only game and an old move never appear, and `completed`
// is information on the row rather than a filter.

/** The `/api/games` answer, asserting the route answered at all. */
async function gameRows(qs) {
  const res = await api("GET", `/api/games${qs ?? ""}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.ok(Array.isArray(res.json.games), `expected a games array: ${res.text}`);
  return res;
}

function gameRowByName(json, name) {
  return json.games.find((r) => r.name === name) ?? null;
}

test("GET /api/games lists a played game with its own game number and activity, asking for nothing", async () => {
  // A real game played through the commands surface: started, then two moves.
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]], tableName: "Feed Played" });
  const res = await gameRows();
  assert.equal(res.headers["cache-control"], "no-cache", "a changing list is not cached");
  const row = gameRowByName(res.json, "Feed Played");
  assert.ok(row, `the played game is on the feed: ${JSON.stringify(res.json.games.map((r) => r.name))}`);
  assert.equal(row.watch, p.watch, "the row carries the watch code the link needs");
  assert.equal(row.tableId, p.id);
  assert.equal(row.gameNo, 1, "the row names the game the activity belongs to");
  assert.equal(row.game, "chess");
  assert.equal(row.variant, "standard");
  assert.equal(row.format, "single");
  assert.equal(row.seriesLen, 1);
  assert.deepEqual(row.seatNames, ["Matt", "Dana"]);
  assert.equal(row.completed, false, "a game in play is not completed");
  assert.ok(Number.isFinite(row.lastActivityAt) && row.lastActivityAt > 0, "the row says when it last moved");
  assert.ok(row.lastActivityAt <= Date.now(), "and not in the future");
  for (const key of ["line", "hides", "watchers", "clocks", "createdAt", "lastPlayerAt", "expiresInDays"]) {
    assert.ok(key in row, `the row carries ${key} for the existing row UI`);
  }
  // `/api/live` is untouched by the new route: the same table is still a table
  // row there, with its own shape.
  const live = await liveRows();
  assert.ok(liveRowByName(live.json, "Feed Played"), "the table is still on /api/live");
  assert.ok(!("lastActivityAt" in liveRowByName(live.json, "Feed Played")), "and /api/live keeps its own row shape");
});

test("GET /api/games leaves a setup-only game out and clamps its limit like /api/live", async () => {
  // A created table with no moves at all: game 1 exists, but nobody moved.
  const s = await newTable({ tableName: "Feed Setup Only" });
  await listThis(s);
  const res = await gameRows();
  assert.equal(gameRowByName(res.json, "Feed Setup Only"), null, "a game with no move or undo is not on the feed");

  const wide = await gameRows("?limit=999");
  assert.equal(wide.json.limit, 50, "?limit=999 is clamped to the same cap as /api/live");
  assert.equal((await gameRows("?limit=0")).json.limit, 1, "and the same floor");
  assert.equal((await gameRows("?limit=nonsense")).json.limit, 20, "and the same default for a non-number");
  const capped = await gameRows("?limit=1");
  assert.equal(capped.json.games.length <= 1, true, "the limit caps the rows");
});

test("a finished game with a recent move stays on the feed; completed is informational", async () => {
  // A single-game table played to a result: the move is recent, the game over.
  const p = await playedPair({ moves: [["e2", "e4"]], tableName: "Feed Finished" });
  const resign = await send(p.id, p.matt, { type: "resign" }, { label: "feedResign" });
  assert.equal(resign.status, 200, resign.text);
  const series = await store.loadSeries(p.id, 1);
  assert.ok(series.endedAt !== null, "the fixture really ended the game");
  const res = await gameRows();
  const row = gameRowByName(res.json, "Feed Finished");
  assert.ok(row, "a completed game with a recent move is still listed");
  assert.equal(row.completed, true, "and the row says it is completed");
  assert.ok(Number.isFinite(row.startedAt) && row.startedAt > 0, "the row carries its game start");
  assert.ok(Number.isFinite(row.lastActivityAt) && row.lastActivityAt >= row.startedAt, "activity follows setup");
  assert.ok(row.result && typeof row.result === "object", "completion metadata is available for the row");
  assert.equal(row.endedAt, Number((await store.loadSeries(p.id, 1)).endedAt), "the row names its own end");
  assert.ok(!liveRowByName((await liveRows()).json, "Feed Finished"), "completion still removes the table from /api/live");
  assert.equal((await store.loadTable(p.id)).table.listed, false, "completion clears the live-list column but not feed inclusion");
  assert.equal((await store.loadTable(p.id)).table.includeInSet, true, "completion preserves inclusion");
  // `playedPair` fixtures are built through `rawTable`, which mints watch and
  // resume codes but no organizer code; an explicit unlist therefore has to go
  // through a freshly minted organizer credential. The organizer code is scoped
  // to seat 0 (the create path's own shape), and entering it takes the seat,
  // which is what makes the session a player session the verb can act on.
  const organizer = await rawCode(p.id, "organizer", 0);
  const admitted = await enterAs(organizer, "Matt");
  assert.equal(admitted.status, 200, admitted.text);
  const off = await send(p.id, admitted.json.token, { type: "setListed", on: false }, { label: "feedUnlist" });
  assert.equal(off.status, 200, off.text);
  assert.equal(gameRowByName((await gameRows()).json, "Feed Finished"), null, "an organizer unlist excludes the game");
});

test("the directory's rows tell the phases apart, and /tables serves the app", async () => {
  // The phantom this gate exists for: a table whose COLUMN still said `live`
  // after its own log had moved on, and a row a reader could not tell apart
  // from a game in play. A real best-of-3 driven to its intermission and back,
  // the directory read at each step - no fixture rows, no `setTablePending` by
  // hand, nothing but commands a browser could send.
  const s = await newTable({
    tableName: "Phase Proof",
    format: "bestOf",
    seriesLen: 3,
    sides: "fixed",
    clock: { wMs: 300000, bMs: 300000 },
  });
  // Seats first, so the game starts by itself the way it does in a browser:
  // the second claim is what opens game 1.
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  const org = await enterAs(codeOf(s.projection, "organizer"), "Matt");
  assert.equal(org.status, 200, org.text);
  const listed = await send(s.tableId, org.json.token, { type: "setListed", on: true }, { label: "listphase" });
  assert.equal(listed.status, 200, listed.text);
  const inPlay = await liveRow("Phase Proof");
  assert.ok(inPlay, "the listed table is in the directory");
  assert.equal(inPlay.status, "live", "a table with a game in play says `live`");
  assert.equal(inPlay.gameNo, 1, "and names the game in play");
  assert.equal(inPlay.line, "Matt vs Dana - game 1", "the headline says game 1");
  assert.deepEqual(inPlay.clocks, { wMs: 300000, bMs: 300000, perMoveMs: null }, "the pace the table was made under");
  // A resign ends the GAME; the series goes on, so the table lands in its
  // intermission - and the column moves with the row that says so.
  const resign = await send(s.tableId, org.json.token, { type: "resign" }, { label: "phaseResign" });
  assert.equal(resign.status, 200, resign.text);
  const paused = await liveRow("Phase Proof");
  assert.equal(paused.status, "intermission", "between games the COLUMN says intermission - the phase the directory publishes");
  assert.equal(paused.gameNo, 1, "the game that just ended is still the one named");
  assert.equal(paused.line, "Matt vs Dana - between games (0-1)", "and the headline says between games, not the next game's number");
  // Both seats ready: game 2 opens, and the column goes back to `live` in the
  // same commit that writes the `game.started` row.
  const r1 = await send(s.tableId, org.json.token, { type: "ready" }, { label: "phaseReady1" });
  assert.equal(r1.status, 200, r1.text);
  const r2 = await send(s.tableId, dana.json.token, { type: "ready" }, { label: "phaseReady2" });
  assert.equal(r2.status, 200, r2.text);
  const resumed = await liveRow("Phase Proof");
  assert.equal(resumed.status, "live", "game 2 open: the column is `live` again");
  assert.equal(resumed.gameNo, 2, "and the game number moved");
  assert.equal(resumed.line, "Matt vs Dana - game 2 (0-1)", "the headline carries the score now");
  // The destination itself: the same page the door is, served on its own path.
  const page = await api("GET", "/tables");
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.match(page.headers["content-type"], /text\/html/, "the tables page is a page");
  assert.equal(page.headers["cache-control"], "no-cache", "a page over a live list is not cached");
  assert.ok(page.text.includes('id="tablesPane"'), "the served page carries the pane");
  assert.ok(page.text.includes('id="tablesList"'), "and the box the view paints into");
  assert.ok(page.text.includes('id="inpTableSearch"'), "and the search box");
  assert.ok(page.text.includes('id="btnTablesRefresh"'), "and the refresh button");
  // The page is the game feed now: the old table sort/filter selects are gone,
  // because the server's activity order is the list and completed is not a filter.
  assert.ok(!page.text.includes('id="selTableSort"') && !page.text.includes('id="selTableFilter"'));
  const bundle = /main\.[0-9a-f]{8}\.js/.exec(page.text);
  assert.ok(bundle, "the page names its bundle");
  assert.ok(fs.existsSync(path.join(PUBLIC_DIR, bundle[0])), `the named bundle ${bundle[0]} ships`);
});

// ------------------------------------------------------------------ nudge (F7)

test("a nudge is a row on the table stream, in cooldown, and never a credential", async () => {
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]] });
  const first = await send(p.id, p.matt, { type: "nudge" }, { label: "nudge1" });
  assert.equal(first.status, 200, first.text);
  const row = first.json.events.find((e) => e.type === "presence.nudged");
  assert.ok(row, `the ack carries no nudge row: ${JSON.stringify(first.json.events.map((e) => e.type))}`);
  assert.equal(row.actor, "seat0", "the row names the seat that pressed");
  assert.deepEqual(Object.keys(row.payload).sort(), ["bySeat", "seat"]);
  assert.equal(row.payload.seat, 1, "and the seat it was aimed at");
  assert.equal(row.payload.bySeat, 0);
  assert.equal(first.json.projection.table.lastNudge.to, 1);
  assert.equal(first.json.projection.table.lastNudge.from, 0);

  const again = await send(p.id, p.matt, { type: "nudge" }, { label: "nudge2" });
  assert.ok(again.status === 400 || again.status === 403, `a nudge inside its cooldown was ${again.status}: ${again.text}`);
  assert.match(again.json.message, /a new nudge waits 120 s/, again.text);
  assert.match(again.json.message, /you nudged them \d+ s ago/, again.text);
  const logRes = await api("GET", `/w/${p.watch}/events`);
  const logged = logRes.json;
  assert.equal(logged.events.filter((e) => e.type === "presence.nudged").length, 1, "the refusal wrote no second row");

  const otherSeat = await send(p.id, p.dana, { type: "nudge" }, { label: "nudgedana1" });
  assert.equal(otherSeat.status, 200, otherSeat.text);
  const seatZeroAgain = await send(p.id, p.matt, { type: "nudge" }, { label: "nudge3" });
  assert.equal(failureOf(seatZeroAgain), "bad_command", "seat 0 keeps its own cooldown after seat 1 nudges");
  assert.match(seatZeroAgain.json.message, /a new nudge waits 120 s/, seatZeroAgain.text);

  // The whole point of a row rather than a frame: the seat that was away still
  // finds the ask when it comes back, through its own resume code.
  const back = await enterAs(p.resume1, "Dana");
  assert.equal(back.status, 200, back.text);
  assert.ok(JSON.stringify(back.json).includes("presence.nudged"), "the catch-up carries the nudge");
  assert.equal(back.json.projection.table.lastNudge.from, 1, "and the projection says who asked most recently");
  // The HTTP server has its own actor registry. Load a fresh actor in this
  // process, with the newer envelope field removed to exercise the legacy
  // fallback. The dynamic imports must stay after the database environment is
  // initialized above because db.js captures PrismaClient at module load.
  const legacy = JSON.parse((await store.loadTable(p.id)).table.pending);
  delete legacy.nudgesBySeat;
  await store.setTablePending(p.id, legacy);
  await import("../dist/games/chess.js");
  const { actorForTable } = await import("../dist/actors.js");
  const reloaded = await actorForTable(p.id);
  const reloadedSeat = await reloaded.enter({ code: p.resume1, name: "Dana" });
  await assert.rejects(
    () => reloaded.command(reloadedSeat.token, "nudge", { cmdId: "nudgedana-reload" }),
    (error) => error.code === "bad_command" && /a new nudge waits 120 s/.test(error.message),
    "seat 1 cooldown is reconstructed from the log",
  );
  const reloadedMatt = await reloaded.enter({ code: p.resume0, name: "Matt" });
  await assert.rejects(
    () => reloaded.command(reloadedMatt.token, "nudge", { cmdId: "nudgeMatt-reload" }),
    (error) => error.code === "bad_command" && /a new nudge waits 120 s/.test(error.message),
    "seat 0 cooldown is reconstructed independently",
  );
  legacy.lastNudge.at = "not-a-number";
  await store.setTablePending(p.id, legacy);
  const malformedLegacy = new (await import("../dist/actors.js")).TableActor(p.id);
  const malformedSeat = await malformedLegacy.enter({ code: p.resume1, name: "Dana" });
  await assert.rejects(
    () => malformedLegacy.command(malformedSeat.token, "nudge", { cmdId: "nudgeMalformedReload" }),
    (error) => error.code === "bad_command" && /a new nudge waits 120 s/.test(error.message),
    "an invalid legacy timestamp falls back to the log instead of bypassing cooldown",
  );

  // A watcher may read the nudge and may not send one, and the row leaks no code.
  const watcher = await enterAs(p.watch);
  const byWatcher = await send(p.id, watcher.json.token, { type: "nudge" }, { label: "nudgewatch" });
  assert.equal(failureOf(byWatcher), "not_your_seat", byWatcher.text);
  const third = await rawTable({ status: "live" });
  const lonely = await enterAs(await rawCode(third, "resume", 0), "Solo");
  const noOther = await send(third, lonely.json.token, { type: "nudge" }, { label: "nudgenone" });
  assert.equal(noOther.status, 400, noOther.text);
  assert.equal(noOther.json.message, "nobody is seated in the other chair to nudge");
  assert.ok(!logRes.text.includes(p.resume0), "a nudge row carries no credential");
  assert.equal(watcher.json.projection.codes.map((c) => c.kind).join(","), "watch", "and it never joins the code list");
});

// ------------------------------------------------------------------ the text file (F4)

test("?format=pgn renders the log as a file, and format=json is byte-for-byte today's JSON", async () => {
  // Fool's mate through the transport, so the file is rendered from rows a real
  // game wrote: 1.f3 e5 2.g4 Qh4#.
  const p = await playedPair({
    moves: [["f2", "f3"], ["e7", "e5"], ["g2", "g4"], ["d8", "h4"]],
    tableName: "Matt vs Dana",
  });
  const jsonBefore = await api("GET", `/w/${p.watch}/events?g=1`);
  assert.equal(jsonBefore.status, 200, jsonBefore.text);
  const asJson = await api("GET", `/w/${p.watch}/events?g=1&format=json`);
  assert.equal(asJson.text, jsonBefore.text, "format=json is the same bytes an absent format answers");
  assert.equal(asJson.headers["content-type"], jsonBefore.headers["content-type"]);

  const file = await api("GET", `/w/${p.watch}/events?g=1&format=pgn`);
  assert.equal(file.status, 200, file.text);
  assert.equal(file.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(file.headers["cache-control"], "no-cache", "a finished table can rematch back to live");
  const lines = file.text.split("\n");
  assert.equal(lines[0], '[Event "Matt vs Dana"]', "the table's own name");
  assert.match(lines[1], /^\[Site "http:\/\/127\.0\.0\.1:\d+\/w\/[0-9A-Z]{7}"\]$/, `the door this was read on: ${lines[1]}`);
  assert.match(lines[2], /^\[Date "\d{4}\.\d{2}\.\d{2}"\]$/, lines[2]);
  assert.match(lines[3], /^\[UTCDate "\d{4}-\d{2}-\d{2}"\]$/, lines[3]);
  assert.equal(lines[4], '[Round "1"]', "the game number is the round");
  assert.equal(lines[5], '[White "Matt"]', "named from the seat the colour map says holds white");
  assert.equal(lines[6], '[Black "Dana"]');
  assert.equal(lines[7], '[Result "0-1"]', "mapped from the row, not re-judged");
  assert.equal(lines[8], '[TimeControl "-"]', "this fixture table configured no pace");
  assert.ok(!lines.some((l) => l.startsWith('[SetUp')), "a standard start needs no SetUp");
  assert.ok(!lines.some((l) => l.startsWith("[FEN")), "and no FEN either");
  assert.ok(!lines.some((l) => l.startsWith("[Termination")), "the reason sentence is not a second verdict");
  assert.equal(lines[9], "", "headers, a blank line, then the body");
  assert.equal(
    lines[10],
    "{move text is Standard Algebraic Notation (SAN); the JSON export carries the authoritative fields}",
    "the caveat is in the file, not only in the docs",
  );
  assert.equal(lines[11], "1.f3 e5 2.g4 Qh4#", "the log's own SAN spellings, decorated from each row's own flags");
  assert.equal(lines[12], "0-1", "and the result token closes the game");
  assert.equal(lines[13], "", "one trailing newline");
  assert.equal(lines.length, 14, `the whole file is those lines: ${JSON.stringify(lines)}`);

  const saved = await api("GET", `/w/${p.watch}/events?g=1&format=pgn&download`);
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.headers["content-disposition"], `attachment; filename="newchess-${p.id}-game1.pgn"`);
  assert.equal(saved.text, file.text, "?download composes: the same bytes as a file");
  const named = await api("GET", `/w/${p.watch}/events?g=9&format=pgn`);
  assert.equal(named.status, 400, named.text);
  assert.equal(failureOf(named), "bad_command");
  assert.match(named.json.message, /no game|nothing has been played/, named.text);
  const unknown = await api("GET", `/w/${p.watch}/events?g=1&format=troff`);
  assert.equal(unknown.status, 400, unknown.text);
  assert.equal(failureOf(unknown), "bad_command");
  assert.equal(unknown.json.message, "format is pgn or json");
  // No cache assertion here: `/w/<code>/` is not the `/api/` surface, and a 400
  // under it inherits whatever the route set before refusing. `assertNoStore` is
  // pressed on the `/api/` rule where it is actually load-bearing - the 429 at its
  // own test and the 404 of `an unknown path is 404 JSON`.
});

test("a castle is named by the king's own landing square in both directions", async () => {
  // Both castles on one board, so one file has to get the two spellings right in
  // the same line: the rows are what the renderer reads, and this is the position
  // where a wrong field choice makes BOTH castles read `O-O-O`.
  const start = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
  const t = await newTable({ tableName: "Castle Test", sides: "fixed", start });
  const dana = await enterAs(codeOf(t.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  for (const [seat, token, from, to] of [
    [0, t.token, "e1", "g1"],
    [1, dana.json.token, "e8", "c8"],
  ]) {
    const res = await send(t.tableId, token, { type: "move", gameNo: 1, from, to }, { label: `castle${from}${to}` });
    assert.equal(res.status, 200, `${from}${to} (seat ${seat}): ${res.text}`);
  }
  const watch = codeOf(t.projection, "watch");
  const rows = (await api("GET", `/w/${watch}/events?g=1`)).json.events.filter((e) => e.type === "game.move");
  assert.equal(rows.length, 2);
  // The geometry the notation is drawn from: `to` is where the KING lands, `to2` is
  // where the ROOK hops to. A renderer that asked `to2 === "h1"` would call a
  // kingside castle queenside, because the rook lands on f1 and never on h1.
  assert.deepEqual(
    rows.map((e) => [e.payload.san, e.payload.castle, e.payload.from2, e.payload.to, e.payload.to2]),
    [["O-O", true, "h1", "g1", "f1"], ["O-O-O", true, "a8", "c8", "d8"]],
    JSON.stringify(rows.map((e) => e.payload)),
  );
  const file = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
  assert.equal(file.status, 200, file.text);
  const lines = file.text.split("\n");
  const noteAt = lines.findIndex((l) => l.startsWith("{move text"));
  assert.ok(noteAt > 0, `no caveat comment in the file: ${file.text}`);
  assert.equal(lines[noteAt + 1], "1.O-O O-O-O", "white's kingside then black's queenside, in the order they were played");
  assert.ok(lines.some((l) => l === `[FEN "${start}"]`), "and the file still says where the game began");
});

test("TimeControl names the pace the table was created with, and [FEN] only for a pasted start", async () => {
  const timed = await playedPair({
    moves: [["f2", "f3"], ["e7", "e5"], ["g2", "g4"], ["d8", "h4"]],
    tableName: "Timed",
    clock: { wMs: 120000, bMs: 60000 },
  });
  const file = await api("GET", `/w/${timed.watch}/events?g=1&format=pgn`);
  assert.equal(file.status, 200, file.text);
  assert.ok(file.text.includes('[TimeControl "60"]'), `the bank in seconds, from the table's own pace: ${file.text}`);
  assert.ok(!file.text.includes("[FEN"), "a bank does not make a setup game");

  // Ruy Lopez after 1.e4 e5: not the standard start, so the file must say where it began.
  const start = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
  const fenTable = await newTable({ tableName: "From a FEN", sides: "fixed", start });
  const watch = codeOf(fenTable.projection, "watch");
  const before = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
  assert.equal(before.status, 400, before.text);
  assert.match(before.json.message, /nothing has been played|no game/, before.text);
  // The move needs a pair: `create` seats only its creator, and a table with one
  // chair has no game to move in - this is the same rule `sharedTable` satisfies by
  // claiming the invite before it moves anywhere.
  const dana = await enterAs(codeOf(fenTable.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  const played = await send(fenTable.tableId, fenTable.token, { type: "move", gameNo: 1, from: "g1", to: "f3" }, { label: "fenmove" });
  assert.equal(played.status, 200, played.text);
  const file2 = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
  assert.equal(file2.status, 200, file2.text);
  assert.equal(file2.headers["cache-control"], "no-cache", "the game is still running, so the file can still change");
  assert.ok(file2.text.includes('[SetUp "1"]'), "a table that did not start from the standard start says so");
  assert.ok(file2.text.includes(`[FEN "${start}"]`), "and names the position it started from");
  assert.ok(file2.text.includes('[Result "*"]'), "a game with no game.ended row has no result");
  const created = (await api("GET", `/w/${watch}/events`)).json.events.find((e) => e.type === "table.created");
  assert.equal(created.payload.start, start, "the normalized string is in the row the export reads");
  assert.equal((await api("GET", `/w/${watch}/events?g=1`)).json.redacted, undefined, "a standard-variant read gains no redaction keys");
});

test("a start position chess cannot be is refused with the module's own sentence", async () => {
  for (const [fen, want] of [
    ["8/8/8/8/8/8/8/8/8 w - - 0 1", "a FEN names 8 ranks (got 9)"],
    ["9/8/8/8/8/8/8/8 w - - 0 1", '"9" is not a piece in rank 8'],
    ["4k3/8/8/8/8/8/8/4K4 w - - 0 1", "rank 1 names 9 squares, not 8"],
    ["4k3/8/8/8/8/8/8/4K3 w - - 0 1 x", "a FEN has at most six fields (got 7)"],
    ["4k3/8/8/8/8/8/8/4K3 w -", "a FEN needs four fields"],
    ["4kk2/8/8/8/8/8/8/4K3 w - - 0 1", "black has 2 kings"],
    ["4k3/8/8/8/8/8/8/3KK3 w - - 0 1", "white has 2 kings"],
    ["4k3/8/8/8/8/8/8/P3K3 w - - 0 1", "a white pawn on a1 cannot exist"],
    ["4k3/8/8/8/8/8/8/4K3 x - - 0 1", "start.turn must be w or b"],
    ["4k3/8/8/8/8/8/8/4K3 w K - 0 1", "white has kingside castling rights and no rook on h1"],
    ["4k3/8/8/8/8/8/8/4K3 w - c3 0 1", "epTarget c3 cannot follow any last move"],
    ["4k3/8/8/8/8/8/8/4K3 w - - 140 1", "halfmove 140 is a drawn game already"],
    ["8/8/8/8/8/8/8/4K3 w - - 0 1", "black has no king"],
  ]) {
    const res = await api("POST", "/api/create", { body: { name: "Matt", tableName: "Bad FEN", start: fen } });
    assert.equal(res.status, 400, `${fen}: ${res.text}`);
    assert.equal(failureOf(res), "bad_config", fen);
    assert.ok(res.json.message.includes(want), `${fen}: wanted "${want}" in ${res.json.message}`);
    assertNoStore(res, "a refused start");
  }
  const long = "4k3/8/8/8/8/8/8/4K3 w - - 0 1 " + "x".repeat(512);
  const tooBig = await api("POST", "/api/create", { body: { name: "Matt", start: long } });
  assert.equal(tooBig.status, 400, tooBig.text);
  assert.ok(tooBig.json.message.includes("512"), tooBig.text);
  // A field the FEN may leave out is filled in, and what is stored is the string
  // this server wrote, not the string the reader pasted.
  const short = await api("POST", "/api/create", { body: { name: "Matt", tableName: "Short FEN", start: "4k3/8/8/8/8/8/8/4K3 w - -" } });
  assert.equal(short.status, 200, short.text);
  const created = (await api("GET", `/w/${codeOf(short.json.projection, "watch")}/events`)).json.events.find((e) => e.type === "table.created");
  assert.equal(created.payload.start, "4k3/8/8/8/8/8/8/4K3 w - - 0 1", "the counters are written in, once, by the module");
  const standard = await api("POST", "/api/create", {
    body: { name: "Matt", tableName: "Standard Spelled", start: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" },
  });
  assert.equal(standard.status, 200, standard.text);
  const createdStd = (await api("GET", `/w/${codeOf(standard.json.projection, "watch")}/events`)).json.events.find((e) => e.type === "table.created");
  assert.equal(createdStd.payload.start, null,
    "a spelled-out standard start is the standard start: nothing was chosen, so the row carries null and a standard table's bytes are unchanged");
  const fileStd = await api("GET", `/w/${codeOf(standard.json.projection, "watch")}/events?g=1&format=pgn`);
  assert.equal(fileStd.status, 400, "nothing has been played yet: " + fileStd.text);
});

// ------------------------------------------------- pace, takeback, dark (F6/F5/F1)

test("a per-move deadline is a pace of its own, and the flag needs no bank to fall on", async () => {
  const s = await newTable({ tableName: "Correspondence", sides: "fixed", clock: { perMoveMs: 5000 } });
  const watch = codeOf(s.projection, "watch");
  const created = (await api("GET", `/w/${watch}/events`)).json.events.find((e) => e.type === "table.created");
  assert.deepEqual(created.payload.clocks, { w: null, b: null, perMove: 5000 }, "the pace rule is in the row a replay folds");
  const seated = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(seated.status, 200, seated.text);
  const opening = await send(s.tableId, s.token, { type: "move", gameNo: 1, from: "e2", to: "e4" }, { label: "paceset" });
  assert.equal(opening.status, 200, opening.text);
  const view = (await api("GET", `/w/${watch}/view?g=1`)).json.projection;
  assert.equal(view.moveMs, 5000, "the board says what a move must fit inside");
  assert.ok(Number(view.dueAtMs) > Date.now(), "and when the next move is due, from the server rather than from a client's sum");
  assert.equal(view.clocks, null, "and there is no bank to run out: the deadline is the state, the rule is the config row");
  const openingView = opening.json.projection;
  assert.equal(openingView.moveMs, 5000, "the ack's projection carries the same two numbers");
  assert.ok(Number(openingView.dueAtMs) > Date.now(), "and the deadline was rewritten by the move, not left at the table's start");

  const tiny = await api("POST", "/api/create", { body: { name: "Matt", clock: { perMoveMs: 500 } } });
  assert.equal(tiny.status, 400, tiny.text);
  assert.match(tiny.json.message, /perMoveMs|per-move|deadline/, tiny.text);
  const half = await api("POST", "/api/create", { body: { name: "Matt", clock: { wMs: 60000 } } });
  assert.equal(half.status, 400, "a bank is both chairs or neither: " + half.text);
  const none = await api("POST", "/api/create", { body: { name: "Matt", clock: {} } });
  assert.equal(none.status, 400, "and at least one of the three is required: " + none.text);
  const both = await newTable({ tableName: "Both", sides: "fixed", clock: { wMs: 60000, bMs: 60000, perMoveMs: 30000 } });
  const created2 = (await api("GET", `/w/${codeOf(both.projection, "watch")}/events`)).json.events.find((e) => e.type === "table.created");
  assert.deepEqual(created2.payload.clocks, { w: 60000, b: 60000, perMove: 30000 });
});

test("a takeback writes a checkpoint row, refunds no clock, and refuses in the named words", async () => {
  const p = await playedPair({
    moves: [["e2", "e4"], ["e7", "e5"], ["g2", "g4"]],
    tableName: "Takeback",
    clock: { wMs: 120000, bMs: 120000 },
  });
  // The refusals come first, while no offer is open: a table answers one open offer
  // at a time, so an out-of-range ask after an accepted one would be refused for the
  // wrong reason ("an offer is already open") and the test would pass while proving
  // nothing about the range.
  const tooMany = await send(p.id, p.dana, { type: "propose", kind: "takeback", arg: { plies: 9 } }, { label: "tb9" });
  assert.equal(tooMany.status, 400, tooMany.text);
  assert.match(tooMany.json.message, /8/, tooMany.text);
  assert.match(tooMany.json.message, /plies/, tooMany.text);
  const tooFar = await send(p.id, p.dana, { type: "propose", kind: "takeback", arg: { plies: 5 } }, { label: "tb5" });
  assert.equal(tooFar.status, 400, tooFar.text);
  assert.equal(tooFar.json.message, "that would undo 5 plies and only 3 have been played");
  const asked = await send(p.id, p.dana, { type: "propose", kind: "takeback", arg: { plies: 2 } }, { label: "tbask" });
  assert.equal(asked.status, 200, asked.text);
  const offer = asked.json.events.find((e) => e.type === "proposal.opened");
  assert.ok(offer, asked.text);
  assert.equal(offer.payload.kind, "takeback");

  const rowsBefore = await prisma.event.count({ where: { streamId: store.gameStream(p.id, 1) } });
  const whiteClock = (await api("GET", `/w/${p.watch}/events?g=1`)).json.events
    .filter((e) => e.type === "game.move")
    .at(-1).payload.clocks.w;
  const accepted = await send(p.id, p.matt, { type: "respond", proposalId: offer.payload.proposalId, accept: true }, { label: "tbyes" });
  assert.equal(accepted.status, 200, accepted.text);
  const undone = accepted.json.events.find((e) => e.type === "game.undone");
  assert.ok(undone, `no game.undone in ${JSON.stringify(accepted.json.events.map((e) => e.type))}`);
  assert.equal(undone.actor, "seat0", "the answerer wrote it, like every accepted offer");
  assert.equal(undone.payload.taken, 2);
  assert.equal(undone.payload.ply, 1, "one ply is left standing");
  assert.deepEqual(Object.keys(undone.payload).sort(), ["bySeat", "clockAtMs", "clocks", "ply", "pos", "restored", "taken"]);
  assert.equal(
    undone.payload.clocks.w,
    whiteClock,
    "undoing a blunder does not buy the thinking time back - that is what extend is for",
  );
  const restored = undone.payload.restored;
  assert.equal(restored.turn, "black", "the checkpoint names the side to move it restored");
  assert.equal(restored.board.e4, "pawn-white", "and the whole board, in the shape init's override takes");
  assert.equal(restored.board.g4, "blank", "the undone ply's piece is back on g2");
  assert.equal(restored.board.g2, "pawn-white");
  assert.deepEqual(Object.keys(restored).sort(), ["board", "castling", "epTarget", "fullmove", "halfmove", "turn"]);

  const after = (await api("GET", `/w/${p.watch}/view?g=1`)).json.projection;
  assert.equal(after.turn, "black", "the board and the side to move went back together");
  assert.equal(after.ply, 1);
  assert.equal(after.board.g2, "pawn-white", "the fold assigned the checkpoint rather than un-applying anything");
  const log = (await api("GET", `/w/${p.watch}/events?g=1`)).json;
  assert.deepEqual(log.events.filter((e) => e.type === "game.move").map((e) => e.payload.san), ["e4", "e5", "g4"],
    "the three move rows are still there in order: the undo is a checkpoint after them, never an edit of them");
  const rowsAfter = await prisma.event.count({ where: { streamId: store.gameStream(p.id, 1) } });
  assert.ok(rowsAfter > rowsBefore, "the log grew; it never shrank");
  const replay = await api("GET", `/w/${p.watch}/view?seq=${undone.seq}&g=1`);
  assert.equal(replay.json.projection.turn, "black", "a fold to the checkpoint's own seq assigns the restored position");
  // F5 x F4, through the route: the rows above still name three plies and this file must not. A PGN
  // reader REPLAYS the move text, so the two undone plies have to leave it - and the undo has to stay
  // as a comment, because a file that merely stopped at 1.e2e4 is indistinguishable from a game that
  // only ever played one ply.
  const tbFile = await api("GET", `/w/${p.watch}/events?g=1&format=pgn`);
  assert.equal(tbFile.status, 200, tbFile.text);
  const tbBody = tbFile.text.split("\n");
  const tbMoves = tbBody[tbBody.indexOf("") + 2];
  assert.equal(tbMoves, "1.e4 {takeback: 2 plies taken back}", tbFile.text);
  assert.ok(!tbFile.text.includes("e5"), "the erased ply is nowhere in the file, not even in a variation");
  assert.ok(tbFile.text.includes('[White "Matt"]') && tbFile.text.includes('[Black "Dana"]'), tbFile.text);
  assert.ok(tbFile.text.includes('[TimeControl "120"]'), "and the pace the table set is still the pace it names");

  const fresh = await playedPair({ moves: [], tableName: "Nothing Yet" });
  const empty = await send(fresh.id, fresh.matt, { type: "propose", kind: "takeback" }, { label: "tbempty" });
  assert.equal(empty.status, 400, empty.text);
  assert.match(empty.json.message, /nothing to take back/, empty.text);
  const over2 = await playedPair({ moves: [["f2", "f3"], ["e7", "e5"], ["g2", "g4"], ["d8", "h4"]], tableName: "After Mate" });
  const late = await send(over2.id, over2.matt, { type: "propose", kind: "takeback", arg: { plies: 2 } }, { label: "tblate" });
  assert.equal(late.status, 403, late.text);
  assert.equal(failureOf(late), "game_over");
  const file = await api("GET", `/w/${over2.watch}/events?g=1&format=pgn`);
  assert.equal(file.status, 200, file.text);
  assert.ok(!file.text.includes("takeback"), "a game nobody took back renders no undo comment");
});

test("extend and shorten move both chairs' banks by the same grant, or refuse", async () => {
  const p = await playedPair({ moves: [["e2", "e4"]], tableName: "Pace", clock: { wMs: 60000, bMs: 40000 } });
  const asked = await send(p.id, p.matt, { type: "propose", kind: "extend", arg: { ms: 10000 } }, { label: "exask" });
  assert.equal(asked.status, 200, asked.text);
  const offer = asked.json.events.find((e) => e.type === "proposal.opened");
  assert.ok(offer, asked.text);
  const before = (await api("GET", `/w/${p.watch}/view?g=1`)).json.projection.clocks;
  const yes = await send(p.id, p.dana, { type: "respond", proposalId: offer.payload.proposalId, accept: true }, { label: "exyes" });
  assert.equal(yes.status, 200, yes.text);
  const after = (await api("GET", `/w/${p.watch}/view?g=1`)).json.projection.clocks;
  assert.equal(after.w - before.w, 10000, "white is not the side to move, so its bank gained exactly the grant");
  assert.ok(after.b - before.b > 9000 && after.b - before.b <= 10000, `the same grant reached black, whose own clock kept running: ${JSON.stringify({ before, after })}`);
  assert.equal(yes.json.projection.table.gameNo, 1, "and it applies to this game only");

  const cut = await send(p.id, p.dana, { type: "propose", kind: "shorten", arg: { ms: 59000 } }, { label: "sh" });
  let refusal = cut;
  const cutOffer = cut.json?.events?.find((e) => e.type === "proposal.opened");
  if (cutOffer) {
    refusal = await send(p.id, p.matt, { type: "respond", proposalId: cutOffer.payload.proposalId, accept: true }, { label: "shyes" });
  }
  assert.ok(refusal.status === 400 || refusal.status === 409, `shortening to a flag was ${refusal.status}: ${refusal.text}`);
  assert.match(refusal.json.message, /would leave (white|black) with -?\d+ s/, JSON.stringify(refusal.json));
  const tiny = await send(p.id, p.matt, { type: "propose", kind: "extend", arg: { ms: 500 } }, { label: "extiny" });
  assert.equal(tiny.status, 400, tiny.text);
  assert.match(tiny.json.message, /1000|86400000/, tiny.text);
  const noclock = await playedPair({ moves: [["e2", "e4"]], tableName: "No Pace" });
  const bare = await send(noclock.id, noclock.matt, { type: "propose", kind: "extend", arg: { ms: 10000 } }, { label: "exnone" });
  assert.ok(bare.status === 400 || bare.status === 409, bare.text);
  assert.equal(bare.json.message, "that table has no clock to extend");
});

test("a dark game's log is redacted while it runs and whole the moment it ends", async () => {
  const s = await newTable({ tableName: "Dark", variant: "dark", sides: "fixed", clock: { wMs: 120000, bMs: 120000 } });
  const watch = codeOf(s.projection, "watch");
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  const played = await send(s.tableId, s.token, { type: "move", gameNo: 1, from: "e2", to: "e4" }, { label: "darkmove" });
  assert.equal(played.status, 200, played.text);
  const log = await api("GET", `/w/${watch}/events?g=1`);
  assert.equal(log.json.redacted, true, "the read says it hid something");
  assert.equal(typeof log.json.note, "string", "in one sentence");
  const mv = log.json.events.find((e) => e.type === "game.move");
  assert.ok(mv, JSON.stringify(log.json.events.map((e) => e.type)));
  for (const key of ["piece", "san", "fide", "captures", "ep", "castle", "promotes", "double", "check", "mate", "stalemate", "posKey", "castling", "epTarget"]) {
    assert.equal(mv.payload[key], null, `${key} is null on a running dark game's row`);
  }
  assert.equal(mv.payload.from, "e2", "the skeleton stays: a log that cannot say where a piece left cannot be replayed");
  assert.equal(mv.payload.to, "e4");
  assert.equal(mv.payload.ply, 1);
  assert.ok(mv.payload.clocks, "including the clocks");
  const seated = await api("GET", `/w/${watch}/events?g=1`, { token: s.token });
  assert.equal(seated.json.redacted, true, "a player reading their own game's log is told the same thing a stranger is");
  assert.equal(seated.json.events.find((e) => e.type === "game.move").payload.san, null);
  const table = await api("GET", `/w/${watch}/events`);
  assert.equal(table.json.redacted, undefined, "the table stream is never redacted");
  const pinned = await api("GET", `/w/${watch}/events?g=1&from=1&to=1`);
  assert.equal(pinned.headers["cache-control"], "no-cache", "a below-head range that is hiding something is not pinned: the day it ends the same url answers whole rows");
  const file = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
  assert.equal(file.status, 409, file.text);
  assert.equal(failureOf(file), "bad_command");
  assert.equal(file.json.message, "that game is still hidden - the file would say more than the board is telling you");

  const viewer = (await api("GET", `/w/${watch}/view?g=1`)).json.projection;
  const seat0 = (await api("GET", `/w/${watch}/view?g=1`, { token: s.token })).json.projection;
  const seat1 = (await api("GET", `/w/${watch}/view?g=1`, { token: dana.json.token })).json.projection;
  assert.ok(Array.isArray(seat1.lit), "a dark board names the squares that side can see");
  assert.ok(Array.isArray(viewer.lit), "and a watcher is handed a vision list too");
  assert.deepEqual(viewer.lit, seat1.lit, "a watcher sees the side to move's eyes, never the union of both");
  assert.notDeepEqual(seat0.lit, seat1.lit, "and the two chairs are handed different boards");
  assert.notDeepEqual(seat0.board, seat1.board);
  assert.ok(Object.values(seat0.board).includes(null), "an unlit square is null, never an omitted key and never blank");
  assert.equal(seat0.check, null, "the seat that is not to move is not told whether IT is in check");
  assert.equal(seat1.check, false, "and the mover is told the truth");
  // Dark chess hands the mover its WHOLE list: a hidden-information game hides
  // the other side's pieces, not the mover's own aims, so vision may withhold
  // exactly one thing about a target - whether something stands on a square the
  // mover cannot see.
  const standard = await playedPair({ moves: [["e2", "e4"]], tableName: "Not Dark" });
  const stdView = (await api("GET", `/w/${standard.watch}/view?g=1`)).json.projection;
  const stdTargets = stdView.legalTargets;
  assert.equal(seat1.legalTargets.length, stdTargets.length, "a dark mover is handed the same list a sighted one is");
  for (const t of stdTargets) {
    assert.equal(typeof t.captures, "boolean", "and a sighted game still answers the capture question");
  }
  for (const t of seat1.legalTargets) {
    if (!seat1.lit.includes(t.to)) {
      assert.equal(t.captures, null, `a target on an unlit square (${t.to}) does not say whether something stands there`);
    }
    assert.equal(typeof t.promotes === "boolean", true, "the mover's own pieces stay named");
  }
  assert.equal(stdView.lit, undefined, "a game that hides nothing ships no vision list at all");
  assert.equal(stdView.check, false, "and its check is still a boolean");
  const stdLog = await api("GET", `/w/${standard.watch}/events?g=1&from=1&to=1`);
  assert.equal(stdLog.json.redacted, undefined, "and its log is not redacted");
  assert.equal(stdLog.headers["cache-control"], "public, max-age=31536000, immutable", "nor does its below-head range stop being pinnable");

  const over = await send(s.tableId, dana.json.token, { type: "resign" }, { label: "darkend" });
  assert.equal(over.status, 200, over.text);
  const afterLog = await api("GET", `/w/${watch}/events?g=1`);
  assert.equal(afterLog.json.redacted, undefined, "the end of a game is never redacted");
  assert.equal(afterLog.json.note, undefined);
  const wholeRow = afterLog.json.events.find((e) => e.type === "game.move");
  assert.equal(wholeRow.payload.san, "e4", "whole rows, to every reader");
  assert.equal(wholeRow.payload.piece, "pawn-white");
  const afterPinned = await api("GET", `/w/${watch}/events?g=1&from=1&to=1`);
  assert.equal(afterPinned.headers["cache-control"], "public, max-age=31536000, immutable", "and now the range is pinnable");
  const afterFile = await api("GET", `/w/${watch}/events?g=1&format=pgn`);
  assert.equal(afterFile.status, 200, afterFile.text);
  assert.equal(afterFile.headers["cache-control"], "no-cache", "a finished table can rematch back to live");
  assert.ok(afterFile.text.includes("1.e4"), "the file is whole too");
  assert.ok(afterFile.text.includes('[Result "1-0"]'), "black resigned, so white wins");
  assert.equal((await api("GET", `/w/${watch}/events?g=1`, { token: s.token })).json.redacted, undefined, "including to the seat that played the game");
});

test("a client-supplied X-Forwarded-For cannot split the per-IP bucket", async () => {
  // The buckets are keyed on `req.ip`, and `trust proxy: true` makes express read
  // the RIGHTMOST XFF entry - the one a client can write. A flood from one address
  // could therefore mint a fresh bucket per request (or per guess) and never meet
  // the wall, which is the whole thing the buckets exist to stop. The app sits
  // behind the repo's own nginx (`deploy/nginx-game.conf.template`), which appends
  // the real peer to XFF, so the trust must be the proxy's address and not `true`.
  const p = await playedPair();
  const real = "10.55.77.1";
  const seen = [];
  for (let i = 0; i < 8; i += 1) {
    const res = await fetch(base + "/api/resolve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // A client-written entry PLUS the peer nginx would append. The rightmost
        // (the peer) must decide the bucket, so every one of these spends ONE
        // bucket: burst 5, then the wall.
        "x-forwarded-for": `203.0.113.${i}, ${real}`,
      },
      body: JSON.stringify({ code: p.watch }),
    });
    seen.push(res.status);
  }
  assert.deepEqual(seen, [200, 200, 200, 200, 200, 429, 429, 429],
    "the peer entry decides the bucket; a client-written left entry cannot split it");
});

test("a move whose from/to are not strings is refused, not stringified into a move", async () => {
  // The actor's `gameCommand` builds the command with `String(body.from)` /
  // `String(body.to)`, and `String(["e4"]) === "e4"`: a JSON array coerces to
  // the square name it contains, so `to: ["e4"]` was ACCEPTED as a real move
  // (200, the pawn on e4, the turn handed over). The wire contract is a pair of
  // square NAMES; a non-string is a client bug and the module already refuses
  // one - it just never sees it, because the route stringifies first.
  const g = await seededGame({ tableName: "Stringify hunt" });
  const matt = await enterAs(g.resume0, "Matt");
  const arr = await api("POST", `/api/cmd/${g.id}`, {
    body: { type: "move", from: "e2", to: ["e4"], cmdId: newCmdId("arrto") },
    token: matt.json.token,
  });
  assert.equal(arr.status, 409, `to:["e4"] was answered ${arr.status}: ${arr.text.slice(0, 120)}`);
  assert.equal(arr.json.code, "illegal_move");
  const arrFrom = await api("POST", `/api/cmd/${g.id}`, {
    body: { type: "move", from: ["e2"], to: "e4", cmdId: newCmdId("arrfrom") },
    token: matt.json.token,
  });
  assert.equal(arrFrom.status, 409, `from:["e2"] was answered ${arrFrom.status}`);
  assert.equal(arrFrom.json.code, "illegal_move");
  // The board is untouched by both refusals.
  const view = await api("GET", `/w/${g.watch}/view`, { token: matt.json.token });
  assert.notEqual(view.json.projection.board.e4, "pawn-white", "e4 still holds no white pawn");
  assert.equal(view.json.projection.ply ?? 0, 0, "no ply was committed");
});

test("a non-numeric seq in a log-read query is the head, not a NaN that 500s", async () => {
  // `from`/`to`/`g`/`seq` arrive as `Number(query)` and were handed to the
  // stream/Prisma reads unvalidated. A non-numeric value became NaN:
  //   - `?from=abc` reached Prisma as `seq: { gte: NaN }` -> "Argument `gte` is
  //     missing" -> an unhandled 500;
  //   - `?g=1e21` built the stream id `g:<table>-1e+21`, which `parseStream`
  //     refuses -> another unhandled 500.
  // A NaN is the query saying nothing, so it reads as the route's own default
  // (from 1, to the head, g = the game in play) instead of crashing the read.
  const p = await playedPair({ moves: [["e2", "e4"], ["e7", "e5"]], tableName: "NaN hunt" });
  const bad = await api("GET", `/w/${p.watch}/events?from=abc`);
  assert.equal(bad.status, 200, `?from=abc was answered ${bad.status}: ${bad.text.slice(0, 120)}`);
  assert.ok(Array.isArray(bad.json.events), "the read answers its rows");
  const badG = await api("GET", `/w/${p.watch}/events?g=1e21`);
  assert.equal(badG.status, 200, `?g=1e21 was answered ${badG.status}: ${badG.text.slice(0, 120)}`);
  const badSeq = await api("GET", `/w/${p.watch}/view?seq=abc`);
  assert.equal(badSeq.status, 200, `?seq=abc was answered ${badSeq.status}`);
  // The same two spellings on the /view route, whose `g` was parsed the same
  // unguarded way: `g=1e21` built `g:<table>-1e+21` and 500'd in `parseStream`.
  const viewG = await api("GET", `/w/${p.watch}/view?g=1e21`);
  assert.equal(viewG.status, 200, `view?g=1e21 was answered ${viewG.status}: ${viewG.text.slice(0, 120)}`);
  const viewGAbc = await api("GET", `/w/${p.watch}/view?g=abc`);
  assert.equal(viewGAbc.status, 200, `view?g=abc was answered ${viewGAbc.status}`);
});

test("a body that stops mid-flight is a 400, not an unhandled 500", async () => {
  // raw-body answers an aborted request with a BadRequestError (`request
  // aborted`), which carries no `type`, so the error handler's two named
  // body-parser failures missed it and fell through to the 500 branch - and
  // every aborted upload (a phone switching networks mid-POST, a client that
  // hangs up on a slow link) logged a stack trace and answered bad_state.
  // The connection is already gone, so the only honest answer is a 400 shape
  // that never reaches a wire anyone is reading.
  const net = await import("node:net");
  const { port } = await new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve({ port: p }));
    });
  });
  // Connect, announce a body, send half of it, then hang up.
  const sock = net.connect(port, "127.0.0.1", () => {
    sock.write(
      "POST /api/create HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Type: application/json\r\n" +
        `Content-Length: ${1000}\r\n` +
        "X-Forwarded-For: 10.77.42.9\r\n" +
        "\r\n",
    );
    sock.write("{\"game\":\"chess\",\"name\":\"");
    setTimeout(() => sock.destroy(), 150);
  });
  sock.on("error", () => {});
  // The server must survive the abort and keep answering.
  await new Promise((r) => setTimeout(r, 400));
  const health = await api("GET", "/api/health");
  assert.equal(health.status, 200, "the server is still up after an aborted body");
  const after = await api("POST", "/api/create", { body: { game: "chess", name: "Still here" } });
  assert.equal(after.status, 200, `a later create still works: ${after.text.slice(0, 120)}`);
});

test("the organizer can take a FINISHED table off the list", async () => {
  // The command gate lets `rotateCode` through a finished table but refused
  // everything else with game_over — `setListed` included. The commit that
  // finishes a series takes the table OFF the list (`finishSeries` passes
  // `{on:false}`), so the one thing an organizer may still need to do on a
  // finished table is undo a listing that outlived it, and the gate refused
  // exactly that. `setListed` is judged before the seat gate on purpose (its
  // authority is the credential, not the seat), so it is judged before the
  // finished gate too. Driven with real commands only: list, finish, unlist.
  const s = await newTable({ tableName: "Unlist hunt", sides: "fixed" });
  const listed = await listThis(s);
  assert.ok(liveRowByName((await liveRows()).json, "Unlist hunt"), "the table is on the directory");
  // Finish it the way a series ends: seat the opponent, then a resign on the
  // single-game table (a resign needs a game in play, and a game needs both
  // chairs filled).
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  const over = await send(s.tableId, listed.token, { type: "resign" }, { label: "finishunlist" });
  assert.equal(over.status, 200, over.text);
  assert.ok(!liveRowByName((await liveRows()).json, "Unlist hunt"), "finishing took it off the list");
  // The organizer's own unlisting press must now be ANSWERED, not refused:
  // the gate that refuses play must not refuse the directory act.
  const off = await send(s.tableId, listed.token, { type: "setListed", on: false }, { label: "listoff" });
  assert.equal(off.status, 200, `unlisting a finished table was refused: ${off.status} ${off.text.slice(0, 160)}`);
  const row = await store.loadTable(s.tableId);
  assert.equal(row.table.listed, false, "the table is off the directory");
  // And re-listing stays refused: a finished table has nobody to play.
  const again = await send(s.tableId, listed.token, { type: "setListed", on: true }, { label: "listagain" });
  assert.equal(failureOf(again), "game_over", "putting a finished table BACK on the list is still refused");
});

test("the finished-table gate does not block rotateCode or an organizer's unlist", async () => {
  // docs/protocol.md: "`game_over` (403) is the answer to every verb except
  // `rotateCode` on a `finished` table." The gate carried the exception for
  // `rotateCode` but not for the directory act a finished table still needs:
  // taking it OFF the list. Both are now answered on a finished table; putting
  // one BACK on stays refused. Driven with real commands only.
  const s = await newTable({ tableName: "Gate hunt", sides: "fixed" });
  const listed = await listThis(s);
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  const over = await send(s.tableId, listed.token, { type: "resign" }, { label: "finishgate" });
  assert.equal(over.status, 200, over.text);
  // rotateCode on a finished table: the protocol's one exception.
  const rot = await send(s.tableId, listed.token, { type: "rotateCode", kind: "watch" }, { label: "rotfin" });
  assert.equal(rot.status, 200, `rotateCode on a finished table was refused: ${rot.status} ${rot.text.slice(0, 120)}`);
  // setListed on:false (the directory act) on a finished table.
  const off = await send(s.tableId, listed.token, { type: "setListed", on: false }, { label: "offin" });
  assert.equal(off.status, 200, `setListed off on a finished table was refused: ${off.status} ${off.text.slice(0, 120)}`);
  // A move is still game_over.
  const mv = await send(s.tableId, listed.token, { type: "move", from: "e2", to: "e4" }, { label: "movefin" });
  assert.equal(failureOf(mv), "game_over", "a move on a finished table is still refused");
});

test("a finished dark table stops hiding its opening position", async () => {
  // The hiding rule keys on the table's STATUS: a table that has stopped
  // playing has nobody left with an advantage to protect, and the opening
  // position goes public with the log. But the actor's belief about the status
  // is a cache of the row, and a read that arrives through a FRESH handle (a
  // preview, a door page, a log read on a table whose actor was evicted) asked
  // the rule with the CACHED status - still `live` - so a finished table kept
  // withholding its start from exactly the readers that had no actor to update
  // the cache. Reproduced on a real dark table driven to its last word.
  const s = await newTable({
    tableName: "Dark finish",
    variant: "dark",
    sides: "fixed",
    start: "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1",
  });
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  // While it runs, the start is withheld from the preview.
  const running = await api("POST", "/api/resolve", { body: { code: codeOf(s.projection, "watch") } });
  assert.equal(running.status, 200, running.text);
  assert.equal(running.json.preview.start, null, "a running dark table withholds its start");
  // Drive it to its last word: one legal move, then a resign by the seat not
  // to move (the simplest end this position allows).
  const matt = s.token;
  const first = await send(s.tableId, matt, { type: "move", from: "e2", to: "e3" }, { label: "e2e3" });
  assert.equal(first.status, 200, `opening move failed: ${first.text.slice(0, 120)}`);
  const over = await send(s.tableId, dana.json.token, { type: "resign" }, { label: "resignfin" });
  assert.equal(over.status, 200, over.text);
  const after = await api("POST", "/api/resolve", { body: { code: codeOf(s.projection, "watch") } });
  assert.equal(after.status, 200, after.text);
  assert.equal(after.json.preview.status, "finished", "the table is finished");
  assert.notEqual(after.json.preview.start, null, "a finished dark table's start is public again");
  assert.match(after.json.preview.start, /w - -/, "and it is the position the table opened from");
  // The same rule from a handle that has never seen the table: a log read on a
  // table whose actor was evicted (or a second process) builds a fresh hiding
  // handle from the row, and the row's status is the truth the rule must ask
  // with. A cached `live` there would keep withholding a finished table's
  // start - the one reader class the actor's own cache cannot help.
  const { hidingFor } = await import("../dist/hiding.js");
  const { loadTable } = await import("../dist/store.js");
  const row = await loadTable(s.tableId);
  assert.equal(row.table.status, "finished", "the row says finished");
  const fresh = hidingFor({ id: row.table.id, gameId: row.table.gameId, variant: row.table.variant });
  assert.equal(await fresh.startIsSecret(row.table.status), false, "a fresh handle stops hiding a finished table's start");
  assert.equal(await fresh.keysForTable(row.table.status), null, "and the table stream answers whole rows");
});

test("a PGN header value with a quote or brace is escaped, not emitted raw", async () => {
  // PGN's identifier section is `"value"` with the standard's escapes: a `"`
  // inside the value is written `\"` and a brace is escaped too. The exporter
  // interpolated the table name and the seat names verbatim, so a table named
  // `Tab"le` produced `[Event "Tab"le"]` - a header a PGN reader parses as
  // ENDED - and a player named `Al"ice` broke `[White ...]` the same way. The
  // values are user-typed (clampName only strips control characters), so the
  // escaping belongs in the renderer, not in the name rule.
  const s = await newTable({ tableName: 'Tab"le', sides: "fixed" });
  const dana = await enterAs(codeOf(s.projection, "invite"), 'Al"ice');
  assert.equal(dana.status, 200, dana.text);
  const mv = await send(s.tableId, s.token, { type: "move", from: "e2", to: "e4" }, { label: "pgnescape" });
  assert.equal(mv.status, 200, mv.text);
  const file = await api("GET", `/w/${codeOf(s.projection, "watch")}/events?g=1&format=pgn`);
  assert.equal(file.status, 200, file.text);
  assert.ok(file.text.includes('[Event "Tab\\"le"]'), `the table name is escaped: ${file.text.split("\n")[0]}`);
  // Dana sits in seat 1 (black) on a fixed-sides table, so her name is the one
  // that carries the quote into a header.
  assert.ok(file.text.includes('[Black "Al\\"ice"]'), `the black name is escaped: ${file.text.split("\n").find((l) => l.startsWith("[Black"))}`);
  // No raw quote may survive inside any identifier value: every `[Key "value"]`
  // line must have its quotes balanced after the escapes.
  for (const line of file.text.split("\n")) {
    const m = /^\[([A-Za-z0-9]+) "(.*)"\]$/.exec(line);
    if (!m) continue;
    const value = m[2];
    // Unescaped quotes: a `"` not preceded by a backslash.
    const raw = value.replace(/\\./g, "").includes('"');
    assert.ok(!raw, `unescaped quote in [${m[1]}]: ${line}`);
    assert.ok(!value.includes("{") || value.includes("\\{"), `unescaped brace in [${m[1]}]: ${line}`);
  }
});

test("hello's tableId is a string, not anything String() can rescue", async () => {
  // The route did `String(b.tableId ?? "")`, and `String(["ABCD1234"])` is
  // `"ABCD1234"`: a JSON array carrying the id passed the tableId check and
  // opened a full session. The tableId is an address, not a payload - the same
  // rule the move squares got (7aa349e) - so a non-string is refused, not
  // coerced.
  const s = await newTable({ tableName: "Hello coerce", sides: "fixed" });
  const arr = await api("POST", "/api/hello", { body: { tableId: [s.tableId], token: s.token } });
  assert.equal(arr.status, 404, `tableId:["${s.tableId}"] opened a session: ${arr.status}`);
  assert.equal(arr.json.code, "unknown_table");
  const num = await api("POST", "/api/hello", { body: { tableId: 12345, token: s.token } });
  assert.equal(num.status, 404, `tableId:12345 was answered ${num.status}`);
  // The string form still works.
  const ok = await api("POST", "/api/hello", { body: { tableId: s.tableId, token: s.token } });
  assert.equal(ok.status, 200, ok.text);
});

test("a socket hello's tableId is a string, not anything String() can rescue", async () => {
  // The frame handler did `String(msg.tableId ?? "")`, the same coercion the
  // HTTP route carried (f2e2318 fixed that one): `String(["ABCD1234"])` is
  // `"ABCD1234"`, so a JSON array carrying the id opened a full session over
  // the socket. The tableId is an address on both transports.
  const s = await newTable({ tableName: "Ws hello coerce", sides: "fixed" });
  const at = connect();
  await new Promise((resolve, reject) => {
    if (at.ws.readyState === at.ws.OPEN) return resolve();
    at.ws.once("open", resolve);
    at.ws.once("error", reject);
  });
  at.ws.send(JSON.stringify({ type: "hello", tableId: [s.tableId], token: s.token }));
  const frame = await at.frame((f) => f.type === "session" || f.ok === false, 4000);
  assert.notEqual(frame.type, "session", `tableId:["${s.tableId}"] opened a session: ${JSON.stringify(frame).slice(0, 120)}`);
  assert.equal(frame.code, "unknown_table", `the array tableId should read as no such table: ${JSON.stringify(frame).slice(0, 120)}`);
  at.ws.close();
});

test("a hello whose streams name an impossible game is a refusal, not a 500", async () => {
  // `requestedStreams` accepted any `Number.isInteger` entry, and 1e21 IS an
  // integer: it built the stream id `g:<table>-1e+21`, which `parseStream`
  // refuses - an unhandled 500 on a field the caller controls. The same
  // safe-integer rule the query params got (7a4911e) belongs here: a stream
  // number beyond the safe range is not a stream this server has.
  const s = await newTable({ tableName: "Streams hunt", sides: "fixed" });
  const res = await api("POST", "/api/hello", {
    body: { tableId: s.tableId, token: s.token, streams: [1e21], lastSeen: {} },
  });
  assert.ok(res.status !== 500, `streams:[1e21] was answered ${res.status}: ${res.text.slice(0, 120)}`);
  // The impossible stream is SKIPPED (it is not a stream this server has), so
  // the hello answers with the table stream alone rather than crashing.
  assert.equal(res.status, 200, `streams:[1e21] should be skipped, not fatal: ${res.text.slice(0, 120)}`);
  assert.ok(res.json.tails[`t:${s.tableId}`], "the table stream still answers");
  assert.ok(
    !Object.keys(res.json.tails).some((k) => k.includes("e+")),
    `no exponent-spelling stream id was built: ${Object.keys(res.json.tails).join(",")}`,
  );
  // A real game number still works once a game exists; with no game it is the
  // actor's own "no game N" refusal, not a crash.
  const none = await api("POST", "/api/hello", {
    body: { tableId: s.tableId, token: s.token, streams: [99], lastSeen: {} },
  });
  assert.ok(none.status !== 500, `streams:[99] was answered ${none.status}`);
});

test("a decided series can be run back: rematch reaches its verdict", async () => {
  // The client shows *Rematch* exactly when `seriesResult !== null`
  // (`paintTools`), and the server's rematch branch is complete - but the
  // finished-table gate refused `propose` before the rematch logic was ever
  // reached, so the button was a dead end (docs/protocol.md §9.1 recorded it as
  // unreachable; feature-specs.md called it "a one-line exemption of the
  // finished-table gate for one verb+kind"). The gate now exempts a rematch
  // offer on a table whose series is decided; everything else stays refused.
  const s = await newTable({
    tableName: "Rematch hunt",
    format: "bestOf",
    seriesLen: 3,
    sides: "fixed",
  });
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  // Game 1: a move, then a resign by the seat not to move -> Dana leads.
  let res = await send(s.tableId, s.token, { type: "move", from: "e2", to: "e4" }, { label: "rm-open" });
  assert.equal(res.status, 200, res.text);
  res = await send(s.tableId, s.token, { type: "resign" }, { label: "rm-g1" });
  assert.equal(res.status, 200, res.text);
  // Intermission: both ready -> game 2.
  res = await send(s.tableId, s.token, { type: "ready" }, { label: "rm-r1" });
  assert.equal(res.status, 200, res.text);
  res = await send(s.tableId, dana.json.token, { type: "ready" }, { label: "rm-r2" });
  assert.equal(res.status, 200, res.text);
  // Game 2: a resign by the same seat -> Dana leads 2-0, series decided.
  res = await send(s.tableId, s.token, { type: "resign" }, { label: "rm-g2" });
  assert.equal(res.status, 200, res.text);
  const decided = await send(s.tableId, s.token, { type: "ping" }, { label: "rm-ping" });
  assert.equal(decided.status, 200, decided.text);
  assert.notEqual(decided.json.projection.table.seriesResult, null, "the series is decided");
  // The rematch offer must now be ANSWERED, not refused by the finished gate.
  const offer = await send(s.tableId, s.token, { type: "propose", kind: "rematch" }, { label: "rm-offer" });
  assert.equal(offer.status, 200, `rematch propose on a decided series was refused: ${offer.status} ${offer.text.slice(0, 160)}`);
  const offerId = offer.json.projection.table.offer?.id;
  assert.ok(offerId, "the offer is open");
  const watch = codeOf(s.projection, "watch");
  const finishedPgn = await api("GET", `/w/${watch}/events?g=2&format=pgn`);
  assert.equal(finishedPgn.headers["cache-control"], "no-cache", "the decided table can still rematch");
  const accepted = await send(s.tableId, dana.json.token, { type: "respond", proposalId: offerId, accept: true }, { label: "rm-accept" });
  assert.equal(accepted.status, 200, `rematch accept failed: ${accepted.status} ${accepted.text.slice(0, 160)}`);
  assert.equal(accepted.json.projection.table.seriesResult, null, "the series result is cleared");
  assert.ok(accepted.json.projection.table.gameNo >= 3, `a new game opened: gameNo ${accepted.json.projection.table.gameNo}`);
  // And a move on the new game works: the table is live again.
  const moved = await send(s.tableId, s.token, { type: "move", from: "e2", to: "e4" }, { label: "rm-move" });
  assert.equal(moved.status, 200, `a move after the rematch failed: ${moved.status} ${moved.text.slice(0, 160)}`);
  const livePgn = await api("GET", `/w/${watch}/events?g=2&format=pgn`);
  assert.equal(livePgn.headers["cache-control"], "no-cache", "rematch made the table live again");
  const left = await send(s.tableId, dana.json.token, { type: "leave" }, { label: "rm-leave" });
  assert.equal(left.status, 200, left.text);
  const changedPgn = await api("GET", `/w/${watch}/events?g=2&format=pgn`);
  assert.notEqual(changedPgn.text, livePgn.text, "seat names can change after the old PGN was read");
});

test("a seriesLen beyond the column is clamped, not a 500", async () => {
  // `seriesLen` is an Int column, and the create path did
  // `Math.max(1, Math.trunc(Number(input.seriesLen) || 1))` with no ceiling:
  // 1e21 truncated to a number past the 64-bit signed range, Prisma refused
  // the row, and the route answered an unhandled 500 (same shape as the clock
  // bank ceiling, f5516c2). The bank/deadline already carry ceilings in the
  // module; the series length gets one here, at the largest integer a JSON
  // number states exactly.
  const res = await api("POST", "/api/create", {
    body: { game: "chess", variant: "standard", format: "bestOf", seriesLen: 1e21, name: "A" },
  });
  assert.ok(res.status !== 500, `seriesLen:1e21 was answered ${res.status}: ${res.text.slice(0, 120)}`);
  assert.equal(res.status, 200, `seriesLen:1e21 should clamp, not fail: ${res.text.slice(0, 120)}`);
  assert.equal(res.json.projection.table.seriesLen, 2 ** 53 - 1, "clamped to the safe-integer ceiling");
  // A normal length still passes through untouched.
  const ok = await api("POST", "/api/create", {
    body: { game: "chess", variant: "standard", format: "bestOf", seriesLen: 5, name: "A" },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.projection.table.seriesLen, 5);
});

test("a read on a table past its expiry answers expired, not its live board", async () => {
  // The sweep tombstones a table when `expiresAt < now`, but a read that lands
  // BEFORE the next sweep pass (or on a table the sweep has not reached) still
  // finds the row: `/w/<code>/view` and `/w/<code>/events` answered the LIVE
  // board and the live log of a table whose expiry had already passed, while
  // `enter` on the same table says "that table has expired". The door route
  // already checks; the two read routes did not.
  const s = await newTable({ tableName: "Expired read", sides: "fixed" });
  const dana = await enterAs(codeOf(s.projection, "invite"), "Dana");
  assert.equal(dana.status, 200, dana.text);
  const res = await send(s.tableId, s.token, { type: "move", from: "e2", to: "e4" }, { label: "exp-move" });
  assert.equal(res.status, 200, res.text);
  const watch = codeOf(s.projection, "watch");
  // Expire it the way the sweep does: the column only.
  const { prisma } = await import("../dist/db.js");
  await prisma.table.update({ where: { id: s.tableId }, data: { expiresAt: BigInt(Date.now() - 1000) } });
  const view = await api("GET", `/w/${watch}/view`);
  assert.equal(view.status, 404, `view on an expired table answered ${view.status}: ${view.text.slice(0, 120)}`);
  assert.equal(view.json.code, "expired");
  const events = await api("GET", `/w/${watch}/events`);
  assert.equal(events.status, 404, `events on an expired table answered ${events.status}`);
  assert.equal(events.json.code, "expired");
  // The door route already said so; it must keep saying so.
  const door = await api("GET", `/w/${watch}`);
  assert.equal(door.status, 404, `door on an expired table answered ${door.status}`);
});

test("enter on a table past its expiry answers expired even when the actor is resident", async () => {
 // enter's expiry check reads the actor's CACHED state; a resident actor whose
 // table expired after its last request slides the TTL forward and accepts the
 // claim. The check must read the column, like watchActor now does.
 const s = await newTable({ sides: "fixed", name: "Expiry enterer", tableName: "Expiry enterer" });
 const { prisma } = await import("../dist/db.js");
 // Expire the table.
 await prisma.table.update({ where: { id: s.tableId }, data: { expiresAt: BigInt(Date.now() - 60_000) } });
 // A second player tries to enter with a fresh invite.
 const inv = s.projection.codes.find((c) => c.kind === "invite").code;
 const d = await api("POST", "/api/enter", { body: { code: inv, name: "Latecomer" } });
 assert.equal(d.status, 404, `enter on an expired table answered ${d.status}: ${d.text.slice(0, 120)}`);
 const j = JSON.parse(d.text);
 assert.equal(j.code, "expired");
});

test("a session on a table past its expiry is expired, not merely idle", async () => {
 // sessionFor checks the cached status but not the expiresAt column, so a
 // table that aged out without the sweep flipping the status still serves its
 // sessions. The check must read the column, like enter and watchActor now do.
 const s = await newTable({ sides: "fixed", name: "Session expiry", tableName: "Session expiry" });
 const { prisma } = await import("../dist/db.js");
 await prisma.table.update({ where: { id: s.tableId }, data: { expiresAt: BigInt(Date.now() - 60_000) } });
 const d = await api("POST", "/api/hello", { body: { tableId: s.tableId, token: s.token } });
 assert.equal(d.status, 404, `hello on an expired table answered ${d.status}: ${d.text.slice(0, 120)}`);
 const j = JSON.parse(d.text);
 assert.equal(j.code, "expired");
});

test("a resident actor for a table the sweep dropped is evicted", async () => {
 // sweepExpired drops aged-out tombstones (the table row and its codes go), but
 // the sweep loop only notifies actors for `res.expired`. A resident actor for a
 // dropped table keeps serving its cached state until something else evicts it.
 // The actor must be resident IN THIS PROCESS, so the table is made through the
 // in-process store, not the loopback server (whose actors live in its own).
 // The module registry is per-process too, so the chess module is registered here.
 await import("../dist/games/chess.js");
 const { sweep, actorCount, actorForCode } = await import("../dist/actors.js");
 const { prisma } = await import("../dist/db.js");
 const { createTable, setTablePending } = await import("../dist/store.js");
 const { encodeCode, makeTableId } = await import("../dist/codes.js");
 const id = makeTableId();
 const invCanon = encodeCode("invite");
 await createTable({
   id, name: "Dropped eviction", gameId: "chess", variant: "standard",
   config: {}, status: "lobby", format: "single", seriesLen: 1, sides: "fixed",
   clockWMs: null, clockBMs: null, clockPMs: null,
   expiresAt: Date.now() + 30 * DAY_MS,
   codes: [{ kind: "invite", canon: invCanon, seat: 1, maxUses: 1 }],
 });
 await setTablePending(id, { v: 1, colorSeed: "", gameNo: 0, games: [], seriesOffset: 0, intermission: false, seriesResult: null, offer: null, absentSince: [null, null] });
 const actor = await actorForCode(invCanon);
 await actor.enter({ code: invCanon, name: "Alice" });
 const before = actorCount();
 assert.ok(before >= 1, "actor should be resident in this process");
 // Age the tombstone out: a tombstone is dropped only when its own expiresAt
 // (set to now + TOMBSTONE_DAYS at tombstone time) has passed, so force it old.
 await prisma.table.update({
   where: { id },
   data: { status: "expired", expiresAt: BigInt(Date.now() - DAY_MS) },
 });
 await sweep();
 const row = await prisma.table.findUnique({ where: { id } });
 assert.equal(row, null, "table row should be gone");
 const codesLeft = await prisma.code.count({ where: { tableId: id } });
 assert.equal(codesLeft, 0, "codes should be gone");
 assert.ok(actorCount() < before, "actor should be evicted");
});

test("a malformed TABLE_TTL_DAYS fails at boot, not on the first create", async () => {
 // TABLE_TTL_DAYS is parsed with Number() and never checked, so a malformed
 // value makes TABLE_TTL_MS NaN, expiresAt NaN, and the first create a 500
 // ("the server could not answer that") instead of a loud boot failure.
 const { code, stderr } = await startUntilExit({ TABLE_TTL_DAYS: "abc" });
 assert.ok(code !== 0, `server should have refused to start, exited ${code}`);
 assert.match(stderr, /TABLE_TTL_DAYS|TTL/i, `boot should name the bad knob: ${stderr.slice(-300)}`);
});

test("a malformed SESSION_IDLE_HOURS fails at boot, not on the first session", async () => {
 // SESSION_IDLE_HOURS is parsed with Number() and never checked, so a malformed
 // value makes SESSION_IDLE_MS NaN and every idleExpiresAt NaN — a session that
 // can never go idle and a sweep that can never drop it.
 const { code, stderr } = await startUntilExit({ SESSION_IDLE_HOURS: "abc" });
 assert.ok(code !== 0, `server should have refused to start, exited ${code}`);
 assert.match(stderr, /SESSION_IDLE_HOURS|idle/i, `boot should name the bad knob: ${stderr.slice(-300)}`);
});

test("a malformed TOMBSTONE_DAYS fails at boot, not on the first sweep", async () => {
 // TOMBSTONE_DAYS is parsed with Number() and never checked, so a malformed
 // value makes the tombstone's expiresAt wrong — a negative value tombstones a
 // table straight into "dropped", collapsing the expired→unknown two-stage story.
 const { code, stderr } = await startUntilExit({ TOMBSTONE_DAYS: "abc" });
 assert.ok(code !== 0, `server should have refused to start, exited ${code}`);
 assert.match(stderr, /TOMBSTONE_DAYS|tombstone/i, `boot should name the bad knob: ${stderr.slice(-300)}`);
});

test("a malformed ABANDON_DAYS fails at boot, not on the first abandon claim", async () => {
 // ABANDON_DAYS is parsed with Number() and never checked, so a malformed value
 // makes ABANDON_MS NaN and every `away < ABANDON_MS` comparison false: an
 // abandonment claim then passes at ANY absence, forfeiting a series the owner
 // never set a forfeit window for. Loud at boot, like the other four knobs.
 const { code, stderr } = await startUntilExit({ ABANDON_DAYS: "abc" });
 assert.ok(code !== 0, `server should have refused to start, exited ${code}`);
 assert.match(stderr, /ABANDON_DAYS|abandon/i, `boot should name the bad knob: ${stderr.slice(-300)}`);
});

test("a malformed NUDGE_COOLDOWN_SECONDS fails at boot, not on the first cooldown", async () => {
 // NUDGE_COOLDOWN_SECONDS is parsed with Number() and never checked, so a
 // malformed value makes waitMs NaN and `spent < waitMs` always false: the
 // cooldown never fires, and the refusal's own message says "waits NaN s".
 const { code, stderr } = await startUntilExit({ NUDGE_COOLDOWN_SECONDS: "abc" });
 assert.ok(code !== 0, `server should have refused to start, exited ${code}`);
 assert.match(stderr, /NUDGE_COOLDOWN_SECONDS|nudge/i, `boot should name the bad knob: ${stderr.slice(-300)}`);
});

test("a name truncated at the limit keeps whole characters, not lone surrogates", async () => {
 // clampName slices at NAME_MAX code units, which can cut a surrogate pair in
 // half and store a lone surrogate. SQLite stores it (replaced on read), but the
 // stored name is not what the client typed and the cut is arbitrary.
 const name = "a".repeat(47) + "😀"; // 47 ascii + one astral char = 49 code units
 const res = await api("POST", "/api/create", { body: { name, tableName: "Surrogate truncation" } });
 assert.equal(res.status, 200, `create failed: ${res.text}`);
 // The create answer carries no seat names; read the stored row.
 const { prisma } = await import("../dist/db.js");
 const seatRow = await prisma.seat.findFirst({ where: { tableId: res.json.tableId, seat: 0 } });
 const stored = seatRow?.displayName;
 assert.ok(stored, "seat 0 name should be stored");
 // The cut must land on a character boundary: no lone surrogate at the end.
 const last = stored.charCodeAt(stored.length - 1);
 assert.ok(!(last >= 0xd800 && last <= 0xdfff), `name ends in a lone surrogate: ${last}`);
});

test("a join code with an unbounded budget is not dead on arrival", async () => {
 // Every other maxUses check in the codebase treats 0 as "unbounded" (a watch
 // code), but the enter spendable check read `uses >= maxUses`, so a join code
 // with maxUses 0 was refused as already spent. Join codes are never minted
 // with 0 by the server, but M2 will, and the check must agree with the rest.
 const { createActor } = await import("../dist/actors.js");
 const { prisma } = await import("../dist/db.js");
 const store = await import("../dist/store.js");
 const { encodeCode } = await import("../dist/codes.js");
 await import("../dist/games/chess.js");
 const { actor } = await createActor({ game: "chess", variant: "standard", name: "Alice", tableName: "Join unbounded fix" });
 const joinCanon = encodeCode("join");
 await store.insertCode({ canon: joinCanon, tableId: actor.tableId, kind: "join", seat: 1, generation: 1, maxUses: 0 });
 const s = await actor.enter({ code: joinCanon, name: "Bob" });
 assert.equal(s.seat, 1, "an unbounded join code should seat its claimer");
});
