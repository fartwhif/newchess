// The transport plumbing every screen shares: JSON over `fetch`, one POST per
// command, the `cmdId` a retry reuses, and the one place that reads the
// server's failure shape.
//
// Two rules from the wire protocol decide the shape of this file.
//
// (1) A credential never leaves this file in a URL. The code a player types is
//     pasted into a JSON body, the token travels in an `Authorization` header,
//     and the only code that may reach `location` is the watch code the share
//     panel prints into a link. That is why every helper here takes the path as
//     a constant plus fields it puts in the body, and why no caller is allowed
//     to build a query string out of a code it does not intend to publish.
//
// (2) Retrying is only safe when the server made the verb idempotent. `cmd`
//     carries a `cmdId` and a repeat of a committed one returns the original
//     ack, so `sendCmd` resends once on a dropped connection. `enter` has no
//     idempotency key (its body *is* a claim-once code), so a blind retry of a
//     lost `enter` response would answer the real claimer "already claimed" -
//     their own claim. `retry` is therefore opt-in per call, not a default.
//
// Failures are returned, never thrown, because a refusal is a normal answer
// here: the door must render "already claimed" and "that is a typo" as
// different sentences, and a caller that caught an exception would have thrown
// away the code that chooses the sentence.

export interface ApiError {
  /** The discriminant: an ack is `{ok:true,...}`, a refusal is `{ok:false,...}`. */
  readonly ok: false;
  /** The HTTP status, or 0 for "the request never got an answer". */
  status: number;
  /** The server's named code (`typo`, `claimed`, `illegal_move`, ...). */
  code: string;
  message: string;
}

/**
 * A response that was not a refusal: `ok: true` plus whatever that verb returns.
 *
 * The index signature is deliberate. The server's success bodies are JSON objects
 * whose shape differs per route (`preview`, `projection`, `games`, `tails`), and
 * this client reads them with narrowing rather than through a mirror of every
 * route's type, which would be a third copy of the protocol to keep in step.
 * `ok: true` as a literal is what makes `if (res.ok === true)` discriminate.
 */
export interface ApiSuccess {
  ok: true;
  [key: string]: unknown;
}

/** Anything `postJson`/`getJson` can answer with. */
export type ApiResponse = ApiSuccess | ApiError;

export interface CmdResult {
  ok: true;
  seq: number;
  events: unknown[];
  projection: Record<string, unknown>;
  replayed?: boolean;
}

/** Distinguishes a refusal from an ack: only the refusal carries a status. */
export function isApiError(v: unknown): v is ApiError {
  if (v === null || typeof v !== "object") {
    return false;
  }
  const o = v as Record<string, unknown>;
  return typeof o.code === "string" && typeof o.status === "number";
}

interface PostOpts {
  token?: string;
  /** Safe to send twice: the verb is idempotent (`cmd` with a `cmdId`). */
  retry?: boolean;
}

async function request(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  opts: PostOpts,
): Promise<ApiResponse> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    // No response at all: the tab was closed mid-flight, the laptop slept, or
    // the gateway dropped it. Not the server refusing, so the message says so.
    return { ok: false, status: 0, code: "network", message: "the server did not answer" };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    // A proxy's HTML error page, an empty 204, anything that is not the JSON
    // shape this protocol answers with.
    return {
      ok: false,
      status: res.status,
      code: "bad_state",
      message: res.ok ? "the server answered something that is not JSON" : `the server answered ${res.status}`,
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: res.status, code: "bad_state", message: "the server answered something unexpected" };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.ok !== true) {
    const code = typeof obj.code === "string" ? obj.code : "bad_state";
    // The body is never quoted back by the server on purpose; the message it
    // does send is already the sentence meant for a human, so it is displayed
    // verbatim rather than mapped through a table the server cannot keep in
    // step with.
    return {
      ok: false,
      status: res.status,
      code,
      message: typeof obj.message === "string" && obj.message ? obj.message : `the request failed (${code})`,
    };
  }
  return obj as unknown as ApiSuccess;
}

function postJson(path: string, body: Record<string, unknown>, opts: PostOpts = {}): Promise<ApiResponse> {
  if (!opts.retry) {
    return request("POST", path, body, opts);
  }
  return request("POST", path, body, opts).then((first) =>
    // Retry only the failure that proved nothing about the request: a status
    // code means the server read it and answered, and re-sending would ask the
    // same question a second time.
    first.code === "network" ? request("POST", path, body, opts) : first,
  );
}

function getJson(path: string, opts: PostOpts = {}): Promise<ApiResponse> {
  if (!opts.retry) {
    return request("GET", path, undefined, opts);
  }
  return request("GET", path, undefined, opts).then((first) =>
    first.code === "network" ? request("GET", path, undefined, opts) : first,
  );
}

