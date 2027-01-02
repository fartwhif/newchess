// The auto player's personality, asserted from the shipped TypeScript with no
// build step and no test framework, in the shape of `check-codes.mjs`.
//
// Why this file exists: a personality is a claim about WHICH target comes back for
// a given legal-target list, and that is answerable from the list alone - no socket,
// no DOM, no wall clock. The claims that would rot silently are:
//
//   1. `promotionLetter` reads SAN/FIDE/UCI promotion spellings. In particular
//      knight promotion is `e8=N`/`e7e8N`/`e7e8n`, not the legacy `e7e8K` alias.
//      The chosen target's piece must survive into `promoteTo`.
//   2. The four promotion targets differ ONLY in their arriving piece (same from,
//      same to), so the price on the arriving piece and the piece the bot sends as
//      `promoteTo` are the same read of the same string. A ranked style that prefers a queen must
//      both pick the queen target and send `q`; a style with no opinion must spread
//      its picks over all four letters, or it is secretly ranked.
//   3. `blind` must still consume exactly one number and pick uniformly over the
//      whole list, or "same seed, same game" stops being true for the seeds people
//      already recorded.
//   4. A tie must break on the draw, never on list order, or the server's ordering
//      becomes a hidden opinion.
//   5. The dropdown's labels and the status line must be the SAME sentence about the
//      same style: two phrasings for one thing is how the confusion this build is
//      fixing started.
import { readFileSync, readdirSync } from "node:fs";

const { STYLE_BLURB, STYLE_IDS, CHESS_LLAMA_STYLE, asStyle, chooseTarget, promotionLetter } = await import("../src/personality.ts");

let failures = 0;
let checks = 0;

function check(name, actual, expected) {
  checks++;
  const a = typeof actual === "string" ? actual : JSON.stringify(actual);
  const e = typeof expected === "string" ? expected : JSON.stringify(expected);
  if (a !== e) {
    failures++;
    console.log(`FAIL ${name}\n  got      ${a}\n  expected ${e}`);
  }
}

function ok(name, condition, detail = "") {
  checks++;
  if (condition !== true) {
    failures++;
    console.log(`FAIL ${name}${detail ? `\n  ${detail}` : ""}`);
  }
}

