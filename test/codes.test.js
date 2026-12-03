"use strict";

/**
 * The code format (plan §3): canonicalization, the weighted check symbol, the
 * three failure reasons, the encoders and the two storage transforms.
 *
 * Nothing here touches the database, the transport or the wall clock, so every
 * assertion is a pure function of its input. The §3 vectors are byte-for-byte
 * the ones the plan fixed; the detection properties are asserted by exhaustive
 * enumeration, because both spaces (32 symbols per position) are small enough
 * that sampling would be a weaker claim than counting.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// Test key material. The plan's §3 lookup and seal vectors are pinned to this
// 32-byte value, so it is a test vector here, not a deployment secret.
const PLACEHOLDER_LOOKUP_KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const PLACEHOLDER_SEAL_KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

process.env.CODE_LOOKUPS_KEY = PLACEHOLDER_LOOKUP_KEY_HEX;
process.env.CODE_SEAL_KEY = PLACEHOLDER_SEAL_KEY_HEX;

const codes = require("../dist/codes.js");

const KINDS = ["watch", "join", "invite", "resume", "entrant", "organizer"];
const DATA_CHARS = { watch: 6, join: 8, invite: 8, resume: 12, entrant: 12, organizer: 12 };

/** The §3 vector table: kind -> value -> canonical code. Entropy is exactly
 *  5 bits per data character, so 0, 1 and the top of each kind's space are the
 *  three corners worth pinning. */
const VECTORS = [
  ["watch", 0n, "0000000"],
  ["watch", 1n, "000001B"],
  ["watch", 1073741823n, "ZZZZZZW"],
  ["join", 0n, "000000000"],
  ["join", 1n, "00000001F"],
  ["join", 1099511627775n, "ZZZZZZZZ0"],
  ["invite", 0n, "000000000"],
  ["invite", 1n, "00000001F"],
  ["invite", 1099511627775n, "ZZZZZZZZ0"],
  ["resume", 0n, "0000000000000"],
  ["resume", 1n, "000000000001Q"],
  ["resume", 1152921504606846975n, "ZZZZZZZZZZZZG"],
  ["entrant", 0n, "0000000000000"],
  ["entrant", 1152921504606846975n, "ZZZZZZZZZZZZG"],
  ["organizer", 1152921504606846975n, "ZZZZZZZZZZZZG"],
];

/** The §3 seal vector table: canonical code -> stored base64url form. */
const SEAL_VECTORS = [
  ["0000000", "AAAAAAAAAAAAAAABCF2EklSn_erw1rBi_2KOuCXmj8x0xAA"],
  ["ZZZZZZZZ0", "AAAAAAAAAAAAAAAB9fPWDlQ6-Bwm4BM-qDV0tU-M5aYermpEPg"],
  ["ZZZZZZZZZZZZG", "AAAAAAAAAAAAAAAB2O29_5Yew99xs0REAEJ-h0-M5aYermpEVHQLY6s"],
];

/** The §3 HMAC vector table: canonical code -> HMAC-SHA256 hex digest, over the
 *  key above. `00000001F` is the join/invite twin of invite 1, and the 13-char
 *  rows are shared by resume/entrant/organizer because the row - not the key -
 *  carries the kind. */
const HMAC_VECTORS = [
  ["0000000", "be6c2aa581170feb9cee94723f0cf43625d0d773c68ffd0a6d029c9f13334507"],
  ["000001B", "00f9eef0c8f4cdc1d0452341590327fc7a136d1741f4bd791d5b3cb8a89dfa07"],
  ["ZZZZZZW", "0480f19e5bbfd234117f3cc730757c45440a5db4e0c913656970b561fa2258fa"],
  ["000000000", "127cb51337da882832d6cc19a9f5a304ce558175a864558ff81bb82dc2765a85"],
  ["00000001F", "394e7b428cfee9cd2cabfc67172d313a9c55efba6e2b91116f432506f2569db6"],
  ["ZZZZZZZZ0", "1527d26c3f4283422c7f23374abde7aeebc2f38f988bea7ffb047c4b8b80925a"],
  ["0000000000000", "bdc36016ac0f6c12cc719b92413bb86416771385e91bd90b735df358cd675727"],
  ["000000000001Q", "66ea1fa006b2e9423e71c12c2582ece5352e532d5c0b838e3e3b5b2950e5ce65"],
  ["ZZZZZZZZZZZZG", "14eb8879edfa66053d29a5c8b61f2b4c96d657865f853053588b0508f54d0726"],
];

