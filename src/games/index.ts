/**
 * The game-module contract, and the registry that makes "add a second game" a
 * directory rather than a code path.
 *
 * The contract is deliberately module-pure: no database, no transport, no
 * `Date`, no DOM. Every function is total and synchronous, and every effect it
 * has is returned as events the caller then commits. That is what lets
 * `test/module.test.js` exercise the whole interface in-process, and it is what
 * lets `src/actors.ts` be the only writer in the process - a module never
 * reaches for a connection it could use to write out of turn.
 *
 * The platform does not know what a chess board is. It knows seats (0 and 1),
 * streams, seqs and codes; everything else about the game lives in the module's
 * own state, which the platform stores as opaque JSON and hands straight back.
 */

/** 0 and 1 are the two seats. `null` means "anyone may move" (an empty seat). */
export type Seat = 0 | 1;
export type SeatOrNone = Seat | null;

/** Opaque to the platform: only the module that made it can read it. */
export type GameStateLike = unknown;

/**
 * The fixed vocabulary of failure codes. A code is part of the wire protocol
 * (the client branches on it to choose its message), so an invented code is a
 * protocol change, and a code list the module may extend at will would make the
 * client's switch unfinishable.
 */
export const MODULE_ERROR_CODES = [
  "unknown_variant",
  "bad_config",
  "game_over",
  "not_your_turn",
  "not_your_seat",
  "illegal_move",
  "bad_promotion",
  "bad_command",
  "unknown_command",
] as const;

export type ModuleErrorCode = (typeof MODULE_ERROR_CODES)[number];

export interface ModuleError {
  code: ModuleErrorCode;
  message: string;
}

export function moduleError(code: ModuleErrorCode, message: string): ModuleError {
  return { code, message };
}

export function isModuleError(v: unknown): v is ModuleError {
  if (typeof v !== "object" || v === null) {
    return false;
  }
  const e = v as Record<string, unknown>;
  return (
    typeof e.code === "string" &&
    (MODULE_ERROR_CODES as readonly string[]).includes(e.code) &&
    typeof e.message === "string"
  );
}

/** The commands a module handles. Table-level verbs (rotateCode, presence) are
 *  the actor's business and never reach here. */
export type MoveCmd =
  | {
      type: "move";
      from?: string;
      to?: string;
      promoteTo?: string;
      san?: string;
      fide?: string;
      uci?: string;
    }
  | { type: "resign" }
  | { type: "propose"; kind: string; arg?: unknown }
  | { type: "respond"; proposalId: string; accept: boolean }
  | { type: "ready" }
  | { type: "leave" };

/** An event the module wants written. The actor stamps seq/ts/actor. */
export interface ModuleEvent {
  type: string;
  payload: Record<string, unknown>;
}

/**
 * What a client may render. Opaque in shape, because it is the module's own
 * view of its own state, but constrained to JSON so it can travel in an ack, a
 * snapshot or an SSE frame without special handling.
 */
export type Projection = Record<string, unknown>;

/** How a game finished. `winnerSeat` is a seat, never a colour. */
export interface ModuleResult {
  reason: string;
  winnerSeat: SeatOrNone;
  detail?: Record<string, unknown>;
}