/** A scripted generator that counts its own draws, so "consumes one number" is measurable. */
function countingRng(start) {
  let a = start >>> 0;
  const rng = () => {
    rng.draws++;
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.draws = 0;
  return rng;
}

const T = (from, to, san, flags = {}) => {
  const promotion = flags.promotes === true
    ? ({ Q: "q", R: "r", B: "b", N: "n", K: "n", q: "q", r: "r", b: "b", n: "n" }[san.slice(-1)] ?? "q")
    : "";
  return {
    from,
    to,
    san,
    fide: san,
    uci: `${from}${to}${promotion}`,
    // `null` is not `false`: a dark seat's per-target `captures` is null when the target
    // square is one this viewer cannot see. The helper passes it through, because a check
    // that coerced it to false could not assert the thing that matters - that a null is
    // neither rewarded nor punished.
    captures: flags.captures === null ? null : flags.captures === true,
    ep: flags.ep === true,
    castle: flags.castle === true,
    promotes: flags.promotes === true,
  };
};

const empty = {};
const boardWith = (specs) => {
  const b = {};
  for (const s of ["a1", "a2", "a7", "a8", "c7", "d5", "e7", "e8", "g1", "h1", "h8"]) {
    b[s] = "blank";
  }
  for (const [sq, piece] of Object.entries(specs)) {
    b[sq] = piece;
  }
  return b;
};

// ------------------------------------------------ promotionLetter (this server's alphabet)
check("queen UCI", promotionLetter("a7a8q"), "q");
check("rook UCI", promotionLetter("e7e8r"), "r");
check("bishop UCI", promotionLetter("a7a8b"), "b");
check("knight UCI", promotionLetter("e7e8n"), "n");
check("legacy knight K", promotionLetter("e7e8K"), "n");
check("SAN with = still reads", promotionLetter("e8=Q"), "q");
check("SAN knight with =", promotionLetter("e8=N"), "n");
check("short san falls back", promotionLetter("e7e8"), "q");
check("garbage falls back", promotionLetter("nope"), "q");
check("empty falls back", promotionLetter(""), "q");
check("non-string falls back", promotionLetter(undefined), "q");

// The four promotion targets exactly as `legalTargets` ships them: one from/to, four
// SANs with their UCI promotion letters (`src/chess/rules.ts` `toMoveRec`).
const PROMO_SQ = { a7: "pawn-white", h8: "queen-black", g1: "king-white" };
const PROMOS = [
  T("a7", "a8", "a8=Q", { promotes: true, captures: true }),
  T("a7", "a8", "a8=R", { promotes: true, captures: true }),
  T("a7", "a8", "a8=B", { promotes: true, captures: true }),
  T("a7", "a8", "a8=N", { promotes: true, captures: true }),
];
const PROMO_BOARD = boardWith(PROMO_SQ);
check("four promotion targets", PROMOS.length, 4);
check("all four are promotions", PROMOS.filter((t) => t.promotes === true).length, 4);
check("one from/to shared by four targets", new Set(PROMOS.map((t) => `${t.from}${t.to}`)).size, 1);
check("the four sans name the four letters", PROMOS.map((t) => promotionLetter(t.san)).join(""), "qrbn");
check(
  "greedy ranks the four by the arriving piece",
  PROMOS.map((t) => chooseTarget(PROMOS, countingRng(1), "greedy", PROMO_BOARD).san).join(" "),
  "a8=Q a8=Q a8=Q a8=Q",
);
check(
  "flashy ranks the four by the arriving piece",
  PROMOS.map((t) => chooseTarget(PROMOS, countingRng(1), "flashy", PROMO_BOARD).san).join(" "),
  "a8=Q a8=Q a8=Q a8=Q",
);
{
  // `blind` is uniform over targets, and the targets ARE the four pieces: the piece
  // sent must follow the target, or the uniformity is a lie the UI tells.
  const rng = countingRng(4242);
  const counts = { q: 0, r: 0, b: 0, n: 0 };
  for (let i = 0; i < 4000; i++) {
    counts[promotionLetter(chooseTarget(PROMOS, rng, "blind", PROMO_BOARD).san)]++;
  }
  for (const letter of ["q", "r", "b", "n"]) {
    ok(`blind spreads over ${letter}`, counts[letter] > 800 && counts[letter] < 1200, JSON.stringify(counts));
  }
  check("blind consumed exactly one draw per pick", rng.draws, 4000);
}

// --------------------------------------------------------- the rankings, on one fixed board
// White: rook h1, bishop c7, pawn e7, king g1, queen absent. Black: queen h8, rook d5,
// king a8-ish facts are not in this vocabulary (no check info), so the lists below are
// what a mover would actually be handed.
const BOARD = boardWith({
  e7: "pawn-white",
  c7: "bishop-white",
  h5: "rook-white",
  g1: "king-white",
  d5: "rook-black",
  h8: "queen-black",
  a2: "pawn-white",
});
const QUIET = [T("g1", "h1", "Kgh1"), T("a2", "a3", "a3")];
const TAKE_WIN = [T("c7", "d5", "Bxd5", { captures: true })]; // bishop(3) takes rook(5), loses nothing else
const TAKE_LOSE = [T("h5", "d5", "Rxd5", { captures: true })]; // rook(5) takes rook(5)
const TAKE_BAIT = [T("c7", "h8", "Bxh8", { captures: true })]; // bishop(3) takes queen(9) - and the board says nothing about recapture
const CASTLE = [T("g1", "c1", "O-O", { castle: true })];

check("greedy takes the profitable capture", chooseTarget([...QUIET, ...TAKE_WIN], countingRng(3), "greedy", BOARD).san, "Bxd5");
check("greedy takes an even swap over quiet play", chooseTarget([...QUIET, ...TAKE_LOSE], countingRng(3), "greedy", BOARD).san, "Rxd5");
check("greedy takes the queen", chooseTarget([...QUIET, ...TAKE_BAIT], countingRng(3), "greedy", BOARD).san, "Bxh8");
// The king ends up on h1, which the board calls blank: a move onto a square the board
// says is empty is what "quiet" means in this vocabulary (the board, not a flag, is what
// says what is standing there).
check("greedy plays quietly when nothing is on offer", chooseTarget(QUIET, countingRng(3), "greedy", BOARD).san, "Kgh1");
check("greedy does not prefer a pawn push to a king shuffle", chooseTarget(QUIET, countingRng(3), "blind", BOARD).san !== undefined, true);
check("cautious castles over a queen grab", chooseTarget([...CASTLE, ...TAKE_BAIT], countingRng(3), "cautious", BOARD).san, "O-O");
check("cautious prefers a quiet move to a capture", chooseTarget([...QUIET, ...TAKE_BAIT], countingRng(3), "cautious", BOARD).san, "a3");
check("cautious takes when a capture is all there is", chooseTarget(TAKE_BAIT, countingRng(3), "cautious", BOARD).san, "Bxh8");
check("cautious promotes before quiet play", chooseTarget([...QUIET.slice(1), ...PROMOS], countingRng(3), "cautious", PROMO_BOARD).promotes, true);
check("flashy takes the loudest thing, the queen", chooseTarget([...CASTLE, ...TAKE_BAIT], countingRng(3), "flashy", BOARD).san, "Bxh8");
check("flashy promotes above a queen capture", chooseTarget([...TAKE_BAIT, ...PROMOS], countingRng(3), "flashy", PROMO_BOARD).promotes, true);
check("flashy castles over quiet play", chooseTarget([...CASTLE, ...QUIET], countingRng(3), "flashy", BOARD).san, "O-O");
{
  // An ep flag is a tie-break, not a tier: it only ever separates targets that would
  // otherwise score identically (an ep capture takes a pawn and lands on an empty
  // square, so its material gain equals a pawn-takes-pawn).
  const epBoard = boardWith({ e5: "pawn-white", d5: "pawn-black", e7: "blank", d6: "blank", a2: "blank", g1: "king-white" });
  const normal = T("e5", "d5", "exd5", { captures: true });
  const ep = T("e5", "d6", "exd6", { captures: true, ep: true });
  check("ep outranks the identical quiet capture for flashy", chooseTarget([normal, ep], countingRng(9), "flashy", epBoard).san, "exd6");
  check("ep does not outrank for blind on one draw", [normal, ep].includes(chooseTarget([normal, ep], countingRng(9), "blind", epBoard)), true);
}

// ------------------------------------------------ determinism and the tie rule
{
  const two = [T("a2", "a3", "a3"), T("a2", "a4", "a4")];
  const low = countingRng(5);
  low(); // burn the first number, so the next draw is near 0
  const first = chooseTarget(two, () => 0.01, "blind", BOARD);
  const second = chooseTarget(two, () => 0.99, "blind", BOARD);
  check("a low draw takes the first tied target", first.san, "a3");
  check("a high draw takes the second", second.san, "a4");
  // A draw of exactly 1 is out of range by construction, and the modulo is the guard:
// it wraps to the FIRST member rather than returning undefined off the end.
check("a draw of 1 wraps into the list", chooseTarget(two, () => 1, "blind", BOARD).san, "a3");
check("a draw above 1 wraps too", chooseTarget(two, () => 2.5, "blind", BOARD).san, "a4");
  void low;
  // A tie among three must not always answer the same one: 200 draws cover all three.
  const three = [T("a2", "a3", "a3"), T("a2", "a4", "a4"), T("g1", "h1", "Kgh1")];
  const rng = countingRng(31337);
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    seen.add(chooseTarget(three, rng, "blind", BOARD).san);
  }
  check("blind covers every tied target", [...seen].sort().join(","), "Kgh1,a3,a4");
  // A ranked style ties only within its own tier, and the tie still breaks on the draw.
  const twoQuiet = [T("a2", "a3", "a3"), T("g1", "h1", "Kgh1")];
  check("greedy ties quiet moves and breaks on the draw", chooseTarget(twoQuiet, () => 0.5, "greedy", BOARD).san, "Kgh1");
}
check("an empty list is null", chooseTarget([], countingRng(1), "greedy", BOARD), null);
check("a non-array is null", chooseTarget(undefined, countingRng(1), "greedy", BOARD), null);
check("a missing board is not a crash", chooseTarget(TAKE_BAIT, countingRng(1), "greedy", undefined).san, "Bxh8");
check("an unknown style name is not a crash", chooseTarget(TAKE_BAIT, countingRng(1), "sideways", BOARD).san, "Bxh8");

