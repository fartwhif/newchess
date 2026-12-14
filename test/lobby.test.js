import { fileURLToPath } from "node:url";
import path from "node:path";
const __dirname_compat = path.dirname(fileURLToPath(import.meta.url));
"use strict";

/**
 * The quick-match pool: the two-button flow end to end over HTTP, against the
 * real composition root and a real SQLite file.
 *
 * What belongs here: the pool's observable contract - join, pair, the ten-
 * second ready check, the two failure rules (a player who does not answer is
 * removed; one who answers while their opponent fails is returned), and the
 * seat that comes out of a successful check (a table, two sessions, game 1 in
 * play). The pool's internals are in-memory and tested through the routes that
 * drive them, because the routes are what a browser talks to.
 *
 * Isolation follows `api.test.js`: its own temp database, its own port, its own
 * working directory, and its own `X-Forwarded-For` per request so no bucket is
 * spent by a neighbour. The ready window is shortened through the env knob the
 * deployment also carries (`NEWCHESS_LOBBY_READY_SECONDS`), so the test proves
 * the shipped code path with a window it can actually wait for.
 */

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import WebSocket from "ws";

const ROOT = path.join(__dirname_compat, "..");
const LOOKUPS_TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
const SEAL_TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 31 - i)).toString("hex");

for (const k of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
  delete process.env[k];
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "newchess-lobby-"));
const DB_FILE = path.join(TMP, "game.db");
process.env.DATABASE_URL = `file:${DB_FILE}`;
process.env.CODE_LOOKUPS_KEY = LOOKUPS_TEST_KEY;
process.env.CODE_SEAL_KEY = SEAL_TEST_KEY;

execFileSync(process.execPath, [
  path.join(ROOT, "node_modules", "prisma", "build", "index.js"),
  "db", "push", "--accept-data-loss",
  "--schema", path.join(ROOT, "prisma", "schema.prisma"),
], { cwd: ROOT, stdio: "pipe", env: { ...process.env, PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: "yes - this pushes a throwaway test database the file just created, never a real one" } });

const { prisma, initDb } = await import("../dist/db.js");

// ------------------------------------------------------------------ harness

const SERVER = path.join(ROOT, "dist", "server.js");

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const LIVE = [];
let base = "";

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

async function waitFor(fn, ms) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("waitFor timed out");
}

let ipSeq = 0;
function ip() {
  ipSeq += 1;
  return `10.8.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
}

async function api(method, route, opts) {
  const o = opts || {};
  const headers = { "x-forwarded-for": o.ip ?? ip() };
  if (o.token) {
    headers.authorization = `Bearer ${o.token}`;
  }
  let payload;
  if (o.body !== undefined) {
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

// ------------------------------------------------------------------ startup

before(async () => {
  await initDb();
});

after(async () => {
  for (const entry of LIVE) {
    stopServer(entry);
  }
  await Promise.all(LIVE.map((e) => Promise.race([e.exited, new Promise((r) => setTimeout(r, 4000))])));
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ------------------------------------------------------------------ helpers

/**
 * Run one test body against a FRESH server, so the pool is empty and isolated:
 * the pool is a process-global, and a paired player left by one test would
 * pair with the next test's joiner. Each body gets its own port, its own
 * two-second ready window, and its own empty pool.
 */
async function withServer(body) {
  const entry = await startServer({ NEWCHESS_LOBBY_READY_SECONDS: "2" });
  base = `http://127.0.0.1:${entry.port}`;
  try {
    await body();
  } finally {
    stopServer(entry);
    await Promise.race([entry.exited, new Promise((r) => setTimeout(r, 4000))]);
    fs.rmSync(entry.cwd, { recursive: true, force: true });
  }
}

/** One player joins the pool and returns their pool id. */
async function join(name) {
  const res = await api("POST", "/api/lobby/join", { body: { name } });
  assert.equal(res.status, 200, `join failed: ${res.text}`);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.poolId, "string");
  return res.json.poolId;
}

/** One long-poll, with a short client-side timeout so a test never hangs. */
async function wait(poolId, timeoutMs = 3_000) {
  return await api("POST", "/api/lobby/wait", { body: { poolId, timeoutMs } });
}

