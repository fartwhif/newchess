// The client's own check of the table-name generator: the two word lists, the
// two-byte index mapping, and the live generator's output shape.
//
// It imports `client/src/names.ts` directly (Node strips the types on the way in),
// the same way `check-codes.mjs` imports the code format, so it runs before
// webpack has produced a bundle: `npm run check:names` on a clean tree must pass.
//
// Why a name generator needs a gate at all: almost everything about a generated
// name is arithmetic over two arrays, so "it looked fine in the browser" proves
// almost nothing. The things that could silently break are:
//
//   1. a word list that is not 100 entries, which skews the pick and is invisible
//      in output;
//   2. an index mapping that is not uniform over the values it is handed, which is
//      exactly what `byte % 100` gets wrong and that a 100-entry list cannot hide;
//   3. a mapping that reads only one of its two bytes, which throws 8 bits of the
//      suggestion away and leaves 26 of the 100 words unreachable;
//   4. an index byte nothing reads at all, which would leave a word unreachable;
//   5. a name that carries something outside the two lists - a random suffix, a
//      digit, an uppercase letter - which would put characters into a label the
//      page renders into a title and a link preview unchanged, and would mean the
//      name is no longer just the pair;
//   6. a name longer than the server's 48-character clamp, which would be cut
//      mid-word on the way in;
//   7. two pairings that compose to one name, which would hand two tables the same
//      headline from different words - now the ONLY way a name stops being unique
//      to its pairing, since nothing is appended to it;
//   8. used-name state creeping in: a list, a bag, or a "not the last one again"
//      memory. A repeat is not a bug here (nothing looks a table name up), so a
//      check that demanded one would make a future edit add machinery for a
//      property nothing needs. This file asserts the opposite: draws repeat.
//
// All of them are asserted by enumeration rather than by sampling, because the
// spaces are small enough to walk: 65 536 values per index, 10 000 pairings -
// a few hundred thousand cheap calls in total.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { suggestName, suggestNameFrom } = await import("../src/names.ts");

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

/**
 * The bytes a name is drawn from. The generator reads the first four; anything
 * past them is asserted to be ignored, so the harness can hand a longer array and
 * say "a byte the generator started reading would show up as a different name".
 */
function bytes(...values) {
  const b = new Uint8Array(Math.max(4, values.length));
  values.forEach((v, i) => {
    b[i] = v;
  });
  return b;
}

// The 48 is `src/actors.ts`'s NAME_MAX, and `public/index.html` repeats it as the
// `maxlength` on both name inputs. Read out of the server source instead of
// restated as a literal here: a clamp that moves on the server while the generator
// stands still means a suggested name is cut mid-word, and this file should notice
// that rather than agree with the bug.
const MAX_NAME = Number(
  /const NAME_MAX = (\d+);/.exec(readFileSync(fileURLToPath(new URL("../../src/actors.ts", import.meta.url)), "utf8"))[1],
);
ok("the server still states a name length", Number.isInteger(MAX_NAME) && MAX_NAME > 0, `read ${MAX_NAME}`);

// The two word lists, read back out of the source the generator is built from.
// They are not exported (nothing outside the module should index into them), so
// this is the one place that asserts their shape, which is also the one place a
// future editor's added word gets judged.
const NAMES_SRC = readFileSync(fileURLToPath(new URL("../src/names.ts", import.meta.url)), "utf8");
const LISTS = {};
for (const key of ["ADJECTIVES", "PLACES"]) {
  const body = new RegExp(`const ${key}: string\\[\\] = \\[\\n([\\s\\S]*?)\\n\\];`).exec(NAMES_SRC);
  ok(`${key} is declared as a literal string array`, body !== null);
  LISTS[key] = body
    ? body[1]
        .split("\n")
        .map((line) => line.trim())
        // The groups (Home, Outdoors, Weather...) are comments, not words. The
        // numbering the generator's header describes is the source order with the
        // group comments skipped, so a comment line must not count as an entry.
        .filter((line) => line !== "" && !line.startsWith("//"))
        .map((word) => word.replace(/,$/, "").replace(/^"|"$/g, ""))
    : [];
}
const ADJ = LISTS.ADJECTIVES;
const PLACE = LISTS.PLACES;

check("the adjective list has 100 entries", ADJ.length, 100);
check("the place list has 100 entries", PLACE.length, 100);

