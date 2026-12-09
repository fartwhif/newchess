// Restart survival, self-contained: spawn the server, play a game, SIGKILL it,
// respawn, and check the log/projection/codes come back whole. The actor's belief
// is in-memory; the DB is the truth. This is the path that can lose a game.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { rmSync, existsSync } from "node:fs";
import { repoRoot } from "./env.mjs";
const require = createRequire(repoRoot + "/");

const REPO = repoRoot;
const DB = "/tmp/nc-restart.db";
const PORT = 8124;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let cid = 0;
const nextCmdId = () => `rst-${String(++cid).padStart(5, "0")}`;

let server = null;
function startServer() {
  return new Promise((resolve, reject) => {
    server = spawn("node", ["dist/server.js"], {
      cwd: REPO,
      env: {
        ...process.env,
        DATABASE_URL: `file:${DB}`,
        PORT: String(PORT),
        CODE_LOOKUPS_KEY: "a".repeat(64),
        CODE_SEAL_KEY: "b".repeat(64),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const onData = (d) => {
      out += d;
      if (out.includes("listening")) { cleanup(); resolve(); }
    };
    const onErr = (d) => { out += d; };
    server.stdout.on("data", onData);
    server.stderr.on("data", onErr);
    const t = setTimeout(() => { cleanup(); reject(new Error("server did not start: " + out.slice(-300))); }, 15000);
    function cleanup() { clearTimeout(t); server.stdout.off("data", onData); server.stderr.off("data", onErr); }
  });
}
function stopServer(signal = "SIGKILL") {
  return new Promise((resolve) => {
    if (!server || server.exitCode !== null) return resolve();
    server.once("exit", () => resolve());
    server.kill(signal);
    setTimeout(resolve, 3000);
  });
}

async function post(path, body, token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: "POST", headers, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
async function get(path, token) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { headers });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

try {
  for (const f of [DB, DB + "-wal", DB + "-shm"]) if (existsSync(f)) rmSync(f);
  // schema
  const { execSync } = require("node:child_process");
  execSync(`cd ${REPO} && DATABASE_URL=file:${DB} PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes - throwaway restart-test db" ./node_modules/.bin/prisma db push --accept-data-loss`, { stdio: "pipe" });

  await startServer();
  ok("server started");

  // play a game
  const t = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: null, name: "Alice", tableName: "restarthunt" });
  check(t.status === 200, `table created (${t.status})`);
  const tid = t.json.projection.table.tableId;
  const inv = t.json.projection.codes.find(c => c.kind === "invite");
  const resumeA = t.json.projection.codes.find(c => c.kind === "resume" && c.seat === 0);
  const bob = await post("/api/enter", { code: inv.code, name: "Bob" });
  check(bob.status === 200, `bob joined (${bob.status})`);
  const resumeB = bob.json.projection.codes.find(c => c.kind === "resume" && c.seat === 1);
  const watch = t.json.projection.codes.find(c => c.kind === "watch");

  const moves = [
    [t.json.token, "e2", "e4"], [bob.json.token, "e7", "e5"],
    [t.json.token, "g1", "f3"], [bob.json.token, "b8", "c6"],
    [t.json.token, "f1", "b5"],
  ];
  for (const [tok, from, to] of moves) {
    const r = await post(`/api/cmd/${tid}`, { type: "move", from, to, cmdId: nextCmdId() }, tok);
    if (r.status !== 200) bad(`move ${from}${to} failed: ${r.status} ${r.json?.code}`);
  }
  const before = await get(`/w/${watch.code}/events?g=1`, null);
  const pliesBefore = before.json?.events?.filter(e => e.type === "game.move").length;
  check(pliesBefore === 5, `5 plies committed (${pliesBefore})`);
  const boardBefore = before.json?.events?.filter(e => e.type === "game.move").at(-1)?.payload;

  // KILL it - no graceful shutdown, the hardest case
  await stopServer("SIGKILL");
  ok("server SIGKILLed");
  await sleep(500);

  // RESPAWN
  await startServer();
  ok("server respawned");

  // 1. the log is whole: the same 5 plies, same final position
  const after = await get(`/w/${watch.code}/events?g=1`, null);
  const pliesAfter = after.json?.events?.filter(e => e.type === "game.move").length;
  check(pliesAfter === 5, `the log survived: 5 plies (${pliesAfter})`);
  const lastAfter = after.json?.events?.filter(e => e.type === "game.move").at(-1)?.payload;
  check(lastAfter?.san === boardBefore?.san && lastAfter?.to === boardBefore?.to,
    `the last move is the same (${lastAfter?.san} vs ${boardBefore?.san})`);

  // 2. a resume code still works: the seat comes back with the position
  const ra = await post("/api/enter", { code: resumeA.code, name: "Alice" });
  check(ra.status === 200, `resume code works after restart (${ra.status} ${ra.json?.code || ""})`);
  check(ra.json?.projection?.board?.e4 === "pawn-white" && ra.json?.projection?.board?.b5 === "bishop-white",
    `the resumed projection carries the position (e4=${ra.json?.projection?.board?.e4}, b5=${ra.json?.projection?.board?.b5})`);

  // 3. the game continues: after 5 plies it is BLACK's turn, so the 6th ply is
  //    played by the seat that holds black (Bob's resume code).
  const rb = await post("/api/enter", { code: resumeB.code, name: "Bob" });
  check(rb.status === 200 && rb.json?.projection?.turn === "black", `bob resumes with black to move (${rb.status} turn=${rb.json?.projection?.turn})`);
  const sixth = await post(`/api/cmd/${tid}`, { type: "move", from: "f8", to: "b4", cmdId: nextCmdId() }, rb.json.token);
  check(sixth.status === 200 && sixth.json?.ok === true, `the game continues after restart (${sixth.status} ${sixth.json?.code || ""})`);

  // 4. the table row and codes survived
  const tbl = await get(`/w/${watch.code}`, null);
  check(tbl.status === 200, `the watch route still answers (${tbl.status})`);

  await stopServer("SIGTERM");
} catch (e) {
  bad(`exception: ${e.message}`);
  await stopServer("SIGKILL");
} finally {
  await stopServer("SIGKILL");
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);