/**
 * Hidden information: the one place this server answers "is this worth hiding yet?",
 * and the one place that answer is APPLIED.
 *
 * A variant that hides information withholds some of its payload keys. Three questions
 * decide everything about that, and all three are answered here so nothing else on the
 * box has an opinion:
 *
 *   - **which** keys (`fields`, straight from the module that wrote the rows);
 *   - **whether this game's rows still are** (`keysForGame`);
 *   - **whether the table's opening position still is** (`keysForTable`).
 *
 * The answer is applied to EVERY copy of a row on its way to a reader, because there are
 * more copies of a row than there are routes. A log read over HTTP is one. The live push a
 * commit fans out is another. A reconnect's catch-up tail (`hello`, `Last-Event-ID`) is a
 * third. The command ack that hands the mover the rows its own command wrote is a fourth -
 * and that copy is also the one a RETRY replays out of the `commands` table. The projection
 * is a fifth, and its `table.start` is the only place the opening position is ever shown to
 * a player.
 *
 * Covering only the log route is what this build did, and the copies left unredacted were
 * the loud ones: a dark game's log read was fog while its live socket, its reconnect tail
 * and its ack each carried the whole `game.move` payload, one message per ply, to every
 * watcher. A rule with five copies and one implementation is not a rule.
 *
 * Every verdict comes from the rows and never from an actor's memory, for the reason
 * `store.gameEndedAt` states: a hiding rule that depended on a resident actor would let one
 * table read one way while it is loaded and another way after a restart, and the transports
 * (which live inside the actor) and the routes (which do not) would then be two answers to
 * one question. Each verdict is an indexed read and never a fold; each is then MEMOIZED per
 * table handle (see `hidingFor`) so a per-ply fan-out asks the database nothing it has
 * already been told, and a handle built for one HTTP request costs two indexed reads on a
 * table that hides something and none at all on one that does not.
 *
 * The log itself is never edited on the way out. `redactRows` COPIES, so what lands in the
 * `event` table, in a snapshot and in a stored ack stays the whole truth: a redaction that
 * nulled in place would null it on the way in as well, and a game would end with a log that
 * no longer says what was played. Redaction is a rendering, applied at the moment a copy
 * leaves for a reader, which is also what makes "the end of a game is never redacted" a
 * property of the rule rather than of the bytes - and what makes the flip of a row a reader
 * has already seen a thing a cache must not freeze, which is why `gameIsFinal` exists.
 */

import { getModule, hiddenFieldsFor } from "./games/index.js";
import { gameEndedAt, hasEndedGame, loadTable, readEvents, tableStream } from "./store.js";

/** The one payload key the PLATFORM writes that names a whole position:
 *  `table.created.start` is the FEN the table's games open from. */
export const START_KEY = "start";

/** The sentence a redacted read carries, so no reader is handed a false statement quietly.
 *  One sentence for both shapes of withholding - the keys naming a piece or a position, and
 *  the opening position itself - because a reader cannot tell which keys a stream was going
 *  to carry and should not have to guess. */
export const REDACTION_NOTE =
  "fields that would give away a piece, a capture, a repetition count or the opening position " +
  "are null here - this table hides information while it is still an advantage to hide, and " +
  "then the same read answers whole rows";

/** The two statuses in which a table's hiding is still worth something. A `finished`,
 *  `expired` or `cancelled` table has nobody left with an advantage to protect. */
const LIVE: Record<string, true> = { lobby: true, live: true };

/** A table's identity, in the two shapes the rules read. */
interface TableIdentity {
  id: string;
  gameId: string;
  variant: string;
}

