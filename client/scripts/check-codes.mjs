// The client's own self-check: the code format and the QR encoder, asserted
// against the vectors the server suite asserts, with no build step and no test
// framework.
//
// It imports the `.ts` sources directly (Node strips the types on the way in),
// which is what makes this runnable in `client/` before webpack has ever produced
// a bundle: `npm run check:codes` on a clean tree must pass.
//
// The code vectors are the plan's section 3 table, computed independently of both
// trees.
// `codes.ts` is a copy of `src/codes.ts` compiled for a browser instead of for
// Node, and this file is the reason the copy is trusted: same inputs, same
// fixtures, same expected canonical strings - plus the detection properties,
// asserted by full enumeration rather than by sampling, and a QR encoder compared
// against matrices captured from an independent reference implementation.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const {
  ALPHABET,
  normCode,
  checkChar,
  verifyCanon,
  decodeCode,
  decodeAnyCode,
  familyOfLength,
  groupCode,
  isWatchCode,
  explainCode,
  encodeCodeFromBytes,
} = await import("../src/codes.ts");
const { encodeQr, qrRows, qrSvg, qrFits } = await import("../src/qr.ts");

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

const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// The independent-matrix comparison at the bottom of this file uses the `qrcode`
// package as a second opinion on my own encoder. It is declared in `package.json`'s
// devDependencies and is never imported by `client/src`, so it cannot reach the
// shipped bundle; its absence still degrades to a skip that names itself rather
// than to a silent pass.
let refEncode = null;
try {
  const mod = await import("qrcode");
  refEncode = mod.default ?? mod;
} catch {
  console.log("NOTE qrcode is not installed; the independent-encoder comparison is skipped");
}

// ---------------------------------------------------------------- code vectors

const KIND_BYTES = { watch: 4, join: 5, invite: 5, resume: 8, entrant: 8, organizer: 8 };

/** The code whose data characters carry `value` as their entropy. */
function fromValue(kind, value) {
  const count = KIND_BYTES[kind];
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    bytes[i] = Number((value >> BigInt(8 * (count - 1 - i))) & 0xffn);
  }
  return encodeCodeFromBytes(kind, bytes);
}

const FIXTURES = [
  ["watch", 0n, "0000000"],
  ["watch", 1n, "000001B"],
  ["watch", (1n << 30n) - 1n, "ZZZZZZW"],
  ["join", 0n, "000000000"],
  ["invite", 0n, "000000000"],
  ["invite", 1n, "00000001F"],
  ["invite", (1n << 40n) - 1n, "ZZZZZZZZ0"],
  ["join", 1n, "00000001F"],
  ["join", (1n << 40n) - 1n, "ZZZZZZZZ0"],
  ["resume", 0n, "0000000000000"],
  ["resume", 1n, "000000000001Q"],
  ["resume", (1n << 60n) - 1n, "ZZZZZZZZZZZZG"],
  ["entrant", 0n, "0000000000000"],
  ["entrant", 1n, "000000000001Q"],
  ["organizer", (1n << 60n) - 1n, "ZZZZZZZZZZZZG"],
];

for (const [kind, value, expected] of FIXTURES) {
  check(`${kind} entropy ${value} -> canonical`, fromValue(kind, value), expected);
  check(`${kind} ${expected} verifies`, verifyCanon(kind, expected), true);
  check(`${kind} ${expected} decodes`, decodeCode(kind, expected), { ok: true, canon: expected });
  check(`${kind} ${expected} round-trips through grouping`, groupCode(expected), groupCode(normCode(expected)));
}

// Grouping shapes: 4+3 for a watch link, 4+4+1 for an invite, 4+4+4+1 for a resume.
check("group watch", groupCode("000001B"), "0000-01B");
check("group watch max", groupCode("ZZZZZZW"), "ZZZZ-ZZW");
check("group invite", groupCode("00000001F"), "0000-0001-F");
check("group invite max", groupCode("ZZZZZZZZ0"), "ZZZZ-ZZZZ-0");
check("group resume", groupCode("000000000001Q"), "0000-0000-0001-Q");
check("group resume max", groupCode("ZZZZZZZZZZZZG"), "ZZZZ-ZZZZ-ZZZZ-G");

