import { PrismaClient } from "@prisma/client";

/**
 * The SQLite URL this process must use, with the concurrency knob enforced rather than
 * depended on.
 *
 * What actually serializes a version-chain append is Prisma's BEGIN IMMEDIATE at
 * transaction start (SQLite has no `SELECT … FOR UPDATE` to reach for); an INSERT from
 * another connection while a transaction was open measured 4 136 ms of waiting, released
 * only when that transaction rolled back. `connection_limit=1` is the belt to that brace:
 * this process then owns a single connection, so a request cannot pick up a second session
 * mid-transaction. Measured directly - under WAL (where a read needs no write lock) a read
 * issued while a 700 ms transaction was open waited 551 ms on the capped pool, and 0 ms on
 * a client without the limit.
 *
 * Enforcing it in code rather than relying on the env string also means a DATABASE_URL that
 * simply omits the query parameter cannot silently downgrade to Prisma's default pool.
 */
function sqliteUrl(): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    throw new Error("DATABASE_URL is not set (expected file:/data/game.db)");
  }
  if (!raw.startsWith("file:")) {
    throw new Error(`DATABASE_URL must be a file: URL on SQLite (got ${raw.split("?")[0]})`);
  }
  const [path, query = ""] = raw.slice("file:".length).split("?");
  if (!path) {
    throw new Error(`DATABASE_URL names no file (got ${raw})`);
  }
  const params = query.split("&").filter(Boolean).filter((p) => !p.startsWith("connection_limit="));
  params.push("connection_limit=1");
  return `file:${path}?${params.join("&")}`;
}

// Prisma reads DATABASE_URL itself when no datasourceUrl is given; passing ours is what
// makes connection_limit=1 certain, and this instance's connection is the one the checks
// below read through (PRAGMAs are per-connection except journal_mode, which is persistent
// per file).
export const prisma = new PrismaClient({ datasourceUrl: sqliteUrl() });

/** Run a PRAGMA that answers a row, returning that row. */
async function pragmaRow(sql: string): Promise<Record<string, unknown> | undefined> {
  const rows = await prisma.$queryRawUnsafe(sql);
  return Array.isArray(rows) ? (rows[0] as Record<string, unknown>) : undefined;
}

/** Run a PRAGMA that answers nothing. */
async function pragma(sql: string): Promise<void> {
  await prisma.$executeRawUnsafe(sql);
}

/**
 * Apply and then verify the SQLite settings the version-chain writes depend on.
 *
 * A freshly `db push`ed file is NOT in WAL mode - it reports `journal_mode = delete` and
 * stays there after Prisma has connected and disconnected - so WAL is something the app
 * applies, not something the schema push does. Under the `delete` rollback journal a
 * concurrent reader is blocked for the whole length of a write, which is what this switch
 * exists to remove; asserting `wal` without having set it would be a startup crash on a
 * new volume, not a guard.
 *
 * `busy_timeout` is reported as 5000 on Prisma's own connection (its default) while an
 * independent handle on the same file reads 0, so these are checked through the same
 * client that serves the endpoints.
 *
 * `PRAGMA table_info`/`index_list` rows come back with BigInt members, so a failure
 * message never JSON.stringifies them - counts come from `rows.length`.
 */
export async function initDb(): Promise<void> {
  await pragmaRow("PRAGMA journal_mode = WAL");
  await pragmaRow("PRAGMA busy_timeout = 5000");
  await pragma("PRAGMA synchronous = NORMAL");

  const journal = await pragmaRow("PRAGMA journal_mode");
  if (String(journal?.journal_mode).toLowerCase() !== "wal") {
    throw new Error(`game.db is not in WAL mode (journal_mode=${String(journal?.journal_mode)})`);
  }
  const busy = await pragmaRow("PRAGMA busy_timeout");
  if (Number(busy?.timeout) < 5000) {
    throw new Error(`game.db busy_timeout is ${String(busy?.timeout)}, expected >= 5000`);
  }

  // Both tables must still be id + 64 squares + stageId, or a query that builds its row
  // from constants.ts is reading a schema the server was not written against.
  for (const table of ["board", "boarddetail"]) {
    const cols = await prisma.$queryRawUnsafe(`PRAGMA table_info(${table})`);
    if (!Array.isArray(cols) || cols.length !== 66) {
      throw new Error(`${table} has ${Array.isArray(cols) ? cols.length : 0} columns, expected 66`);
    }
  }

  // boarddetail grows one row per move forever and is read by stageId equality on every
  // move and every op=board; this index is what keeps those reads off a full scan.
  const indexes = await prisma.$queryRawUnsafe("PRAGMA index_list(boarddetail)");
  const named = Array.isArray(indexes) ? indexes.map((i) => String((i as Record<string, unknown>).name)) : [];
  if (!named.includes("boarddetail_stageId_idx")) {
    throw new Error(`boarddetail is missing boarddetail_stageId_idx (has: ${named.join(", ") || "none"})`);
  }
}
