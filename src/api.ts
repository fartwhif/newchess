import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import fs from "node:fs";
import path from "node:path";

import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { WebSocketServer, type WebSocket } from "ws";

import {
  actorForCode,
  actorForTable,
  createActor,
  CommandError,
  residentSubCount,
  sweep,
  type Preview,
  type Subscriber,
  type TableActor,
} from "./actors.js";
import { decodeAnyCode, hmacLookup } from "./codes.js";
import { getLobby, WAIT_POLL_MS } from "./lobby.js";
import { getModule, isModuleError, listModules, type ExportContext } from "./games/index.js";
import { gameStream, listGames, listListed, loadTable, readEvents, tableStream } from "./store.js";
import { hidingFor, REDACTION_NOTE } from "./hiding.js";

/**
 * The transports: one Express app plus a WebSocket server sharing it.
 *
 * Two shapes here are load-bearing rather than stylistic.
 *
 * (1) A credential travels in a JSON body or the `Authorization` header, never
 * in a query string or path. A code in a URL lands in the gateway's access log,
 * in browser history and in `Referer`, which is exactly the property the "codes
 * are the identity" model exists to protect. The one place a credential does
 * appear in a URL is the **watch** code under `/w/<code>`, and only because
 * that code is public and shareable by design (it is what makes a chat link
 * unfurl). `/w/` therefore refuses every other kind, so the invariant is
 * enforced by the server and not merely by client discipline.
 *
 * (2) Static is mounted FIRST (just ahead of the router), so an exact file in
 * `public/` wins - `GET /w/<code>` is an API route and a static handler mounted
 * in between would try to serve the deeper path from disk and 404 it. `/nope`
 * still 404s because nothing matched; an unknown verb answers 404 JSON, not the
 * retired `listener.php` contract's "200 with an empty body".
 */

/** Version reported by `/api/version`; the container bakes the commit into env. */
const VERSION = process.env.APP_VERSION ?? "dev";
/** A command body larger than this is refused before it is parsed. */
const MAX_BODY_BYTES = 256 * 1024;
/** The events a replay may carry in one response. */
const MAX_REPLAY_EVENTS = 2000;
/** `/api/live`'s row cap: default and ceiling, clamped silently rather than refused
 *  (the repo clamps a cursor instead of refusing it). */
const LIST_DEFAULT = 20;
const LIST_MAX = 50;
/**
 * `CommandError.code` -> HTTP status. Named codes, one table, so a client can
 * branch on the code and a test can assert the status without guessing.
 *
 * `not_your_turn` is 409, not 400, on purpose: it is the answer the twenty
 * racing commands get (the actor serializes them, so exactly one move exists and
 * the other nineteen are refusals about the state the winner created), and a
 * client that retries on 409 is therefore correct about the race too.
 */
const STATUS: Record<string, number> = {
  bad_command: 400,
  unknown_command: 400,
  bad_name: 400,
  bad_config: 400,
  length: 400,
  alphabet: 400,
  typo: 400,
  unknown_token: 401,
  expired_token: 401,
  claimed: 403,
  not_your_seat: 403,
  game_over: 403,
  illegal_move: 409,
  bad_promotion: 409,
  not_your_turn: 409,
  bad_state: 409,
  unknown_variant: 409,
  unknown: 404,
  unknown_table: 404,
  expired: 404,
  // Dead credentials. 404 because there is nothing at that address any more - the
  // row is retired, not merely unauthenticated, and no amount of retrying the same
  // code will open it.
  rotated: 404,
  revoked: 404,
};

function statusFor(code: string): number {
  return STATUS[code] ?? 400;
}

/**
 * The failure body: no echo of the request. `enter`'s body *is* a claim-once
 * credential, so an error page that quoted the request would put that code in
 * the rendered DOM, in history, and in anything that logs the page.
 */
function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).type("json").send(JSON.stringify({ ok: false, code, message }));
}

function send(res: Response, status: number, body: unknown): void {
  res.status(status).type("json").send(JSON.stringify(body));
}

/** Every credential-carrying and state-changing response is uncached. */
function noStore(res: Response): Response {
  res.setHeader("Cache-Control", "no-store");
  return res;
}

// ------------------------------------------------------------- rate limits

/**
 * Per-IP token buckets, one per verb class, never per table: a per-table
 * lockout lets anybody with a watch link lock the real player out of their own
 * game. The store is a Map, so an IP lives only as long as its bucket does.
 *
 * Guess odds with these numbers: a 60-bit resume code against 20/min is about
 * 1 in 10^18 per guess; a 40-bit invite behind 20/min is about 1 in 10^12.
 *
 * `list` is the only bucket guarding a read that asks for no credential. That is
 * deliberate: codes are the guess target and codes are POSTed (§7), so a
 * directory read is not the guessing attack - it cannot confirm a guess, because
 * it answers the same rows whether or not the table it names is in them. The
 * bucket exists so a door page cannot be turned into a scanner: the row cap
 * already bounds the WORK one read costs (one indexed query, no actors), the
 * bucket bounds how often one address may ask.
 */
interface Bucket {
  tokens: number;
  updatedMs: number;
}

const BUCKETS: Record<string, Map<string, Bucket>> = {
  resolve: new Map(),
  enter: new Map(),
  cmd: new Map(),
  list: new Map(),
  // The quick-match pool's own class: joining is a create-shaped act (it can
  // seat somebody), so it gets create's budget, not resolve's.
  lobby: new Map(),
};
const RATE: Record<string, { perMinute: number; burst: number }> = {
  resolve: { perMinute: 10, burst: 5 },
  enter: { perMinute: 20, burst: 5 },
  cmd: { perMinute: 60, burst: 20 },
  // A door page reads the directory once when it opens and once per *refresh*
  // press, and it runs no timer. 30/min with a burst of 10 is that pattern with
  // room for a reload, and far below what a scanner would want.
  list: { perMinute: 30, burst: 10 },
  // Joining the pool is one request per player and the long-poll it is followed
  // by is a different class again (`cmd`-shaped waits, not joins); the budget
  // is the enter budget because a join can seat somebody.
  lobby: { perMinute: 20, burst: 5 },
};

function allowed(cls: string, ip: string): boolean {
  const rule = RATE[cls];
  const map = BUCKETS[cls];
  const nowMs = Date.now();
  const b = map.get(ip) ?? { tokens: rule.burst, updatedMs: nowMs };
  const refill = ((nowMs - b.updatedMs) / 60_000) * rule.perMinute;
  b.tokens = Math.min(rule.burst, b.tokens + refill);
  b.updatedMs = nowMs;
  map.set(ip, b);
  if (map.size > 50_000) {
    for (const [k, v] of map) {
      if (nowMs - v.updatedMs > 3_600_000) {
        map.delete(k);
      }
    }
  }
  if (b.tokens < 1) {
    return false;
  }
  b.tokens -= 1;
  return true;
}

function rateGuard(cls: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!allowed(cls, req.ip ?? "unknown")) {
      fail(res, 429, "rate_limited", "too many attempts from here, slow down");
      return;
    }
    next();
  };
}

// ----------------------------------------------------------------- helpers

function body(req: Request): Record<string, unknown> {
  const b = req.body;
  if (b && typeof b === "object" && !Array.isArray(b)) {
    return b as Record<string, unknown>;
  }
  return {};
}