// One ASCII word, or two joined by a single space: "train platform" is ONE place,
// not two entries. Everything downstream composes and splits the name on spaces, so
// a slot carrying a tab, a digit, an apostrophe or an accent would stop being
// reversible here and would also stop surviving a URL fragment or an og:title.
const WORD = /^[a-z]{2,20}( [a-z]{2,20})?$/;
for (const [key, words] of Object.entries(LISTS)) {
  const seen = new Set();
  for (const word of words) {
    ok(`${key}: ${JSON.stringify(word)} is one or two lowercase ASCII words`, WORD.test(word));
    ok(`${key}: ${JSON.stringify(word)} appears once`, !seen.has(word), "duplicated in the list");
    seen.add(word);
  }
}
// The lists may not overlap: the name is composed, so a shared word produces
// "still still", which is legal and reads like a mistake.
const overlap = ADJ.filter((w) => PLACE.includes(w));
check("the two lists share no word", overlap.join(","), "");
// Nor may one entry be another plus a continuation. "dock" beside "loading dock" is
// fine because "dock" is not a prefix-with-space of "loading dock"; "loading" beside
// "loading dock" is not, because then "rusty loading dock" would also read as the
// pairing (rusty, dock). This is what makes the pair recoverable from the name.
for (const [key, words] of Object.entries(LISTS)) {
  const prefixed = words.filter((w) => words.some((o) => o !== w && o.startsWith(`${w} `)));
  check(`${key} has no entry that is another entry plus a word`, prefixed.join(","), "");
}
// No adjective may carry a space at all. The reader below recovers the pair by
// cutting the name at its FIRST space, which is the slot boundary only while every
// adjective is one word - asserted against the lists here, not assumed there.
const spaced = ADJ.filter((w) => w.includes(" "));
check("every adjective is one word (the pair is read at the first space)", spaced.join(","), "");

// A suggested name reaches a URL fragment, an `og:title`, an event payload and a
// download filename, so it must survive all of them unchanged: lowercase ASCII
// letters and the spaces the two slots may carry, and NOTHING else - no digit and
// no uppercase letter, which is the shape the 4-character tag used to end a name
// with. That is asserted per generated name below, not by regex over the lists, so
// a change in how the name is COMPOSED is caught too.
const PLAIN = /^[a-z -]+$/;

/**
 * Split a generated name back into its two parts, or null if it is not shaped
 * like one.
 *
 * The cut is at the first space, which is the slot boundary because every adjective
 * is one word (asserted above from the lists). Both halves must be real entries, so
 * a name built from words outside the lists - or carrying an appended token - does
 * not parse. A trailing token does not parse either: a place entry never contains a
 * space-separated third word that is also absent from the list, and the two checks
 * below (no entry is another entry plus a word; the pair is enumerated) are what
 * make that true rather than a lucky guess.
 */
function parseName(name) {
  const at = name.indexOf(" ");
  if (at <= 0) {
    return null;
  }
  const adjective = name.slice(0, at);
  const place = name.slice(at + 1);
  if (ADJ.indexOf(adjective) < 0 || PLACE.indexOf(place) < 0) {
    return null;
  }
  return { adjective, place };
}