export interface GameModule {
  /** Registry key, e.g. "chess". */
  id: string;
  /** variant id -> display name. `init` refuses anything not in here. */
  variants: Record<string, string>;
  init(config: Record<string, unknown>): GameStateLike | ModuleError;
  /** `nowMs` is the instant the command is judged, supplied by the table actor
   *  (which owns the wall clock) so proposal ids and clock accrual are the
   *  server's, never the client's. Absent means "fall back to the state's own
   *  last-known instant", which is what makes a bare `apply` call in a test
   *  deterministic. */
  apply(state: GameStateLike, seat: SeatOrNone, cmd: MoveCmd, nowMs?: number): ModuleEvent[] | ModuleError;
  view(state: GameStateLike, role: "player" | "watcher", seat: SeatOrNone): Projection;
  result(state: GameStateLike): ModuleResult | null;
  /** Rebuild state by replaying committed events (snapshot hydration). */
  fold?(state: GameStateLike, ev: ModuleEvent): GameStateLike;
  /** Clock accrual and flag detection, driven by the server's own clock. */
  tick?(state: GameStateLike, nowMs: number, seat: SeatOrNone): ModuleEvent[];
  /** The seq at which the next snapshot of this stream is due, or null to skip
   *  snapshotting. The platform owns the schedule; the module says whether a
   *  fold is expensive enough to be worth checkpointing. */
  snapshotEvery?: number;
  /**
   * Does this VARIANT hide information from a seat?
   *
   * A function and not a boolean because a variant is the unit that decides it:
   * `chess` ships `standard` (nothing hidden) and `dark` (nearly everything), and
   * a flag on the module would redact the log of a game that hides nothing.
   * Absent means false, so a module that hides nothing - and every module written
   * before dark chess - needs no change.
   *
   * This is the ONE place the platform learns that a read needs redacting. The
   * module's `view` already decides what a seat may see on the board; a log read
   * is the same question asked of the rows, and the answer must come from the same
   * owner. A variant-name switch in `src/api.ts` would be the platform remembering
   * a game's rules, which is what this contract exists to prevent.
   */
  hidesInformation?(variant: string): boolean;
  /**
   * Which payload keys this variant withholds while its game is undecided.
   *
   * The module names them because the module wrote them: `game.move` payloads are
   * the module's invention, so only the module can say which of its keys states a
   * piece, an occupancy, or a repetition/check fact. The platform owns the *when*
   * (until the game has had its last word) and the *saying so* (a log read carries
   * `redacted` and a note); the *what* is this answer. A variant-name switch in
   * `src/api.ts` would be the platform remembering a game's payload layout, which is
   * the same mistake `hidesInformation` exists to prevent.
   *
   * The list applies to EVERY copy of those rows on its way to a reader - a log read
   * (HTTP), the live push a commit fans out, a reconnect's catch-up tail, and the
   * command ack that hands the mover the rows its own command wrote. Those are four
   * transports for the same rows and one rule; a redaction that covered only the
   * route with `redacted:true` in its body left the whole position on the socket of a
   * table whose board had been fog from the first ply, and in the ack of the player
   * who moved there.
   */
  hiddenLogFields?(variant: string): string[];
  /**
   * Validate a pasted start position and return its canonical spelling.
   *
   * The platform stores the returned string in the `table.created` row and hands it
   * back to `init` as `config.start`; it never parses it, exactly as it never parses
   * a piece name. Absent means this game has no notion of a chosen start, and
   * `create` then refuses a `start` field.
   */
  normalizeStart?(text: unknown): { canonical: string } | ModuleError;
  /**
   * Render one game's rows as a text file a stranger can open.
   *
   * A rendering of the log, never a second source of truth: the platform hands over
   * the rows and the table facts it already holds, and the module - the only thing
   * that knows what its own move payloads mean - writes the file. Absent means this
   * game exports no text format.
   */
  exportFile?(ctx: ExportContext): { text: string; mediaType: string } | ModuleError;
}

/** What `exportFile` is handed: the rows, and the table facts around them. */
export interface ExportContext {
  /** The game's own stream, in seq order, read to the point exported. */
  events: { seq: number; ts: number; actor: string; type: string; payload: unknown }[];
  /** The 1-based game number, which is also the file's `[Round]`. */
  gameNo: number;
  tableId: string;
  tableName: string;
  variant: string;
  /** The canonical start string, or null for the standard start. */
  start: string | null;
  /** The configured pace, or null when the table set none. The rows carry what
   *  the game actually ran under, which is what an accepted `extend` changes. */
  clock: { wMs: number | null; bMs: number | null; perMoveMs: number | null } | null;
  /** `[White]`/`[Black]`, already seat-resolved: the name on white's seat. */
  whiteName: string | null;
  blackName: string | null;
  /** The origin this read was answered on, for `[Site]`. */
  site: string;
}

/**
 * The keys a module withholds on this variant, as a set, or null when the variant
 * hides nothing.
 *
 * Lives here rather than in `src/hiding.ts` because it is the module contract's own
 * member read back out: it needs no database and no stream. The rule that DECIDES
 * whether that set is worth applying is a different question with a different set of
 * inputs, and it lives there. One caller: `fieldsFor` in `src/hiding.ts`.
 */
export function hiddenFieldsFor(module: GameModule, variant: string): Set<string> | null {
  if (module.hidesInformation?.(variant) !== true) {
    return null;
  }
  const fields = module.hiddenLogFields?.(variant) ?? [];
  return fields.length === 0 ? null : new Set(fields);
}
// ---------------------------------------------------------------- registry

const REGISTRY = new Map<string, GameModule>();

/** Register a module. A duplicate id is a programming error, not a last-write. */
export function registerModule(m: GameModule): void {
  if (REGISTRY.has(m.id)) {
    throw new Error(`game module "${m.id}" is already registered`);
  }
  REGISTRY.set(m.id, m);
}

export function getModule(id: string): GameModule | null {
  return REGISTRY.get(id) ?? null;
}

export function listModules(): { id: string; variants: Record<string, string> }[] {
  return [...REGISTRY.values()].map((m) => ({ id: m.id, variants: m.variants }));
}

/**
 * Look a module up by id and variant. The front door's "New table" form sends
 * both, and a variant that is not in the module's own list is refused here so
 * the error is one shape (`unknown_variant`) wherever it comes from.
 */
export function resolveModule(
  id: string,
  variant: string,
): { module: GameModule } | ModuleError {
  const m = REGISTRY.get(id);
  if (!m) {
    return moduleError("unknown_variant", `no game module named "${id}"`);
  }
  if (!Object.prototype.hasOwnProperty.call(m.variants, variant)) {
    return moduleError("unknown_variant", `${id} has no variant "${variant}"`);
  }
  return { module: m };
}
