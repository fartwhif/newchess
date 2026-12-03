// The client's own check of the table-name generator: the word lists, the two-byte
// index mapping, the tag alphabet, and the live generator's output shape.
//
// It imports `client/src/names.ts` directly (Node strips the types on the way in),
// the same way `check-codes.mjs` imports the code format, so it runs before
// webpack has produced a bundle: `npm run check:names` on a clean tree must pass.
//
// Why a name generator needs a gate at all: almost everything about a generated
// name is arithmetic over two arrays and one byte range, so "it looked fine in the
// browser" proves almost nothing. The things that could silently break are:
//
//   1. a word list that is not 100 entries, which skews the pick and is invisible
//      in output;
//   2. an index mapping that is not uniform over the values it is handed, which is
//      exactly what `byte % 100` gets wrong and that a 100-entry list cannot hide;
//   3. a mapping that reads only one of its two bytes, which throws 8 bits of the
//      suggestion away and leaves 26 of the 100 words unreachable;
//   4. roles that overlap - a byte that moves both the pair and the tag, or an index
//      byte nothing reads at all - which would make the tag stop being the
//      independent part of the name;
//   5. a tag symbol outside the codes' alphabet, which would put an I/L/O/U into a
//      name somebody may have to read aloud over the same channel they read a code;
//   6. a name longer than the server's 48-character clamp, which would silently cut
//      the tag off the end;
//   7. two pairings that compose to one name, which would hand two tables the same
//      headline from different words.
//
// All of them are asserted by enumeration rather than by sampling, because the
// spaces are small enough to walk: 65 536 values per index, 10 000 pairings, and 256
// values per tag position - a few hundred thousand cheap calls in total.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { ALPHABET } = await import("../src/codes.ts");
const { TAG_ALPHABET, suggestName, suggestNameFrom } = await import("../src/names.ts");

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

function bytes(...values) {
  const b = new Uint8Array(8);
  values.forEach((v, i) => {
    b[i] = v;
  });
  return b;
}

// The 48 is `src/actors.ts`'s NAME_MAX, and `public/index.html` repeats it as the
// `maxlength` on both name inputs. Read out of the server source instead of
// restated as a literal here: a clamp that moves on the server while the generator
// stands still means every suggested name loses its tag, and this file should
// notice that rather than agree with the bug.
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
check("the code alphabet is 32 symbols", ALPHABET.length, 32);
// `names.ts` spells the alphabet itself instead of importing it (its header says
// why: the check must run on unbuilt sources), so the copy is the thing to judge -
// a drift here would quietly let I, L, O or U into a suggested name.
check("names.ts spells the same alphabet as codes.ts", TAG_ALPHABET, ALPHABET);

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
// "still still 6PQH", which is legal and reads like a mistake.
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
// download filename, so it must survive all of them unchanged: plain ASCII letters
// (lowercase words and an uppercase tag), the spaces the two slots may carry, and
// digits. That is asserted per generated name below, not by regex over the lists,
// so a change in how the name is COMPOSED is caught too.
const PLAIN = /^[0-9A-Za-z -]+$/;

/**
 * Split a generated name back into its three parts, or null if it is not shaped
 * like one.
 *
 * The tag is the last five characters: a space plus four symbols, and only the
 * generator puts uppercase letters in a name, so the cut from the end is exact. The
 * pair is cut at the first space, which is the slot boundary because every adjective
 * is one word (asserted above from the lists). Both halves must be real entries, so
 * a name built from words outside the lists does not parse.
 */
function parseName(name) {
  const tail = name.slice(-5);
  const body = name.slice(0, -5);
  if (!tail.startsWith(" ") || name.length !== body.length + 5) {
    return null;
  }
  const at = body.indexOf(" ");
  if (at <= 0) {
    return null;
  }
  const adjective = body.slice(0, at);
  const place = body.slice(at + 1);
  if (ADJ.indexOf(adjective) < 0 || PLACE.indexOf(place) < 0) {
    return null;
  }
  return { adjective, place, tag: tail.slice(1) };
}

// Each index role in turn, over all 65 536 values its two bytes can hold, with the
// other role and the tag bytes moving so nothing is measured against a constant
// partner. The harness never restates the mapping: it tallies what the generator
// actually did with each value, and demands only what a uniform pick means.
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
    const b = [0, 0, 0, 0, hi, lo, hi ^ lo, (hi + lo) & 0xff];
    b[role.at] = hi;
    b[role.at + 1] = lo;
    const name = suggestNameFrom(bytes(...b));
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
    const b = [0, 0, 0, 0, 9, 8, 7, 6];
    b[role.at] = vec.hi;
    b[role.at + 1] = vec.lo;
    const parsed = parseName(suggestNameFrom(bytes(...b)));
    check(`role ${role.list}: bytes ${vec.hi},${vec.lo} (${vec.value}) select ${JSON.stringify(want)}`, parsed && role.pick(parsed), want);
  }
}