/** The bearer token, from the header (never the query). */
function bearer(req: Request): string {
  const h = req.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

/**
 * Resolve a code from a `/w/<code>` path. Only a watch code may appear in a
 * URL; every other kind is a secret and answers 400 with an explanation, so a
 * user who pasted their Resume link can be told to type it into the door
 * instead of having their credential written into a log file by their own
 * address bar.
 */
async function watchActor(code: string): Promise<{ actor: TableActor; canon: string }> {
  const d = decodeAnyCode(code);
  if (!d.ok) {
    const why = d.why === "check" ? "typo" : d.why;
    throw new CommandError(why, describe(d.why));
  }
  const kind = d.canon.length === 7 ? "watch" : null;
  if (kind === null) {
    throw new CommandError(
      "bad_command",
      "only a watch code belongs in a link; type the other kind into the door",
    );
  }
  const actor = await actorForCode(d.canon);
  // A table past its expiry is a dead table even before the sweep tombstones
  // it: `enter` already answers "that table has expired" on the same row, and
  // the door route refuses it - but the view/events/stream reads answered the
  // LIVE board and log of a table whose expiry had passed, because they never
  // checked the column. One verdict for the whole door, on every route.
  const { table } = await loadTable(actor.tableId);
  if (table.status === "expired" || table.status === "cancelled" || table.expiresAt <= Date.now()) {
    throw new CommandError("expired", "that table has expired");
  }
  return { actor, canon: d.canon };
}
/**
 * One command body, from either transport's spelling. Fields may sit under
 * `body` or flat beside `type`, and `cmdId` may sit either place; both paths
 * run through here so the transport a client happened to pick cannot change
 * which spellings it may use.
 *
 * The `cmdId` line is not decoration: the WebSocket path used to read only
 * `msg.body`, so a frame-level `cmdId` was silently dropped and the refusal
 * that came back complained about a missing id while echoing the one the
 * client had just sent.
 */
function commandBody(b: Record<string, unknown>): Record<string, unknown> {
  const nested = (b.body && typeof b.body === "object" ? b.body : null) as Record<string, unknown> | null;
  const { type: _t, body: _b, cmdId: _c, ...flat } = b;
  const merged: Record<string, unknown> = nested ? { ...flat, ...nested } : { ...flat };
  if (b.cmdId !== undefined) {
    merged.cmdId = b.cmdId;
  }
  return merged;
}

function describe(why: string): string {
  if (why === "check") {
    return "one character in that code is wrong, so it is a typo rather than a missing table";
  }
  if (why === "alphabet") {
    return "that code uses characters outside the code alphabet";
  }
  return "that is not the length of any code this server issues";
}

/** Run one handler, converting a CommandError into its status and nothing else. */
function route(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req, res).catch((e: unknown) => {
      if (e instanceof CommandError) {
        fail(res, statusFor(e.code), e.code, e.message);
        return;
      }
      next(e);
    });
  };
}

// ------------------------------------------------------------ subscriptions

let subSeq = 0;

/**
 * An SSE response as a subscriber.
 *
 * `queued` reads the response's own unflushed length: a watcher on a slow
 * laptop must be dropped and resumed by seq, not buffered until the process
 * runs out of memory.
 */
function sseSubscriber(res: Response, actor: TableActor, streamId: string, lastEventId: number): Subscriber {
  const id = `sse:${randomUUID()}`;
  let dead = false;
  res.on("close", () => {
    dead = true;
    actor.detach(id);
  });
  return {
    id,
    role: "watcher",
    seat: null,
    streams: new Set([streamId]),
    lastSeen: { [streamId]: lastEventId },
    queued: () => res.writableLength,
    send: (frame: string) => {
      if (dead || res.writableEnded) {
        return false;
      }
      const parsed = JSON.parse(frame) as { seq?: number };
      res.write(`id: ${parsed.seq ?? 0}\ndata: ${frame}\n\n`);
      return true;
    },
  };
}

/** A WebSocket connection as a subscriber; identity arrives in the first frame. */
interface SocketState {
  sub: Subscriber | null;
  token: string | null;
  actor: TableActor | null;
}

const SOCKETS = new WeakMap<WebSocket, SocketState>();

/**
 * A WebSocket connection as a subscriber.
 *
 * The role/seat the caller passes are the ones the SESSION ends up with, which a
 * frame handler cannot know before it has run `enter` - so the handler passes
 * `watcher`/`null` and `openSession` stamps the real identity before registering.
 * They matter: presence is counted from `subs`, and an unstamped player socket
 * would read as a watcher.
 */
function wsSubscriber(
  ws: WebSocket,
  role: "player" | "watcher",
  seat: 0 | 1 | null,
  streams: Set<string>,
  lastSeen: Record<string, number>,
): Subscriber {
  const id = `ws:${randomUUID()}`;
  return {
    id,
    role,
    seat,
    streams,
    lastSeen,
    queued: () => ws.bufferedAmount,
    send: (frame: string) => {
      if (ws.readyState !== ws.OPEN) {
        return false;
      }
      ws.send(frame);
      return true;
    },
  };
}

/** The streams a client asks to follow: the table stream, plus any game named. */
function requestedStreams(tableId: string, requested: unknown): Set<string> {
  const streams = new Set<string>([tableStream(tableId)]);
  const list = Array.isArray(requested) ? requested : [requested];
  for (const r of list) {
    const n = Number(r);
    // The safe-integer rule the query params carry (7a4911e): 1e21 IS an
    // integer, and it built the stream id `g:<table>-1e+21`, which
    // `parseStream` refuses - an unhandled 500 on a caller-controlled field.
    // A number beyond the safe range is not a stream this server has, so it
    // is skipped here and the caller gets the actor's own "no game N" for the
    // numbers that are in range.
    if (Number.isSafeInteger(n) && n > 0) {
      streams.add(gameStream(tableId, n));
    }
  }
  return streams;
}
/**
 * The row's series envelope, parsed once for the two fields a row carries but a
 * reader could not see: `gameNo` (which game is in play, 0 for a lobby) and the
 * `intermission` flag `lineFor` reads. A tombstone's cleared envelope (`"[]"`)
 * and a hand-edited row both land here as an empty object, which is the same
 * answer both would give: no game in play and nothing between games.
 */
function envelopeOf(row: { pending: string }): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.pending) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A tombstone's cleared envelope and a hand-edited row: no game, no pause.
  }
  return {};
}

/** One live-now headline, from a row and nothing else. */
function lineFor(row: {
  name: string;
  status: string;
  format: string;
  seriesLen: number;
  pending: string;
  seatNames: (string | null)[];
}): string {
  const names: (string | null)[] = [row.seatNames[0] ?? null, row.seatNames[1] ?? null];
  const vs = `${names[0] ?? "(waiting)"} vs ${names[1] ?? "(waiting)"}`;
  let env: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.pending) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      env = parsed as Record<string, unknown>;
    }
  } catch {
    // A tombstone's cleared envelope ("[]") and a hand-edited row both land here.
    // The line still names the players; the pace words it cannot know are absent.
  }
  const games = Array.isArray(env.games) ? (env.games as { winnerSeat?: unknown }[]) : [];
  const offset = Number(env.seriesOffset) || 0;
  const wins = [0, 0];
  for (let i = offset; i < games.length; i++) {
    const w = games[i]?.winnerSeat;
    if (w === 0 || w === 1) {
      wins[w] += 1;
    }
  }
  const score = wins[0] || wins[1] ? ` (${wins[0]}-${wins[1]})` : "";
  if (env.seriesResult) {
    return `${vs} - series decided${score}`;
  }
  if (row.format === "single") {
    return `${vs} - one game${score}`;
  }
  // `game N` only while both chairs are filled: a lobby's game 1 has no player
  // yet, and "Men vs (waiting) - game 1 (0-0)" reads as an invitation that has
  // already been accepted. An intermission gets its own words rather than the
  // next game's number, because "game 2" beside a 0-0 scorecard reads as a game
  // in progress when what is in progress is the pause.
  if (names[0] !== null && names[1] !== null) {
    const played = games.length - offset;
    const n = Math.max(1, Number(env.gameNo) || played + 1);
    return `${vs} - ${env.intermission === true ? `between games${score}` : `game ${n}${score}`}`;
  }
  return `${vs} - best of ${row.seriesLen}`;
}