/** The specs' illustrative examples, which the specs themselves say fail. */
const SPEC_EXAMPLES = [
  ["watch", "K7M2-Q9X", "K7M2-Q9C"],
  ["join", "H4TP-D7R2-W", "H4TP-D7R2-H"],
  ["invite", "H4TP-D7R2-W", "H4TP-D7R2-H"],
  ["resume", "M9XQ-3TKF-72ZD-A", "M9XQ-3TKF-72ZD-5"],
  ["organizer", "R5WD-8NHC-X2VG-4", "R5WD-8NHC-X2VG-8"],
];

/** Fixed bytes for a kind: the kind's exact bit width as all-ones or all-zeros. */
function bytesFor(kind, pattern) {
  const n = Math.ceil((5 * DATA_CHARS[kind]) / 8);
  if (pattern === "zeros") return Buffer.alloc(n, 0);
  if (pattern === "ones") return Buffer.alloc(n, 0xff);
  const buf = Buffer.alloc(n, 0);
  for (let i = 0; i < n; i++) buf[i] = (i * 37 + 11) & 0xff;
  return buf;
}

/** A code with one character changed to a different one, uppercase-safe. */
function substitute(canon, pos, alt) {
  return canon.slice(0, pos) + alt + canon.slice(pos + 1);
}

/** A code with two adjacent characters swapped. */
function swap(canon, pos) {
  return canon.slice(0, pos - 1) + canon[pos] + canon[pos - 1] + canon.slice(pos + 1);
}

/** `len` characters of deterministic, well-mixed filler. The transposition
 *  enumerations below hold at every site of every code of a kind, so the
 *  characters around the swapped pair are arbitrary - but they must not all be
 *  identical, or a site could pass by accident instead of by the rule. */
function filler(len) {
  let out = "";
  for (let i = 0; i < len; i++) out += A[(i * 7 + 3) % 32];
  return out;
}

test("ALPHABET and per-kind data lengths", () => {
  assert.equal(codes.ALPHABET, A);
  assert.equal(codes.ALPHABET.length, 32);
  // The three letters the format folds and `U` are what is excluded.
  for (const c of "ILOU") assert.ok(!A.includes(c), `${c} must not be in the alphabet`);
  for (const [kind, n] of Object.entries(DATA_CHARS)) {
    assert.equal(codes.CODE_DATA_CHARS[kind], n, `${kind} data chars`);
    // Total length is the data characters plus the one check character, and the
    // entropy is a whole multiple of 5 bits, so they carry it with no slack.
    assert.equal(n + 1, { watch: 7, join: 9, invite: 9, resume: 13, entrant: 13, organizer: 13 }[kind]);
    assert.equal(Math.ceil((5 * n) / 8), { watch: 4, join: 5, invite: 5, resume: 8, entrant: 8, organizer: 8 }[kind]);
  }
});

test("normCode uppercases, drops separators and folds I/O/L", () => {
  assert.equal(codes.normCode("k7m2-q9x"), "K7M2Q9X");
  assert.equal(codes.normCode("k7m2 q9x"), "K7M2Q9X");
  assert.equal(codes.normCode(" K7M2\tQ9X\n"), "K7M2Q9X");
  assert.equal(codes.normCode("OIlI-lLo"), "0111110");
  assert.equal(codes.normCode("HI THERE"), "H1THERE");
});