/**
 * One table's hiding state: its withheld keys, plus memoized answers to the row questions.
 * Built per table - once for the actor that owns the table (`src/actors.ts` carries it on
 * the actor's state, so the fan-out, the tails, the acks and the projection all consult the
 * SAME object) and once per HTTP read (`src/api.ts` builds one from the table row it has
 * already loaded). Two handles of one table can therefore exist at once; they cannot
 * disagree, because a handle holds no opinion of its own - every answer is the same rule
 * applied to the same rows, and the only state a handle keeps is a promise about a fact that
 * never changes afterwards.
 *
 * Those memos are monotone, which is what makes caching them safe:
 * - `table.created` is written once, as seq 1 of the table stream, and nothing rewrites it;
 * - `series.endedAt` is stamped in the same guarded transaction as the `game.ended` row it
 *   describes. The two places that stamp it (`commitGame`, `tickOnce`) stamp an end or
 *   nothing, and the only store call that could put the column back to null is
 *   `saveSeriesState`, which no path in `src` calls;
 * - game numbers only ever increase - an accepted `rematch` moves the window `winsOf` counts
 *   from rather than reusing a number - so a game with no series row never acquires one.
 *
 * The one fact that is NOT monotone from the handle's point of view is the moment a game
 * ENDS, because the handle may have asked that question a ply earlier and been told `false`.
 * That is why `recordGameEnd` exists: the commit is the only thing that can make the answer
 * true, and it is the only thing that knows it happened.
 *
 * The rules' remaining input, the table's `status`, is never memoized: `lobby` to `live` to
 * `finished` is not monotone, so every call takes the caller's current status and a table
 * that stops playing stops hiding.
 */
export interface Hiding {
  /** The keys this table's variant withholds, or null when it hides nothing at all.
   *  A null here is the whole answer for this table: no copy of its rows is ever redacted,
   *  by any transport, and no reader of it pays for a row read. */
  readonly fields: Set<string> | null;

  /** Has this table played any game to its last word? Memoized; monotone. */
  playedOneGame(): Promise<boolean>;

  /** Has THIS game had its last word? Memoized per game number. */
  gameEnded(gameNo: number): Promise<boolean>;

  /** Say so when the commit that writes a game's `game.ended` row lands, in the same turn
   *  that wrote it. Without this, the memo would still answer `false` for a game that has
   *  just ended, and the rows of a game that has had its last word would be shown to this
   *  table's later readers - a reconnect's tail, a fresh subscriber's catch-up - as though
   *  it were still in play. */
  recordGameEnd(gameNo: number): void;

  /** The table's own opening position, from its `table.created` row. Memoized; that row is
   *  seq 1 of the table stream and is written exactly once. */
  createdStart(): Promise<string | null>;

  /** Is the opening position still secret? `status` is the caller's current belief. */
  startIsSecret(status: string): Promise<boolean>;

  /** The keys to null on a read of the TABLE stream, or null for "answer whole rows". */
  keysForTable(status: string): Promise<Set<string> | null>;

  /** The keys to null on one GAME stream's rows, or null for "answer whole rows". */
  keysForGame(status: string, gameNo: number): Promise<Set<string> | null>;

  /** Can this game's rendering change any more? A copy of it a reader may pin is one
   *  where the answer is yes-no: while it is null the rows can still flip. */
  gameIsFinal(status: string, gameNo: number): Promise<boolean>;
}

/**
 * Build one table's handle from its row's identity columns. Cheap to make, and never a
 * second opinion about anything: the keys are the module the `gameId` names, and the row
 * questions are answered from the rows on demand and then remembered.
 */