// Normalisation: hyphens and spaces ignored, case irrelevant, O/I/L folded in.
const normCases = [
  ["k7m2-q9x", "K7M2Q9X"],
  ["0000 01b", "000001B"],
  ["oooo-oooo-oooo", "000000000000"],
  ["iiii-iiii-iiii", "111111111111"],
  ["llll-llll-llll", "111111111111"],
  ["ZZZZ-ZZZZ-0", "ZZZZZZZZ0"],
  ["z z z z z z z", "ZZZZZZZ"],
  ["0000-0001-F", "00000001F"],
];
for (const [input, expected] of normCases) {
  check(`norm ${JSON.stringify(input)}`, normCode(input), expected);
}

ok("alphabet is Crockford base32", ALPHABET === "0123456789ABCDEFGHJKMNPQRSTVWXYZ", ALPHABET);
ok("alphabet has no I L O U", !"ILOU".split("").some((c) => ALPHABET.includes(c)));

// Kind inference from length, which is what lets the door name the problem before
// it asks the server anything.
check("family 7", familyOfLength(7), "watch");
check("family 9", familyOfLength(9), "invite");
check("family 13", familyOfLength(13), "resume");
for (const n of [0, 1, 6, 8, 10, 11, 12, 14, 21]) {
  check(`family ${n}`, familyOfLength(n), null);
}

// The three failure classes a client can tell apart on its own, each named.
const failureCases = [
  ["", "length"],
  ["0000-0", "length"],
  ["000000", "length"],
  ["00000000", "length"],
  ["0000000000", "length"],
  ["000000000000", "length"],
  ["00000000000000", "length"],
  ["0000-0I0-0", "length"],
  ["000000U", "alphabet"],
  ["ABCDEFGHU", "alphabet"],
  ["0000-01U", "alphabet"],
  ["0000001", "check"],
  ["000000001", "check"],
  ["0000000000001", "check"],
];
for (const [input, why] of failureCases) {
  const r = decodeAnyCode(input);
  ok(`decode ${JSON.stringify(input)} -> ${why}`, r.ok === false && r.why === why, JSON.stringify(r));
}

// The specs' illustrative examples: right length and alphabet, wrong check symbol,
// and the corrected body for each. `H4TP-D7R2-W` is the one that reads as either a
// join or an invite, and both readings correct to the same character.
const illustrative = [
  ["K7M2-Q9X", "check", "K7M2-Q9C"],
  ["H4TP-D7R2-W", "check", "H4TP-D7R2-H"],
  ["M9XQ-3TKF-72ZD-A", "check", "M9XQ-3TKF-72ZD-5"],
  ["R5WD-8NHC-X2VG-4", "check", "R5WD-8NHC-X2VG-8"],
];
for (const [example, why, fixed] of illustrative) {
  const r = decodeAnyCode(example);
  ok(`${example} is refused as ${why}`, r.ok === false && r.why === why, JSON.stringify(r));
  const fixedResult = decodeAnyCode(fixed);
  ok(`${fixed} verifies`, fixedResult.ok === true, JSON.stringify(fixedResult));
}

// ------------------------------------------------------- detection properties
//
// Asserted as rules over enumerated spaces rather than as sampled percentages,
// because both spaces are small enough to walk in full.

const dataCharsFor = { watch: 6, join: 8, invite: 8, resume: 12 };
const dvMissed = (dv) => dv === 0 || dv === 16;

// (1) A single-symbol substitution anywhere in a canonical code is always caught:
// every data character carries a non-zero multiplier, and the check symbol is its
// own alphabet index, so any changed character changes the expected check.
let subsTotal = 0;
let subsMissed = 0;
for (const kind of ["watch", "invite", "resume"]) {
  const seeds = [0n, 1n, 7n, (1n << 5n) - 1n, (1n << 16n) + 3n, (1n << 24n) - 1n];
  for (const seed of seeds) {
    const canon = fromValue(kind, seed);
    for (let i = 0; i < canon.length; i++) {
      for (const c of ALPHABET) {
        if (c === canon[i]) continue;
        const bad = canon.slice(0, i) + c + canon.slice(i + 1);
        subsTotal++;
        if (decodeCode(kind, bad).ok === true) subsMissed++;
      }
    }
  }
}
ok(`single-symbol substitution is never accepted (${subsTotal} edits)`, subsMissed === 0, `accepted ${subsMissed}`);

