// How the auto player chooses, kept apart from everything that chooses it.
//
// Until now the bot had exactly one personality: uniform over the server's legal
// target list. This file is the generalisation of it - a ranking over the same
// list - and it is a separate file because the ranking has to be callable from
// Node (`client/scripts/check-bot.mjs`) with no DOM, no socket and no wall clock:
// every claim about a personality is a claim about which target it returns for a
// given list, which is answerable from the list alone.
//
// What a personality is allowed to know is the point of the file, so here it is
// spelled out. A target arrives with four flags the server stated about it
// (`captures`, `ep`, `castle`, `promotes`), its own coordinate spelling, and the
// piece names the PUBLIC board states at its two squares. That is the whole
// vocabulary. In a variant that hides information part of it is not stated: `captures`
// arrives `null` for a target square this viewer cannot see, and the board names
// nothing at an unlit square. An unknown is neither a bonus nor a penalty (see
// `materialGain`), so a dark bot is handicapped by what it cannot see rather than paid
// a fake opinion about it.
// In particular there is no check information here: `legalTargets`
// carries no `check` field (the verdict lives on the `game.move` payload), so no
// personality claims to prefer a check, and none of them generates a move,
// filters an illegal one, or evaluates a position. A personality is an ORDER over
// what the server already offered; it can never invent a move, which is the
// invariant `client/src/board.ts` states for clicks and this file states for the
// bot.
//
// Same seed, same game, still: the pick consumes exactly one number from the
// seeded PRNG whatever the style, and `blind` ranks every target equal, so its
// pick is the same expression the bot used before this file existed. An existing
// recording replayed at the same seed plays out the same way.

/** The styles the page offers, in the order the select lists them. */
export const STYLE_IDS = ["blind", "greedy", "cautious", "flashy"] as const;

export type BotStyle = (typeof STYLE_IDS)[number];

/** The facts a personality may rank a target on: `legalTargets` entries plus board names. */
export interface TargetFacts {
  from: string;
  to: string;
  san: string;
  /** Stated by the server; `null` means the target square is unlit, i.e. unknown. */
  captures: boolean | null;
  ep: boolean;
  castle: boolean;
  promotes: boolean;
}

/**
 * Piece values, in pawn units, keyed by the wire names the projection uses.
 *
 * Only `greedy` and (for exchange arithmetic) its siblings use these, and they are
 * the crudest possible static values: a personality is a personality precisely
 * because it does not know that a bishop on a7 is worth less than one on c4. The
 * king is 0 because a target that takes a king is a position the server already
 * ended, not something a preference has to price.
 */
const PIECE_VALUE: Record<string, number> = {
  pawn: 1,
  knight: 3,
  bishop: 3,
  rook: 5,
  queen: 9,
  king: 0,
};

/** `pawn-white` -> 1; `blank`, an unknown name or a missing square -> 0. */
function valueAt(board: Record<string, string | null>, square: string): number {
  const wire = board[square];
  if (typeof wire !== "string") {
    return 0;
  }
  const kind = wire.includes("-") ? wire.slice(0, wire.indexOf("-")) : wire;
  return PIECE_VALUE[kind] ?? 0;
}

/**
 * What a target is worth in material, from the mover's side.
 *
 * Taken piece: what the server's `captures` flag says is being removed, which is
 * the piece standing on the destination - except for en passant, where the target
 * square is empty by definition and the flag itself names a pawn. The arriving
 * piece of a promotion is read out of the SAN suffix, the server's own spelling
 * (`a7a8Q`), because that is what distinguishes the four targets that share one
 * from/to. Then subtract the piece that moved: `Rxd5` with a rook is not the same
 * deal as `Pxd5` with a pawn, and only the board says which was which.
 *
 * A `captures` of `null` - a dark seat aiming at a square it cannot see - scores 0,
 * the score of a quiet move. Not `valueAt`, which reads an unlit square as empty and
 * would price the move as though the mover knew it were empty (a penalty for not
 * knowing), and not a guess that something was taken (a bonus). A personality that
 * cannot see d5 knows nothing about what lands there, so this says nothing either.
 */
function materialGain(t: TargetFacts, board: Record<string, string | null>): number {
  if (t.captures === null) {
    return 0;
  }
  const taken = t.ep ? PIECE_VALUE.pawn : valueAt(board, t.to);
  const arriving = t.promotes ? PIECE_VALUE[promotedPiece(t.san)] ?? 0 : 0;
  return taken + arriving - valueAt(board, t.from);
}

/**
 * The piece a promotion SAN names, in the wire vocabulary a `move` command wants
 * (`q`/`r`/`b`/`n`, the spelling `pickPromotionMatch` in `src/chess/module.ts` reads).
 *
 * The letters are NOT standard SAN. This server spells a promotion with the FIRST
 * LETTER OF THE ARRIVING PIECE'S WIRE NAME (`toMoveRec` in `src/chess/rules.ts`):
 * `a7a8Q` queen, `e7e8R` rook, `a7a8B` bishop and - the one that catches a reader
 * who assumed SAN - `e7e8K` for a KNIGHT, not `N`. A king never promotes, so `K` is
 * never ambiguous here, but the mapping has to be the server's or a knight promotion
 * is sent as something else. A spelling with `=` (`e8=Q`, `e8=N` - what a SAN
 * recording of the same game would carry) resolves too, by the character after the
 * `=`, so a knight promotion read out of a log lands on the knight instead of
 * defaulting. Anything unrecognised reads as `q`, the piece every promotion picker in
 * this repo falls back to.
 */