// Role independence, byte position by byte position: varying an index byte may only
// move the pair, and varying a tag byte may only move the tag. A `tagOf` reading
// bytes 0..3 instead of 4..7 passes every tag check below and still fails here.
const base = [1, 2, 3, 4, 5, 6, 7, 8];
const baseParsed = parseName(suggestNameFrom(bytes(...base)));
ok("the reference name parses", baseParsed !== null, suggestNameFrom(bytes(...base)));
for (let pos = 0; pos < 8; pos++) {
  for (let v = 0; v < 256; v++) {
    const b = base.slice();
    b[pos] = v;
    const name = suggestNameFrom(bytes(...b));
    const parsed = parseName(name);
    if (!parsed) {
      ok(`byte ${pos}=${v} produced an unusable name`, false, JSON.stringify(name));
      continue;
    }
    if (pos < 4) {
      ok(`index byte ${pos}=${v} left the tag alone`, parsed.tag === baseParsed.tag, name);
    } else {
      ok(`tag byte ${pos}=${v} left the pair alone`, parsed.adjective === baseParsed.adjective && parsed.place === baseParsed.place, name);
    }
  }
}
// And every index byte must actually contribute: a position nothing reads would pass
// the independence loop by doing nothing at all.
for (let pos = 0; pos < 4; pos++) {
  let moved = false;
  for (let v = 0; v < 256; v++) {
    const b = base.slice();
    b[pos] = v;
    const parsed = parseName(suggestNameFrom(bytes(...b)));
    if (parsed && (parsed.adjective !== baseParsed.adjective || parsed.place !== baseParsed.place)) moved = true;
  }
  ok(`index byte ${pos} moves the pair for some value`, moved);
}

// Each tag position, over every byte value it can come from. A mapping bug confined
// to one position (say `% 32` written as `% 31`) shows up here as a symbol that is
// missing or doubled, which the counts below catch by enumeration.
for (let pos = 0; pos < 4; pos++) {
  const hits = new Map();
  for (let v = 0; v < 256; v++) {
    const b = [7, 19, 23, 41, 0, 0, 0, 0];
    b[4 + pos] = v;
    const parsed = parseName(suggestNameFrom(bytes(...b)));
    if (!parsed) {
      ok(`tag position ${pos} byte ${v} produced an unusable name`, false, JSON.stringify(suggestNameFrom(bytes(...b))));
      continue;
    }
    hits.set(parsed.tag[pos], (hits.get(parsed.tag[pos]) ?? 0) + 1);
    ok(`tag position ${pos} stays inside the alphabet for byte ${v}`, ALPHABET.includes(parsed.tag[pos]), parsed.tag);
  }
  check(`tag position ${pos} hits all 32 symbols`, hits.size, 32);
  let uniform = true;
  for (const n of hits.values()) {
    if (n !== 8) {
      uniform = false;
    }
  }
  ok(`tag position ${pos} maps 8 bytes to each symbol`, uniform, [...hits.entries()].map(([s, n]) => `${s}=${n}`).join(" "));
}

// The pair IS the name's content: all 10 000 pairings must have their own name. Both
// indices are under 100, so one byte per slot reaches every pairing, and the tag
// varies per pairing so a collision cannot hide in a constant suffix.
const distinct = new Set();
for (let a = 0; a < 100; a++) {
  for (let b = 0; b < 100; b++) {
    distinct.add(suggestNameFrom(bytes(0, a, 0, b, a & 0xff, b & 0xff, a, b)));
  }
}
check("every adjective-and-place pairing has its own name", distinct.size, 100 * 100);

// Nothing is remembered between draws: the suggestion is a pure function of its
// bytes, so no used-name list and no bag sits behind it, and the tag alone is what
// makes a name point at one table. Same bytes must spell the same name every time.
const once = suggestNameFrom(bytes(66, 66, 99, 99, 1, 2, 3, 4));
let pure = true;
for (let i = 0; i < 200; i++) {
  if (suggestNameFrom(bytes(66, 66, 99, 99, 1, 2, 3, 4)) !== once) pure = false;
}
ok("the same bytes always spell the same name (no state behind the draw)", pure, once);

// The generator's own bytes, end to end: a plain-text name, a pair from the two
// lists, a tag from the codes' alphabet, and inside the server's clamp. 1500 draws in
// a 10 000 x 32^4 space collide about once in a million per pair, i.e. about 0.1
// times per run, so 1495 distinct is what an independent draw always clears and what
// a collapsed space (a tag that stopped varying, an index that stopped moving) does
// not: either failure leaves far fewer than 1500 names to be had.
const live = new Set();
for (let i = 0; i < 1500; i++) {
  const name = suggestName();
  const parsed = parseName(name);
  if (!parsed || !PLAIN.test(name) || name.length > MAX_NAME) {
    ok(`suggestName() returned something unusable (draw ${i})`, false, JSON.stringify(name));
    break;
  }
  ok(
    `draw ${i} ${name} pairs the lists, spells an alphabet tag and fits ${MAX_NAME} chars`,
    [...parsed.tag].every((c) => ALPHABET.includes(c)) && name.length <= MAX_NAME,
  );
  live.add(name);
}
ok("1500 draws yield at least 1495 different names", live.size >= 1495, `${live.size} distinct`);

console.log(`${checks - failures}/${checks} checks pass`);
process.exit(failures === 0 ? 0 : 1);