// (2) An adjacent transposition inside the data characters: swapping positions
// i-1 and i changes the accumulator by -2*(v(b)-v(a)), so it is missed exactly when
// the two symbols' indices differ by 0 or 16. That is 32 missed pairs per site out
// of the 992 that are not the identical-symbol no-op, for every kind.
// The per-site sweeps below record their own totals, so the whole-code fractions
// at the end of this section are a sum of enumerations rather than a third sample.
const interior = {};
const tail = {};
for (const kind of ["watch", "invite", "resume"]) {
  const n = dataCharsFor[kind];
  let missed = 0;
  let total = 0;
  for (let i = 1; i < n; i++) {
    for (let a = 0; a < 32; a++) {
      for (let b = 0; b < 32; b++) {
        if (a === b) continue;
        const arr = new Array(n).fill("0");
        arr[i - 1] = ALPHABET[a];
        arr[i] = ALPHABET[b];
        const data = arr.join("");
        // What a reader who transposed two characters actually produces: the two
        // symbols exchanged, and the code's own check character left where it was.
        const swapped = data.slice(0, i - 1) + ALPHABET[b] + ALPHABET[a] + data.slice(i + 1) + checkChar(data);
        total++;
        const accepted = decodeAnyCode(swapped).ok === true;
        const rule = dvMissed((b - a + 32) % 32);
        if (accepted !== rule) {
          failures++;
          checks++;
          console.log(`FAIL interior-swap rule ${kind} site ${i} a=${a} b=${b}: accepted=${accepted} rule=${rule}`);
        }
        if (accepted) missed++;
      }
    }
  }
  checks++;
  ok(
    `${kind}: an interior swap is missed 32 times per site out of ${total / (n - 1)}`,
    missed === (n - 1) * 32 && total === (n - 1) * 992,
    `missed ${missed} of ${total}, expected ${(n - 1) * 32}`,
  );
  interior[kind] = { missed, total };
}

// (3) Swapping the last data character with the check symbol. With `partial` the
// accumulator over the first n-1 data characters, the code is canonical when
// c = check index = partial + (2n-1)*a, and the swap is accepted exactly when
// 2n*(c - a) = 0 mod 32, i.e. when the difference is a multiple of
// 32 / gcd(2n, 32): 8 for a watch code, 2 for an invite, 4 for a resume.
function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}
function tailStep(dataChars) {
  return 32 / gcd((2 * dataChars) % 32, 32);
}
for (const [kind, expectedStep, expectedMissed] of [
  ["watch", 8, 96],
  ["invite", 2, 480],
  ["resume", 4, 224],
]) {
  const n = dataCharsFor[kind];
  const step = tailStep(n);
  ok(`${kind}: the tail-swap step is ${expectedStep}`, step === expectedStep, `got ${step}`);
  let missed = 0;
  let total = 0;
  // `e` is the alphabet index of the second-to-last data character, which carries
  // the multiplier 2n-3: sweeping it sweeps `partial` uniformly, so walking (e, a)
  // over 32x32 walks the same 1024 deciding pairs the rule is about.
  for (let e = 0; e < 32; e++) {
    for (let a = 0; a < 32; a++) {
      const arr = new Array(n).fill("0");
      arr[n - 2] = ALPHABET[e];
      arr[n - 1] = ALPHABET[a];
      const data = arr.join("");
      const canon = data + checkChar(data);
      const checkIndex = ALPHABET.indexOf(canon.slice(n));
      if (checkIndex === a) continue;
      const swapped = data.slice(0, n - 1) + canon.slice(n) + ALPHABET[a];
      total++;
      const accepted = decodeAnyCode(swapped).ok === true;
      const rule = ((checkIndex - a + 32) % 32) % step === 0;
      if (accepted !== rule) {
        failures++;
        checks++;
        console.log(`FAIL tail-swap rule ${kind} e=${e} a=${a} c=${checkIndex}: accepted=${accepted} rule=${rule}`);
      }
      if (accepted) missed++;
    }
  }
  checks++;
  ok(`${kind}: the tail-swap residue is ${expectedMissed} of 992`, missed === expectedMissed && total === 992, `missed ${missed} of ${total}`);
  tail[kind] = { missed, total };
}

const wholeCode = { watch: [256, 5952], invite: [704, 7936], resume: [576, 11904] };
for (const kind of ["watch", "invite", "resume"]) {
  const missed = interior[kind].missed + tail[kind].missed;
  const total = interior[kind].total + tail[kind].total;
  const [expectedMissed, expectedTotal] = wholeCode[kind];
  checks++;
  ok(
    `${kind}: ${expectedMissed}/${expectedTotal} whole-code swaps are missed (${(((expectedMissed / expectedTotal) * 100).toFixed(2))}%)`,
    missed === expectedMissed && total === expectedTotal,
    `got ${missed}/${total}`,
  );
}