/**
 * A `cmdId`: 8-64 of `[0-9A-Za-z_-]`, the alphabet the server validates.
 *
 * `crypto.randomUUID()` is the boring answer, but it yields 36 characters with
 * hyphens, which fits the pattern and is fine; the fallback covers a plain
 * http page on a browser without it, where `crypto.getRandomValues` is still
 * available over http (unlike `crypto.subtle`).
 */
export function newCmdId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) {
    out += b.toString(36).padStart(2, "0");
  }
  return out.slice(0, 20);
}

export interface CreateFields {
  game: string;
  variant: string;
  format: string;
  seriesLen: number;
  sides: string;
  /**
   * The pace this table's games run on: `wMs`/`bMs` is the bank (both or neither),
   * `perMoveMs` the budget a single move must fit inside, and at least one of the three
   * has to be there - the server refuses an empty object rather than guess what a table
   * with no pace was asking for. A correspondence table therefore sends `perMoveMs`
   * ALONE: an omitted bank means "no bank", where a 0 would be a number the validator
   * has to give a meaning.
   */
  clock: { wMs?: number; bMs?: number; perMoveMs?: number } | null;
  name: string;
  tableName?: string;
  /** Per-seat legal move dots, `[this seat, the other seat]`. Omitted means both seats see them. */
  hints?: [boolean, boolean];
  /**
   * A FEN string for the position every game at this table starts from, or omitted
   * for the standard start. The server validates it and answers a bad one with its
   * own `bad_config` sentence, so this file sends the box's text verbatim (trimmed)
   * and never repairs it: a client that fixed up a FEN would be a second parser,
   * and a second parser is a second answer about what the position means.
   */
  start?: string;
}

/**
 * `POST /api/create`, which is an entry: it answers with a session, so its
 * token is in the response, and it is never retried (a second table is not
 * what a lost response means).
 */
export function createTable(fields: CreateFields): Promise<ApiResponse> {
  return postJson("/api/create", { ...fields });
}

/** `POST /api/resolve`: the side-effect-free preview the door runs first. */
export function resolveCode(code: string): Promise<ApiResponse> {
  return postJson("/api/resolve", { code }, { retry: true });
}

/** `POST /api/enter`: the one request that spends a code. Not retried. */
export function enterCode(code: string, name?: string): Promise<ApiResponse> {
  const body: Record<string, unknown> = { code };
  if (name) {
    body.name = name;
  }
  return postJson("/api/enter", body);
}

/** `POST /api/hello`: the resume path, presence-only side effects, so retried. */
export function hello(tableId: string, token: string, lastSeen: Record<string, number>): Promise<ApiResponse> {
  return postJson("/api/hello", { tableId, lastSeen }, { token, retry: true });
}

/**
 * One command. The `cmdId` is sent beside `type` (the server merges either
 * placement) and the same id is reused for the single retry, which is the whole
 * point of carrying it.
 */
export function sendCmd(
  tableId: string,
  token: string,
  type: string,
  fields: Record<string, unknown>,
  cmdId: string,
): Promise<CmdResult | ApiError> {
  return postJson(`/api/cmd/${encodeURIComponent(tableId)}`, { type, cmdId, ...fields }, { token, retry: true }).then(
    (r) => (isApiError(r) ? r : (r as unknown as CmdResult)),
  );
}

/**
 * A past point in the log, folded by the server: rewind and replay scrub.
 *
 * The watch code in the path is the door; the bearer is what says WHOSE view of
 * that point to fold. A spectator's read is the public board, and a seated
 * player's is their own - colour, status sentence and whose legal-target dots
 * appear are all seat facts, so a black player scrubbing without their own
 * credential watches the game from the other side of the board. A bearer that no
 * longer resolves at this table is answered as a watcher, never as a refusal (see
 * `TableActor.viewerFor`), so passing one is never riskier than not passing one.
 */
export function viewAt(
  watchCode: string,
  seq: number,
  gameNo: number | null,
  token?: string,
): Promise<ApiResponse> {
  const g = gameNo && gameNo > 0 ? `&g=${gameNo}` : "";
  return getJson(`/w/${watchCode}/view?seq=${seq}${g}`, { retry: true, token });
}

/** An event range. Below the head the server marks it `immutable`. */
export function fetchEvents(
  watchCode: string,
  from: number,
  to: number | null,
  gameNo: number | null,
): Promise<ApiResponse> {
  const g = gameNo && gameNo > 0 ? `&g=${gameNo}` : "";
  const t = to === null ? "" : `&to=${to}`;
  return getJson(`/w/${watchCode}/events?from=${from}${t}${g}`, { retry: true });
}

/** The games this server can actually play, for the *New table* form. */
export function fetchGames(): Promise<ApiResponse> {
  return getJson("/api/version", { retry: true });
}