test("normCode leaves unknown characters in, on purpose", () => {
  // The front door runs this before it asks the server anything, so "which
  // character is wrong" must survive normalization: dropping it would turn a
  // typo into a length error, which is the wrong advice.
  assert.equal(codes.normCode("ABC-U"), "ABCU");
  assert.equal(codes.normCode("K7M2-Q9U"), "K7M2Q9U");
  assert.equal(codes.normCode("h4tp@d7r2w"), "H4TP@D7R2W");
  assert.equal(codes.normCode(""), "");
  assert.equal(codes.normCode(null), "");
  assert.equal(codes.normCode(undefined), "");
});

test("§3 vectors: value -> canonical code, with the weighted check symbol", () => {
  for (const [kind, value, canon] of VECTORS) {
    const n = DATA_CHARS[kind];
    const data = canon.slice(0, n);
    assert.equal(codes.checkChar(data), canon[n], `check char for ${kind} ${canon}`);
    assert.ok(codes.verifyCanon(kind, canon), `${kind} ${canon} must verify`);
    assert.deepEqual(codes.decodeCode(kind, canon), { ok: true, canon }, `decode ${canon}`);
    assert.deepEqual(
      codes.decodeCode(kind, codes.groupCode(canon)),
      { ok: true, canon },
      `decode grouped ${canon}`,
    );
    // A code for one kind is refused by another kind's length, never accepted.
    for (const other of KINDS) {
      if (DATA_CHARS[other] === n) continue;
      assert.deepEqual(codes.decodeCode(other, canon), { ok: false, why: "length" });
    }
  }
  // `organizer` and `resume` are the same 13-character family.
  assert.equal(
    codes.decodeCode("organizer", "ZZZZ-ZZZZ-ZZZZ-G").canon,
    codes.decodeCode("resume", "ZZZZ-ZZZZ-ZZZZ-G").canon,
  );
});

test("join and invite canonicalize identically and share one lookup space", () => {
  const join = codes.decodeCode("join", "0000-0000-0");
  const invite = codes.decodeCode("invite", "0000-0000-0");
  assert.equal(join.canon, "000000000");
  assert.equal(invite.canon, join.canon);
  // One HMAC for both spellings is what lets `codes.lookupHmac` stay a single
  // primary key while `kind` lives in the row.
  assert.equal(codes.hmacLookup(join.canon), codes.hmacLookup(invite.canon));
  assert.equal(codes.hmacLookup(join.canon), HMAC_VECTORS[3][1]);
});

test("checkChar is the weighted mod-32 accumulator over data characters", () => {
  // Every kind's all-zero data has check '0', because acc over all-zero data is 0.
  for (const [kind, n] of Object.entries(DATA_CHARS)) {
    assert.equal(codes.checkChar("0".repeat(n)), "0");
  }
  // Position carries weight, and that is the whole point of weighting it. The
  // alphabet's own symbols are used rather than letters, so an expectation cannot
  // be confounded with the alphabet's layout: S0 is index 0 and S1 is index 1, so
  // a two-character data string exposes the multiplier of index 0 as 1 and of
  // index 1 as 3.
  const S0 = A[0];
  const S1 = A[1];
  const accOf = (data) => A.indexOf(codes.checkChar(data));
  assert.equal(accOf(S0 + S1), (0 * 1 + 1 * 3) % 32);
  assert.equal(accOf(S1 + S0), (1 * 1 + 0 * 3) % 32);
  assert.notEqual(codes.checkChar(S0 + S1), codes.checkChar(S1 + S0));
  // A position-free sum would score the swap below equal - the plain sum of the
  // indices is 2 + 0 + 5 either way - which is exactly what the plan measured: a
  // plain sum catches every substitution and no interior transposition at all.
  // The weighted accumulator reads 27 one way and 15 the other, so the swap fails
  // the check.
  assert.notEqual(codes.checkChar(A[2] + S0 + A[5]), codes.checkChar(A[5] + S0 + A[2]));
});