export function promotionLetter(san: string): "q" | "r" | "b" | "n" {
  if (typeof san !== "string") {
    return "q";
  }
  const eq = san.indexOf("=");
  const letter = (eq >= 0 ? san.slice(eq + 1, eq + 2) : san.length >= 5 ? san.slice(4, 5) : "").toLowerCase();
  if (letter === "k" || letter === "n") {
    return "n";
  }
  return letter === "r" || letter === "b" ? letter : "q";
}

/** The piece a promotion SAN names, as a wire-name prefix: `a7a8Q` -> `queen`. */
function promotedPiece(san: string): string {
  return { q: "queen", r: "rook", b: "bishop", n: "knight" }[promotionLetter(san)];
}

/**
 * One personality: what it is called, the one sentence that says what it does, and
 * the score over the facts a target carries.
 *
 * The blurb lives HERE rather than in a table beside it because the page's option
 * label and the bot's own status line are the same sentence about the same style.
 * Two places that each invent their own phrasing is how a "greedy" dropdown can
 * describe a bot whose line says something else; `STYLE_BLURB` below is derived
 * from this table, and `scripts/verify.sh` §1 compares the shipped option label with it.
 */
interface Personality {
  /** What the dropdown offers and the status line quotes, in one clause. */
  blurb: string;
  /** Higher wins; a tie is broken by the seeded PRNG, never by list order. */
  score(t: TargetFacts, board: Record<string, string | null>): number;
}

const PERSONALITIES: Record<BotStyle, Personality> = {
  // Uniform over the list: the bot's original behaviour, kept as a named style
  // rather than dropped, because it is the only one with no opinion and therefore
  // the right control for watching the others.
  blind: { blurb: "a random legal move", score: () => 0 },

  // The one personality that reads the board. It wants the largest material swap
  // it can make, so it takes when taking profits and leaves when taking would pay
  // for the capture - a quiet move scores 0, and any capture that loses material
  // scores below 0. It has no idea a quiet move might be better than a profitable
  // capture; that is what it means to be greedy.
  greedy: { blurb: "takes when it profits", score: (t, board) => materialGain(t, board) },

  // Will not take bait. Castling first (the server states it, and it is the one
  // publicly-flagged move that is about safety rather than material), promotions
  // next, then any quiet move, and a capture only when there was nothing else -
  // it ranks captures below quiet moves no matter how much material they win,
  // which is exactly the stubbornness the label promises.
  cautious: {
    blurb: "quiet moves first, castles when it may",
    score: (t, board) =>
      t.castle
        ? 40
        : t.promotes
          ? 30
          : t.captures === true
            ? 10 + Math.max(0, materialGain(t, board))
            : 20,
  },

  // The loudest move on the board, priced without reference to what it costs:
  // promotions above captures above castling above quiet play, with the material
  // swap as a tie-break inside a tier only. Where `greedy` refuses a losing
  // capture and `cautious` refuses every capture, this one takes it.
  flashy: {
    blurb: "promotions, then captures, whatever it costs",
    score: (t, board) =>
      (t.promotes ? 60 : 0) + (t.captures === true ? 30 : 0) + (t.castle ? 20 : 0) + (t.ep ? 1 : 0) + materialGain(t, board),
  },
};

/** Each style's one-line description: the dropdown's label and the status line's clause. */
export const STYLE_BLURB: Record<BotStyle, string> = Object.fromEntries(
  STYLE_IDS.map((id) => [id, PERSONALITIES[id].blurb]),
) as Record<BotStyle, string>;

/**
 * Anything the page might hand in that is not a style plays `blind`. A NAME is matched
 * after trimming and lowercasing, because the difference between `greedy` and `GREEDY `
 * is a paste, not a different personality; anything outside the four names (an empty
 * box, a stale bundle's value, a number) is not a name at all.
 */
export function asStyle(raw: string | null | undefined): BotStyle {
  const name = String(raw ?? "").trim().toLowerCase();
  return (STYLE_IDS as readonly string[]).includes(name) ? (name as BotStyle) : "blind";
}

/**
 * Pick one target out of `targets` in the order `style` ranks them.
 *
 * Exactly one number is drawn from `next`, whatever the style: the pick is
 * uniform over the MAXIMUM-scoring subset, so `blind` (every target tied at 0)
 * picks uniformly over the whole list with the same expression the bot used
 * before personalities existed - same seed, same game - while a ranked style draws
 * the same single number to choose among fewer candidates. No target outside the
 * list can be returned, and an empty list is null rather than a guess.
 */
export function chooseTarget<T extends TargetFacts>(
  targets: T[],
  next: () => number,
  style: BotStyle,
  board: Record<string, string | null>,
): T | null {
  if (!Array.isArray(targets) || targets.length === 0) {
    return null;
  }
  const ranked = PERSONALITIES[style] ?? PERSONALITIES.blind;
  let best = -Infinity;
  let pool: T[] = [];
  for (const t of targets) {
    const s = ranked.score(t, board ?? {});
    if (s > best) {
      best = s;
      pool = [t];
    } else if (s === best) {
      pool.push(t);
    }
  }
  return pool[Math.floor(next() * pool.length) % pool.length] ?? null;
}
