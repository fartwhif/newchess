import { Prisma, type Table, type Seat, type Series, type Code, type Command, type Session } from "./generated/prisma/client.js";

import { prisma } from "./db.js";
import { hmacLookup, sealCode, unsealCode, type CodeKind } from "./codes.js";

/**
 * The only thing in this process that talks to Prisma. Everything above it
 * (actors, the game module, the transports) passes plain objects through here,
 * which is what keeps the single-writer rule enforceable in one place: a seq is
 * only ever assigned by `commitCommand`, and only by a writer whose in-memory
 * belief about the next free seq is *checked against the row* inside the same
 * transaction.
 *
 * Two facts measured in this repo drive the design (see README):
 * - `BEGIN IMMEDIATE` is what serializes a commit. SQLite has no
 *   `SELECT … FOR UPDATE`; a rival INSERT against an open transaction measured
 *   4 136 ms of waiting, released only by that transaction's rollback.
 * - The single-handle adapter in `src/db.ts` does not serialize; it buys
 *   read latency and it keeps one process the only writer, so an actor's
 *   in-memory queue plus this seq guard is the whole concurrency story.
 */

/** The row shapes, named here so a consumer never has to reach through a helper
 *  to describe what a table or a code looks like. These are the columns and
 *  nothing more; only this module queries them. `undefined` is the argument that
 *  means "the plain row": Prisma's `GetPayload` yields `never` for a `never`
 *  argument, which then makes every use of a row a type error. */
/** Distributive: a `bigint` column becomes `number`, a `bigint | null` column
 *  becomes `number | null`, and every other column keeps its own type. */
type MsValue<V> = V extends bigint ? number : V;
type RawRow<T> = { [K in keyof T]: MsValue<T[K]> };

/** Every instant column is BigInt (epoch ms is over 2^31 since 2038, and is
 *  over it today for a `createdAt` stamped now), and Prisma hands those back as
 *  `bigint`. Everything above this module does arithmetic in plain numbers, so
 *  the conversion happens here, once, on the way out of the row read. */
function plain<T extends object>(row: T): RawRow<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === "bigint" ? Number(v) : v;
  }
  return out as RawRow<T>;
}

function plainRows<T extends object>(rows: T[]): RawRow<T>[] {
  return rows.map(plain);
}

export type TableRow = RawRow<Table>;
export type SeatRow = RawRow<Seat>;
export type SeriesRow = RawRow<Series>;
export type CodeRow = RawRow<Code>;
export type CommandRow = RawRow<Command>;
export type SessionRow = RawRow<Session>;

/** An event as the caller wants it written: `seq` and `ts` are assigned here. */
export interface NewEvent {
  actor: string;
  type: string;
  payload: unknown;
}

/** An event as it reads back out of the log. `payload` is parsed JSON. */
export interface EventRow {
  seq: number;
  ts: number;
  actor: string;
  type: string;
  payload: unknown;
  cmdId: string | null;
}

/** A committed command, as the caller needs it to ack and to fan out. */
export interface CommitResult {
  /** The seq of the LAST event this command wrote (or, on a replay, wrote). */
  seq: number;
  events: EventRow[];
  /** True when this call found an existing `cmdId` and changed nothing. */
  replayed: boolean;
  /** The ack stored for this cmdId (identical on the original and every replay). */
  ack: string;
}

/**
 * The writer's `expectedSeq` did not match the row: somebody else appended
 * first. The actor turns this into a 409 and re-reads the stream, which is why
 * it is a distinct error and not just "the insert failed".
 */
export class SeqConflict extends Error {
  constructor(streamId: string, expected: number, found: number | null) {
    super(
      `stream ${streamId} expected next seq ${expected}, ` +
        `found ${found === null ? "no counter row" : found}`,
    );
    this.name = "SeqConflict";
  }
}

/** No such table / series row. */
export class NotFound extends Error {
  constructor(what: string) {
    super(`no such ${what}`);
    this.name = "NotFound";
  }
}

const DAY_MS = 86_400_000;

/** Stream ids: `t:<tableId>` for the table, `g:<tableId>-<gameNo>` for a game. */
export function tableStream(tableId: string): string {
  return `t:${tableId}`;
}

export function gameStream(tableId: string, gameNo: number): string {
  return `g:${tableId}-${gameNo}`;
}

export function parseStream(streamId: string): { tableId: string; gameNo: number | null } {
  const m = /^([tg]):([0-9A-Z]{8})(?:-(\d+))?$/.exec(streamId);
  // A `g:` id with no suffix is not a table stream: read as one it would take
  // the TABLE's seq counter for a game, so a bad id built anywhere upstream
  // fails here instead of corrupting a stream's numbering. A `t:` id that
  // carries a game suffix is harmless and still accepted.
  if (!m || (m[1] === "g" && m[3] === undefined)) {
    throw new Error(`malformed stream id: ${streamId}`);
  }
  return { tableId: m[2], gameNo: m[3] === undefined ? null : Number(m[3]) };
}

function toEventRow(r: {
  seq: number;
  ts: bigint | number;
  actor: string;
  type: string;
  payload: string;
  cmdId: string | null;
}): EventRow {
  let payload: unknown = null;
  try {
    payload = JSON.parse(r.payload);
  } catch {
    payload = r.payload; // never lose a row to one bad field
  }
  return { seq: r.seq, ts: Number(r.ts), actor: r.actor, type: r.type, payload, cmdId: r.cmdId };
}

/** The counter row a stream's seq lives in, or null when the stream has none. */
async function counterSeq(streamId: string): Promise<number | null> {
  const { tableId, gameNo } = parseStream(streamId);
  if (gameNo === null) {
    const row = await prisma.table.findUnique({
      where: { id: tableId },
      select: { seq: true },
    });
    return row?.seq ?? null;
  }
  const row = await prisma.series.findUnique({
    where: { tableId_gameNo: { tableId, gameNo } },
    select: { seq: true },
  });
  return row?.seq ?? null;
}

/** The next free seq a stream would get, for an actor loading it into memory. */
export async function headSeq(streamId: string): Promise<number> {
  const seq = await counterSeq(streamId);
  if (seq === null) {
    throw new NotFound(`stream ${streamId}`);
  }
  return seq;
}

