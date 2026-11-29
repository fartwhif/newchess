import "dotenv/config";

import path from "node:path";

import express from "express";

import { prisma, initDb } from "./db";
import { defaultBoard } from "./constants";
import { makeId } from "./ids";
import { listenerRouter } from "./listener";

const publicDir = path.join(__dirname, "..", "public");
const port = Number(process.env.PORT ?? 80);

async function main(): Promise<void> {
  // Applies journal_mode=busy_timeout=synchronous pragmas and verifies the two tables and
  // the stageId index are the shape the queries assume, so a wrong DATABASE_URL fails here
  // rather than on the first move.
  await initDb();

  // Idempotent: the empty-database branches (op=current's empty 200, op=move/board's 503)
  // stay reachable in code but never fire in practice.
  if ((await prisma.board.count()) === 0) {
    const stageId = makeId(6);
    await prisma.board.create({ data: defaultBoard(stageId) });
    console.log(`board seeded (empty database) stageId=${stageId}`);
  }

  const app = express();

  // The client addresses ./listener.php?op=…, so the router is mounted under that exact
  // path; ./about.php is what the bundle's "About" button navigates to.
  app.use("/listener.php", listenerRouter);
  app.get("/about.php", (_req, res) => {
    res.type("text/html").sendFile(path.join(publicDir, "about.html"));
  });
  app.get("/health", (_req, res) => {
    res.type("text/plain").send("ok");
  });

  // Static LAST, which is what makes the reachability contract hold: every real asset is
  // served, while /nope and /listener.php.bak fall through every handler to Express's 404.
  // (The unknown-op 200 fall-through is scoped inside the /listener.php router.)
  app.use(express.static(publicDir, { index: "index.html" }));

  app.listen(port, () => {
    console.log(`newchess listening on 0.0.0.0:${port}`);
  });
}

main().catch((e: unknown) => {
  console.error(`startup failed: ${(e as Error).stack ?? String(e)}`);
  void prisma.$disconnect().finally(() => process.exit(1));
});