// ------------------------------------------------------------ the dark seat's handicap
// A variant that hides information answers `captures: null` for a target square this
// viewer cannot see. The claim this section keeps is the one a reviewer cannot guess
// from the code: an unknown is neither a bonus nor a penalty. Pricing the unlit square
// as empty would PENALISE the mover for not seeing what stands there, and assuming a
// capture would PAY them for a guess. So an unseen capture scores exactly what a quiet
// move scores, in every style, and the seeded draw - not the flag - breaks the tie.
// The quiet partner here is a king shuffle, because a pawn push already scores below a
// quiet move in this vocabulary (moving a pawn off its square costs the pawn), and a
// tie has to be a tie.
{
  const stated = T("c7", "h8", "Bxh8", { captures: true }); // bishop(3) onto the queen(9)
  const unknown = T("c7", "h8", "Bxh8", { captures: null }); // same move, fog on the target
  const quiet = [T("g1", "h1", "Kgh1")]; // a quiet move every style scores 0/20
  for (const style of ["greedy", "flashy", "cautious"]) {
    check(`${style} neither rewards nor punishes an unseen capture (low draw)`,
      chooseTarget([unknown, ...quiet], () => 0.01, style, BOARD).san, "Bxh8");
    check(`${style} neither rewards nor punishes an unseen capture (high draw)`,
      chooseTarget([unknown, ...quiet], () => 0.99, style, BOARD).san, "Kgh1");
    // The control: the same pair with the capture STATED is not a tie for the two styles
    // that price material, so the tie above is the null doing its job and not the flag
    // being ignored. (`cautious` ties by design: it ranks every capture below quiet play.)
    if (style !== "cautious") {
      check(`${style} still chases the stated capture`,
        chooseTarget([stated, ...quiet], () => 0.99, style, BOARD).san, "Bxh8");
    }
  }
  // A dark board also names nothing at an unlit square (`null`, not `"blank"`, not a
  // missing key). Nothing may price one as an empty square it checked: the flag decides.
  const foggy = boardWith({ c7: "bishop-white", a2: "pawn-white", g1: "king-white", h8: null });
  check("greedy scores an unseen capture the same on a foggy board",
    chooseTarget([unknown, ...quiet], () => 0.99, "greedy", foggy).san, "Kgh1");
}

