// Direct probe of hiding.ts's contract: the monotone memos, the recordGameEnd
// override, and redactRows' copy-on-write. This is the layer verify.sh and the
// api suite only reach indirectly, and the one place a wrong answer would leak a
// dark game's hidden squares to a reader who should not have them yet.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
const REPO = process.env.NEWCHESS_REPO || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(REPO + "/");
const req = createRequire(REPO + "/");

// dist/db.js builds its PrismaClient at import time and reads DATABASE_URL then,
// so the scratch database and the code keys must be in the environment BEFORE the
// first dist import. The harness owns a throwaway file (it never touches a live
// database); DATABASE_URL from the environment wins when a developer sets one.
const scratch = !process.env.DATABASE_URL;
const dbPath = process.env.DATABASE_URL || `file:${os.tmpdir()}/newchess-hiding-${process.pid}.db`;
if (scratch) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const f = dbPath.replace(/^file:/, "") + suffix;
    if (fs.existsSync(f)) fs.rmSync(f);
  }
  const { execFileSync } = await import("node:child_process");
  execFileSync(`${REPO}/node_modules/.bin/prisma`, ["db", "push", "--accept-data-loss"], {
    cwd: REPO, stdio: "pipe",
    env: { ...process.env, DATABASE_URL: dbPath, PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: "yes - throwaway hiding-contract db" },
  });
}
process.env.DATABASE_URL = dbPath;
process.env.CODE_LOOKUPS_KEY ??= "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
process.env.CODE_SEAL_KEY ??= "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

await import(path.join(REPO, "dist/games/chess.js"));   // registers the chess module into the registry
const hiding = await import(path.join(REPO, "dist/hiding.js"));
const games = await import(path.join(REPO, "dist/games/index.js"));

let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));

// ---- redactRows is pure and dependency-free: test it first
{
  const rows = [
    { seq: 1, payload: { from: "e2", to: "e4", posKey: "abc", san: "e4" } },
    { seq: 2, payload: { from: "e7", to: "e5", posKey: "def" } },
  ];
  const out = hiding.redactRows(rows, new Set(["posKey"]));
  check(out !== rows, "redactRows returns a NEW array, not the same one");
  check(out[0] !== rows[0], "and a NEW payload object for the rows it touched");
  check(out[0].payload.posKey === null, "the withheld key is null, not deleted");
  check("posKey" in out[0].payload, "the key is still present (null, not absent)");
  check(out[0].payload.san === "e4" && out[0].payload.from === "e2", "the other keys survive");
  check(out[1].payload.posKey === null, "both rows redacted");
  // pass-through
  const same = hiding.redactRows(rows, null);
  check(same === rows, "a null key set is a pass-through (same array, no copies)");
  // a row carrying none of the keys keeps its object
  const rows2 = [{ seq: 1, payload: { a: 1 } }];
  const out2 = hiding.redactRows(rows2, new Set(["posKey"]));
  check(out2[0] === rows2[0], "a row with none of the keys keeps the object it came with");
}

// ---- hidingFor: the fields answer is the module's, per variant
{
  const std = hiding.hidingFor({ id: "AAAAAAAA", gameId: "chess", variant: "standard" });
  check(std.fields === null, "a standard table hides nothing (fields === null)");
  const dark = hiding.hidingFor({ id: "BBBBBBBB", gameId: "chess", variant: "dark" });
  check(dark.fields !== null, "a dark table hides something");
  check(!dark.fields.has("start"), "and `start` is the platform's key, never the module's");
  // a module that named `start` as hidden must be refused when its handle is built
  let threw = false;
  try {
    games.registerModule({
      id: "bad", variants: { standard: "S" },
      hidesInformation: () => true,
      hiddenLogFields: () => ["start"],
      init: () => ({}), view: () => ({}), fold: () => ({}),
    });
    hiding.hidingFor({ id: "CCCCCCCC", gameId: "bad", variant: "standard" });
  } catch (e) { threw = /names "start"/.test(String(e.message)); }
  check(threw, "a module naming `start` as hidden is refused by hidingFor's guard");
}

