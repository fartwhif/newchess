// The table name the *New table* card hands you.
//
// A name here is a label, not an identity. `src/actors.ts` clamps it to 48
// characters, treats it as free text and lets two tables share one, while the
// codes are what make a table unique. That is exactly why the card may fill it in
// on the visitor's behalf: nothing is being guessed about who they are (their own
// name stays a field they type), and an empty field is how a group chat ends up
// with four tables called "Table".
//
// The shape is two words plus a 4-character tag:
//
// - two single ASCII words read as a name ("Fianchetto Rook 6PQH"), which is what
//   a table wants to be called, and which survives being rendered into HTML, into
//   a document title and into a link preview unchanged - no apostrophe, no
//   accents, nothing a percent-encoder can mangle.
// - the tag because 32 x 32 word pairs alone cannot keep a name you pasted into a
//   chat pointing at one table. It uses the codes' own alphabet (`codes.ts`: no
//   `I L O U`), so the tag in a table name can be read aloud over the same channel
//   that would be reading out a code.
//
// Both lists hold exactly 32 words, which is not a stylistic count: an index is
// `byte % 32` over a uniform byte, and 32 divides 256, so every word is exactly as
// likely as every other. A 33rd word would make the first 32 eight-to-nine times
// as likely as the rest, and `scripts/check-names.mjs` asserts the uniformity
// rather than trusting the length.
//
// Nothing is stored. The suggestion is minted per visit to the card and dropped
// the moment the visitor types over it, so no visitor's intent ever lives in a
// browser storage bucket this client is not supposed to use.

/**
 * The codes' alphabet, spelled again rather than imported from `codes.js`.
 *
 * `scripts/check-names.mjs` loads this module straight out of `src/` - Node
 * strips the types and runs it, which is what lets `npm run check:names` pass on
 * a tree webpack has never built - and Node resolves a specifier by its exact
 * name: `./codes.js` has no `.js` sibling in `src/`, so an import of it is a
 * module-not-found, and `./codes.ts` is what `tsc` refuses (TS2691). The shipped
 * bundle resolves the import fine, so the only way to keep the check build-free
 * is to not need the other module at all. `check-names.mjs` therefore asserts
 * this spelling equals `codes.ts`'s exported `ALPHABET`, which is what keeps the
 * copy honest; nothing else in this file depends on it.
 */
export const TAG_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** First word: the chess idea the table is named after. */
const NAME_A: string[] = [
  "gambit",
  "fianchetto",
  "zugzwang",
  "zwischenzug",
  "tempo",
  "outpost",
  "fork",
  "pin",
  "skewer",
  "sacrifice",
  "tactic",
  "attack",
  "defence",
  "initiative",
  "promotion",
  "breakthrough",
  "middlegame",
  "endgame",
  "opening",
  "variation",
  "motif",
  "combination",
  "exchange",
  "castling",
  "discovered",
  "quiet",
  "sharp",
  "classical",
  "romantic",
  "pawnstorm",
  "blunder",
  "overload",
];

/** Second word: the thing on the board, or the board's furniture. */
const NAME_B: string[] = [
  "rook",
  "bishop",
  "knight",
  "pawn",
  "king",
  "queen",
  "castle",
  "tower",
  "mate",
  "check",
  "line",
  "square",
  "board",
  "clock",
  "ivory",
  "ebony",
  "marble",
  "steel",
  "copper",
  "silver",
  "brass",
  "stone",
  "corner",
  "edge",
  "centre",
  "file",
  "rank",
  "diagonal",
  "ladder",
  "gallery",
  "desperado",
  "windmill",
];

/** One symbol per byte, so 32 must divide 256 for the tag to be uniform. */
function tagOf(bytes: Uint8Array): string {
  let tag = "";
  for (let i = 0; i < 4; i++) {
    tag += TAG_ALPHABET[bytes[2 + i] % TAG_ALPHABET.length];
  }
  return tag;
}

/**
 * The name those six bytes spell: words from bytes 0 and 1, tag from bytes 2..5.
 *
 * Split out from `suggestName` because a rule with no random input in it is a
 * rule a test can pin: the harness feeds known bytes and gets a known name, and
 * sweeps every byte value through both indices instead of sampling the generator.
 */
export function suggestNameFrom(bytes: Uint8Array): string {
  const a = NAME_A[bytes[0] % NAME_A.length];
  const b = NAME_B[bytes[1] % NAME_B.length];
  return `${a} ${b} ${tagOf(bytes)}`;
}

/**
 * A fresh suggestion. Needs 6 bytes; takes 8 because that is one call.
 *
 * The fallback is the one `newCmdId` in `cmd.ts` carries for the same reason:
 * `crypto.getRandomValues` exists over plain http (unlike `crypto.subtle`), and a
 * browser without even that still gets a name - a table name is a label, so
 * `Math.random` is honest entropy here in a way it would not be for a code.
 */
export function suggestName(): string {
  const bytes = new Uint8Array(8);
  // `crypto` and `getRandomValues` are declared by the DOM lib this tree compiles
  // against, and are real over plain http too (unlike `crypto.subtle`); the guard
  // is the same one `newCmdId` in `cmd.ts` carries for a browser without them.
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  } else {
    crypto.getRandomValues(bytes);
  }
  return suggestNameFrom(bytes);
}