/**
 * `GET /api/live`: the directory of tables somebody is listing.
 *
 * No token, because a watch code is public by definition and this answer leaks
 * only facts a watch link already leaks; the route is a read, not the guessing
 * attack, so it rides no credential. It is retried on the one failure that proved
 * nothing about the request (no answer at all), never on a status code - the
 * directory has its own rate bucket, and re-sending a 429 spends a second token.
 */
export function fetchLive(): Promise<ApiResponse> {
  return getJson("/api/live", { retry: true });
}

/** `GET /api/games?limit=N`: the per-game feed - games with a move or an undo
 * in the last 24 hours, newest activity first. Distinct from `fetchGames()`,
 * which reads `/api/version` for the New table form. */
export function fetchGameList(limit = 50): Promise<ApiResponse> {
  return getJson(`/api/games?limit=${Math.max(1, Math.trunc(limit))}`, { retry: true });
}

// ------------------------------------------------------------- the quick-match pool

/**
 * `POST /api/lobby/join`: enter the quick-match pool. The answer carries the
 * pool id every later call of this flow names. NOT retried: a lost join would
 * seat the player twice, and a retry that answered "already joined" is worse
 * than one failed join the player can press again.
 */
export function lobbyJoin(name: string): Promise<ApiResponse> {
  return postJson("/api/lobby/join", { name });
}

/**
 * `POST /api/lobby/ready`: the second button - say you are ready for the
 * match the coordinator just paired you into. Idempotent on the server, so a
 * retry is safe and the call is retried on a dropped connection.
 */
export function lobbyReady(poolId: string): Promise<ApiResponse> {
  return postJson("/api/lobby/ready", { poolId }, { retry: true });
}

/**
 * `POST /api/lobby/wait`: the long-poll. Blocks server-side until the pool has
 * news about this player; `idle` is the poll window lapsing and means re-arm.
 * Retried on a dropped connection because the verb answers questions and
 * changes nothing.
 */
export function lobbyWait(poolId: string, timeoutMs: number): Promise<ApiResponse> {
  return postJson("/api/lobby/wait", { poolId, timeoutMs }, { retry: true });
}

/** `POST /api/lobby/leave`: out of the pool, breaking any check in progress. */
export function lobbyLeave(poolId: string): Promise<ApiResponse> {
  return postJson("/api/lobby/leave", { poolId }, { retry: true });
}

/**
 * `GET /api/lobby/status`: the pool's shape right now - how many are waiting and
 * how many are paired. A read, so it is retried on a dropped connection like the
 * other questions, and it answers the one thing the join row cannot: whether the
 * queue is empty or already has somebody to pair with.
 */
export function lobbyStatus(): Promise<ApiResponse> {
  return getJson("/api/lobby/status", { retry: true });
}

/**
 * `GET /api/live?limit=50`: the whole directory, at the server's cap, which is
 * what the tables page reads. The strip reads the default twenty; this asks for
 * every row the server will show, so the page's filters and sorts operate on the
 * same answer rather than on a prefix of it. Same no-credential read, same
 * retry-once-on-no-answer rule, same rate bucket.
 */
export function fetchTables(): Promise<ApiResponse> {
  return getJson("/api/live?limit=50", { retry: true });
}

/**
 * The save affordances: absolute URLs for links, because both exports are a
 * download and not a fetch. The watch code is the credential these URLs are
 * allowed to carry.
 *
 * The two differ ONLY in the format the server renders the same rows into, and
 * both carry `?download` so the pair is consistent - the JSON file and the PGN
 * file are saved, not shown. `g` is the game the replay panel is showing: a
 * series exports one file per game, because a multi-game series has no single
 * result for the file to name.
 */
function downloadPath(watchCode: string, gameNo: number | null, format: string | null): string {
  const g = gameNo && gameNo > 0 ? `&g=${gameNo}` : "";
  const f = format !== null ? `format=${format}&` : "";
  return `${location.origin}/w/${watchCode}/events?${f}download${g}`;
}

/** The log itself as a file, which is what *open a saved game* reads back. */
export function downloadUrl(watchCode: string, gameNo: number | null): string {
  return downloadPath(watchCode, gameNo, null);
}

/** The same rows as a PGN: a rendering of the log, never a second truth. */
export function pgnDownloadUrl(watchCode: string, gameNo: number | null): string {
  return downloadPath(watchCode, gameNo, "pgn");
}

/** The live stream for a watch code, as an `EventSource` URL. */
export function streamUrl(watchCode: string, gameNo: number | null): string {
  const g = gameNo && gameNo > 0 ? `?g=${gameNo}` : "";
  return `/w/${watchCode}/stream${g}`;
}

/** Same-origin socket endpoint; the token proves identity in the first frame. */
export function wsUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`;
}