// ---- the memo contract, driven against a real DB-backed table
// (hidingFor's row questions read the store, so this needs the DB up)
const { PrismaClient } = await import(path.join(REPO, "dist/generated/prisma/client.js"));
const { PrismaBetterSqlite3 } = await import("@prisma/adapter-better-sqlite3");
const store = await import(path.join(REPO, "dist/store.js"));
const db = await import(path.join(REPO, "dist/db.js"));



async function main() {
  const adapter = new PrismaBetterSqlite3({ url: dbPath.replace(/^file:/, "") });
  const prisma = new PrismaClient({ adapter });
  // a dark table with a non-standard start, mid-game
  const tableId = `DARK${String(Date.now()).slice(-6)}${process.pid % 100}`;
  const now = BigInt(Date.now());
  await prisma.table.create({
    data: {
      id: tableId, name: "dark test", gameId: "chess", variant: "dark",
      status: "live", format: "single", seriesLen: 1, sides: "fixed",
      config: "{}", pending: "[]", listed: false,
      expiresAt: now + 3600000n, createdAt: now, lastPlayerAt: now, seq: 1,
    },
  });
  // seq 1: table.created carrying the start
  await prisma.event.create({
    data: { streamId: `t:${tableId}`, seq: 1, ts: Date.now(), actor: "server", type: "table.created",
      payload: JSON.stringify({ start: "k7/8/8/8/8/8/8/4K3 w - - 0 1" }), cmdId: null },
  });

  const h = hiding.hidingFor({ id: tableId, gameId: "chess", variant: "dark" });

  // startIsSecret: live + non-standard start + no game ended yet => secret
  check(await h.startIsSecret("live") === true, "a live dark table's start is secret before any game ends");
  check(await h.startIsSecret("finished") === false, "a finished table's start is not secret");
  check(await h.startIsSecret("expired") === false, "an expired table's start is not secret");
  // keysForTable withholds exactly `start` while secret
  const tk = await h.keysForTable("live");
  check(tk instanceof Set && tk.has("start") && tk.size === 1, `keysForTable while live = {start} (${tk && [...tk]})`);
  check(await h.keysForTable("finished") === null, "keysForTable on a finished table is null (whole rows)");
  // keysForGame: dark + game not ended => the module's fields
  const gk = await h.keysForGame("live", 0);
  check(gk !== null && gk.size > 0, `keysForGame on a running dark game hides the module's fields (${gk && gk.size})`);
  check(await h.keysForGame("finished", 0) === null, "keysForGame on a finished table is null");
  // gameIsFinal
  check(await h.gameIsFinal("finished", 0) === true, "gameIsFinal is true on a finished table");
  check(await h.gameIsFinal("live", 0) === false, "gameIsFinal is false on a live table's running game");

  // recordGameEnd flips the memo WITHOUT a DB write: the commit that wrote the
  // game.ended row is the only thing that can make it true, and it says so in the
  // same turn. A handle that asked gameEnded(0) a ply earlier must now answer true.
  check(await h.gameEnded(0) === false, "gameEnded(0) is false before the game ends");
  h.recordGameEnd(0);
  check(await h.gameEnded(0) === true, "recordGameEnd(0) makes gameEnded(0) true without a row");
  check(await h.playedOneGame() === true, "and recordGameEnd makes playedOneGame true too");
  // and the start goes public the moment one game has had its last word
  check(await h.startIsSecret("live") === false, "the start is public once one game has ended");
  check(await h.keysForTable("live") === null, "so keysForTable is null even while the table is still live");

  await prisma.$disconnect();
}

main().then(() => {
  if (scratch) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = dbPath.replace(/^file:/, "") + suffix;
      if (fs.existsSync(f)) fs.rmSync(f);
    }
  }
  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}).catch((e) => { console.error("probe failed:", e.message); process.exit(2); });