export function hidingFor(table: TableIdentity): Hiding {
  const mod = getModule(table.gameId);
  const fields = mod ? hiddenFieldsFor(mod, table.variant) : null;
  // `start` is the platform's key, not the module's: it names the position the TABLE opens
  // from and it lives on `table.created`, which this file writes. A module that put it in
  // its own list would silently win the table-stream question with the game-stream one.
  if (fields !== null && fields.has(START_KEY)) {
    throw new Error(`module ${table.gameId} names "${START_KEY}" as a log field it hides`);
  }
  let played: Promise<boolean> | null = null;
  let startRow: Promise<string | null> | null = null;
  const ended = new Map<number, Promise<boolean>>();
  const hiding: Hiding = {
    fields,
    playedOneGame(): Promise<boolean> {
      played ??= hasEndedGame(table.id);
      return played;
    },
    gameEnded(gameNo: number): Promise<boolean> {
      let p = ended.get(gameNo);
      if (!p) {
        p = gameEndedAt(table.id, gameNo).then((at) => at !== null);
        ended.set(gameNo, p);
      }
      return p;
    },
    recordGameEnd(gameNo: number): void {
      ended.set(gameNo, Promise.resolve(true));
      played = Promise.resolve(true);
    },
    createdStart(): Promise<string | null> {
      startRow ??= (async (): Promise<string | null> => {
        const rows = await readEvents(tableStream(table.id), 1, 1);
        const first = rows[0];
        if (!first || first.type !== "table.created") {
          return null;
        }
        const p = first.payload as Record<string, unknown>;
        return typeof p.start === "string" && p.start !== "" ? p.start : null;
      })();
      return startRow;
    },
    async startIsSecret(status: string): Promise<boolean> {
      if (fields === null || LIVE[status] !== true) {
        return false;
      }
      const start = await this.createdStart();
      // Nothing to keep: a table that opens where every chess table opens has no opening
      // position to withhold, and `start: null` is the public answer, not a redaction.
      if (start === null) {
        return false;
      }
      // The start is not a detail of the create call. `game.move` rows keep `from` and `to`
      // (a log that cannot say which square a piece left cannot be replayed at all), so a
      // reader who ALSO knows the opening position can put every piece back where it ever
      // stood: the whole game, from the log alone. Publishing a hidden-information table's
      // start would therefore hand a spectator exactly what the board is withholding - which
      // is why it is withheld from the create call onward and not from the first ply: the
      // table stream's seq 1 is the first row any reconnect reads, and `preview` answers
      // before a single row is even asked about.
      //
      // It goes public the moment the table has played ONE game to its last word. From then
      // on that game's rows are answered whole - `posKey`, `castling`, `epTarget` and, after
      // a takeback, the `restored` checkpoint - so the opening position is already
      // reconstructible from the log, and a start kept hidden past that point would hide
      // nothing but its own existence.
      return !(await this.playedOneGame());
    },
    async keysForTable(status: string): Promise<Set<string> | null> {
      return (await this.startIsSecret(status)) ? new Set([START_KEY]) : null;
    },
    async keysForGame(status: string, gameNo: number): Promise<Set<string> | null> {
      if (fields === null || LIVE[status] !== true) {
        return null;
      }
      // Three conditions, and the third is what makes the rule honest rather than merely
      // safe: the variant hides something, this game has not had its last word, and this
      // table is still playing. A series awarded by an accepted `abandon` ends a running
      // game with a TABLE commit and nothing on the game's own stream, so that game's series
      // row never gets an `endedAt`; and a table whose TTL runs out mid-game leaves its log
      // standing with no actor behind it. In both cases nobody is left to gain from the
      // withheld keys, and a reader who asks for the record of a finished or dead table gets
      // the record: hidden information is only worth hiding while it is an advantage - the
      // same reasoning that already makes a finished game whole.
      return (await this.gameEnded(gameNo)) ? null : fields;
    },
    async gameIsFinal(status: string, gameNo: number): Promise<boolean> {
      // A game that has had its last word can never be rendered any other way, and a game
      // on a table that has stopped playing is already being rendered its final way: both
      // answer "nothing about these rows can change", which is the question a cache header
      // and a replay panel's copy of the log are asking.
      return (await this.gameEnded(gameNo)) || LIVE[status] !== true;
    },
  };
  return hiding;
}

/**
 * Copy the rows with the withheld keys nulled out.
 *
 * `null`, never deletion: a key that is absent is a different statement from a key that is
 * null, and the client's whole vocabulary for "the server is not telling you" is null.
 * Deleting would let a reader infer the field was never part of the row.
 *
 * A NEW array with NEW payload objects for the rows it touched, never an in-place edit - see
 * the file header. A `null` set is a pass-through (the same array, no copies), which is what
 * lets every caller run its rows through here instead of asking first; and a row that
 * carries none of the keys keeps the object it came with, so a read that hides one key on
 * one row copies one row rather than the whole log.
 */
export function redactRows<T extends { payload: unknown }>(rows: T[], keys: Set<string> | null): T[] {
  if (keys === null) {
    return rows;
  }
  return rows.map((e) => {
    const p = e.payload;
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      return e;
    }
    const q = p as Record<string, unknown>;
    let out: Record<string, unknown> | null = null;
    for (const key of keys) {
      if (key in q) {
        out ??= { ...q };
        out[key] = null;
      }
    }
    return out === null ? e : { ...e, payload: out };
  });
}

/**
 * The status a caller that has the handle but not the row needs (a route answering a read
 * the actor may not even serve): one indexed read of the one column the rule looks at.
 */
export async function tableStatus(tableId: string): Promise<string> {
  return (await loadTable(tableId)).table.status;
}
