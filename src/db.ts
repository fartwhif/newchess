import { PrismaClient } from "./generated/prisma/client.js";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

/**
 * The SQLite URL this process must use, with the concurrency knob enforced
 * rather than depended on.
 *
 * What actually serializes a commit is Prisma's BEGIN IMMEDIATE at transaction
 * start (SQLite has no `SELECT … FOR UPDATE` to reach for); an INSERT from
 * another connection while a transaction was open measured 4 136 ms of waiting,
 * released only when that transaction rolled back. Prisma 7's
 * PrismaBetterSqlite3 adapter owns one better-sqlite3 handle, which serializes
 * statements through that handle. The in-memory table actors and the store's
 * guarded seq update remain the concurrency story; there is no Prisma 6
 * `connection_limit` pool knob to configure here.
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
  // better-sqlite3 opens the file at a bare PATH; it does not parse a query
  // string, and a `?connection_limit=1` suffix would be read as part of the file
  // name (Prisma 6's pool knob, meaningless now that the adapter owns one handle).
  // Drop the query and hand back the path. The single-connection guarantee the
  // knob used to carry is structural: better-sqlite3 serializes every statement
  // through its one handle, so no second writer can appear mid-transaction.
  void query;
  return path;
}

// Prisma 7 takes a driver adapter, not a URL: better-sqlite3 opens ONE handle to
// the file and serializes every statement through it, which is the same single-
// connection guarantee `connection_limit=1` gave the Prisma 6 pool - so the knob
// is structural now, not a query parameter. The URL is still validated (and the
// query string dropped, since better-sqlite3 takes a bare path); this instance's
// connection is the one the checks below read through (PRAGMAs are per-connection
// except journal_mode, which is persistent per file).
const adapter = new PrismaBetterSqlite3({ url: sqliteUrl() });
export const prisma = new PrismaClient({ adapter });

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
 * The shape every query in src/store.ts assumes. Asserted at startup because
 * `prisma db push` runs in the entrypoint on every boot and `--accept-data-loss`
 * means a wrong schema is applied, not refused: without these guards a silent
 * push failure shows up as a move that answers "no such table" instead of a
 * container that refuses to start.
 *
 * A freshly `db push`ed file is NOT in WAL mode (it reports journal_mode=delete
 * and stays there after Prisma has connected and disconnected), so WAL is
 * something the app applies, not something the push does. `busy_timeout` is
 * reported as 5000 on Prisma's own connection while an independent handle on the
 * same file reads 0, so everything here is checked through the client that
 * serves the endpoints. `PRAGMA table_info` rows carry BigInt members, so a
 * failure message never JSON.stringifies them - counts come from rows.length.
 */
const SHAPE: { table: string; columns: number; index?: string[] }[] = [
  // The `tables` row names every index the platform's own queries need, because
  // each one is a promise about a read that must not scan: `expiresAt` is the
  // sweep's range scan, `status_expiresAt` is the "which tables are still alive"
  // sweep, and `listed_status_expiresAt` is `GET /api/live` answering the whole
  // directory from ONE indexed query with zero actors resident. A missing index
  // there is not slow-but-correct: it is the DoS the directory was designed to
  // avoid, and a `db push` that silently failed to create it must be caught here.
  { table: "tables", columns: 20, index: ["tables_expiresAt_idx", "tables_status_expiresAt_idx", "tables_listed_status_expiresAt_idx"] },
  { table: "seats", columns: 6 },
  { table: "series", columns: 7 },
  { table: "snapshots", columns: 3 },
  { table: "codes", columns: 12, index: ["codes_tableId_kind_idx"] },
  { table: "events", columns: 7 },
  { table: "commands", columns: 4 },
  { table: "sessions", columns: 8, index: ["sessions_tableId_role_seat_idx"] },
  { table: "outbox", columns: 6, index: ["outbox_tableId_processedAt_idx"] },
];

/** The primary key columns SQLite reports for a table, in key order. */
async function primaryKeyColumns(table: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
    `PRAGMA table_info(${table})`,
  );
  return rows
    .filter((r) => Number(r.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((r) => String(r.name));
}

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

  // Backfill before the shape check. Automatic completion clears `listed`
  // without writing `table.listed`; before this column existed, every finished
  // table was automatically unlisted. Prefer the newest explicit organizer
  // command, then retain finished tables and current live listings.
  await prisma.$executeRawUnsafe(`
    UPDATE tables
    SET includeInSet = COALESCE((
      SELECT json_extract(latest.payload, '$.on')
      FROM events latest
      WHERE latest.streamId = 't:' || tables.id AND latest.type = 'table.listed'
      ORDER BY latest.seq DESC LIMIT 1
    ), (listed OR status = 'finished'))
    WHERE includeInSet IS NULL
  `);

  for (const want of SHAPE) {
    const cols = await prisma.$queryRawUnsafe(`PRAGMA table_info(${want.table})`);
    if (!Array.isArray(cols) || cols.length !== want.columns) {
      throw new Error(
        `${want.table} has ${Array.isArray(cols) ? cols.length : 0} columns, ` +
          `expected ${want.columns}`,
      );
    }
    for (const idx of want.index ?? []) {
      const indexes = await prisma.$queryRawUnsafe(`PRAGMA index_list(${want.table})`);
      const named = Array.isArray(indexes)
        ? indexes.map((i) => String((i as Record<string, unknown>).name))
        : [];
      if (!named.includes(idx)) {
        throw new Error(`${want.table} is missing ${idx} (has: ${named.join(", ") || "none"})`);
      }
    }
  }

  // The three keys the credential model depends on. `codes.lookupHmac` is the
  // only way a code is ever looked up, `sessions.tokenHash` is the only way a
  // token is ever resolved, and `events (streamId, seq)` is what makes a seq
  // collision impossible rather than unlikely. A PRIMARY KEY that Prisma failed
  // to create shows up here, not as a duplicate-seq error mid-series.
  const keys: [string, string[]][] = [
    ["tables", ["id"]],
    ["seats", ["tableId", "seat"]],
    ["series", ["tableId", "gameNo"]],
    ["snapshots", ["streamId", "seq"]],
    ["codes", ["lookupHmac"]],
    ["events", ["streamId", "seq"]],
    ["commands", ["tableId", "cmdId"]],
    ["sessions", ["tokenHash"]],
  ];
  for (const [table, pk] of keys) {
    const have = await primaryKeyColumns(table);
    if (have.join(",") !== pk.join(",")) {
      throw new Error(`${table} primary key is (${have.join(", ") || "none"}), expected (${pk.join(", ")})`);
    }
  }

  // Nothing here relies on a schema constraint: every read of a child row names
  // its parent, and a table's actor is the only writer for its rows, so a stale
  // join is impossible by construction. SQLite defaults foreign_keys OFF and it
  // is left alone deliberately - switching it on later would silently change
  // what sweeping an expired table deletes.
}