export interface CommitOptions {
  tableId: string;
  streamId: string;
  /** NULL for events no client command caused (server ticks, presence sweeps). */
  cmdId: string | null;
  /** The next-free seq the writer believes in. Checked, not trusted. */
  expectedSeq: number;
  events: NewEvent[];
  /**
   * The ack body to store for `cmdId`. A command that spans two streams
   * (a mating move, an accepted `endSeries`, a `ready` that starts the next
   * game) does not know its own final body yet at this moment - the tail it
   * will commit on the table stream has no seq until it is written - so what is
   * stored here is the best answer available now and `settleAck` replaces it
   * with the delivered one. A command whose whole effect is this one commit is
   * already exact, and `settleAck` writes the same bytes it did.
   *
   * Two things the body MUST carry, because a retry reads this column back verbatim and
   * answers a person from it: the log's WHOLE rows (never a rendering of them - a stored
   * rendering freezes what a hiding variant was saying at commit time into a record that
   * outlives the game, and then a retry disagrees with a read of the same seqs), and the
   * `gameNo` those rows were answered against, which is what the actor renders them with
   * on a retry. `src/actors.ts`'s `ackKeys` is the consumer; `docs/spec-gap.md` #23.
   */
  ack: unknown;
  /**
   * For a game stream: the envelope to stamp on the series row, and the game
   * number, so the state and the events it describes commit together (the
   * schema's one JSON-column rule). A fresh game's first command creates the
   * series row with this state. `result` lands only on the commit that ends
   * the game, which is why it is optional here and COALESCE'd below.
   */
  game?: {
    gameNo: number;
    state: string;
    startedAt?: number | null;
    endedAt?: number | null;
    result?: string | null;
  };
  /**
   * For the table stream: the table's STATUS, written in the same guarded UPDATE
   * as the rows. A caller that knows a commit changes the table's phase says so
   * here (`afterGameEnd` -> `intermission`, `maybeStartGame` -> `live`) rather
   * than through a separate status update, because a crash between the two
   * writes would leave a row claiming a phase the stream never entered - and the
   * directory reads this column, so the lie would be published. The key absent
   * leaves the column alone; this is the table-stream shape only, exactly as
   * `pending` and `listed` are.
   */
  status?: string;
  /**
   * For the table stream: write the live-list columns in the SAME transaction as the
   * `table.listed` row. A flag that lives only in a column and a row that lives only
   * in the log can disagree after a crash between the two writes, and the directory
   * reads the column while a reader of the log reads the row; committing them together
   * is what makes them one fact rather than two things that must be kept in step.
   */
  listed?: { on: boolean; at: number; /** Feed inclusion; absent for automatic completion. */ include?: boolean | null };
  /**
   * For the table stream: the series envelope to stamp on the SAME row the events are
   * appended to, in this transaction. The envelope is what says which game of the
   * series is in play, who won which, whether an offer is open and who is away - so a
   * commit that appends `game.ended` but dies before the envelope write leaves the log
   * and the row telling different stories, and a table whose log ends game 1 while its
   * envelope never recorded game 1 has lost that result for every later derivation
   * (`winsOf`, `finishSeries`). Writing it here rather than after the commit returns is
   * what makes the schema's comment about `tables.pending` a fact instead of an intent.
   * A commit that is refused (a `SeqConflict`) writes neither, which is the other half
   * of the same guarantee.
   */
  pending?: unknown;
}

/**
 * Append one command's events, in one transaction, and return its seq.
 *
 * Idempotency is the first statement, not a pre-check outside the transaction:
 * a retry of a committed `cmdId` reads the stored ack and writes nothing, so a
 * client that lost the ack can retry with the same `cmdId` and get the same
 * body without producing a second move.
 *
 * The seq guard is an UPDATE with the old value in its WHERE clause. Two writers
 * holding the same `expectedSeq` cannot both advance the counter; the loser
 * sees 0 rows changed and gets `SeqConflict` (which is also the answer when the
 * counter row is missing entirely, e.g. a game whose series row was never
 * created).
 */