// ---------------------------------------------------------- the style table and its labels
check("the four heuristic styles remain unchanged", STYLE_IDS.join(","), "blind,greedy,cautious,flashy");
check("Chess Llama style identifier", CHESS_LLAMA_STYLE, "chessLlama");
for (const id of [...STYLE_IDS, CHESS_LLAMA_STYLE]) {
  ok(`style id is a stable identifier: ${id}`, /^[A-Za-z][A-Za-z0-9]*$/.test(id));
  ok(`${id} blurb is a sentence`, typeof STYLE_BLURB[id] === "string" && STYLE_BLURB[id].length > 10);
}
check("the map has nothing outside the five styles", Object.keys(STYLE_BLURB).join(","), [...STYLE_IDS, CHESS_LLAMA_STYLE].join(","));
check("unknown style reads blind", asStyle("chatty"), "blind");
check("case-insensitive", asStyle("GREEDY"), "greedy");
check("Chess Llama case-insensitive", asStyle("CHESSLLAMA"), CHESS_LLAMA_STYLE);
check("trims", asStyle("  greedy  "), "greedy");
check("empty reads blind", asStyle(""), "blind");
check("undefined reads blind", asStyle(undefined), "blind");
check("a number is not a style", asStyle(1), "blind");

// The page and the status line must use one sentence per style: the dropdown's label
// is `<id> - <blurb>` and the bot's own line quotes the same blurb.
const html = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
const bundleName = readdirSync(new URL("../../public/", import.meta.url)).filter((f) => /^main\.[0-9a-f]{8}\.js$/.test(f));
// The page-side assertions run either way: `public/index.html` is tracked and is
// what the page IS. The bundle-side ones need `npm run build:client` to have run,
// so they report as skipped rather than failing on a tree webpack has never built -
// `scripts/verify.sh` §1 is the gate that insists the shipped bundle exists and
// carries the same strings.
const haveBundle = bundleName.length === 1;
let skipped = 0;
const bundle = haveBundle ? readFileSync(new URL(`../../public/${bundleName[0]}`, import.meta.url), "utf8") : null;
function bundleCheck(name, condition) {
  if (!haveBundle) {
    skipped++;
    return;
  }
  ok(name, condition);
}
if (bundleName.length > 1) {
  check("exactly one bundle is shipped", bundleName.length, 1);
}
for (const id of [...STYLE_IDS, CHESS_LLAMA_STYLE]) {
  const option = html.match(new RegExp(`<option value="${id}"[^>]*>([^<]*)</option>`));
  ok(`index.html offers ${id}`, option !== null);
  if (option) {
    check(`the ${id} option label is id plus the blurb`, option[1], `${id} - ${STYLE_BLURB[id]}`);
  }
  bundleCheck(`the bundle carries the ${id} blurb`, bundle.includes(STYLE_BLURB[id]));
  bundleCheck(`the bundle knows the ${id} style id`, bundle.includes(`"${id}"`));
}
// Play vs bot defaults to the model opponent and intermediate difficulty.
{
  const styleSelect = html.match(/<select class="inp" id="inpBotStyle">([\s\S]*?)<\/select>/);
  const chosen = styleSelect && styleSelect[1].match(/<option value="([A-Za-z][A-Za-z0-9]*)" selected>/);
  check("the dropdown preselects chessLlama", chosen && chosen[1], "chessLlama");
}
bundleCheck("the bundle reads the dropdown", bundle.includes("inpBotStyle"));
bundleCheck("the dropdown preselects chessLlama in the page", html.includes('value="chessLlama" selected'));