test("the three failure reasons are distinct", () => {
  // length: not the right number of characters for the kind.
  assert.deepEqual(codes.decodeCode("watch", "000000"), { ok: false, why: "length" });
  assert.deepEqual(codes.decodeCode("watch", "00000000"), { ok: false, why: "length" });
  assert.deepEqual(codes.decodeCode("invite", "0000-0000"), { ok: false, why: "length" });
  assert.deepEqual(codes.decodeCode("resume", "0000-0000-0000"), { ok: false, why: "length" });
  assert.deepEqual(codes.decodeCode("watch", ""), { ok: false, why: "length" });
  // alphabet: right length, a character outside the alphabet. This is the case
  // a store that only checked length would read as a valid code: `U` is a
  // letter a human types, and it must never resolve.
  assert.deepEqual(codes.decodeCode("watch", "00000U0"), { ok: false, why: "alphabet" });
  assert.deepEqual(codes.decodeCode("watch", "00000u0"), { ok: false, why: "alphabet" });
  assert.deepEqual(codes.decodeCode("invite", "0000-00U0-0"), { ok: false, why: "alphabet" });
  assert.deepEqual(codes.decodeCode("resume", "0000-0000-000U-0"), { ok: false, why: "alphabet" });
  assert.deepEqual(codes.decodeCode("watch", "000000!"), { ok: false, why: "alphabet" });
  // check: right length, right alphabet, wrong last character.
  assert.deepEqual(codes.decodeCode("watch", "0000001"), { ok: false, why: "check" });
  assert.deepEqual(codes.decodeCode("watch", "1000000"), { ok: false, why: "check" });
  assert.deepEqual(codes.decodeCode("invite", "0000-0000-1"), { ok: false, why: "check" });
  assert.deepEqual(codes.decodeCode("resume", "0000-0000-0000-1"), { ok: false, why: "check" });
  // An unknown kind is a length miss, not a crash.
  assert.deepEqual(codes.decodeCode("nope", "0000000"), { ok: false, why: "length" });
});

test("failure precedence: length beats alphabet beats check", () => {
  // The message the door shows must name the first thing that is wrong, in the
  // order a reader can act on: too short, then a character that cannot belong,
  // then the one-character typo.
  assert.deepEqual(codes.decodeCode("watch", "0000U"), { ok: false, why: "length" });
  assert.deepEqual(codes.decodeCode("invite", "00000000001"), { ok: false, why: "length" });
  // Right length, out-of-alphabet character AND a wrong check digit.
  const base = codes.encodeCode("watch", bytesFor("watch", "zeros"));
  const both = substitute(base, 0, "U");
  assert.equal(both.length, base.length);
  assert.notEqual(codes.checkChar(both.slice(0, -1)), both.slice(-1));
  assert.deepEqual(codes.decodeCode("watch", both), { ok: false, why: "alphabet" });
});

test("the specs' illustrative examples are check failures, never length", () => {
  for (const [kind, wrong, fixed] of SPEC_EXAMPLES) {
    const bad = codes.decodeCode(kind, wrong);
    assert.deepEqual(bad, { ok: false, why: "check" }, `${kind} ${wrong}`);
    const good = codes.decodeCode(kind, fixed);
    assert.equal(good.ok, true, `${kind} ${fixed} must decode once corrected`);
    assert.equal(good.canon, codes.normCode(fixed));
  }
});

test("familyOfLength knows 7, 9 and 13 and nothing else", () => {
  assert.equal(codes.familyOfLength(7), "watch");
  assert.equal(codes.familyOfLength(9), "invite");
  assert.equal(codes.familyOfLength(13), "resume");
  for (const len of [0, 1, 6, 8, 10, 12, 14, 15, 16, -1, 4.5]) {
    assert.equal(codes.familyOfLength(len), null, `length ${len}`);
  }
  assert.equal(codes.familyOfLength(NaN), null);
  // 15 characters is the resume family plus the check character: no family.
  assert.deepEqual(codes.decodeAnyCode("1".repeat(15)), { ok: false, why: "length" });
});