export async function commitCommand(opts: CommitOptions): Promise<CommitResult> {
  const ts = Math.trunc(Date.now());
  const k = opts.events.length;
  if (k === 0) {
    throw new Error("commitCommand needs at least one event");
  }
  const lastSeq = opts.expectedSeq + k - 1;

  try {
    return await prisma.$transaction(async (tx) => {
      if (opts.cmdId !== null) {
        const seen = await tx.command.findUnique({
          where: { tableId_cmdId: { tableId: opts.tableId, cmdId: opts.cmdId } },
        });
        if (seen) {
          const rows = await tx.event.findMany({
            where: { streamId: opts.streamId, cmdId: opts.cmdId },
            orderBy: { seq: "asc" },
          });
          return {
            seq: seen.seq,
            events: rows.map(toEventRow),
            replayed: true,
            ack: seen.ack,
          };
        }
      }

      // A game stream needs its series row before anything can be appended to
      // it, and the row is created with the state this command produces, so the
      // first command of a game both opens the stream and seeds it.
      if (opts.game) {
        const { gameNo, state } = opts.game;
        const existing = await tx.series.findUnique({
          where: { tableId_gameNo: { tableId: opts.tableId, gameNo } },
        });
        if (!existing) {
          await tx.series.create({
            data: {
              tableId: opts.tableId,
              gameNo,
              state,
              seq: opts.expectedSeq + k,
              startedAt: opts.game.startedAt ?? ts,
              endedAt: opts.game.endedAt ?? null,
              result: opts.game.result ?? null,
            },
          });
        } else {
          const moved = await tx.$executeRaw`UPDATE series SET seq = ${opts.expectedSeq + k},
            state = ${state},
            startedAt = COALESCE(startedAt, ${opts.game.startedAt ?? ts}),
            endedAt = COALESCE(${opts.game.endedAt ?? null}, endedAt),
            result = COALESCE(${opts.game.result ?? null}, result)
            WHERE tableId = ${opts.tableId} AND gameNo = ${gameNo} AND seq = ${opts.expectedSeq}`;
          if (moved !== 1) {
            throw new SeqConflict(opts.streamId, opts.expectedSeq, existing.seq);
          }
        }
      } else {
        // One guarded UPDATE carries the counter, the envelope, the list columns
        // and the status, so a table-stream commit cannot half-land: the seq guard
        // is the WHERE clause, and everything the commit decides moves with it or
        // not at all.
        const moved = await tx.table.updateMany({
          where: { id: opts.tableId, seq: opts.expectedSeq },
          data: {
            seq: opts.expectedSeq + k,
            ...(opts.pending === undefined
              ? {}
              : { pending: typeof opts.pending === "string" ? opts.pending : JSON.stringify(opts.pending) }),
            ...(opts.listed
              ? {
                  listed: opts.listed.on,
                  listedAt: opts.listed.on ? BigInt(Math.trunc(opts.listed.at)) : null,
                  // Automatic completion changes only `listed`; an explicit
                  // organizer command also changes feed inclusion.
                  ...(opts.listed.include === undefined ? {} : { includeInSet: opts.listed.include }),
                }
              : {}),
            ...(opts.status === undefined ? {} : { status: opts.status }),
          },
        });
        if (moved.count !== 1) {
          const row = await tx.table.findUnique({
            where: { id: opts.tableId },
            select: { seq: true },
          });
          throw new SeqConflict(opts.streamId, opts.expectedSeq, row?.seq ?? null);
        }
      }

      // `createManyAndReturn` offers no ordering option on this Prisma version,
      // and fan-out has to happen in seq order, so the order is imposed here
      // rather than assumed.
      const written = (
        await tx.event.createManyAndReturn({
          data: opts.events.map((e, i) => ({
            streamId: opts.streamId,
            seq: opts.expectedSeq + i,
            ts,
            actor: e.actor,
            type: e.type,
            payload: JSON.stringify(e.payload ?? {}),
            cmdId: opts.cmdId,
          })),
        })
      )
        .map(toEventRow)
        .sort((a, b) => a.seq - b.seq);
      if (opts.cmdId !== null) {
        await tx.command.create({
          data: {
            tableId: opts.tableId,
            cmdId: opts.cmdId,
            seq: lastSeq,
            ack: JSON.stringify(opts.ack ?? {}),
          },
        });
      }

      return {
        seq: lastSeq,
        events: written,
        replayed: false,
        ack: JSON.stringify(opts.ack ?? {}),
      };
    });
  } catch (err) {
    // A seq collision is the PRIMARY KEY story too (two processes that somehow
    // both hold the same counter): report it as the conflict it is.
    const e = err as { code?: string };
    if (err instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      throw new SeqConflict(opts.streamId, opts.expectedSeq, await counterSeq(opts.streamId));
    }
    throw e;
  }
}

/** Events no client command caused: clock ticks, presence, expiry sweeps. */
export async function appendEvents(
  tableId: string,
  streamId: string,
  expectedSeq: number,
  events: NewEvent[],
  game?: {
    gameNo: number;
    state: string;
    startedAt?: number | null;
    endedAt?: number | null;
    result?: string | null;
  },
): Promise<CommitResult> {
  return commitCommand({ tableId, streamId, cmdId: null, expectedSeq, events, ack: null, game });
}

/** Read a range of one stream, inclusive, ascending. */
export async function readEvents(streamId: string, from: number, to: number): Promise<EventRow[]> {
  const rows = await prisma.event.findMany({
    where: { streamId, seq: { gte: from, lte: to } },
    orderBy: { seq: "asc" },
  });
  return rows.map(toEventRow);
}

/** Events from `from` to the current head. */
export async function readEventsFrom(streamId: string, from: number): Promise<EventRow[]> {
  const head = await headSeq(streamId);
  return from >= head ? [] : readEvents(streamId, from, head - 1);
}