// --------------------------------------------------------------- log reads

/**
 * The row-level facts a log read may need from the table itself - which game it is, which
 * variant hides what, whose name holds which colour - without loading its actor: two
 * indexed reads, no fold. A route that already holds the actor still uses these rather than
 * the actor's private state for the table's IDENTITY, because the actor's belief about the
 * row is a cache of the row, and the hiding rule must be answerable from the truth it guards
 * (the actor's own copy is used only for its statuses, which it changes in its own turn).
 *
 * `id` is on the returned row on purpose: it is half of what a `Hiding` handle is built from
 * (`src/hiding.ts`), so a route that holds this holds the rule's whole input.
 */
async function tableMeta(tableId: string): Promise<{
  table: { id: string; name: string; gameId: string; variant: string; status: string; clockWMs: number | null; clockBMs: number | null; clockPMs: number | null };
  seats: { seat: number; displayName: string | null }[];
}> {
  const { table, seats } = await loadTable(tableId);
  return { table, seats };
}

/** The `table.created` row's payload: the table's own birth certificate. */
async function createdRow(tableId: string): Promise<Record<string, unknown> | undefined> {
  const rows = await readEvents(tableStream(tableId), 1, 1);
  const first = rows[0];
  return first && first.type === "table.created"
    ? (first.payload as Record<string, unknown>)
    : undefined;
}

/**
 * The facts one game's text export is rendered from, in the shape `exportFile`
 * is declared to take. The platform only GATHERS them - the rows, the table's
 * own columns, the seat names and the colour map the `game.started` row already
 * carries - and never interprets them, which is the same division that lets the
 * module own its move payloads.
 */
function exportContext(
  tableId: string,
  table: { name: string; variant: string; clockWMs: number | null; clockBMs: number | null; clockPMs: number | null },
  seats: { seat: number; displayName: string | null }[],
  created: Record<string, unknown> | undefined,
  events: { seq: number; ts: number; actor: string; type: string; payload: unknown }[],
  gameNo: number,
  site: string,
): ExportContext {
  // The colour map is read out of the rows because it is a per-game fact: in an
  // `alternate` series a seat's colour changes with the game number, and only
  // this game's `game.started` row names the mapping the actor derived.
  const seatColor: Record<string, string> = {};
  for (const e of events) {
    if (e.type !== "game.started") {
      continue;
    }
    const sc = (e.payload as Record<string, unknown> | null)?.seatColor as Record<string, unknown> | null;
    if (sc) {
      for (const [seat, color] of Object.entries(sc)) {
        seatColor[seat] = String(color);
      }
    }
  }
  const nameHolding = (color: string): string | null => {
    for (const s of seats) {
      if (seatColor[String(s.seat)] === color) {
        return s.displayName;
      }
    }
    return null;
  };
  return {
    events,
    gameNo,
    tableId,
    tableName: table.name,
    variant: table.variant,
    // The canonical start STRING, from the row that carries it - never a
    // re-derivation, because the row is what a replay and a file must reproduce.
    start: typeof created?.start === "string" ? created.start : null,
    // The pace the table CONFIGURED. What the game actually ran under is in the
    // rows (an accepted `extend` moves the clocks there), and the file names the
    // rule the table was created with, which is what `[TimeControl]` means.
    clock:
      table.clockWMs !== null || table.clockBMs !== null || table.clockPMs !== null
        ? {
            wMs: table.clockWMs ?? null,
            bMs: table.clockBMs ?? null,
            perMoveMs: table.clockPMs ?? null,
          }
        : null,
    whiteName: nameHolding("white"),
    blackName: nameHolding("black"),
    site,
  };
}

/** The door this read was answered on, for the file's `[Site]` header. */
function siteFor(req: Request, code: string): string {
  const proto = String(req.get("x-forwarded-proto") ?? "").split(",")[0].trim() || "http";
  const host = req.get("host") ?? "";
  return host ? `${proto}://${host}/w/${code}` : `/w/${code}`;
}

// ------------------------------------------------------------------ the app

export interface AppHandle {
  app: ReturnType<typeof express>;
  router: Router;
  wss: WebSocketServer;
  /** The `upgrade` listener. Node emits `upgrade` on the http server, so
   *  `server.ts` adds it there; a test can call it directly instead. */
  upgrade(req: IncomingMessage, socket: import("node:net").Socket, head: Buffer): void;
  /** Release the sockets; the production composition root stops the clock driver. */
  close(): void;
}