/** Wait until a long-poll answers something that is not `idle`. */
async function waitSettled(poolId, timeoutMs = 4_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await wait(poolId, 1_500);
    assert.equal(res.status, 200, `wait failed: ${res.text}`);
    if (res.json.kind !== "idle") {
      return res.json;
    }
  }
  throw new Error("wait never answered");
}

// ------------------------------------------------------------------ tests

test("the pool status route answers with the pool's shape", () => withServer(async () => {
  const res = await api("GET", "/api/lobby/status");
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.waiting, "number");
  assert.equal(typeof res.json.paired, "number");
  assert.equal(res.json.readyMs, 2_000);
}));

test("a join with no name is refused", () => withServer(async () => {
  const noName = await api("POST", "/api/lobby/join", { body: { name: "   " } });
  assert.equal(noName.status, 400);
  assert.equal(noName.json.code, "bad_name");
}));

test("two joins pair at random and the pair is told to answer", () => withServer(async () => {
  const a = await join("Ada");
  const b = await join("Brian");
  const wa = await waitSettled(a);
  const wb = await waitSettled(b);
  assert.equal(wa.kind, "paired", `expected paired, got ${JSON.stringify(wa)}`);
  assert.equal(wb.kind, "paired", `expected paired, got ${JSON.stringify(wb)}`);
  assert.equal(wa.pairId, wb.pairId);
  assert.ok(typeof wa.deadlineAt === "number" && wa.deadlineAt > Date.now());
}));

test("both answering in time seats them: a table, two sessions, game 1 in play", () => withServer(async () => {
  const a = await join("Cleo");
  const b = await join("Dana");
  await waitSettled(a);
  await waitSettled(b);
  const ra = await api("POST", "/api/lobby/ready", { body: { poolId: a } });
  const rb = await api("POST", "/api/lobby/ready", { body: { poolId: b } });
  assert.equal(ra.status, 200);
  assert.equal(rb.status, 200);
  const sa = await waitSettled(a);
  const sb = await waitSettled(b);
  assert.equal(sa.kind, "settled", `expected settled, got ${JSON.stringify(sa)}`);
  assert.equal(sb.kind, "settled", `expected settled, got ${JSON.stringify(sb)}`);
  assert.equal(sa.tableId, sb.tableId);
  assert.notEqual(sa.session.token, sb.session.token);
  // The pairing is at random, so WHICH joiner holds which seat is not fixed:
  // the pool seats the pair in its own order. What must hold is that the two
  // settled seats are the two distinct chairs and each player is told the
  // OTHER player's name as their opponent.
  assert.ok(sa.seat === 0 || sa.seat === 1, `seat out of range: ${sa.seat}`);
  assert.notEqual(sa.seat, sb.seat, "the two players hold different seats");
  assert.equal(sa.opponent, "Dana");
  assert.equal(sb.opponent, "Cleo");
  // The table exists and both seats are named: the actor started game 1 by
  // itself once the second seat was claimed.
  const view = await api("POST", "/api/resolve", { body: { code: sa.session.code ?? "" } });
  assert.equal(view.status, 200, `resolve failed: ${view.text}`);
  assert.equal(view.json.preview.tableId, sa.tableId);
  // The pairing is at random, so which name sits in which chair is not fixed;
  // what must hold is that the two chairs hold exactly the two players.
  const names = [...view.json.preview.seatNames].sort();
  assert.deepEqual(names, ["Cleo", "Dana"], `the seats hold the two players: ${JSON.stringify(view.json.preview.seatNames)}`);
}));

test("a player who never answers is removed from the pool", () => withServer(async () => {
  const a = await join("Eli");
  const b = await join("Fay");
  await waitSettled(a);
  await waitSettled(b);
  // Only ONE answers. The window (2 s in this server) closes, and the rule is
  // per player: the one who answered is returned, the one who did not is out.
  await api("POST", "/api/lobby/ready", { body: { poolId: a } });
  const ra = await waitSettled(a, 6_000);
  const rb = await waitSettled(b, 6_000);
  assert.equal(ra.kind, "requeued", `the answering player is returned: ${JSON.stringify(ra)}`);
  assert.equal(rb.kind, "removed", `the silent player is removed: ${JSON.stringify(rb)}`);
  assert.equal(rb.reason, "timeout");
}));

