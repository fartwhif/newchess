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
  sweep,
  type Preview,
  type Subscriber,
  type TableActor,
} from "./actors";
import { decodeAnyCode, hmacLookup } from "./codes";
import { listModules } from "./games";
import { gameStream, tableStream } from "./store";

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
 * (2) Static is mounted last. `/nope` 404s because nothing matched; an unknown
 * verb answers 404 JSON, not the retired `listener.php` contract's "200 with an
 * empty body".
 */

/** Version reported by `/api/version`; the container bakes the commit into env. */
const VERSION = process.env.APP_VERSION ?? "dev";
/** A command body larger than this is refused before it is parsed. */
const MAX_BODY_BYTES = 256 * 1024;
/** The events a replay may carry in one response. */
const MAX_REPLAY_EVENTS = 2000;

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
 */
interface Bucket {
  tokens: number;
  updatedMs: number;
}

const BUCKETS: Record<string, Map<string, Bucket>> = {
  resolve: new Map(),
  enter: new Map(),
  cmd: new Map(),
};
const RATE: Record<string, { perMinute: number; burst: number }> = {
  resolve: { perMinute: 10, burst: 5 },
  enter: { perMinute: 20, burst: 5 },
  cmd: { perMinute: 60, burst: 20 },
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
  return { actor: await actorForCode(d.canon), canon: d.canon };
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
    if (Number.isInteger(n) && n > 0) {
      streams.add(gameStream(tableId, n));
    }
  }
  return streams;
}

// ------------------------------------------------------------------ the app

export interface AppHandle {
  app: ReturnType<typeof express>;
  router: Router;
  wss: WebSocketServer;
  /** The `upgrade` listener. Node emits `upgrade` on the http server, so
   *  `server.ts` adds it there; a test can call it directly instead. */
  upgrade(req: IncomingMessage, socket: import("node:net").Socket, head: Buffer): void;
  /** Stop the clock/sweep drivers and release the sockets. */
  close(): void;
}

export function createApp(publicDir: string): AppHandle {
  const app = express();
  const router = express.Router();
  const json = express.json({ limit: MAX_BODY_BYTES });

  app.set("trust proxy", true);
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
    if (/^\/main\.[0-9A-Za-z._-]+\.js$/.test(req.path)) {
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
      const { actor, session } = await createActor({
        game: String(b.game ?? "chess"),
        variant: String(b.variant ?? "standard"),
        format: b.format === undefined ? undefined : String(b.format),
        seriesLen: b.seriesLen === undefined ? undefined : Number(b.seriesLen),
        sides: b.sides === undefined ? undefined : String(b.sides),
        clock:
          b.clock && typeof b.clock === "object"
            ? { wMs: Number((b.clock as Record<string, unknown>).wMs), bMs: Number((b.clock as Record<string, unknown>).bMs) }
            : null,
        name: b.name === undefined ? undefined : String(b.name),
        tableName: b.tableName === undefined ? undefined : String(b.tableName),
        // Raw on purpose: `hintsOf` in the actor is the one place that decides what a
        // value means, so a body cannot mean one thing to the route and another to the
        // row it lands in.
        hints: b.hints,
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
      const tableId = String(b.tableId ?? "");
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

  // The public door: a watch code is the one credential that belongs in a URL.
  router.get(
    "/w/:code",
    route(async (req, res) => {
      const { actor } = await watchActor(req.params.code);
      const preview = await actor.preview(req.params.code);
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(watchPage(preview, publicDir));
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
      const gameNo = Number(req.query.g ?? 0);
      const streamId = Number.isInteger(gameNo) && gameNo > 0 ? gameStream(tableId, gameNo) : tableStream(tableId);
      const from = Number(req.query.from ?? 1);
      const toRaw = req.query.to;
      const to = toRaw === undefined ? null : Number(toRaw);
      const events = await actor.eventsFrom(streamId, from, to);
      // `download` is the save affordance: the same JSON, as a file, with a
      // name, so an export is a link and not a clipboard dance.
      if (req.query.download !== undefined) {
        res.setHeader("Content-Disposition", `attachment; filename="newchess-${tableId}.json"`);
        res.setHeader("Cache-Control", "no-cache");
        res
          .status(200)
          .type("json")
          .send(JSON.stringify({ tableId, stream: streamId, from, to, events }, null, 1));
        return;
      }
      const head = await actor.streamHeadOf(streamId);
      // A range that reaches the head can still change; a range below it is
      // immutable, which is what lets a replay scrub without re-fetching.
      const sealed = to !== null && to < head;
      res.setHeader(
        "Cache-Control",
        sealed ? "public, max-age=31536000, immutable" : "no-cache",
      );
      send(res, 200, { ok: true, stream: streamId, head, events });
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
      const seq = Number(req.query.seq ?? 0);
      const gameNo = Number(req.query.g ?? 0);
      const resolved = await actor.viewAtRequested(
        seq,
        Number.isInteger(gameNo) && gameNo > 0 ? gameNo : null,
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
      const gameNo = Number(req.query.g ?? 0);
      const streamId = Number.isInteger(gameNo) && gameNo > 0 ? gameStream(actor.tableId, gameNo) : tableStream(actor.tableId);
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
        const tail = lastEventId < head ? await actor.eventsFrom(streamId, lastEventId + 1, head) : [];
        for (const e of tail) {
          sub.send(JSON.stringify({ seq: e.seq, ts: e.ts, actor: e.actor, type: e.type, payload: e.payload }), e.seq);
        }
        // The snapshot names its seq TWICE on purpose. The top-level one is what
        // `sseSubscriber.send` publishes as the frame's `id:` line, and that id is
        // the seq a disconnected client resumes from (`Last-Event-ID`); without it
        // the id line fell back to 0 and every reconnect replayed the whole log,
        // which is indistinguishable from a first visit. The payload copy is the
        // `snapshot{projection, seq}` shape the plan's readers consume.
        sub.send(JSON.stringify({ type: "snapshot", seq: head, payload: { projection: await actor.projectionFor("watcher", null), seq: head } }), head);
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
        const tableId = String(msg.tableId ?? "");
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

let indexHtml: string | null = null;

/**
 * The unfurlable door for a watch code.
 *
 * The body is the same app the root serves (so one bundle, one place that
 * renders a projection), with the unfurl metadata the chat clients read placed
 * in front of it. The title names the players, never the code: an og:title that
 * quoted the code would put the credential in the very preview the link is
 * shared for.
 */
function watchPage(preview: Preview, publicDir: string): string {
  if (indexHtml === null) {
    indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
  }
  const title = esc(preview.headline);
  const desc = esc(
    `${preview.seatNames.filter((n) => n !== null).length} of 2 seats taken - watch it live, no account needed`,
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
import * as actorsRuntime from "./actors";
let actorCountFn: () => number = () => actorsRuntime.actorCount();
/** Test seam: replace the health gauge's source. */
export function setActorCounter(fn: () => number): void {
  actorCountFn = fn;
}

export { MAX_REPLAY_EVENTS };