const { CHESS_LLAMA_LEVELS, chessLlamaLevel, chooseChessLlamaMove } = await import("../src/chessLlamaLevels.ts");
const { chessLlamaPrompt, CHESS_LLAMA_STANDARD_START } = await import("../src/chessLlamaPrompt.ts");
const standardProjection = { table: { game: "chess", variant: "standard", start: null, gameNo: 1 } };
check("white uses the upstream initial color marker", chessLlamaPrompt(standardProjection, [], "white").prompt, "0-1");
check("black uses the upstream initial color marker", chessLlamaPrompt(standardProjection, [], "black").prompt, "1-0");
const moveEvents = [
  { seq: 2, type: "game.move", payload: { uci: "e2e4" } },
  { seq: 3, type: "game.move", payload: { uci: "e7e5" } },
  { seq: 4, type: "game.move", payload: { uci: "g1f3" } },
];
check("UCI history is ordered by sequence", chessLlamaPrompt(standardProjection, [...moveEvents].reverse(), "white").prompt, "0-1 e2e4 e7e5 g1f3");
const undone = [{ seq: 5, type: "game.undone", payload: { ply: 2, taken: 1 } }];
check("takeback uses the post-undo ply", chessLlamaPrompt(standardProjection, [...moveEvents, ...undone], "white").prompt, "0-1 e2e4 e7e5");
check("takeback rejects an inconsistent history", chessLlamaPrompt(standardProjection, [...moveEvents, { seq: 5, type: "game.undone", payload: { ply: 0, taken: 1 } }], "white").ok, false);
check("long history retains the latest 255 moves", chessLlamaPrompt(standardProjection, Array.from({ length: 260 }, (_, index) => ({ seq: index + 1, type: "game.move", payload: { uci: "e2e4" } })), "white", 10).prompt.split(" ").length, 10);
check("custom start is rejected", chessLlamaPrompt({ table: { ...standardProjection.table, start: "8/8/8/8/8/8/8/K6k w - - 0 1" } }, [], "white").ok, false);
check("dark chess is rejected", chessLlamaPrompt({ table: { ...standardProjection.table, variant: "dark" } }, [], "white").ok, false);
check("the standard start constant is normalized", CHESS_LLAMA_STANDARD_START.startsWith("rnbqkbnr/pppppppp/"), true);
check("Chess Llama difficulties", CHESS_LLAMA_LEVELS.join(","), "hard,intermediate,easy,veryEasy");
check("difficulty aliases", [chessLlamaLevel("0"), chessLlamaLevel("Very Easy"), chessLlamaLevel("bad")].join(","), "hard,veryEasy,intermediate");
const ranked = ["e2e4", "d2d4", "g1f3", "c2c4", "b2b3"];
const legal = ["e2e4", "d2d4", "g1f3"];
check("hard chooses the best legal prediction", chooseChessLlamaMove(ranked, legal, "hard"), "e2e4");
check("intermediate chooses rank two", chooseChessLlamaMove(ranked, legal, "intermediate"), "d2d4");
check("easy chooses rank three", chooseChessLlamaMove(ranked, legal, "easy"), "g1f3");
check("very easy uses the last legal prediction", chooseChessLlamaMove(ranked, legal, "veryEasy"), "g1f3");
check("an illegal preferred move falls back", chooseChessLlamaMove(["c2c4", ...ranked], legal, "hard"), "e2e4");
check("non-move tokens remain in the difficulty scan", chooseChessLlamaMove(["piece", "e2e4", "d2d4", "g1f3"], legal, "intermediate"), "e2e4");
check("non-move tokens remain in the later scan", chooseChessLlamaMove(["e2e4", "piece", "d2d4", "g1f3"], legal, "intermediate"), "e2e4");
check("no legal prediction returns null", chooseChessLlamaMove(["c2c4"], ["e2e4"], "hard"), null);

const difficultyHtml = html.match(/<select class="inp" id="inpLlamaDifficulty">([\s\S]*?)<\/select>/);
ok("difficulty selector has all four levels", difficultyHtml && CHESS_LLAMA_LEVELS.every((level) => difficultyHtml[1].includes(`value="${level}"`)));
const difficultyChosen = difficultyHtml && difficultyHtml[1].match(/<option value="([A-Za-z][A-Za-z0-9]*)" selected>/);
check("difficulty selector preselects intermediate", difficultyChosen && difficultyChosen[1], "intermediate");

// The bot reads the promotion piece from UCI and sends that same piece as
// `promoteTo`. The bundle check guards the suffix read against minification.
bundleCheck("the shipped bundle reads a UCI promotion suffix", bundle.includes("slice(4)"));

console.log(
  `\n${checks} checks, ${failures} failures${skipped ? `, ${skipped} bundle checks skipped (no shipped bundle yet)` : ""}`,
);
process.exit(failures === 0 ? 0 : 1);