test("decodeAnyCode infers the family from the length alone", () => {
  for (const [kind, , canon] of VECTORS) {
    const r = codes.decodeAnyCode(canon);
    assert.equal(r.ok, true, `decodeAny ${kind} ${canon}`);
    assert.equal(r.canon, canon);
  }
  assert.deepEqual(codes.decodeAnyCode("12345"), { ok: false, why: "length" });
  assert.deepEqual(codes.decodeAnyCode("00000U0"), { ok: false, why: "alphabet" });
  assert.deepEqual(codes.decodeAnyCode("0000001"), { ok: false, why: "check" });
});

test("groupCode writes the format the specs use: 4+3, 4+4+1, 4+4+4+1", () => {
  assert.equal(codes.groupCode("0000000"), "0000-000");
  assert.equal(codes.groupCode("000000000"), "0000-0000-0");
  assert.equal(codes.groupCode("0000000000000"), "0000-0000-0000-0");
  for (const kind of KINDS) {
    const canon = codes.encodeCode(kind, bytesFor(kind, "mixed"));
    const grouped = codes.groupCode(canon);
    const groups = grouped.split("-");
    const want = { watch: [4, 3], invite: [4, 4, 1], join: [4, 4, 1], resume: [4, 4, 4, 1] }[
      kind === "entrant" || kind === "organizer" ? "resume" : kind
    ];
    assert.deepEqual(groups.map((g) => g.length), want, `${kind} grouping`);
    assert.equal(grouped.replace(/-/g, ""), canon);
    // Grouping is display only: it never changes what resolves.
    assert.equal(codes.decodeCode(kind, grouped).canon, canon);
  }
});

test("encodeCode round-trips through decodeCode for every kind", () => {
  for (const kind of KINDS) {
    const n = DATA_CHARS[kind];
    for (const pattern of ["zeros", "ones", "mixed"]) {
      const canon = codes.encodeCode(kind, bytesFor(kind, pattern));
      assert.equal(canon.length, n + 1, `${kind} length`);
      for (const c of canon) assert.ok(A.includes(c), `${kind} emitted ${c}`);
      assert.equal(codes.checkChar(canon.slice(0, n)), canon[n], `${kind} check`);
      assert.ok(codes.verifyCanon(kind, canon), `${kind} verify`);
      assert.deepEqual(codes.decodeCode(kind, canon), { ok: true, canon });
      assert.deepEqual(codes.decodeAnyCode(canon), { ok: true, canon });
    }
  }
});

test("encodeCode masks the drawn bits to the kind's exact width", () => {
  // 4 CSPRNG bytes carry 32 bits, a watch code carries 30: the top two must be
  // dropped, or a watch code's first character could exceed index 31.
  assert.equal(codes.encodeCode("watch", Buffer.alloc(4, 0xff)), "ZZZZZZW");
  assert.equal(codes.encodeCode("join", Buffer.alloc(5, 0xff)), "ZZZZZZZZ0");
  assert.equal(codes.encodeCode("invite", Buffer.alloc(5, 0xff)), "ZZZZZZZZ0");
  assert.equal(codes.encodeCode("resume", Buffer.alloc(8, 0xff)), "ZZZZZZZZZZZZG");
  assert.equal(codes.encodeCode("entrant", Buffer.alloc(8, 0xff)), "ZZZZZZZZZZZZG");
  assert.equal(codes.encodeCode("organizer", Buffer.alloc(8, 0xff)), "ZZZZZZZZZZZZG");
  assert.equal(codes.encodeCode("watch", Buffer.alloc(4, 0)), "0000000");
  assert.equal(codes.encodeCode("resume", Buffer.alloc(8, 0)), "0000000000000");
  // Extra bytes are ignored (they cannot carry entropy past the mask); too few
  // is a programming error, not a shorter code.
  assert.equal(codes.encodeCode("watch", Buffer.alloc(6, 0xff)), "ZZZZZZW");
  assert.throws(() => codes.encodeCode("watch", Buffer.alloc(3)), RangeError);
  assert.throws(() => codes.encodeCode("nope", Buffer.alloc(4)), RangeError);
});

