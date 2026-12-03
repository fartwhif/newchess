// The client's own check of the table-name generator: the word lists, the byte
// mapping, the tag alphabet, and the live generator's output shape.
//
// It imports `client/src/names.ts` directly (Node strips the types on the way in),
// the same way `check-codes.mjs` imports the code format, so it runs before
// webpack has produced a bundle: `npm run check:names` on a clean tree must pass.
//
// Why a name generator needs a gate at all: almost everything about a generated
// name is arithmetic over two arrays and one byte range, so "it looked fine in the
// browser" proves almost nothing. The four things that could silently break are:
//
//   1. a word list that is not 32 entries, which skews the pick (`byte % length`)
//      and is invisible in output;
//   2. a tag symbol outside the codes' alphabet, which would put an I/L/O/U into a
//      name somebody may have to read aloud over the same channel they read a code;
//   3. a name longer than the server's 48-character clamp, which would silently cut
//      the tag off the end;
//   4. a mapping that throws bytes away, i.e. two different byte pairs yielding one
//      name.
//
// All four are asserted by enumeration rather than by sampling, because the spaces
// are small: 256 values per index byte, 32 reachable words per position, and 256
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
for (const key of ["NAME_A", "NAME_B"]) {
  const body = new RegExp(`const ${key}: string\\[\\] = \\[\\n([\\s\\S]*?)\\n\\];`).exec(NAMES_SRC);
  ok(`${key} is declared as a literal string array`, body !== null);
  LISTS[key] = body
    ? body[1]
        .split("\n")
        .map((line) => line.trim().replace(/,$/, "").replace(/^"|"$/g, ""))
        .filter((word) => word !== "")
    : [];
}

check("the first word list has 32 entries", LISTS.NAME_A.length, 32);
check("the second word list has 32 entries", LISTS.NAME_B.length, 32);
check("the code alphabet is 32 symbols", ALPHABET.length, 32);
// `names.ts` spells the alphabet itself instead of importing it (its header says
// why: the check must run on unbuilt sources), so the copy is the thing to judge -
// a drift here would quietly let I, L, O or U into a suggested name.
check("names.ts spells the same alphabet as codes.ts", TAG_ALPHABET, ALPHABET);
// 32 divides 256, and that is the whole reason the pick is uniform: a 33rd word
// would make the first 32 eight-to-nine times as likely as the last, silently.
ok("every byte value maps onto the lists evenly", 256 % LISTS.NAME_A.length === 0 && 256 % LISTS.NAME_B.length === 0);

for (const [key, words] of Object.entries(LISTS)) {
  const seen = new Set();
  for (const word of words) {
    ok(`${key}: ${JSON.stringify(word)} is one lowercase ASCII word`, /^[a-z]{2,20}$/.test(word));
    ok(`${key}: ${JSON.stringify(word)} appears once`, !seen.has(word), "duplicated in the list");
    seen.add(word);
  }
}
// The lists may not overlap: the name is composed, so a shared word produces
// "rook rook 6PQH", which is legal and reads like a mistake.
const overlap = LISTS.NAME_A.filter((w) => LISTS.NAME_B.includes(w));
check("the two word lists share no word", overlap.join(","), "");

// A suggested name reaches a URL fragment, an `og:title`, an event payload and a
// download filename, so it must survive all of them unchanged: plain ASCII letters,
// two spaces and digits. That is asserted per generated name below, not by regex
// over the lists, so a change in how the name is COMPOSED is caught too.
const PLAIN = /^[0-9A-Za-z -]+$/;

// Every value of both index bytes, with the tag bytes varying across the sweep so
// the composed name is checked against a moving tag rather than a constant one.
let swept = 0;
for (let a = 0; a < 256; a++) {
  for (let b = 0; b < 256; b++) {
    const name = suggestNameFrom(bytes(a, b, a, b, a ^ b, (a + b) & 0xff));
    const m = /^([a-z]+) ([a-z]+) ([0-9A-Z]{4})$/.exec(name);
    if (!m) {
      ok(`bytes ${a}/${b} produced a name this file cannot read`, false, JSON.stringify(name));
      continue;
    }
    swept++;
    ok(`the name for bytes ${a}/${b} is a pair from the two lists`, LISTS.NAME_A.includes(m[1]) && LISTS.NAME_B.includes(m[2]), name);
    ok(`the tag in ${name} uses only the code alphabet`, [...m[3]].every((c) => ALPHABET.includes(c)));
    ok(`${name} is plain text a browser cannot mangle`, PLAIN.test(name));
    ok(`${name} fits the server's ${MAX_NAME}-character name limit`, name.length <= MAX_NAME, `${name.length} chars`);
  }
}
check("the sweep covered every pair of index bytes", swept, 256 * 256);

// Each tag position, over every byte value it can come from. A mapping bug confined
// to one position (say `% 32` written as `% 31`) shows up here as a symbol that is
// missing or doubled, which the counts below catch by enumeration.
for (let pos = 0; pos < 4; pos++) {
  const hits = new Map();
  for (let v = 0; v < 256; v++) {
    const tagBytes = [0, 0, 0, 0];
    tagBytes[pos] = v;
    const name = suggestNameFrom(bytes(7, 19, ...tagBytes));
    const tag = name.slice(-4);
    hits.set(tag[pos], (hits.get(tag[pos]) ?? 0) + 1);
    ok(`tag position ${pos} stays inside the alphabet for byte ${v}`, ALPHABET.includes(tag[pos]), tag);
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

// The pair IS the name's content: all 32 x 32 reachable pairs must have their own
// name, and an index byte must contribute exactly its low five bits - 8 values per
// symbol, never a byte that is dropped on the floor.
const distinct = new Set();
for (let a = 0; a < 32; a++) {
  for (let b = 0; b < 32; b++) {
    distinct.add(suggestNameFrom(bytes(a, b, 0, 0, 0, 0)));
  }
}
check("every word pair has its own name", distinct.size, 32 * 32);
let folded = 0;
for (let a = 0; a < 32; a++) {
  for (let b = 0; b < 32; b++) {
    for (let k = 1; k < 8; k++) {
      if (suggestNameFrom(bytes(a, b, 0, 0, 0, 0)) !== suggestNameFrom(bytes(a + 32 * k, b + 32 * k, 0, 0, 0, 0))) {
        folded++;
      }
    }
  }
}
check("an index byte contributes only its low five bits", folded, 0);

const live = new Set();
for (let i = 0; i < 1500; i++) {
  const name = suggestName();
  const m = /^([a-z]+) ([a-z]+) ([0-9A-Z]{4})$/.exec(name);
  if (!m) {
    ok(`suggestName() returned something unreadable (draw ${i})`, false, JSON.stringify(name));
    break;
  }
  ok(
    `${name} is a list pair, an alphabet tag, plain text and within ${MAX_NAME} chars`,
    LISTS.NAME_A.includes(m[1]) && [...m[3]].every((c) => ALPHABET.includes(c)) && PLAIN.test(name) && name.length <= MAX_NAME,
  );
  ok(`suggestName() did not repeat ${name}`, !live.has(name));
  live.add(name);
}
check("1500 draws yield 1500 different names", live.size, 1500);

console.log(`${checks - failures}/${checks} checks pass`);
process.exit(failures === 0 ? 0 : 1);