// Each index role in turn, over all 65 536 values its two bytes can hold, with the
// other role's bytes moving so nothing is measured against a constant partner. The
// harness never restates the mapping: it tallies what the generator actually did
// with each value, and demands only what a uniform pick means.
const ROLES = [
  { at: 0, list: "ADJECTIVES", pick: (p) => p.adjective },
  { at: 2, list: "PLACES", pick: (p) => p.place },
];
for (const role of ROLES) {
  const hits = new Map();
  const highs = new Map();
  const lows = new Map();
  let walked = 0;
  for (let v = 0; v < 65536; v++) {
    const hi = v >> 8;
    const lo = v & 255;
    const other = [(hi ^ lo) & 0xff, (hi + lo) & 0xff];
    const b = bytes(...(role.at === 0 ? [hi, lo, ...other] : [...other, hi, lo]));
    const name = suggestNameFrom(b);
    const parsed = parseName(name);
    if (!parsed || !PLAIN.test(name) || name.length > MAX_NAME) {
      ok(`role ${role.list} byte pair ${v} produced an unusable name`, false, JSON.stringify(name));
      continue;
    }
    walked++;
    const own = role.pick(parsed);
    hits.set(own, (hits.get(own) ?? 0) + 1);
    if (!highs.has(own)) highs.set(own, new Set());
    highs.get(own).add(hi);
    if (!lows.has(own)) lows.set(own, new Set());
    lows.get(own).add(lo);
  }
  check(`role ${role.list}: all 65 536 byte pairs produced a usable name`, walked, 65536);
  check(`role ${role.list}: every entry is reachable`, hits.size, 100);
  let total = 0;
  let even = true;
  for (const n of hits.values()) {
    total += n;
    if (n !== 655 && n !== 656) {
      even = false;
    }
  }
  check(`role ${role.list}: every value was counted once`, total, 65536);
  // 65 536 is not a multiple of 100, so perfect equality is not what uniform means
  // here: it means every entry receives 655 or 656 of the values and nothing else.
  // A one-byte mapping (`byte % 100`) lands 56 entries on 3 of its 256 values and 44
  // on 2, and any mapping that hands one word 700 values fails the same way.
  ok(`role ${role.list}: every entry gets 655 or 656 of the 65 536 values`, even, [...hits.entries()].map(([w, n]) => `${w}=${n}`).join(" "));
  // Both bytes are load-bearing, from both sides: every one of the 256 HIGH byte
  // values reaches every entry, and each entry is reached by exactly 64 distinct LOW
  // byte values. A mapping that dropped the low byte shows a low set of 1; one that
  // dropped the high byte shows a high set of 1 and 26 unreachable entries.
  let hiOk = true;
  let loOk = true;
  for (const [w, set] of highs) {
    if (set.size !== 256) hiOk = false;
    if (lows.get(w).size !== 64) loOk = false;
  }
  ok(`role ${role.list}: every entry is reachable from every high byte value`, hiOk);
  ok(`role ${role.list}: every entry is reachable from exactly 64 low byte values`, loOk);
}

// Byte order, pinned by hand rather than inferred from the tallies: feeding both
// bytes the same value passes every tally above, so only hand-computed expectations
// can tell `hi << 8 | lo` from `lo << 8 | hi`. These were worked out by hand:
// 0x01,0x00 reads as 256 - the 57th entry, not the 2nd - and 0x03,0x07 reads as 775.
const VECTORS = [
  { hi: 0, lo: 99, value: 99 },
  { hi: 1, lo: 0, value: 256 },
  { hi: 3, lo: 7, value: 775 },
  { hi: 255, lo: 255, value: 65535 },
];
for (const role of ROLES) {
  const words = role.list === "ADJECTIVES" ? ADJ : PLACE;
  for (const vec of VECTORS) {
    const want = words[vec.value % 100];
    const b = role.at === 0 ? bytes(vec.hi, vec.lo, 9, 8) : bytes(9, 8, vec.hi, vec.lo);
    const parsed = parseName(suggestNameFrom(b));
    check(`role ${role.list}: bytes ${vec.hi},${vec.lo} (${vec.value}) select ${JSON.stringify(want)}`, parsed && role.pick(parsed), want);
  }
}

// The name is the pair and nothing else: a byte past the four the indices read may
// not move it. This is the gate that the removed 4-character tag used to make
// impossible to state - bytes 4..7 were load-bearing then, so "the tail is ignored"
// was false - and the one that catches a generator growing a suffix back on.
const base = [1, 2, 3, 4];
const baseName = suggestNameFrom(bytes(...base));
ok("the reference name parses", parseName(baseName) !== null, baseName);
for (let pos = 0; pos < 4; pos++) {
  let moved = false;
  for (let v = 0; v < 256; v++) {
    const b = base.slice();
    b[pos] = v;
    const name = suggestNameFrom(bytes(...b));
    if (!parseName(name)) {
      ok(`byte ${pos}=${v} produced an unusable name`, false, JSON.stringify(name));
      continue;
    }
    if (name !== baseName) moved = true;
  }
  ok(`byte ${pos} moves the pair for some value`, moved);
}
for (const tail of [[0], [7, 7, 7, 7], [255, 0, 128, 64], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]) {
  const withTail = suggestNameFrom(bytes(...base, ...tail));
  ok(`a ${tail.length}-byte tail after bytes 0..3 changes nothing`, withTail === baseName, `${JSON.stringify(withTail)} vs ${JSON.stringify(baseName)}`);
}