test("encodeCode without injected bytes mints distinct, valid codes", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const canon = codes.encodeCode("invite");
    assert.equal(canon.length, 9);
    assert.ok(codes.verifyCanon("invite", canon));
    seen.add(canon);
  }
  // 40 bits: 200 draws colliding would be a broken CSPRNG read.
  assert.equal(seen.size, 200);
});

test("rawBase32 renders a whole number of base32 digits, no check symbol", () => {
  assert.equal(codes.rawBase32(40, Buffer.alloc(5)), "00000000");
  assert.equal(codes.rawBase32(40, Buffer.alloc(5)).length, 8);
  assert.equal(codes.rawBase32(5, Buffer.from([1])), "1");
  assert.equal(codes.rawBase32(30, Buffer.alloc(4)), "000000");
  assert.throws(() => codes.rawBase32(42), RangeError);
  assert.throws(() => codes.rawBase32(0), RangeError);
});

test("makeTableId is 8 base32 characters and outside the code space", () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const id = codes.makeTableId();
    assert.equal(id.length, 8, `id ${id}`);
    for (const c of id) assert.ok(A.includes(c), `id ${id} has ${c}`);
    assert.ok(!/[ILOU-]/.test(id), `id ${id} has a separator or a folded letter`);
    // 8 characters is nobody's code family, so an id can never resolve as one.
    assert.deepEqual(codes.decodeAnyCode(id), { ok: false, why: "length" });
    seen.add(id);
  }
  assert.equal(seen.size, 50);
});

test("§3 vectors: hmacLookup over the canonical string", () => {
  for (const [canon, want] of HMAC_VECTORS) {
    assert.equal(codes.hmacLookup(canon), want, `hmac ${canon}`);
  }
  // Recomputing gives the same answer: the lookup key is a pure function, which
  // is what lets one row serve both `join` and `invite`.
  assert.equal(codes.hmacLookup("0000000"), codes.hmacLookup("0000000"));
  assert.match(codes.hmacLookup("0000000"), /^[0-9a-f]{64}$/);
  // A lookup key that leaked with the row would let a DB reader reverse it into
  // the code, so it must not contain it.
  for (const [canon] of HMAC_VECTORS) {
    assert.ok(!codes.hmacLookup(canon).includes(canon), `hmac of ${canon} quotes it`);
    assert.ok(!canon.includes(codes.hmacLookup(canon).slice(0, 8)));
  }
  assert.notEqual(codes.hmacLookup("0000000"), codes.hmacLookup("0000001"));
});

test("§3 vectors: sealCode with the plan's fixed IV", () => {
  const iv = Buffer.concat([Buffer.alloc(11, 0), Buffer.from([1])]);
  for (const [canon, want] of SEAL_VECTORS) {
    assert.equal(codes.sealCode(canon, iv), want, `seal ${canon}`);
    assert.equal(codes.unsealCode(want), canon, `unseal ${want}`);
  }
  assert.throws(() => codes.sealCode("0000000", Buffer.alloc(8)), RangeError);
});

test("seal/unseal round-trips with a random IV and never repeats", () => {
  for (const kind of KINDS) {
    const canon = codes.encodeCode(kind, bytesFor(kind, "mixed"));
    const sealed = codes.sealCode(canon);
    assert.equal(codes.unsealCode(sealed), canon, `${kind} round-trip`);
    const again = codes.sealCode(canon);
    assert.notEqual(again, sealed, `${kind} reuses an IV`);
    assert.equal(codes.unsealCode(again), canon, `${kind} second round-trip`);
    assert.deepEqual(codes.unsealCode(sealed + sealed.slice(-4)), null, `${kind} tail tamper`);
  }
});