/** The highest seq already written on a stream (0 when it is empty). */
export async function lastWrittenSeq(streamId: string): Promise<number> {
  const row = await prisma.event.findFirst({
    where: { streamId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  return row?.seq ?? 0;
}

// ---------------------------------------------------------------- snapshots

/**
 * Snapshots are a fold shortcut, never the truth: the log is the truth. The
 * caller folds from the newest snapshot at or below `seq`, so a rewind costs at
 * most 50 folds no matter how long the game is.
 */
export async function saveSnapshot(
  streamId: string,
  seq: number,
  state: string,
): Promise<void> {
  await prisma.snapshot.upsert({
    where: { streamId_seq: { streamId, seq } },
    create: { streamId, seq, state },
    update: { state },
  });
}

/** The newest snapshot at or below `seq`, or null (fold from the start). */
export async function loadSnapshot(
  streamId: string,
  seq: number,
): Promise<{ seq: number; state: string } | null> {
  const row = await prisma.snapshot.findFirst({
    where: { streamId, seq: { lte: seq } },
    orderBy: { seq: "desc" },
    select: { seq: true, state: true },
  });
  return row ? { seq: row.seq, state: row.state } : null;
}

// ------------------------------------------------------------------ tables

export interface NewTable {
  id: string;
  name: string;
  gameId: string;
  variant: string;
  config: unknown;
  status: string;
  format: string;
  seriesLen: number;
  sides: string;
  clockWMs: number | null;
  clockBMs: number | null;
  /** The per-move budget in ms, or null when the table set no deadline. A table may
   *  set a deadline with no bank, so this column is not an addon to the other two. */
  clockPMs: number | null;
  expiresAt: number;
  /** Codes to mint in the same transaction, already sealed. */
  codes: { kind: CodeKind; canon: string; seat: number | null; maxUses: number }[];
  /**
   * Whether the table starts ON the live-now list. A table is listed the moment it
   * is made: the directory is the one way onto a table somebody has not handed you a
   * code for, so a table that is not on it is a table nobody can find, and the
   * organizer's checkbox is how a table comes OFF rather than how it goes on.
   * Omitted means listed - every caller that makes a table wants it findable.
   */
  listed?: boolean;
}

/**
 * A table and everything that makes it joinable, in one transaction: a table a
 * client could never enter (row with no codes) is the failure mode this avoids,
 * and `lastPlayerAt` starts at creation so a table nobody joins yet still has a
 * real expiry to be shown.
 */
export async function createTable(t: NewTable): Promise<void> {
  const now = Math.trunc(Date.now());
  await prisma.$transaction(async (tx) => {
    await tx.table.create({
      data: {
        id: t.id,
        name: t.name,
        gameId: t.gameId,
        variant: t.variant,
        config: JSON.stringify(t.config ?? {}),
        status: t.status,
        seq: 1,
        format: t.format,
        seriesLen: t.seriesLen,
        sides: t.sides,
        clockWMs: t.clockWMs,
        clockBMs: t.clockBMs,
        // `== null`, not `=== null`: a plain-JS caller that omits the key means "no
        // per-move pace" exactly as one that names null does, and `Math.trunc(undefined)`
        // is NaN, which `BigInt` refuses with a RangeError that names neither the key nor
        // the caller. The store suite is plain JS over `dist/`, so the type that makes the
        // key required is not a check that runs there.
        clockPMs: t.clockPMs == null ? null : BigInt(Math.trunc(t.clockPMs)),
        createdAt: now,
        lastPlayerAt: now,
        expiresAt: t.expiresAt,
        // Stamped here rather than by a second write, for the same reason the seats
        // and the codes are: a table that exists and is not on the list is a table
        // nobody can find, and the two writes would let a crash between them make
        // that the state a reader sees.
        listed: t.listed === false ? false : true,
        listedAt: t.listed === false ? null : BigInt(now),
        includeInSet: t.listed !== false,
      },
    });
    await tx.seat.createMany({
      data: [
        { tableId: t.id, seat: 0, generation: 1 },
        { tableId: t.id, seat: 1, generation: 1 },
      ],
    });
    for (const c of t.codes) {
      await tx.code.create({
        data: {
          lookupHmac: hmacLookup(c.canon),
          tableId: t.id,
          kind: c.kind,
          seat: c.seat,
          gameNo: null,
          generation: 1,
          sealedCode: sealCode(c.canon),
          maxUses: c.maxUses,
          uses: 0,
          expiresAt: null,
        },
      });
    }
  });
}

/**
 * Sweep tables whose sliding TTL has run out: their whole log goes, and a
 * tombstone stays behind for `tombstoneDays` so an old code answers "expired"
 * instead of "unknown". Tombstones older than that are dropped along with their
 * code rows, at which point the answer is "unknown" again - which is honest, the
 * table is gone.
 *
 * Only a player action slides `expiresAt` (see `markPlayerActive`), so this
 * deletes nothing a live player was still using.
 *
 * Two things this sweep got wrong the first time, both load-bearing:
 * - it deleted the table's `codes` rows, so `actorForCode` found no row at all
 *   and every code on an aged table answered "unknown" - collapsing the very
 *   distinction the tombstone exists to make, and making "expired" unreachable
 *   except by the pre-sweep window. The code rows are what survive, so the door
 *   can name the reason; everything else about the table goes.
 * - it excluded `finished` tables, so a completed series was never tombstoned:
 *   its log, seats and series rows outlived every unread table's and nothing
 *   ever pruned them. A finished table whose TTL has run out is exactly as
 *   unreadable as an unfinished one (the sweep clears the envelope either way),
 *   so it is tombstoned under the same status and the same answer.
 */
export async function sweepExpired(
  tombstoneDays = 90,
): Promise<{ expired: string[]; dropped: string[] }> {
  const now = Math.trunc(Date.now());
  const expired: string[] = [];
  const dropped: string[] = [];

  const live = await prisma.table.findMany({
    where: { status: { notIn: ["expired", "cancelled"] }, expiresAt: { lt: now } },
    select: { id: true },
    take: 50,
  });
  for (const t of live) {
    // Both stream shapes, not just the table's. The filter used to be
    // `startsWith("t:" + id)`, which cannot match a game stream id
    // (`g:<id>-<n>`), so every swept table kept its game events and game
    // snapshots forever while its series rows were deleted - the rows that
    // hold the whole point of the log survived the sweep designed to drop them.
    const streams = await prisma.event.findMany({
      where: {
        OR: [
          { streamId: { startsWith: `t:${t.id}` } },
          { streamId: { startsWith: `g:${t.id}-` } },
        ],
      },
      select: { streamId: true },
      distinct: ["streamId"],
    });
    await prisma.$transaction(async (tx) => {
      for (const s of streams) {
        await tx.event.deleteMany({ where: { streamId: s.streamId } });
        await tx.snapshot.deleteMany({ where: { streamId: s.streamId } });
      }
      await tx.command.deleteMany({ where: { tableId: t.id } });
      await tx.session.deleteMany({ where: { tableId: t.id } });
      // The codes stay: they are the only thing that still answers a question.
      await tx.seat.deleteMany({ where: { tableId: t.id } });
      await tx.series.deleteMany({ where: { tableId: t.id } });
      await tx.table.update({
        where: { id: t.id },
        // A tombstone is off the live list by definition, and clearing `listed` in
        // the same write is what makes "expired tables are not listed" a property of
        // this row rather than of the list query remembering to filter on status.
        data: {
          status: "expired",
          pending: "[]",
          listed: false,
          listedAt: null,
          expiresAt: now + tombstoneDays * DAY_MS,
        },
      });
    });
    expired.push(t.id);
  }

  const old = await prisma.table.findMany({
    where: { status: "expired", expiresAt: { lt: now } },
    select: { id: true },
    take: 50,
  });
  for (const t of old) {
    // The codes went with the tombstone, or they would outlive the table they
    // name: nothing else ever looks for them and the schema has no relations to
    // cascade the delete.
    await prisma.$transaction(async (tx) => {
      await tx.code.deleteMany({ where: { tableId: t.id } });
      await tx.table.delete({ where: { id: t.id } });
    });
    dropped.push(t.id);
  }
  return { expired, dropped };
}

/**
 * When did this game have its last word, or null when it has not (or was never played)?
 *
 * `src/hiding.ts` needs exactly this answer for every copy of a game's rows on its way
 * to a socket, and it needs it from a row rather than from an actor's memory: a hiding
 * rule that depended on a resident actor would let one table read one way while it is
 * loaded and another way after a restart, and the transports (which live inside the
 * actor) and the routes (which do not) would then be two answers to one question.
 *
 * `series.endedAt` and the `game.ended` row are the same fact written in the same
 * guarded transaction, so reading the column is not a second opinion about whether the
 * game ended - it is the log's own statement, read by primary key instead of by a scan
 * of the stream. That is why this replaces the `game.ended`-row probe this build used
 * for the log read alone: the row-scan answer was correct but could not be afforded on
 * a per-ply fan-out, and "correct but too expensive to reuse" is how a rule ends up
 * applied to one transport and forgotten by the other four.
 */
export async function gameEndedAt(tableId: string, gameNo: number): Promise<number | null> {
  const row = await prisma.series.findUnique({
    where: { tableId_gameNo: { tableId, gameNo } },
    select: { endedAt: true },
  });
  // Prisma reports a nullable BigInt column as `bigint | null`, and the plain() helper's
  // number conversion does not apply to a bare `select`, so the narrowing is here.
  return row === null ? null : row.endedAt === null ? null : Number(row.endedAt);
}

/**
 * Has this table played any game to its last word?
 *
 * The start position's hiding rule asks this and nothing else: one finished game is
 * enough to make the opening position reconstructible from that game's whole rows, so
 * the secret is worth keeping only while every game of the table is still undecided.
 * Served by the `series` primary key's `tableId` prefix, never by the log's length.
 */
export async function hasEndedGame(tableId: string): Promise<boolean> {
  const row = await prisma.series.findFirst({
    where: { tableId, endedAt: { not: null } },
    select: { gameNo: true },
  });
  return row !== null;
}

/** One row of the live-now list: the table's own columns, the two seat names, and
 *  the watch code a reader would click. `createdAt` and `lastPlayerAt` ride along
 *  because a directory that cannot say WHEN anything happened cannot say whether a
 *  table is live: the TTL is 30 days, so an abandoned listing is still a row, and
 *  those two instants are the only honest answer about how old one is. */
export interface ListedRow {
  id: string;
  name: string;
  gameId: string;
  variant: string;
  status: string;
  format: string;
  seriesLen: number;
  pending: string;
  listed: boolean;
  listedAt: number | null;
  expiresAt: number;
  clockWMs: number | null;
  clockBMs: number | null;
  clockPMs: number | null;
  seatNames: (string | null)[];
  createdAt: number;
  lastPlayerAt: number;
  watch: string | null;
}

/**
 * The live-now table list, answered without faulting a single table actor in.
 *
 * Three queries, all of them indexed, and no actor: the directory is read far more
 * often than any one of the tables it names is entered, and loading twenty tables'
 * actors to print twenty lines would make the cheapest page on the site the most
 * expensive one. The table selection is the indexed one the schema exists for
 * (`@@index([listed, status, expiresAt])`), newest `listedAt` first; the seat names
 * and the watch code are then read for those ids only, because a row nobody can
 * open is not a row worth listing.
 *
 * A live table is spelled `live` in this build (and `intermission` between the games
 * of a series, which is still a table a spectator can join); `running` is in the
 * list for the multi-table status set, so the filter does not have to be rewritten
 * the day a registration status arrives.
 */
export async function listListed(limit: number): Promise<ListedRow[]> {
  const now = Math.trunc(Date.now());
  const rows = await prisma.table.findMany({
    where: {
      listed: true,
      status: { in: ["lobby", "live", "intermission", "running"] },
      expiresAt: { gt: now },
    },
    orderBy: [{ listedAt: "desc" }],
    take: Math.max(1, Math.trunc(limit)),
  });
  if (rows.length === 0) {
    return [];
  }
  const ids = rows.map((r) => r.id);
  const [seats, codes] = await Promise.all([
    prisma.seat.findMany({
      where: { tableId: { in: ids } },
      select: { tableId: true, seat: true, displayName: true },
      orderBy: [{ tableId: "asc" }, { seat: "asc" }],
    }),
    prisma.code.findMany({
      where: { tableId: { in: ids }, kind: "watch", revokedAt: null },
      select: { tableId: true, sealedCode: true },
    }),
  ]);
  const names = new Map<string, (string | null)[]>();
  for (const s of seats) {
    const pair = names.get(s.tableId) ?? [null, null];
    if (s.seat === 0 || s.seat === 1) {
      pair[s.seat] = s.displayName;
    }
    names.set(s.tableId, pair);
  }
  const watch = new Map<string, string>();
  for (const c of codes) {
    if (!watch.has(c.tableId)) {
      const canon = unsealCode(c.sealedCode);
      if (canon !== null) {
        watch.set(c.tableId, canon);
      }
    }
  }
  return plainRows(rows).map((r) => ({
    id: r.id,
    name: r.name,
    gameId: r.gameId,
    variant: r.variant,
    status: r.status,
    format: r.format,
    seriesLen: r.seriesLen,
    pending: r.pending,
    listed: r.listed,
    listedAt: r.listedAt,
    expiresAt: r.expiresAt,
    clockWMs: r.clockWMs,
    clockBMs: r.clockBMs,
    clockPMs: r.clockPMs,
    seatNames: names.get(r.id) ?? [null, null],
    createdAt: r.createdAt,
    lastPlayerAt: r.lastPlayerAt,
    watch: watch.get(r.id) ?? null,
  }));
}

/** The seat names and the openable watch code for a set of tables, read once for
 * a directory that has already chosen its rows. Shared by `listListed` and
 * `listGames`: both select first and look this up second, so the metadata
 * queries never see a table the feed did not return. */
async function directoryMeta(ids: string[], now = Date.now()): Promise<{
  names: Map<string, (string | null)[]>;
  watch: Map<string, string>;
}> {
  const [seats, codes] = await Promise.all([
    prisma.seat.findMany({
      where: { tableId: { in: ids } },
      select: { tableId: true, seat: true, displayName: true },
      orderBy: [{ tableId: "asc" }, { seat: "asc" }],
    }),
    prisma.code.findMany({
      where: {
        tableId: { in: ids },
        kind: "watch",
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { tableId: true, sealedCode: true, expiresAt: true },
      orderBy: [{ tableId: "asc" }, { expiresAt: "asc" }],
    }),
  ]);
  const names = new Map<string, (string | null)[]>();
  for (const s of seats) {
    const pair = names.get(s.tableId) ?? [null, null];
    if (s.seat === 0 || s.seat === 1) {
      pair[s.seat] = s.displayName;
    }
    names.set(s.tableId, pair);
  }
  const watch = new Map<string, string>();
  for (const c of codes) {
    if (!watch.has(c.tableId)) {
      const canon = unsealCode(c.sealedCode);
      if (canon !== null) {
        watch.set(c.tableId, canon);
      }
    }
  }
  return { names, watch };
}

/** One row of the per-game feed: a game included by its organizer whose log saw a move
 * or an undo in the last 24 hours, with the table facts a row UI needs. */
export interface GameRow {
  tableId: string;
  name: string;
  /** The game module id (`gameId` on the table row). */
  game: string;
  variant: string;
  format: string;
  seriesLen: number;
  /** The game the activity belongs to, not necessarily the one in play. */
  gameNo: number;
  startedAt: number | null;
  endedAt: number | null;
  /** Parsed game result; null while the game is still in play. */
  result: unknown;
  /** Informational only: the feed never filters on it. */
  completed: boolean;
  /** The newest `game.move`/`game.undone` ts of this game inside the window. */
  lastActivityAt: number;
  expiresAt: number;
  clockWMs: number | null;
  clockBMs: number | null;
  clockPMs: number | null;
  seatNames: (string | null)[];
  createdAt: number;
  lastPlayerAt: number;
  watch: string | null;
}

/** The shape the feed's one raw selection returns; instants are BigInt until
 * `plainRows` converts them, exactly like every other store read. */
interface GameActivityRow {
  tableId: string;
  name: string;
  gameId: string;
  variant: string;
  format: string;
  seriesLen: number;
  gameNo: number;
  startedAt: bigint | null;
  endedAt: bigint | null;
  result: string | null;
  lastActivityAt: bigint;
  expiresAt: bigint;
  clockWMs: number | null;
  clockBMs: number | null;
  clockPMs: bigint | null;
  createdAt: bigint;
  lastPlayerAt: bigint;
}

/**
 * The per-game feed, answered without faulting a single table actor in.
 *
 * A game stream id is `g:<tableId>-<gameNo>`, so the join from `events` to
 * `series` is exact string equality and needs no parsing; the table join then
 * applies organizer inclusion (`includeInSet`), an unexpired table and a valid
 * unrevoked watch code. ONLY `game.move` and `game.undone` rows count as
 * activity: a `game.started` setup row, a `game.ended` row on its own, or
 * table-stream rows never put a game on the feed, and `endedAt` is never used
 * as the activity instant. A finished game with a recent move is therefore just
 * as eligible as one still in play - `completed` rides along as information.
 *
 * Filter, order (latest such event first) and limit all happen in THIS query,
 * before the seat/code metadata lookup, so a busy log never costs a metadata
 * query for a game the feed did not return.
 */
export async function listGames(limit: number, now = Date.now()): Promise<GameRow[]> {
  const at = Math.trunc(now);
  const cutoff = at - DAY_MS;
  const take = Math.max(1, Math.trunc(limit));
  const rows = await prisma.$queryRaw<GameActivityRow[]>`
    SELECT s.tableId AS tableId, t.name AS name, t.gameId AS gameId, t.variant AS variant,
           t.format AS format, t.seriesLen AS seriesLen,
           s.gameNo AS gameNo, s.startedAt AS startedAt, s.endedAt AS endedAt, s.result AS result,
           MAX(e.ts) AS lastActivityAt,
           t.expiresAt AS expiresAt, t.clockWMs AS clockWMs, t.clockBMs AS clockBMs, t.clockPMs AS clockPMs,
           t.createdAt AS createdAt, t.lastPlayerAt AS lastPlayerAt
    FROM events e
    JOIN series s ON e.streamId = 'g:' || s.tableId || '-' || s.gameNo
    JOIN tables t ON t.id = s.tableId
    WHERE e.type IN ('game.move', 'game.undone')
      AND e.ts >= ${cutoff} AND e.ts <= ${at}
      AND EXISTS (
        SELECT 1 FROM events moved
        WHERE moved.streamId = e.streamId AND moved.type = 'game.move'
      )
      AND COALESCE(t.includeInSet, t.listed) = 1
      AND t.expiresAt > ${at}
      AND EXISTS (SELECT 1 FROM codes c
                  WHERE c.tableId = t.id AND c.kind = 'watch' AND c.revokedAt IS NULL
                    AND (c.expiresAt IS NULL OR c.expiresAt > ${at}))
    GROUP BY s.tableId, s.gameNo
    ORDER BY lastActivityAt DESC, s.tableId ASC, s.gameNo ASC
    LIMIT ${take}`;
  if (rows.length === 0) {
    return [];
  }
  const { names, watch } = await directoryMeta(rows.map((r) => r.tableId), at);
  return plainRows(rows).map((r) => ({
    tableId: r.tableId,
    name: r.name,
    game: r.gameId,
    variant: r.variant,
    format: r.format,
    seriesLen: r.seriesLen,
    gameNo: r.gameNo,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    result: typeof r.result === "string" && r.result !== ""
      ? JSON.parse(r.result)
      : null,
    completed: r.result !== null || r.endedAt !== null,
    lastActivityAt: r.lastActivityAt,
    expiresAt: r.expiresAt,
    clockWMs: r.clockWMs,
    clockBMs: r.clockBMs,
    clockPMs: r.clockPMs,
    seatNames: names.get(r.tableId) ?? [null, null],
    createdAt: r.createdAt,
    lastPlayerAt: r.lastPlayerAt,
    watch: watch.get(r.tableId) ?? null,
  }));
}

/**
 * Only a *player* action slides the TTL: an attacker with a watch code must not
 * be able to keep a table alive forever, and a watcher's polling must not look
 * like activity.
 */
export async function markPlayerActive(
  tableId: string,
  ttlMs: number,
): Promise<void> {
  const now = Math.trunc(Date.now());
  await prisma.table.update({
    where: { id: tableId },
    data: { lastPlayerAt: now, expiresAt: now + ttlMs },
  });
}

export async function loadTable(tableId: string): Promise<{ table: TableRow; seats: SeatRow[] }> {
  const table = await prisma.table.findUnique({ where: { id: tableId } });
  if (!table) {
    throw new NotFound(`table ${tableId}`);
  }
  const seats = await prisma.seat.findMany({
    where: { tableId },
    orderBy: { seat: "asc" },
  });
  return { table: plain(table), seats: plainRows(seats) };
}

export async function loadSeries(tableId: string, gameNo: number): Promise<SeriesRow> {
  const row = await prisma.series.findUnique({
    where: { tableId_gameNo: { tableId, gameNo } },
  });
  if (!row) {
    throw new NotFound(`series ${tableId} game ${gameNo}`);
  }
  return plain(row);
}

/** Stamp the game envelope (state/seq/result) - the fold's checkpoint. */
export async function saveSeriesState(
  tableId: string,
  gameNo: number,
  state: string,
  endedAt: number | null,
  result: string | null,
): Promise<void> {
  await prisma.series.update({
    where: { tableId_gameNo: { tableId, gameNo } },
    data: { state, endedAt, result },
  });
}

// ------------------------------------------------------------------ codes

/**
 * Look a code up by its HMAC. The canonical string never comes back from this:
 * `reveal` is a separate, deliberate call so a projection that lists codes can
 * only include the ones it has unsealed on purpose.
 */
export async function findCodeByHmac(hmac: string): Promise<CodeRow | null> {
  const row = await prisma.code.findUnique({ where: { lookupHmac: hmac } });
  return row ? plain(row) : null;
}

export async function listCodes(tableId: string): Promise<CodeRow[]> {
  const rows = await prisma.code.findMany({
    where: { tableId },
    orderBy: [{ kind: "asc" }, { seat: "asc" }],
  });
  return plainRows(rows);
}

/** Decrypt a stored code for the one principal entitled to see it. */
export function revealCode(sealedCode: string): string | null {
  return unsealCode(sealedCode);
}

/**
 * Claim an invite/join code. Conditional on the row *still* being unspent, so
 * two browsers that pasted the same link cannot both win: exactly one UPDATE
 * reports 1 row changed, and that is the claim. A full `maxUses` budget closes
 * the code the same way.
 */
export async function claimCode(hmac: string): Promise<boolean> {
  const now = Math.trunc(Date.now());
  // maxUses 0 means "unbounded" (a watch code), so the budget clause only binds
  // a bounded code: `uses < maxUses` is false for every maxUses 0 row, which
  // made an unbounded join/invite code dead on arrival.
  const moved = await prisma.$executeRaw`UPDATE codes
    SET uses = uses + 1, usedAt = COALESCE(usedAt, ${now})
    WHERE lookupHmac = ${hmac}
      AND revokedAt IS NULL
      AND (revokedAt IS NOT NULL OR maxUses = 0 OR uses < maxUses)
      AND (expiresAt IS NULL OR expiresAt > ${now})`;
  if (moved !== 1) {
    return false;
  }
  // maxUses 0 means "unbounded" (a watch code), so only a bounded code ever
  // closes itself on its last use.
  const row = await findCodeByHmac(hmac);
  if (row && row.maxUses > 0 && row.uses >= row.maxUses) {
    await prisma.code.update({ where: { lookupHmac: hmac }, data: { revokedAt: now } });
  }
  return true;
}

/** Issue a code row for a canon already minted by `src/codes.ts`. */
export async function insertCode(opts: {
  canon: string;
  tableId: string;
  kind: CodeKind;
  seat: number | null;
  generation: number;
  maxUses: number;
}): Promise<void> {
  await prisma.code.create({
    data: {
      lookupHmac: hmacLookup(opts.canon),
      tableId: opts.tableId,
      kind: opts.kind,
      seat: opts.seat,
      gameNo: null,
      generation: opts.generation,
      sealedCode: sealCode(opts.canon),
      maxUses: opts.maxUses,
      uses: 0,
      expiresAt: null,
    },
  });
}

/**
 * Rotate a seat's code: the old rows of that generation are revoked, a fresh
 * generation exists on the seat row, and the new code is issued at that
 * generation. Sessions carry the generation they were admitted under, so the
 * bump is what makes every old Resume and every old socket answer "expired".
 */
export async function rotateCode(
  tableId: string,
  kind: CodeKind,
  seat: number | null,
  canon: string,
  generation: number,
): Promise<void> {
  const now = Math.trunc(Date.now());
  await prisma.$transaction(async (tx) => {
    await tx.code.updateMany({
      where: { tableId, kind, seat, generation: { lt: generation } },
      data: { revokedAt: now },
    });
    await tx.code.create({
      data: {
        lookupHmac: hmacLookup(canon),
        tableId,
        kind,
        seat,
        gameNo: null,
        generation,
        sealedCode: sealCode(canon),
        maxUses: kind === "watch" || kind === "resume" || kind === "organizer" ? 0 : 1,
        uses: 0,
        expiresAt: null,
      },
    });
  });
}

// --------------------------------------------------------------- sessions

export interface NewSession {
  tokenHash: string;
  tableId: string;
  role: "player" | "watcher";
  seat: number | null;
  generation: number;
  idleExpiresAt: number;
}

export async function sessionCreate(s: NewSession): Promise<void> {
  const now = Math.trunc(Date.now());
  await prisma.session.create({
    data: {
      tokenHash: s.tokenHash,
      tableId: s.tableId,
      role: s.role,
      seat: s.seat,
      generation: s.generation,
      createdAt: now,
      idleExpiresAt: s.idleExpiresAt,
      lastSeenAt: now,
    },
  });
}

export async function sessionFind(tokenHash: string): Promise<SessionRow | null> {
  const row = await prisma.session.findUnique({ where: { tokenHash } });
  return row ? plain(row) : null;
}

/** Every `ping`/command refreshes the idle window; a dead window is a dead token. */
export async function sessionTouch(tokenHash: string, idleExpiresAt: number): Promise<void> {
  const now = Math.trunc(Date.now());
  await prisma.session.update({
    where: { tokenHash },
    data: { lastSeenAt: now, idleExpiresAt },
  });
}

/**
 * Drop sessions whose idle window ran out. A token that nobody refreshed is dead
 * to `sessionFor` the instant its window closes, so the rows are what the verdict
 * already says they are - and without this a table nobody visits keeps every dead
 * tab's row forever. `rotateCode` leans on this: a rotated generation is dead by
 * comparison, not by deletion, so the row survives long enough to answer "your
 * code was rotated" rather than "who are you".
 */
export async function sweepIdleSessions(): Promise<number> {
  return (await prisma.session.deleteMany({ where: { idleExpiresAt: { lt: Math.trunc(Date.now()) } } })).count;
}

/** Takeover: an older session on the same seat dies when a newer one enters. */
export async function sessionKillSeat(tableId: string, seat: number): Promise<void> {
  await prisma.session.deleteMany({ where: { tableId, seat } });
}

/**
 * The last time ANY session of this seat used its credential, or null when no
 * live session names that seat.
 *
 * This is the presence evidence for the player who never opens a socket: the
 * documented HTTP-only path (`POST /api/cmd` + `POST /api/hello`) authenticates
 * with a bearer token and attaches no subscriber at all, so the socket story
 * (`env.absentSince`) alone would read them as gone since the table was made and
 * let their opponent claim a win 7 days early. `sessionTouch` writes `lastSeenAt`
 * on every authenticated call, which is exactly "this credential was used just
 * now", so the later of the two is the truth. Sessions die on their idle window,
 * so a stale row cannot hold a seat "present" forever.
 */
export async function lastSessionSeenAt(tableId: string, seat: number): Promise<number | null> {
  const row = await prisma.session.findFirst({
    where: { tableId, seat },
    orderBy: { lastSeenAt: "desc" },
    select: { lastSeenAt: true },
  });
  return row ? Number(row.lastSeenAt) : null;
}

// ----------------------------------------------------------------- tables

/**
 * Stamp an envelope WITHOUT appending a row. `commitCommand`'s `pending` option is the
 * normal path - the envelope travels with the events it describes - and this is the one
 * caller that has no row to attach it to: `enter` records which sessions arrived through
 * an `organizer` code, and spending a credential writes no table-stream event. Losing
 * that write costs a session its permission to list the table, not the table its history.
 */
export async function setTablePending(tableId: string, pending: unknown): Promise<void> {
  await prisma.table.update({ where: { id: tableId }, data: { pending: JSON.stringify(pending) } });
}

/** A seat claim is one guarded UPDATE: two browsers, one empty seat, one winner. */
export async function claimSeat(
  tableId: string,
  seat: number,
  displayName: string,
): Promise<"claimed" | "taken" | "same"> {
  const now = Math.trunc(Date.now());
  const moved = await prisma.$executeRaw`UPDATE seats
    SET displayName = ${displayName}, claimedAt = ${now}
    WHERE tableId = ${tableId} AND seat = ${seat} AND displayName IS NULL`;
  if (moved === 1) {
    return "claimed";
  }
  const row = await prisma.seat.findUnique({ where: { tableId_seat: { tableId, seat } } });
  if (row && row.displayName === displayName) {
    return "same";
  }
  return "taken";
}

export async function clearSeat(tableId: string, seat: number): Promise<void> {
  await prisma.seat.update({
    where: { tableId_seat: { tableId, seat } },
    data: { displayName: null, claimedAt: null, readyAt: null },
  });
}

/** The stored ack of a committed command, for the actor's idempotent replay. */
export async function findCommand(tableId: string, cmdId: string): Promise<CommandRow | null> {
  const row = await prisma.command.findUnique({ where: { tableId_cmdId: { tableId, cmdId } } });
  return row ? plain(row) : null;
}

/**
 * Rewrite a committed command's idempotency record with the ack the caller
 * actually delivered: its `seq` and its full `events` list.
 *
 * `commitCommand` can only store the ack it is handed, and a command whose
 * events span two streams has no complete answer at that moment. A mating move
 * in a best-of-3 commits `game.move` + `game.ended` on the game stream, then
 * `intermission.started` on the table stream, and the client is answered with
 * the seq and the rows of BOTH commits; the row written inside the first one
 * described only that commit. Without this, a retry of a lost ack returned "one
 * commit of a two-commit command" - a different seq and a shorter event list
 * than the ack that was lost - which is not the promise `docs/protocol.md`
 * makes. The settle runs once per command, from the actor's own serialized
 * link, after the last commit has landed.
 *
 * The `body` is written verbatim, so this is where the two promises about the record are
 * either kept or broken: the actor sends the log's whole rows plus the `gameNo` they belong
 * to, and `src/actors.ts` re-renders them when a retry asks - fog while that game is still
 * secret, whole after. See `CommitOptions.ack` above and `docs/spec-gap.md` #23.
 *
 * Only called for a `cmdId` that just committed (the actor's replay path
 * short-circuits before its handlers run), so the row is always there.
 */
export async function settleAck(
  tableId: string,
  cmdId: string,
  seq: number,
  body: Record<string, unknown>,
): Promise<void> {
  await prisma.command.update({
    where: { tableId_cmdId: { tableId, cmdId } },
    data: { seq, ack: JSON.stringify(body) },
  });
}

export async function markSeatReady(tableId: string, seat: number): Promise<void> {
  const now = Math.trunc(Date.now());
  await prisma.seat.update({
    where: { tableId_seat: { tableId, seat } },
    data: { readyAt: now },
  });
}

export async function clearSeatsReady(tableId: string): Promise<void> {
  await prisma.seat.updateMany({ where: { tableId }, data: { readyAt: null } });
}

/** The generation a seat's codes are at, which is what a session must match. */
export async function seatGeneration(tableId: string, seat: number): Promise<number> {
  const row = await prisma.seat.findUnique({
    where: { tableId_seat: { tableId, seat } },
    select: { generation: true },
  });
  if (!row) {
    throw new NotFound(`seat ${seat} of table ${tableId}`);
  }
  return row.generation;
}

export async function bumpSeatGeneration(tableId: string, seat: number): Promise<number> {
  await prisma.seat.update({
    where: { tableId_seat: { tableId, seat } },
    data: { generation: { increment: 1 } },
  });
  return seatGeneration(tableId, seat);
}

/** Everything the sweep and the actor need to know about a table's rows. */
export async function tableRows(tableId: string): Promise<void> {
  await prisma.$queryRaw`SELECT 1 FROM tables WHERE id = ${tableId}`;
}