// All 10 000 pairings must have their own name. Nothing is appended, so a name that
// two pairings share is a name two tables share - and the only way to find it is to
// spell every pairing, which the two byte-per-slot feeds below do (both indices are
// under 100, so one byte each reaches every pairing).
const distinct = new Map();
let collisions = [];
for (let a = 0; a < 100; a++) {
  for (let b = 0; b < 100; b++) {
    const name = suggestNameFrom(bytes(0, a, 0, b));
    const seen = distinct.get(name);
    if (seen === undefined) {
      distinct.set(name, `${a}/${b}`);
    } else {
      collisions.push(`${name}: ${seen} and ${a}/${b}`);
    }
  }
}
check("every adjective-and-place pairing has its own name", distinct.size, 100 * 100);
check("no two pairings spell one name", collisions.slice(0, 3).join(" | "), "");
// And the enumeration is the whole space: a name outside the 10 000 pairings cannot
// be produced by the mapping either, since the pairing enumeration walks it.
ok("the enumerated names are the two lists composed", [...distinct.keys()].every((n) => parseName(n) !== null));

// The longest name the two lists can compose, checked against the server's clamp
// where the clamp is written. This used to have 4 characters of tag on the end of
// it; the sentence is the same one the generator's header states, measured here.
let longest = "";
for (const a of ADJ) {
  for (const p of PLACE) {
    if ((`${a} ${p}`).length > longest.length) longest = `${a} ${p}`;
  }
}
ok(`the longest pairable name (${JSON.stringify(longest)}, ${longest.length}) fits ${MAX_NAME}`, longest.length <= MAX_NAME, longest);

// Nothing is remembered between draws: the suggestion is a pure function of its
// bytes. Same bytes must spell the same name every time.
const once = suggestNameFrom(bytes(66, 66, 99, 99));
let pure = true;
for (let i = 0; i < 200; i++) {
  if (suggestNameFrom(bytes(66, 66, 99, 99)) !== once) pure = false;
}
ok("the same bytes always spell the same name (no state behind the draw)", pure, once);
// The stronger claim, which is the one that keeps a used-name list from creeping
// back in: the stateless `suggestName` cannot be refusing to repeat, because a
// repeat is what 1500 independent draws over a 10 000-name space produces. Measured
// over 2 000 simulated runs of the real draw, 1 364 to 1 422 of 1 500 names come out
// distinct (expectation for a uniform space: 1 393.0), so at least 78 repeats show
// up in every run. The two bounds below answer different questions. The TOP one is
// the dedupe bar: a card that refused to re-offer a name would answer 1 500 distinct
// - 1500 draws over 10 000 names never run out of fresh ones - and 1 450 sits about
// five standard deviations above the measured mean, so no honest run reaches it. The
// BOTTOM one is the space bar: a generator whose two indices read the same bytes, or
// whose lists had collapsed to a handful of entries, lands in the tens or hundreds,
// not the thousands. (A space half this size would land near 1 296, which the bottom
// bar cannot separate from a real one - that is what the 65 536-value tallies above
// are for.)
const live = new Map();
let shapeBad = null;
for (let i = 0; i < 1500; i++) {
  const name = suggestName();
  const parsed = parseName(name);
  if (!parsed || !PLAIN.test(name) || name.length > MAX_NAME) {
    shapeBad = JSON.stringify(name);
    break;
  }
  live.set(name, (live.get(name) ?? 0) + 1);
}
ok(`1500 draws spell only pair names from the lists${shapeBad ? ` (saw ${shapeBad})` : ""}`, shapeBad === null);
ok("1500 draws yield between 1350 and 1450 different names (no used-name list, no collapsed space)", live.size >= 1350 && live.size <= 1450, `${live.size} distinct`);
ok("no generated name carries a digit or an uppercase letter", ![...live.keys()].some((n) => /[0-9A-Z]/.test(n)), [...live.keys()].filter((n) => /[0-9A-Z]/.test(n)).join(", "));
console.log(`1500 live draws: ${live.size} distinct, most-used name ${Math.max(...live.values())} times`);

console.log(`${checks - failures}/${checks} checks pass`);
process.exit(failures === 0 ? 0 : 1);