// The door's sentences: a wrong character names the character, a wrong length
// names the length, and only a well-formed code sends a request at all.
const explainedBadChar = explainCode("0000-01U");
ok(
  "explainCode names the character outside the alphabet",
  explainedBadChar !== null && explainedBadChar.code === "alphabet" && explainedBadChar.message.includes("U"),
  JSON.stringify(explainedBadChar),
);
const explainedShort = explainCode("1234");
ok(
  "explainCode flags a wrong length",
  explainedShort !== null && explainedShort.code === "length" && /7, 9 or 13/.test(explainedShort.message),
  JSON.stringify(explainedShort),
);
const explainedTypo = explainCode("K7M2-Q9X");
ok(
  "explainCode calls a bad check character a typo, not a missing table",
  explainedTypo !== null && explainedTypo.code === "typo" && /typo/.test(explainedTypo.message),
  JSON.stringify(explainedTypo),
);
ok("a valid code needs no explanation", explainCode("0000-01B") === null);
ok("a valid resume code needs no explanation", explainCode("0000-0000-0001-Q") === null);
ok("a watch code is recognized as one", isWatchCode("000001B") === true);
ok("an invite is not a watch code", isWatchCode("00000001F") === false);

// ------------------------------------------------------------------------- QR
//
// The vectors were captured from an independent reference encoder and are pinned
// by row hash, so the shipped encoder is compared against something that was not
// written by the same hand. The SVG string is pinned too: the share panel renders
// that, and a wrong quiet zone would still hash the same rows.
const vectors = JSON.parse(readFileSync(fileURLToPath(new URL("./qr-vectors.json", import.meta.url)), "utf8"));
ok("the vector file is not empty", Array.isArray(vectors) && vectors.length > 0, String(vectors.length));
for (const v of vectors) {
  const sym = encodeQr(v.text, { version: v.version, ecl: v.ecl, mask: v.mask });
  if (sym === null) {
    failures++;
    checks++;
    console.log(`FAIL QR ${JSON.stringify(v.text)} encoded to null`);
    continue;
  }
  const rows = qrRows(sym);
  check(`QR matrix for ${JSON.stringify(v.text)} v${v.version}/${v.ecl}`, rows.join("\n"), v.rows.join("\n"));
  check(`QR row hash for ${JSON.stringify(v.text)}`, sha256Hex(rows.join("\n")), v.sha);
  ok(`QR size for ${JSON.stringify(v.text)}`, sym.size === v.size, `got ${sym.size} want ${v.size}`);
  if (v.svg) {
    check(`QR svg for ${JSON.stringify(v.text)}`, qrSvg(sym), v.svg);
  }
}

// The share panel's own promise: a link that will not fit in a symbol is printed
// as text, which it is printed as anyway, rather than drawn as a wrong symbol.
const link = "https://example.invalid/w/000001B";
ok("a watch link fits", qrFits(link) === true);
ok("a 61-character resume link fits too", qrFits(`https://example.invalid/?code=${"0".repeat(61)}`) === true);
ok("the level-L ceiling is 271 bytes", qrFits("x".repeat(271)) === true && qrFits("x".repeat(272)) === false);
ok("text over the ceiling encodes to null", encodeQr("x".repeat(300), { ecl: "L" }) === null);

if (refEncode !== null) {
  const texts = [link, "https://example.invalid/invite/00000001F", "0000-0000-0001-Q"];
  for (const text of texts) {
    for (const ecl of ["L", "M"]) {
      const ref = refEncode.create([{ data: text, mode: "byte" }], { errorCorrectionLevel: ecl });
      const mine = encodeQr(text, { version: ref.version, ecl, mask: ref.maskPattern });
      const refRows = [];
      for (let r = 0; r < ref.modules.size; r++) {
        let line = "";
        for (let c = 0; c < ref.modules.size; c++) {
          line += ref.modules.get(r, c) ? "1" : "0";
        }
        refRows.push(line);
      }
      check(`qrcode agrees on ${JSON.stringify(text)} at level ${ecl}`, mine ? qrRows(mine).join("\n") : "null", refRows.join("\n"));
    }
  }
}

console.log(`${checks - failures}/${checks} checks pass`);
process.exit(failures === 0 ? 0 : 1);