export function createApp(publicDir: string): AppHandle {
  const app = express();
  const router = express.Router();
  const json = express.json({ limit: MAX_BODY_BYTES });
  // index.html is loaded ONCE here, not lazily per request: it is a build
  // artifact that never changes while the process runs (a redeploy swaps the
  // whole image), and a request handler that reads the file system is a
  // denial-of-service surface CodeQL flags (js/missing-rate-limiting). Both
  // readers - the /tables page and the unfurl door - take this closure value.
  const indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");

  // The rate-limit buckets key on `req.ip`, so this value decides whether a
  // client can mint a fresh bucket per request. `true` trusts EVERY XFF entry,
  // which makes the rightmost (client-writable) one authoritative and the wall
  // trivially bypassable by rotating a left-hand entry. The only proxy in front
  // of this app is the repo's own nginx (`deploy/nginx-game.conf.template`),
  // which appends the real peer to XFF; trusting exactly one hop makes the
  // rightmost entry that one proxy's append the deciding one, and a direct
  // connection (no XFF) keys on the socket peer as before.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // A malformed JSON body is a 400 in the same shape as every other failure,
  // and the message never quotes the body it could not parse.
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api/")) {
      next();
      return;
    }
    noStore(res);
    next();
  });

  // The build emits a content-hashed filename, so a `/main.<hash>.js` URL names one set of
  // bytes forever: a fresh deploy changes the name, never the content behind an old name.
  // Telling the cache that is what makes a redeploy cost one HTML fetch instead of re-fetching
  // the whole bundle from every spectator. Spelled as a path test rather than an
  // `express.static({maxAge})` option because maxAge is per-mount, and the mount also serves
  // `index.html` and the CSS - which must NOT be pinned, or a redeploy would keep serving the
  // page that names the old bundle.
  app.use((req, res, next) => {
    if (/^\/(?:main|three)\.[0-9A-Za-z._-]+\.js$/.test(req.path)) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
    next();
  });

  // ------------------------------------------------------------- entry

  router.post(
    "/api/create",
    json,
    rateGuard("enter"),
    route(async (req, res) => {
      const b = body(req);
      const rawClock = b.clock && typeof b.clock === "object" ? (b.clock as Record<string, unknown>) : null;
      const { actor, session } = await createActor({
        game: String(b.game ?? "chess"),
        variant: String(b.variant ?? "standard"),
        format: b.format === undefined ? undefined : String(b.format),
        seriesLen: b.seriesLen === undefined ? undefined : Number(b.seriesLen),
        sides: b.sides === undefined ? undefined : String(b.sides),
        // Raw numbers, unvalidated: `create` in the actor is the one place that
        // decides what a pace means (the bank is both-or-neither, at least one of
        // the three, the deadline's range), so a body cannot mean one thing to the
        // route and another to the row it lands in. An absent field stays absent:
        // `NaN` is not "no bank", and an empty pace object is refused rather than
        // guessed at.
        clock: rawClock
          ? {
              wMs: rawClock.wMs === undefined ? undefined : Number(rawClock.wMs),
              bMs: rawClock.bMs === undefined ? undefined : Number(rawClock.bMs),
              perMoveMs: rawClock.perMoveMs === undefined ? undefined : Number(rawClock.perMoveMs),
            }
          : null,
        name: b.name === undefined ? undefined : String(b.name),
        tableName: b.tableName === undefined ? undefined : String(b.tableName),
        // Raw on purpose: `hintsOf` in the actor is the one place that decides what a
        // value means, so a body cannot mean one thing to the route and another to the
        // row it lands in.
        hints: b.hints,
        // Raw too, for the same reason: the game module - not this route - owns the
        // start position. `create` calls the module's `normalizeStart` and stores the
        // canonical string it returned, so the platform never parses a FEN, exactly as
        // it never parses a piece name.
        start: b.start === undefined ? undefined : String(b.start),
      });
      send(res, 200, { ok: true, ...session, tableId: actor.tableId });
    }),
  );

  router.post(
    "/api/resolve",
    json,
    rateGuard("resolve"),
    route(async (req, res) => {
      const b = body(req);
      const canon = decodeForBody(b.code);
      const actor = await actorForCode(canon);
      send(res, 200, { ok: true, preview: await actor.preview(canon) });
    }),
  );

  router.post(
    "/api/enter",
    json,
    rateGuard("enter"),
    route(async (req, res) => {
      const b = body(req);
      const canon = decodeForBody(b.code);
      const actor = await actorForCode(canon);
      const session = await actor.enter({
        code: canon,
        name: b.name === undefined ? undefined : String(b.name),
        lastSeq: b.lastSeq === undefined ? undefined : Number(b.lastSeq),
      });
      send(res, 200, { ok: true, ...session });
    }),
  );

  // ------------------------------------------------------- quick-match pool

  /**
   * The quick-match pool's four routes. The flow is one long-poll per state:
   * `join` puts a player in the queue (and pairs them at once if the queue
   * already holds somebody), `wait` blocks until the player's state changes or
   * the poll window lapses (`idle`, and the client re-arms), `ready` is the
   * second button, and `leave` is the way out. A table is created only once
   * BOTH players have answered the check, so nothing here touches the database
   * for a player who never presses.
   */
  router.post(
    "/api/lobby/join",
    json,
    rateGuard("lobby"),
    route(async (req, res) => {
      const b = body(req);
      const name = String(b.name ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 48);
      if (name === "") {
        fail(res, 400, "bad_name", "set your player name - the quick match needs one");
        return;
      }
      const joined = getLobby().join(name);
      noStore(res);
      send(res, 200, { ok: true, poolId: joined.id, state: joined.state });
    }),
  );

  router.post(
    "/api/lobby/ready",
    json,
    rateGuard("cmd"),
    route(async (req, res) => {
      const b = body(req);
      const poolId = typeof b.poolId === "string" ? b.poolId : "";
      if (!/^[0-9A-Za-z_-]{1,32}$/.test(poolId)) {
        fail(res, 400, "bad_command", "a poolId is required");
        return;
      }
      getLobby().ready(poolId);
      noStore(res);
      send(res, 200, { ok: true });
    }),
  );

  router.post(
    "/api/lobby/leave",
    json,
    rateGuard("cmd"),
    route(async (req, res) => {
      const b = body(req);
      const poolId = typeof b.poolId === "string" ? b.poolId : "";
      if (!/^[0-9A-Za-z_-]{1,32}$/.test(poolId)) {
        fail(res, 400, "bad_command", "a poolId is required");
        return;
      }
      getLobby().leave(poolId);
      noStore(res);
      send(res, 200, { ok: true });
    }),
  );

  /**
   * The long-poll. Blocks until the player's state changes; `idle` is the
   * poll window lapsing and means "re-arm", nothing about the player. The
   * seated answer carries ONLY this player's own session - the opponent's
   * token and resume code are never sent to the wrong tab.
   */
  router.post(
    "/api/lobby/wait",
    json,
    rateGuard("cmd"),
    route(async (req, res) => {
      const b = body(req);
      const poolId = typeof b.poolId === "string" ? b.poolId : "";
      if (!/^[0-9A-Za-z_-]{1,32}$/.test(poolId)) {
        fail(res, 400, "bad_command", "a poolId is required");
        return;
      }
      // The poll window is the server's to choose, not the caller's. A request
      // may only ask for LESS than the cap: the value is checked against the
      // cap by comparison, and anything that does not pass - missing,
      // non-numeric, zero, negative, or above the cap - is the cap. The value
      // reaching the timer is bounded by that comparison, so no
      // caller-controlled duration ever allocates one.
      const asked = Number(b.timeoutMs);
      const timeoutMs =
        Number.isFinite(asked) && asked > 0 && asked <= WAIT_POLL_MS ? Math.trunc(asked) : WAIT_POLL_MS;
      const outcome = await getLobby().wait(poolId, timeoutMs);
      noStore(res);
      if (outcome.kind === "settled") {
        send(res, 200, {
          ok: true,
          kind: "settled",
          seat: outcome.seat.seat,
          name: outcome.seat.name,
          opponent: outcome.opponent,
          tableId: outcome.seat.tableId,
          session: outcome.seat.session,
          resume: outcome.seat.resume,
        });
        return;
      }
      send(res, 200, { ok: true, ...outcome });
    }),
  );

  /** The pool's shape right now: how many are waiting, how many are paired. */
  router.get(
    "/api/lobby/status",
    rateGuard("list"),
    route(async (_req, res) => {
      noStore(res);
      send(res, 200, { ok: true, ...getLobby().status() });
    }),
  );

  // -------------------------------------------------------------- commands

  router.post(
    "/api/cmd/:tableId",
    json,
    rateGuard("cmd"),
    route(async (req, res) => {
      const b = body(req);
      const type = typeof b.type === "string" ? b.type : "";
      const actor = await actorForTable(req.params.tableId);
      const ack = await actor.command(bearer(req), type, commandBody(b));
      send(res, 200, { ok: true, ...ack });
    }),
  );

  /** The resume path over HTTP, so a client with no socket can still catch up. */
  router.post(
    "/api/hello",
    json,
    rateGuard("cmd"),
    route(async (req, res) => {
      const b = body(req);
      const token = bearer(req) || String(b.token ?? "");
      // The tableId is an address, not a payload: `String(["ABCD1234"])` is
      // `"ABCD1234"`, so a coerced field would let a JSON array open a session
      // through an address the caller never typed as a string. A non-string is
      // the same "no such table" the regex already answers for.
      const tableId = typeof b.tableId === "string" ? b.tableId : "";
      const actor = await actorForTable(tableId);
      const streams = requestedStreams(tableId, b.streams);
      const lastSeen = (b.lastSeen && typeof b.lastSeen === "object" ? b.lastSeen : {}) as Record<string, number>;
      const probe = makeProbe();
      probe.streams = streams;
      probe.lastSeen = lastSeen;
      const session = await actor.hello(token, probe);
      send(res, 200, { ok: true, ...session });
    }),
  );

  // ------------------------------------------------------------- reads

  router.get(
    "/api/health",
    route(async (_req, res) => {
      send(res, 200, { ok: true, version: VERSION, actors: actorCountSafe() });
    }),
  );

  router.get("/api/version", (_req, res) => {
    send(res, 200, { ok: true, version: VERSION, games: listModules() });
  });

  /**
   * The live-now directory: the one read on this platform that asks for no
   * credential and names tables a reader has never met.
   *
   * It is safe to be unauthenticated for the same reason a watch link is: every
   * fact a row carries is a fact a watch link already shows (a name, the two
   * seats' names, the variant, the format, where the series stands, and the
   * watch code itself - a watch code is public by definition). What it does NOT
   * show is a credential a reader does not already hold, so listing a table costs
   * the organizer nothing they were keeping secret.
   *
   * The rows come from ONE indexed query in the store, with zero actors resident:
   * loading an actor faults in its state, and a directory that did that per row
   * would let anyone holding the door URL make the server load other people's
   * tables. So the headline line is composed here, from the row plus the
   * envelope JSON in `pending`, and it is deliberately weaker than the actor's
   * own `table.headline` - enough for a reader to choose what to open, at no cost
   * to the tables they did not open.
   */
  router.get(
    "/api/live",
    rateGuard("list"),
    route(async (req, res) => {
      const asked = Number(req.query.limit ?? LIST_DEFAULT);
      // Clamped, not refused: the repo clamps a cursor rather than blaming the
      // client for the number it sent, and a 404-shaped answer to `?limit=999`
      // would teach a door page to stop asking.
      const limit = Number.isFinite(asked)
        ? Math.min(LIST_MAX, Math.max(1, Math.trunc(asked)))
        : LIST_DEFAULT;
      const now = Date.now();
      const rows = await listListed(limit);
      const tables: Record<string, unknown>[] = [];
      for (const r of rows) {
        // A row with no openable link is not a row: the watch code is the click.
        if (typeof r.watch !== "string" || r.watch === "") {
          continue;
        }
        const env = envelopeOf(r);
        tables.push({
          watch: r.watch,
          name: r.name,
          status: r.status,
          game: r.gameId,
          variant: r.variant,
          format: r.format,
          seriesLen: r.seriesLen,
          // Which game of the series is in play (0 for a lobby's first game),
          // and whether this table's variant hides information - the MODULE's
          // answer, never a name match, the same question `preview` asks with
          // `hides`. Both were in `pending` and unreachable without parsing it.
          gameNo: Number(env.gameNo) || 0,
          hides: getModule(r.gameId)?.hidesInformation?.(r.variant) === true,
          seatNames: r.seatNames,
          line: lineFor(r),
          // Ephemeral like `seatPresent`, and deliberately 0 rather than null when
          // no process is holding this table: a directory that says "unknown"
          // about its own tables would make the reader think the read broke.
          watchers: residentSubCount(r.id),
          // The two instants that make an old listing honest. The TTL is 30
          // days, so an abandoned listing is still a row; `createdAt` says how
          // old the table is and `lastPlayerAt` when a player last acted on it
          // - the only difference between a lobby and a table everybody forgot
          // about. `listedAt` sorts the list; these two say what it is about.
          createdAt: r.createdAt,
          lastPlayerAt: r.lastPlayerAt,
          // The pace, as the table row spells it (null bank is "no bank"). A
          // spectator is choosing what to sit INTO, and a clock is the one
          // table fact they cannot infer from a headline.
          clocks: { wMs: r.clockWMs, bMs: r.clockBMs, perMoveMs: r.clockPMs },
          listedAt: r.listedAt,
          expiresInDays: Math.max(0, Math.ceil((r.expiresAt - now) / 86_400_000)),
        });
      }
      // A changing list, and no per-reader difference to key a cache on: every
      // reader of this URL gets the same bytes, so `Vary` would only teach a
      // proxy to keep more copies of one answer.
      res.setHeader("Cache-Control", "no-cache");
      send(res, 200, { ok: true, limit, tables });
    }),
  );

  /**
   * The per-game feed: the games whose logs saw a move or an undo in the last
   * 24 hours, newest activity first. Same unauthenticated contract as
   * `/api/live` - every fact a row carries is a fact a watch link already
   * shows - but the unit is a GAME, not a table, so a series with three active
   * games answers three rows. Inclusion, the activity window, the ordering and
   * the limit are one raw query in the store; the metadata lookup happens only
   * for the rows that survived it. `completed` is informational: a finished
   * game with a recent move is on the feed exactly like one in play.
   */
  router.get(
    "/api/games",
    rateGuard("list"),
    route(async (req, res) => {
      // The same clamping as `/api/live`: a number is truncated and capped,
      // anything else falls back to the default rather than being refused.
      const asked = Number(req.query.limit ?? LIST_DEFAULT);
      const limit = Number.isFinite(asked)
        ? Math.min(LIST_MAX, Math.max(1, Math.trunc(asked)))
        : LIST_DEFAULT;
      const now = Date.now();
      const rows = await listGames(limit, now);
      const games: Record<string, unknown>[] = [];
      for (const r of rows) {
        // A row with no openable link is not a row: the watch code is the click.
        if (typeof r.watch !== "string" || r.watch === "") {
          continue;
        }
        const seats = `${r.seatNames[0] ?? "(waiting)"} vs ${r.seatNames[1] ?? "(waiting)"}`;
        const series = r.format === "single"
          ? "one game"
          : `${r.format === "bestOf" ? "best of" : "play"} ${r.seriesLen}`;
        games.push({
          watch: r.watch,
          tableId: r.tableId,
          name: r.name,
          game: r.game,
          variant: r.variant,
          gameNo: r.gameNo,
          format: r.format,
          seriesLen: r.seriesLen,
          seatNames: r.seatNames,
          clocks: { wMs: r.clockWMs, bMs: r.clockBMs, perMoveMs: r.clockPMs },
          watchers: residentSubCount(r.tableId),
          line: `${seats} - game ${r.gameNo}${r.completed ? " completed" : ""}`,
          startedAt: r.startedAt,
          endedAt: r.endedAt,
          result: r.result,
          series,
          lastActivityAt: r.lastActivityAt,
          completed: r.completed,
          createdAt: r.createdAt,
          lastPlayerAt: r.lastPlayerAt,
          expiresInDays: Math.max(0, Math.ceil((r.expiresAt - now) / 86_400_000)),
          hides: getModule(r.game)?.hidesInformation?.(r.variant) === true,
        });
      }
      res.setHeader("Cache-Control", "no-cache");
      send(res, 200, { ok: true, limit, games });
    }),
  );

  /**
   * The destination the strip's *see all* points at: the same page the door is,
   * which is the whole point of a pane rather than a separate file - one bundle,
   * one stylesheet, one router, and the directory is a FACE of the app the way
   * the door and the table are. The page boots on the path (no code, no fragment,
   * no stored session) and shows the games pane, which reads the same
   * `/api/games` feed the strip reads, at the cap.
   */
  router.get("/tables", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(indexHtml);
  });

  // The public door: a watch code is the one credential that belongs in a URL.
  router.get(
    "/w/:code",
    route(async (req, res) => {
      const { actor } = await watchActor(req.params.code);
      const preview = await actor.preview(req.params.code);
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(watchPage(preview, indexHtml));
    }),
  );

  router.get(
    "/w/:code/events",
    route(async (req, res) => {
      const { actor } = await watchActor(req.params.code);
      // A rotated link guards its log too: a bookmark kept reading a URL whose
      // whole purpose was to stop being read. (The HTML door gets this from
      // `preview`; these are the routes a saved link actually hits.)
      await actor.assertDoor(req.params.code);
      const tableId = actor.tableId;
      // A `g`/`from`/`to` that is not a number, or is a number no stream or seq
      // can carry (NaN, or beyond the safe-integer range where `String(1e21)`
      // is `"1e+21"` and `parseStream` refuses it), is a query that says
      // nothing - and the route's own defaults are what "nothing" means here:
      // the game in play, from the first row, to the head. Handing one of those
      // downstream instead built a stream id `parseStream` refuses
      // (`g:<table>-1e+21`) and a Prisma filter it rejects (`Argument gte is
      // missing`) - both unhandled 500s.
      const askedGameRaw = Number(req.query.g ?? 0);
      const askedGame = Number.isSafeInteger(askedGameRaw) && askedGameRaw >= 0 ? askedGameRaw : 0;
      const formatRaw = req.query.format;
      if (formatRaw !== undefined && formatRaw !== "json" && formatRaw !== "pgn") {
        throw new CommandError("bad_command", "format is pgn or json");
      }
      const wantPgn = formatRaw === "pgn";
      const fromRaw = Number(req.query.from ?? 1);
      const from = Number.isSafeInteger(fromRaw) && fromRaw >= 1 ? fromRaw : 1;
      const toRaw = req.query.to;
      const toRawNum = toRaw === undefined ? null : Number(toRaw);
      const to =
        toRawNum === null || (Number.isSafeInteger(toRawNum) && toRawNum >= 1) ? toRawNum : null;

      // ---- the text file: one game, whole, rendered by the module that wrote the rows.
      if (wantPgn) {
        const meta = await tableMeta(tableId);
        const mod = getModule(meta.table.gameId);
        // Checked before anything about the game, because this refusal is about the
        // GAME, not about which game: a table of a game that ships no text format
        // says so whatever `?g=` the reader named.
        if (!mod?.exportFile) {
          throw new CommandError("bad_command", "that game exports no text format");
        }
        // `g` is optional on the export and the game a reader means when they name
        // none is the one being played now - the rule `/w/<code>/view` already
        // applies to an absent `g`. A lobby table has no such game and says so.
        let gameNo = Number.isInteger(askedGame) && askedGame > 0 ? askedGame : 0;
        if (gameNo === 0) {
          const now = (await actor.projectionFor("watcher", null)).table as Record<string, unknown> | undefined;
          gameNo = Number(now?.gameNo) || 0;
          if (gameNo === 0) {
            throw new CommandError("bad_command", "nothing has been played on this table yet");
          }
        }
        const gameStreamId = gameStream(tableId, gameNo);
        // The hiding rule, asked once and used twice below: while this game's rows are
        // still withheld its file does not exist at all, and the moment they are not
        // withheld is exactly the moment its bytes are forever. Both are the same fact -
        // `keysForGame` answers null the instant the rows are public - and the file is
        // the one rendering that COULD not be per-reader, so it gets served only when
        // there is nothing left to hide.
        const hiding = hidingFor(meta.table);
        const hidden = await hiding.keysForGame(meta.table.status, gameNo);
        if (hidden !== null) {
          fail(
            res,
            409,
            "bad_command",
            "that game is still hidden - the file would say more than the board is telling you",
          );
          return;
        }
        // The file IS the game, so a `?from`/`?to` window is not honoured here: a
        // file that starts at ply 9 is not a file anyone can open. The rows are the
        // whole-truth read, which is what `eventsFrom` answers: a renderer must never be
        // handed a withheld null it would then write out as a move nobody can read.
        const rows = await actor.eventsFrom(gameStreamId, 1, null);
        const file = mod.exportFile(
          exportContext(
            tableId,
            meta.table,
            meta.seats,
            await createdRow(tableId),
            rows,
            gameNo,
            siteFor(req, req.params.code),
          ),
        );
        if (isModuleError(file)) {
          throw new CommandError(file.code, file.message);
        }
        // Seat names can change during an intermission, and an accepted rematch can
        // move a finished TABLE back to live. Only expired/cancelled tables are
        // terminal for this renderer; a finished table is not immutable yet.
        res.setHeader(
          "Cache-Control",
          (meta.table.status === "expired" || meta.table.status === "cancelled")
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        );
        if (req.query.download !== undefined) {
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="newchess-${tableId}-game${gameNo}.pgn"`,
          );
        }
        res.status(200).setHeader("Content-Type", file.mediaType).send(file.text);
        return;
      }

      // ---- the JSON log. The rows, the head and the withholding are all answered by ONE
      // read of ONE stream: `readRows` is the only place the hiding rule touches a range,
      // so the `redacted` flag, the sentence that explains it, the cache header and the
      // bytes below them are one answer rather than three questions asked next to each
      // other. A route that asked the rule separately could describe rows it had not
      // withheld anything from as `redacted`, and could pin a range whose rendering was
      // about to flip.
      const namedGame = Number.isInteger(askedGame) && askedGame > 0 ? askedGame : 0;
      const streamId = namedGame > 0 ? gameStream(tableId, namedGame) : tableStream(tableId);
      const read = await actor.readRows(streamId, from, to);
      const events = read.rows;
      // `download` is the save affordance: the same JSON, as a file, with a name, so an
      // export is a link and not a clipboard dance. It is never immutable: a saved file
      // has no cache to invalidate, and naming it `no-cache` costs a reader nothing.
      if (req.query.download !== undefined) {
        res.setHeader("Content-Disposition", `attachment; filename="newchess-${tableId}.json"`);
        res.setHeader("Cache-Control", "no-cache");
        const body0 = read.withheld
          ? { tableId, stream: streamId, from, to, redacted: true, note: REDACTION_NOTE, events }
          : { tableId, stream: streamId, from, to, events };
        res.status(200).type("json").send(JSON.stringify(body0, null, 1));
        return;
      }
      // A range that reaches the head can still change; a range below it is immutable,
      // which is what lets a replay scrub without re-fetching. A HIDING table's rows are
      // not pinned even below the head: the stored bytes do not change, but their
      // RENDERING flips the moment the game ends or the table stops playing, and a cache
      // that had kept the withheld copy would go on serving a finished game as though it
      // were still in play.
      const sealed = to !== null && to < read.head && !read.withheld;
      const stableHead = sealed ? to : read.head;
      res.setHeader(
        "Cache-Control",
        sealed ? "public, max-age=31536000, immutable" : "no-cache",
      );
      send(
        res,
        200,
        read.withheld
          ? { ok: true, stream: streamId, head: stableHead, redacted: true, note: REDACTION_NOTE, events }
          : { ok: true, stream: streamId, head: stableHead, events },
      );
    }),
  );

  /**
   * Rewind and replay: a projection folded to a past seq, server-side.
   *
   * The watch code in the path is the door and the bearer, when one is sent, is
   * the *perspective* - see `TableActor.viewerFor`. A spectator's read is the
   * public view; a seated player's read is their own.
   */
  router.get(
    "/w/:code/view",
    route(async (req, res) => {
      const { actor } = await watchActor(req.params.code);
      await actor.assertDoor(req.params.code);
      // The same rule as the events route: a `seq`/`g` that is not a number,
      // or is beyond the safe-integer range (where `String(1e21)` is `"1e+21"`
      // and a stream id built from it is one `parseStream` refuses), says
      // nothing - the head, and the game in play - rather than reaching
      // `viewAt` as a NaN or an exponent-spelling number.
      const seqRaw = Number(req.query.seq ?? 0);
      const seq = Number.isSafeInteger(seqRaw) && seqRaw >= 0 ? seqRaw : 0;
      const gameNoRaw = Number(req.query.g ?? 0);
      const gameNo = Number.isSafeInteger(gameNoRaw) && gameNoRaw > 0 ? gameNoRaw : 0;
      const resolved = await actor.viewAtRequested(
        seq,
        gameNo > 0 ? gameNo : null,
        await actor.viewerFor(bearer(req)),
      );
      // `no-cache` alone is not enough now that the answer depends on the bearer:
      // two readers of ONE url get different bodies (seat 0 sees white below, seat
      // 1 sees black below), so a cache that keys on the url alone would hand one
      // player the other's board. `Vary` names the header the answer was chosen by.
      res.setHeader("Vary", "Authorization");
      res.setHeader("Cache-Control", "no-cache");
      send(res, 200, { ok: true, ...resolved });
    }),
  );

  router.get(
    "/w/:code/stream",
    route(async (req, res) => {
      const { actor } = await watchActor(req.params.code);
      await actor.assertDoor(req.params.code);
      // The same safe-integer rule as `/events` and `/view`: an exponent-spelling
      // `g` (1e21) would build a stream id `parseStream` refuses, and this route
      // has already committed to a status by the time it could answer anything.
      const gameNoRaw = Number(req.query.g ?? 0);
      const gameNo = Number.isSafeInteger(gameNoRaw) && gameNoRaw > 0 ? gameNoRaw : 0;
      const streamId = gameNo > 0 ? gameStream(actor.tableId, gameNo) : tableStream(actor.tableId);
      const lastEventId = Math.trunc(Number(req.get("last-event-id") ?? 0) || 0);
      // The head is asked for BEFORE anything is written, and attaching after it.
      // `?g=` names a game the table has not started (a lobby's game 1, or a number
      // past the series) and asking is what throws `bad_command` for it; once `200`
      // + `text/event-stream` has been flushed there is no status left to answer
      // with, so the error reply throws ERR_HTTP_HEADERS_SENT on a sent response.
      // That throw was uncaught: the process exited and took every other table's
      // sockets with it. `/events` and `/view` answer 400 for the same request only
      // because they answer before writing anything.
      const head = await actor.streamHeadOf(streamId);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const sub = sseSubscriber(res, actor, streamId, lastEventId);
      actor.attach(sub);
      // From here the response is already promised, so a failure is a DROPPED STREAM
      // and not a 4xx: the client's `Last-Event-ID` resume contract is exactly the
      // recovery for a connection that ended before its snapshot, and the
      // subscriber has to leave the actor's fan-out when the write fails.
      try {
        // The catch-up tail is the same rendering this reader's sockets are being given
        // live, so it goes through the reader's read and not the whole-truth one: a watcher
        // who reconnects mid hidden-information game must not get the withheld plies back
        // whole from the gap-fill alone, which would make the log they hold depend on the
        // moment they happened to drop.
        const tail =
          lastEventId < head ? (await actor.readRows(streamId, lastEventId + 1, head)).rows : [];
        for (const e of tail) {
          sub.send(JSON.stringify({ seq: e.seq, ts: e.ts, actor: e.actor, type: e.type, payload: e.payload }), e.seq);
        }
        // The snapshot names its seq TWICE on purpose. The top-level one is what
        // `sseSubscriber.send` publishes as the frame's `id:` line, and that id is
        // the seq a disconnected client resumes from (`Last-Event-ID`); without it
        // the id line fell back to 0 and every reconnect replayed the whole log,
        // which is indistinguishable from a first visit. The payload copy is the
        // `snapshot{projection, seq}` shape the plan's readers consume.
        const projection = await actor.projectionFor("watcher", null, gameNo > 0 ? gameNo : undefined);
        sub.send(JSON.stringify({
          type: "snapshot",
          seq: head,
          payload: { projection: { ...projection, seq: head }, seq: head },
        }), head);
        res.write(": open\n\n");
      } catch (e) {
        actor.detach(sub.id);
        console.error(`stream ${streamId}: ${(e as Error)?.message ?? String(e)}`);
        res.end();
      }
    }),
  );

  // --------------------------------------------------------------- static

  // Static goes first: `GET /w/<code>` is an API route and `/w/<code>/events` is
  // one too, so a static handler mounted in between would try to serve the
  // deeper path from disk, 404 it, and never reach the route. With static ahead
  // of the router, an exact file (index.html, index.js, the tilesets) still
  // wins, and everything else falls through to the routes below.
  app.use(express.static(publicDir, { index: "index.html" }));
  app.use(router);
  app.use((req, res) => {
    fail(res, 404, "unknown_path", `no route for ${req.method} ${req.path}`);
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // Express's own body-parser failure and anything unexpected: same shape,
    // and never the request body (which for `enter` is a claim-once code).
    const e = err as { status?: number; type?: string; message?: string };
    if (e && (e.type === "entity.too.large" || e.type === "entity.parse.failed")) {
      fail(res, 400, "bad_command", e.type === "entity.too.large" ? "that body is too large" : "that body is not JSON");
      return;
    }
    // raw-body answers a request that stopped mid-body (a client hanging up,
    // a phone switching networks) with a BadRequestError named "request
    // aborted" - no `type`, so the two named failures above miss it. It is a
    // client-side failure, not a server fault: 400, and no stack trace for
    // something the server did not do.
    if (e && e.status === 400 && /aborted/i.test(e.message ?? "")) {
      fail(res, 400, "bad_command", "that request stopped before its body arrived");
      return;
    }
    console.error(`request failed: ${(err as Error)?.stack ?? String(err)}`);
    if (!res.headersSent) {
      fail(res, 500, "bad_state", "the server could not answer that");
    }
  });

  // ------------------------------------------------------------- websockets

  const wss = new WebSocketServer({ noServer: true });
  const upgrade = (req: IncomingMessage, socket: import("node:net").Socket, head: Buffer): void => {
    // Only the socket endpoint upgrades. `req.url` on an upgrade is the raw
    // request target, so the path is what matters (`/api/ws?x=1` is the same
    // endpoint), and a trailing tableId is accepted because a tableId is not a
    // credential: identity is still proved in the first frame body, which is the
    // reason no code can ever reach this line or the gateway's access log.
    const path = req.url ? req.url.split("?")[0] : "";
    if (path !== "/api/ws" && !path.startsWith("/api/ws/")) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };
  // Node emits `upgrade` on the http **server**, never on the Express app (which
  // is not an http.Server and receives no connection of its own), so `server.ts`
  // wires this listener onto the server it creates and the handle exports it.
  // Attaching it to `app` - which the first draft did - silently 404s every
  // handshake: the connection falls through to the router, which has no
  // `/api/ws` route, and the failure looks like a missing endpoint rather than a
  // listener on the wrong object.
  wss.on("connection", (ws: WebSocket) => {
    SOCKETS.set(ws, { sub: null, token: null, actor: null });
    ws.on("message", (data: Buffer | string) => {
      void handleFrame(ws, String(data));
    });
    ws.on("close", () => {
      const st = SOCKETS.get(ws);
      if (st?.sub && st.actor) {
        st.actor.detach(st.sub.id);
      }
      st?.actor?.touch();
    });
    ws.on("error", () => ws.close());
  });

  async function handleFrame(ws: WebSocket, raw: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      // Refused by name, and the transport stays open: a frame this server could
      // not read is a client bug, not a dead credential, and the client has
      // nothing to recover except its own next write. Closing here turned a
      // malformed heartbeat into a reconnect (and a reconnect into a fresh
      // session) for a client that had not lost anything.
      reply(ws, { ok: false, code: "bad_command", message: "each frame must be one JSON object" });
      return;
    }
    const state = SOCKETS.get(ws);
    if (!state) {
      ws.close();
      return;
    }
    const type = typeof msg.type === "string" ? msg.type : "";

    try {
      if (type === "enter" || type === "hello") {
        if (state.actor) {
          await handleCommand(ws, state, type, msg);
          return;
        }
        // The same rule as the HTTP hello route (f2e2318): the tableId is an
        // address, not a payload, so `String(["ABCD1234"])` must not rescue a
        // JSON array into a session. A non-string reads as the empty string and
        // answers the usual "no such table".
        const tableId = typeof msg.tableId === "string" ? msg.tableId : "";
        const actor = type === "enter" ? await actorForCode(decodeForBody(msg.code)) : await actorForTable(tableId);
        const streams = requestedStreams(actor.tableId, msg.streams);
        const lastSeen = (msg.lastSeen && typeof msg.lastSeen === "object" ? msg.lastSeen : {}) as Record<string, number>;
        // The socket's OWN subscriber, stamped with the identity the session
        // turns out to have. The earlier probe (`send: () => true`) was the bug
        // this fixes: it registered fine, so presence counted the socket, but it
        // discarded every frame - a player at a board that updated only when they
        // re-requested it, and a `session.taken` that never reached the tab it was
        // about.
        const sub = wsSubscriber(ws, "watcher", null, streams, lastSeen);
        const session =
          type === "enter"
            ? await actor.enter(
                {
                  code: decodeForBody(msg.code),
                  name: msg.name === undefined ? undefined : String(msg.name),
                  lastSeq: msg.lastSeq === undefined ? undefined : Number(msg.lastSeq),
                },
                sub,
              )
            : await actor.hello(String(msg.token ?? ""), sub);
        state.actor = actor;
        state.token = session.token;
        state.sub = sub;
        reply(ws, { ok: true, type: "session", ...session });
        for (const streamId of streams) {
          const tail = session.tails[streamId];
          if (!tail) {
            continue;
          }
          for (const e of tail.events) {
            sub.send(JSON.stringify({ seq: e.seq, ts: e.ts, actor: e.actor, type: e.type, payload: e.payload }), e.seq);
          }
        }
        return;
      }
      if (!state.actor) {
        reply(ws, { ok: false, code: "unknown_token", message: "send enter or hello first" });
        ws.close();
        return;
      }
      await handleCommand(ws, state, type, msg);
    } catch (e) {
      if (e instanceof CommandError) {
        reply(ws, { ok: false, code: e.code, message: e.message, cmdId: msg.cmdId });
        // A credential that no longer works is not worth keeping a socket for:
        // the client must re-enter, and the server has nothing left to say to it.
        if (e.code === "expired_token" || e.code === "unknown_token" || e.code === "expired") {
          ws.close();
        }
        return;
      }
      console.error(`ws frame failed: ${(e as Error).stack ?? String(e)}`);
      reply(ws, { ok: false, code: "bad_state", message: "the server could not answer that", cmdId: msg.cmdId });
    }
  }

  async function handleCommand(
    ws: WebSocket,
    state: SocketState,
    type: string,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const actor = state.actor;
    if (!actor) {
      return;
    }
    // `ping` is the actor's own verb (`ping()`), not a command: it needs no
    // cmdId, needs no seat, and answers for a watcher exactly as for a player.
    if (type === "ping") {
      const pong = await actor.ping(state.token ?? "");
      reply(ws, { ok: true, type: "pong", seq: pong.seq, projection: pong.projection });
      return;
    }
    // One merge for both transports (see `commandBody`): a frame-level `cmdId`
    // must reach the actor, or the idempotency the plan promises is a lie on
    // the socket path and the refusal blames the client for sending it.
    const ack = await actor.command(state.token ?? "", type, commandBody(msg));
    reply(ws, { ok: true, type: "ack", ...ack });
  }

  function reply(ws: WebSocket, frame: unknown): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  const sweepTimer = setInterval(() => void sweep(), 60_000);
  sweepTimer.unref?.();

  return {
    app,
    router,
    wss,
    close(): void {
      clearInterval(sweepTimer);
      for (const ws of wss.clients) {
        ws.close();
      }
      wss.close();
    },
    upgrade,
  } as AppHandle & { upgrade: typeof upgrade };
}

// ------------------------------------------------------------ page assembly

/**
 * A subscriber that carries no socket: the HTTP hello probe. `transient` is
 * what keeps it out of `subs` - an HTTP caller has no close event, so a probe
 * registered as a watcher would never leave, would count toward presence, and
 * would be handed a copy of every event the table ever wrote again.
 */
function makeProbe(): Subscriber {
  return {
    id: `probe:${randomUUID()}`,
    role: "watcher",
    seat: null,
    transient: true,
    streams: new Set<string>(),
    lastSeen: {},
    send: () => true,
    queued: () => 0,
  };
}

/** Decode a code that arrived in a body; the failure is the client's message key. */
function decodeForBody(v: unknown): string {
  if (typeof v !== "string") {
    throw new CommandError("bad_command", "a code is required");
  }
  const d = decodeAnyCode(v);
  if (!d.ok) {
    const why = d.why === "check" ? "typo" : d.why;
    throw new CommandError(why, describe(d.why));
  }
  return d.canon;
}

/** `hmacLookup` for the table's own stream key, used by the events cache rule. */
export function streamKeyFor(tableId: string): string {
  return hmacLookup(tableStream(tableId).slice(2));
}

/**
 * The unfurlable door for a watch code.
 *
 * The body is the same app the root serves (so one bundle, one place that
 * renders a projection), with the unfurl metadata the chat clients read placed
 * in front of it. The title names the players, never the code: an og:title that
 * quoted the code would put the credential in the very preview the link is
 * shared for.
 *
 * `indexHtml` is the page `createApp` loaded once at startup: index.html is a
 * build artifact that never changes while the process runs (a redeploy swaps the
 * whole image), so no request path reads the file system. That is also what
 * keeps the file-system access out of a request handler - a handler that reads
 * the disk lazily is a denial-of-service surface (one reader per request until
 * the page cache warms), and the static mount already serves this exact file
 * with the OS doing the caching.
 */
function watchPage(preview: Preview, indexHtml: string): string {
  const title = esc(preview.headline);
  // The pasted start is the one table fact a chat preview would otherwise keep to
  // itself: a link that opens on a position nobody expected surprises the clicker,
  // and a description that only says "watch it live" lets the surprise arrive late.
  // `start` is the module's canonical string or null, so this is a read and not a parse.
  const desc = esc(
    `${preview.seatNames.filter((n) => n !== null).length} of 2 seats taken - watch it live, no account needed` +
      (preview.start === null || preview.start === "" ? "" : " - starts from a position"),
  );
  const meta = [
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:description" content="${desc}">`,
    `<meta name="twitter:card" content="summary">`,
    `<meta name="newchess:table" content="${esc(preview.tableId)}">`,
  ].join("\n	");
  return indexHtml.replace("</head>", `\t${meta}\n</head>`);
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Soft failure for /api/health: the count is nice to have, not load-bearing. */
function actorCountSafe(): number {
  try {
    return actorCountFn();
  } catch {
    return -1;
  }
}

// Late-bound so importing this module does not require actors' registry to be
// initialized first (the test suite imports both orders).
import * as actorsRuntime from "./actors.js";
let actorCountFn: () => number = () => actorsRuntime.actorCount();
/** Test seam: replace the health gauge's source. */
export function setActorCounter(fn: () => number): void {
  actorCountFn = fn;
}

export { MAX_REPLAY_EVENTS };