test("unsealCode answers null for anything that is not a valid seal", () => {
  assert.equal(codes.unsealCode(""), null);
  assert.equal(codes.unsealCode("not base64url at all"), null);
  assert.equal(codes.unsealCode(Buffer.alloc(20).toString("base64url")), null);
  assert.equal(codes.unsealCode(Buffer.alloc(60).fill(7).toString("base64url")), null);
  assert.equal(codes.unsealCode(null), null);
  // Flip one byte of the ciphertext: GCM's tag rejects it, so a tampered row
  // reads as "not a seal" rather than as some other code.
  const sealed = Buffer.from(codes.sealCode("0000000"), "base64url");
  sealed[sealed.length - 1] ^= 0xff;
  assert.equal(codes.unsealCode(sealed.toString("base64url")), null);
});

test("loadCodeKeys reads both keys and refuses a missing or short one", () => {
  const savedLookup = process.env.CODE_LOOKUPS_KEY;
  const savedSeal = process.env.CODE_SEAL_KEY;
  try {
    codes.loadCodeKeys(); // the good key material already in env
    delete process.env.CODE_LOOKUPS_KEY;
    assert.throws(() => codes.loadCodeKeys(), /CODE_LOOKUPS_KEY is not set/);
    process.env.CODE_LOOKUPS_KEY = savedLookup;
    process.env.CODE_LOOKUPS_KEY = "deadbeef";
    assert.throws(() => codes.loadCodeKeys(), /must be 32 bytes of hex/);
    process.env.CODE_LOOKUPS_KEY = savedLookup;
    delete process.env.CODE_SEAL_KEY;
    assert.throws(() => codes.loadCodeKeys(), /CODE_SEAL_KEY is not set/);
    process.env.CODE_SEAL_KEY = savedSeal;
    codes.loadCodeKeys();
    assert.equal(codes.hmacLookup("0000000"), HMAC_VECTORS[0][1]);
  } finally {
    process.env.CODE_LOOKUPS_KEY = savedLookup;
    process.env.CODE_SEAL_KEY = savedSeal;
  }
});

// ------------------------------------------------------------------ properties
//
// The plan's §3 detection claims are exact by enumeration, not sampled, so they
// are asserted as counts. Each construction below is chosen so the count is a
// property of the format rather than of one lucky base code.

test("no single-symbol substitution survives the check symbol, any kind", () => {
  for (const kind of KINDS) {
    const canon = codes.encodeCode(kind, bytesFor(kind, "mixed"));
    let edits = 0;
    let survived = 0;
    for (let pos = 0; pos < canon.length; pos++) {
      for (const alt of A) {
        if (alt === canon[pos]) continue;
        edits++;
        if (codes.verifyCanon(kind, substitute(canon, pos, alt))) survived++;
      }
    }
    // (n+1) positions x 31 alternatives.
    assert.equal(edits, (canon.length) * 31, `${kind} edit count`);
    assert.equal(survived, 0, `${kind} accepted ${survived} substitutions`);
  }
});