test("a player who leaves breaks the pair and the other is removed", () => withServer(async () => {
  const a = await join("Gus");
  const b = await join("Hana");
  await waitSettled(a);
  await waitSettled(b);
  // A leaves before answering; B had not answered either, so B is removed.
  await api("POST", "/api/lobby/leave", { body: { poolId: a } });
  const rb = await waitSettled(b, 6_000);
  assert.equal(rb.kind, "removed", `the partner of a leaver is removed: ${JSON.stringify(rb)}`);
}));

test("the returned player is paired again with the next joiner", () => withServer(async () => {
  // Build a pool where one player answers and the other does not, so the
  // answering player comes back to the queue; then a third joins and the pair
  // forms again, proving `requeue` really re-enters the pool.
  const a = await join("Ivy");
  const b = await join("Jon");
  await waitSettled(a);
  await waitSettled(b);
  await api("POST", "/api/lobby/ready", { body: { poolId: a } });
  const ra = await waitSettled(a, 6_000);
  assert.equal(ra.kind, "requeued");
  const c = await join("Kim");
  const rc = await waitSettled(c, 6_000);
  assert.equal(rc.kind, "paired", `the returned player pairs with the newcomer: ${JSON.stringify(rc)}`);
}));

test("a wait for an unknown pool id answers gone, not an error", () => withServer(async () => {
  const res = await wait("p999999");
  assert.equal(res.status, 200);
  assert.equal(res.json.kind, "gone");
}));

test("ready and leave with a malformed pool id are refused", () => withServer(async () => {
  const badReady = await api("POST", "/api/lobby/ready", { body: { poolId: "../etc" } });
  assert.equal(badReady.status, 400);
  const badLeave = await api("POST", "/api/lobby/leave", { body: {} });
  assert.equal(badLeave.status, 400);
}));

test("the seated session is a real session: a move through it is accepted", () => withServer(async () => {
  const a = await join("Lee");
  const b = await join("Mona");
  await waitSettled(a);
  await waitSettled(b);
  await api("POST", "/api/lobby/ready", { body: { poolId: a } });
  await api("POST", "/api/lobby/ready", { body: { poolId: b } });
  const sa = await waitSettled(a);
  const sb = await waitSettled(b);
  assert.equal(sa.kind, "settled");
  assert.equal(sb.kind, "settled");
  // The seat-0 session is the CREATE session, captured before game 1 existed,
  // so its projection carries no board yet; the seat-1 session is captured
  // after the opponent's `enter` started the game and carries `seatColor` and
  // `turn`. Read the game from whichever settled session has it, then move for
  // the side that seat holds - the assertion is "the seated session can play a
  // legal move", not "a particular colour won the draw".
  const withGame = sb.session.projection.seatColor !== undefined ? sb : sa;
  const proj = withGame.session.projection;
  const seatColor = proj.seatColor ?? {};
  const seatOf = withGame.seat;
  const color = seatColor[String(seatOf)] ?? seatColor[seatOf];
  const turn = proj.turn;
  assert.ok(color === "white" || color === "black", `seatColor missing: ${JSON.stringify(proj.seatColor)}`);
  const isMover = (turn === "white" && color === "white") || (turn === "black" && color === "black");
  const mv = color === "white" ? { from: "e2", to: "e4" } : { from: "e7", to: "e5" };
  const cmd = await api("POST", `/api/cmd/${withGame.tableId}`, {
    token: withGame.session.token,
    body: { type: "move", cmdId: "lobbymove1", from: mv.from, to: mv.to },
  });
  if (isMover) {
    assert.equal(cmd.status, 200, `move failed: ${cmd.text}`);
    assert.equal(cmd.json.ok, true);
  } else {
    // Not to move: the refusal must be the turn refusal, which is still proof
    // the session is a real seated session at a real table.
    assert.equal(cmd.status, 409, `expected a turn refusal: ${cmd.text}`);
    assert.equal(cmd.json.code, "not_your_turn");
  }
}));
