import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOOKUPS_TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
const SEAL_TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 31 - i)).toString("hex");

for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
  delete process.env[key];
}

let nextIp = 0;
let nextCommand = 0;
let base = "";

function ip() {
  nextIp += 1;
  return `10.30.${(nextIp >> 8) & 255}.${nextIp & 255}`;
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitFor(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

async function startServer(tmp) {
  const port = await freePort();
  const cwd = fs.mkdtempSync(path.join(tmp, "cwd-"));
  const child = spawn(process.execPath, [path.join(ROOT, "dist", "server.js")], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      NODE_ENV: "production",
      DATABASE_URL: `file:${path.join(tmp, "game.db")}`,
      PORT: String(port),
      CODE_LOOKUPS_KEY: LOOKUPS_TEST_KEY,
      CODE_SEAL_KEY: SEAL_TEST_KEY,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    await waitFor(
      () => output.includes("listening") || child.exitCode !== null,
      12_000,
      `server did not start\n${output}`,
    );
    if (!output.includes("listening")) {
      throw new Error(`server exited during startup\n${output}`);
    }
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw error;
  }
  base = `http://127.0.0.1:${port}`;
  return { child, exited, cwd, output: () => output };
}

async function api(method, route, body, token) {
  const headers = { "x-forwarded-for": ip() };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(base + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text === "" ? null : JSON.parse(text); } catch { /* asserted by the caller */ }
  return { status: response.status, text, json };
}

async function command(tableId, token, body) {
  nextCommand += 1;
  return api("POST", `/api/cmd/${tableId}`, { ...body, cmdId: `replay-${nextCommand}` }, token);
}

function withDeadline(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Read through the first terminal SSE snapshot, then close the live response. */
async function snapshot(route) {
  const controller = new AbortController();
  const response = await fetch(base + route, {
    headers: { accept: "text/event-stream", "x-forwarded-for": ip() },
    signal: controller.signal,
  });
  assert.equal(response.status, 200, `${route}: ${response.status}`);
  assert.ok(response.body, `${route}: missing SSE body`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const chunk = await withDeadline(reader.read(), 5_000, `no snapshot within 5s for ${route}`);
      if (chunk.done) break;
      buffered += decoder.decode(chunk.value, { stream: true });
      let boundary;
      while ((boundary = buffered.indexOf("\n\n")) !== -1) {
        const frame = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const data = frame.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const parsed = JSON.parse(data);
        if (parsed.type === "snapshot") return parsed;
      }
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  throw new Error(`stream ended before its snapshot: ${route}`);
}

test("explicit game links select that game in view and SSE snapshots", { timeout: 30_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "newchess-replay-links-"));
  let server;
  try {
    process.env.DATABASE_URL = `file:${path.join(tmp, "game.db")}`;
    execFileSync(process.execPath, [
      path.join(ROOT, "node_modules", "prisma", "build", "index.js"),
      "db", "push", "--accept-data-loss",
      "--schema", path.join(ROOT, "prisma", "schema.prisma"),
    ], {
      cwd: ROOT,
      stdio: "pipe",
      env: {
        ...process.env,
        PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: "yes - isolated replay-link test database",
      },
    });
    server = await startServer(tmp);

    const created = await api("POST", "/api/create", {
      name: "Matt",
      tableName: "Replay links",
      format: "bestOf",
      seriesLen: 3,
      sides: "fixed",
    });
    assert.equal(created.status, 200, created.text);
    const tableId = created.json.tableId;
    const matt = created.json.token;
    const watch = created.json.projection.codes.find((code) => code.kind === "watch").code;
    const invite = created.json.projection.codes.find((code) => code.kind === "invite").code;
    const dana = await api("POST", "/api/enter", { code: invite, name: "Dana" });
    assert.equal(dana.status, 200, dana.text);
    const black = dana.json.token;

    // Game 1 has a move; game 2 is the table's current, untouched game.
    let result = await command(tableId, matt, { type: "move", gameNo: 1, from: "e2", to: "e4" });
    assert.equal(result.status, 200, result.text);
    result = await command(tableId, black, { type: "resign", gameNo: 1 });
    assert.equal(result.status, 200, result.text);
    result = await command(tableId, matt, { type: "ready" });
    assert.equal(result.status, 200, result.text);
    result = await command(tableId, black, { type: "ready" });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.projection.table.gameNo, 2, result.text);

    const game1 = await api("GET", `/w/${watch}/view?g=1`);
    assert.equal(game1.status, 200, game1.text);
    assert.equal(game1.json.projection.table.gameNo, 1);
    assert.equal(game1.json.projection.board.e4, "pawn-white");
    assert.equal(game1.json.projection.ply, 1);

    const game2 = await api("GET", `/w/${watch}/view?g=2`);
    assert.equal(game2.status, 200, game2.text);
    assert.equal(game2.json.projection.table.gameNo, 2);
    assert.equal(game2.json.projection.board.e4, "blank");
    assert.equal(game2.json.projection.ply, 0);

    // A folded point must carry the selected game's table metadata too.
    const folded = await api("GET", `/w/${watch}/view?seq=1&g=1`);
    assert.equal(folded.status, 200, folded.text);
    assert.equal(folded.json.projection.table.gameNo, 1);
    assert.equal(folded.json.projection.board.e4, "blank");
    assert.equal(folded.json.projection.ply, 0);

    // With no g, the existing current-game behavior is unchanged.
    const current = await api("GET", `/w/${watch}/view`);
    assert.equal(current.status, 200, current.text);
    assert.equal(current.json.projection.table.gameNo, 2);
    assert.equal(current.json.projection.board.e4, "blank");
    assert.equal(current.json.projection.seq, current.json.seq, "view and projection share the game-stream sequence");

    const stream1 = await snapshot(`/w/${watch}/stream?g=1`);
    assert.equal(stream1.payload.projection.table.gameNo, 1);
    assert.equal(stream1.payload.projection.board.e4, "pawn-white");
    assert.equal(stream1.payload.seq, stream1.seq);
    assert.equal(stream1.payload.projection.seq, stream1.payload.seq, "projection and envelope name the same stream head");

    const stream2 = await snapshot(`/w/${watch}/stream?g=2`);
    assert.equal(stream2.payload.projection.table.gameNo, 2);
    assert.equal(stream2.payload.projection.board.e4, "blank");

    const ordinary = await snapshot(`/w/${watch}/stream`);
    assert.equal(ordinary.payload.projection.table.gameNo, 2);
    assert.equal(ordinary.payload.projection.board.e4, "blank");
  } finally {
    if (server) {
      server.child.kill("SIGTERM");
      await Promise.race([server.exited, new Promise((resolve) => setTimeout(resolve, 4_000))]);
      if (server.child.exitCode === null) server.child.kill("SIGKILL");
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