test("interior transposition: 32 missed pairs per site for every kind", () => {
  // Swapping positions site-1 and site wholly inside the data characters changes
  // acc by (v(b)-v(a))*((2site-1)-(2site+1)) = -2*(v(a)-v(b)), so it is missed
  // exactly when 2*dv = 0 mod 32, i.e. dv = 0 or |dv| = 16. dv = 0 is the
  // identical-symbol no-op, which is not a swap, so 32 of the 992 pairs at a site
  // survive - and the count does not depend on what the rest of the code says.
  //
  // The construction therefore builds, for each site and each ordered pair, a
  // VALID code holding that pair, and swaps it: the candidate must be tested
  // against the check character its own data requires.
  for (const kind of KINDS) {
    const n = DATA_CHARS[kind];
    for (let site = 1; site <= n - 1; site++) {
      let pairs = 0;
      let missed = 0;
      const diffs = new Set();
      for (const a of A) {
        for (const b of A) {
          if (a === b) continue;
          const data = filler(site - 1) + a + b + filler(n - site - 1);
          const canon = data + codes.checkChar(data);
          const cand = swap(canon, site);
          pairs++;
          assert.equal(cand.length, canon.length);
          if (codes.verifyCanon(kind, cand)) {
            missed++;
            diffs.add(Math.abs(A.indexOf(a) - A.indexOf(b)));
          }
        }
      }
      assert.equal(pairs, 992, `${kind} site ${site} pair count`);
      assert.equal(missed, 32, `${kind} site ${site} missed swaps`);
      assert.deepEqual([...diffs], [16], `${kind} site ${site} missed residue`);
    }
  }
});

test("tail transposition: the last data character with the check character", () => {
  // Here the deciding pair depends on the running partial sum too, so the
  // enumeration runs over all 32 partial sums (symbol 0 carries multiplier 1,
  // so a prefix whose first symbol has index P has acc P) and 32 last data
  // symbols - 1024 equally likely cases, of which 32 are no-ops.
  const WANT = { watch: 96, join: 480, invite: 480, resume: 224, entrant: 224, organizer: 224 };
  for (const kind of KINDS) {
    const n = DATA_CHARS[kind];
    let pairs = 0;
    let missed = 0;
    for (let p = 0; p < 32; p++) {
      for (let v = 0; v < 32; v++) {
        const data = A[p] + "0".repeat(n - 2) + A[v];
        const canon = data + codes.checkChar(data);
        const variant = swap(canon, n); // data[n-1] <-> check character
        if (variant === canon) continue;
        pairs++;
        if (codes.verifyCanon(kind, variant)) missed++;
      }
    }
    assert.equal(pairs, 992, `${kind} tail pair count`);
    assert.equal(missed, WANT[kind], `${kind} tail missed`);
  }
});

test("whole-code transposition rates are the plan's exact fractions", () => {
  // Interior sites contribute 32 each (base-independent, per the test above) and
  // the tail site contributes the residue class enumerated above, so the totals
  // are exact by arithmetic, not sampled:
  //   watch   5*32 + 96  = 256 of  6*992 = 5952  (4.30 %)
  //   join    7*32 + 480 = 704 of  8*992 = 7936  (8.87 %)
  //   resume 11*32 + 224 = 576 of 12*992 = 11904 (4.84 %)
  const WANT = { watch: [256, 5952], join: [704, 7936], invite: [704, 7936], resume: [576, 11904] };
  for (const [kind, [wantMissed, wantPairs]] of Object.entries(WANT)) {
    const n = DATA_CHARS[kind];
    let missed = 0;
    let pairs = 0;
    for (let site = 1; site <= n - 1; site++) {
      for (const a of A) {
        for (const b of A) {
          if (a === b) continue;
          const data = filler(site - 1) + a + b + filler(n - site - 1);
          const cand = swap(data + codes.checkChar(data), site);
          pairs++;
          if (codes.verifyCanon(kind, cand)) missed++;
        }
      }
    }
    for (let p = 0; p < 32; p++) {
      for (let v = 0; v < 32; v++) {
        const data = A[p] + "0".repeat(n - 2) + A[v];
        const cand = swap(data + codes.checkChar(data), n);
        if (cand === data + codes.checkChar(data)) continue;
        pairs++;
        if (codes.verifyCanon(kind, cand)) missed++;
      }
    }
    assert.equal(pairs, wantPairs, `${kind} swap pair count`);
    assert.equal(missed, wantMissed, `${kind} whole-code missed swaps`);
  }
});
