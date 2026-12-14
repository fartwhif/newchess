import "dotenv/config";

import http from "node:http";
import path from "node:path";

import { initDb, prisma } from "./db.js";
import { loadCodeKeys } from "./codes.js";
import { createApp } from "./api.js";
import { defaultLobbyConfig, initLobby } from "./lobby.js";
// Registers the game modules this process can play. Must be imported before any
// request is served: the registry itself (`games/index.ts`) holds nothing until
// a leaf like this one runs.
import "./games/chess.js";
import { startHeartbeat } from "./actors.js";

import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "..", "public");
const port = Number(process.env.PORT ?? 80);

async function main(): Promise<void> {
  // Failures before a single request is served, all loud rather than
  // surprising:
  // - a missing CODE_LOOKUPS_KEY/CODE_SEAL_KEY would otherwise mean a
  //   per-process random key, i.e. every code minted before a restart stops
  //   resolving;
  // - a wrong DATABASE_URL would otherwise fail on the first move instead of at
  //   boot (initDb applies the pragmas and asserts the row shape the queries
  //   assume);
  // - a malformed lifetime/cooldown knob (TABLE_TTL_DAYS, SESSION_IDLE_HOURS,
  //   TOMBSTONE_DAYS, ABANDON_DAYS, NUDGE_COOLDOWN_SECONDS) would otherwise
  //   make its derived constant NaN, and the first use a silent wrong answer
  //   (a 500 create, a forfeit at any absence, a cooldown that never fires)
  //   instead of a refusal at boot. The refusal names the knob and its
  //   REQUIRED shape, never the value found: that value is read from the
  //   environment and may carry whatever the operator's shell had in it, and
  //   a startup error is printed to the console in the clear.
  const ttlDays = Number(process.env.TABLE_TTL_DAYS ?? 30);
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
    throw new Error("TABLE_TTL_DAYS must be a positive number");
  }
  const idleHours = Number(process.env.SESSION_IDLE_HOURS ?? 24);
  if (!Number.isFinite(idleHours) || idleHours <= 0) {
    throw new Error("SESSION_IDLE_HOURS must be a positive number");
  }
  const tombstoneDays = Number(process.env.TOMBSTONE_DAYS ?? 90);
  if (!Number.isFinite(tombstoneDays) || tombstoneDays <= 0) {
    throw new Error("TOMBSTONE_DAYS must be a positive number");
  }
  const abandonDays = Number(process.env.ABANDON_DAYS ?? 7);
  if (!Number.isFinite(abandonDays) || abandonDays <= 0) {
    throw new Error("ABANDON_DAYS must be a positive number");
  }
  const nudgeCooldown = Number(process.env.NUDGE_COOLDOWN_SECONDS ?? 120);
  if (!Number.isFinite(nudgeCooldown) || nudgeCooldown <= 0) {
    throw new Error("NUDGE_COOLDOWN_SECONDS must be a positive number");
  }
  // The quick-match pool's knobs, validated the same loud way: a malformed
  // ready window or clock would otherwise make the pool pair players into a
  // game nobody agreed to. The refusal names the knob, never the value.
  const lobbyReady = Number(process.env.NEWCHESS_LOBBY_READY_SECONDS ?? 10);
  if (!Number.isFinite(lobbyReady) || lobbyReady <= 0) {
    throw new Error("NEWCHESS_LOBBY_READY_SECONDS must be a positive number");
  }
  const lobbyClockMinutes = Number(process.env.NEWCHESS_LOBBY_CLOCK_MINUTES ?? 0);
  if (!Number.isFinite(lobbyClockMinutes) || lobbyClockMinutes < 0) {
    throw new Error("NEWCHESS_LOBBY_CLOCK_MINUTES must be zero or a positive number");
  }
  const lobbyCfg = defaultLobbyConfig();
  lobbyCfg.readyMs = lobbyReady * 1000;
  lobbyCfg.clock =
    lobbyClockMinutes > 0
      ? { wMs: Math.trunc(lobbyClockMinutes * 60_000), bMs: Math.trunc(lobbyClockMinutes * 60_000), perMoveMs: null }
      : null;
  initLobby(lobbyCfg);
  loadCodeKeys();
  await initDb();

  const { app, close, upgrade } = createApp(publicDir);

  // The clock driver (1 s, so a flag lands within a second of the wall clock)
  // and the expiry sweep (60 s). Both are unref'd: they keep nothing alive that
  // a shutdown is waiting for.
  startHeartbeat();

  // `upgrade` is an http.Server event: Express is not a server and never sees
  // the raw connection, so the WebSocket handshake must be attached here or
  // every socket request is answered 404 by the router.
  const server = http.createServer(app);
  server.on("upgrade", upgrade);
  server.listen(port, () => {
    console.log(`newchess listening on 0.0.0.0:${port}`);
  });

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) {
      return;
    }
    closing = true;
    console.log(`${signal}: closing`);
    // Sockets first, then the listener, then the pool. A long-lived SSE or WS
    // would otherwise hold the listener open until its idle timeout.
    close();
    server.close(() => {
      void prisma.$disconnect().finally(() => process.exit(0));
    });
    setTimeout(() => {
      process.exit(0);
    }, 5_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((e: unknown) => {
  console.error(`startup failed: ${(e as Error).stack ?? String(e)}`);
  void prisma.$disconnect().finally(() => process.exit(1));
});
