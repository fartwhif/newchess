import { createHmac, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

/**
 * The code format: what a credential looks like, how it is stored, and how it is
 * verified. A code is the whole identity model of this platform (there are no
 * accounts), so this module is the single place any of these rules exist.
 *
 * Format: Crockford base32 - alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, no
 * `I L O U`, so a code read aloud or transcribed from a screenshot cannot
 * accidentally become a different code. Input is case-insensitive, `-` and
 * spaces are separators, and `O`/`I`/`L` fold to `0`/`1`/`1` for the people who
 * type them anyway.
 *
 * The last character is a check symbol: with `v(c)` the alphabet index,
 *
 *     acc(data) = (SUM over i of v(data[i]) * (2i + 1)) mod 32
 *     check     = ALPHABET[acc(data)]
 *
 * Two properties, both proven by exhaustive enumeration of the deciding
 * 32 x 32 pair spaces (not sampled), and both asserted as exact fractions in
 * test/codes.test.js:
 *
 * - A single-symbol substitution is never accepted: any change to a data symbol
 *   moves `acc` by a nonzero amount, and changing the check symbol alone can
 *   never match because the data (hence the required check) is untouched.
 * - An adjacent transposition is caught except in a describable residue class.
 *   Swapping positions i-1 and i inside the data changes `acc` by -2*dv, where
 *   dv is the two symbols' index difference, so it is missed exactly when
 *   2*dv = 0 mod 32, i.e. dv in {0, 16}: 32 of the 992 non-identical pairs at
 *   every interior site. Swapping the last data character with the check symbol
 *   changes acc by (2n - 1)*dv... and the check char is what is compared, so the
 *   miss condition there is dv = 0 mod (32 / gcd(2n, 32)): multiples of 8 for
 *   watch (n=6), any even dv for join/invite (n=8), multiples of 4 for the
 *   60-bit kinds (n=12).
 *
 * The odd multipliers are why the weighting is there at all: a position-free
 * sum catches every substitution just as well but catches NO interior
 * transposition (its acc is unchanged by any swap), so the weights buy the
 * transposition class while keeping the substitution property.
 */

export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Every kind's data-character count. Entropy is exactly 5 * data, so the
 *  characters carry the entropy with no packing slack. */
export const CODE_DATA_CHARS: Record<string, number> = {
  watch: 6, // 30 bits, grouped 4+3
  join: 8, // 40 bits, grouped 4+4+1
  invite: 8, // 40 bits, grouped 4+4+1
  resume: 12, // 60 bits, grouped 4+4+4+1
  entrant: 12, // 60 bits, grouped 4+4+4+1
  organizer: 12, // 60 bits, grouped 4+4+4+1
};

const INDEX_OF = new Map<string, number>();
for (let i = 0; i < ALPHABET.length; i++) {
  INDEX_OF.set(ALPHABET[i], i);
}

export type CodeKind = "watch" | "join" | "invite" | "resume" | "entrant" | "organizer";
export type DecodeFailure = "length" | "alphabet" | "check";
export type DecodeResult = { ok: true; canon: string } | { ok: false; why: DecodeFailure };

/**
 * Canonicalize: uppercase, drop `-` and spaces, fold the three ambiguous
 * letters. Unknown characters are LEFT IN - this function is also the one the
 * front door runs before it asks the server anything, and "which character is
 * wrong" is a different answer from "how long is it".
 */
export function normCode(input: string): string {
  let out = "";
  for (const raw of String(input ?? "")) {
    const c = raw.toUpperCase();
    if (c === "-" || c === " " || c === "\t" || c === "\n" || c === "\r") {
      continue;
    }
    if (c === "O") {
      out += "0";
    } else if (c === "I" || c === "L") {
      out += "1";
    } else {
      out += c;
    }
  }
  return out;
}

/** Weighted mod-32 accumulator over data characters, left to right. */
function accumulate(data: string): number {
  let acc = 0;
  for (let i = 0; i < data.length; i++) {
    acc = (acc + (INDEX_OF.get(data[i]) ?? -1) * (2 * i + 1)) % 32;
  }
  return (acc + 32) % 32;
}

/** The check character a given data string requires. */
export function checkChar(data: string): string {
  return ALPHABET[accumulate(data)];
}

/** Does the canonical string verify (length, alphabet and check symbol)? */
export function verifyCanon(kind: CodeKind, canon: string): boolean {
  const n = CODE_DATA_CHARS[kind];
  if (!Number.isFinite(n) || canon.length !== n + 1) {
    return false;
  }
  const data = canon.slice(0, n);
  for (let i = 0; i <= n; i++) {
    if (!INDEX_OF.has(canon[i])) {
      return false;
    }
  }
  return checkChar(data) === canon[n];
}

/**
 * Verify one code against one kind. The three failure reasons are distinct on
 * purpose: a typo and a vanished table deserve different messages to a human,
 * and collapsing them is what makes a paste feel like a broken invitation.
 */
export function decodeCode(kind: CodeKind, input: string): DecodeResult {
  const canon = normCode(input);
  const n = CODE_DATA_CHARS[kind];
  if (n === undefined) {
    return { ok: false, why: "length" };
  }
  if (canon.length !== n + 1) {
    return { ok: false, why: "length" };
  }
  for (let i = 0; i <= n; i++) {
    if (!INDEX_OF.has(canon[i])) {
      return { ok: false, why: "alphabet" };
    }
  }
  if (checkChar(canon.slice(0, n)) !== canon[n]) {
    return { ok: false, why: "check" };
  }
  return { ok: true, canon };
}

/** The code length families: 7, 9 and 13 characters. */
export function familyOfLength(canonLength: number): CodeKind | null {
  if (canonLength === 7) {
    return "watch";
  }
  if (canonLength === 9) {
    return "invite";
  }
  if (canonLength === 13) {
    return "resume";
  }
  return null;
}

/**
 * Verify a code without being told which of the three families it is. `join`
 * and `invite` share a format (and therefore a lookup space), and so do
 * `resume`, `entrant` and `organizer`; the row carries the kind, so entry only
 * needs the family.
 */
export function decodeAnyCode(input: string): DecodeResult {
  const canon = normCode(input);
  const family = familyOfLength(canon.length);
  if (!family) {
    return { ok: false, why: "length" };
  }
  return decodeCode(family, canon);
}

/** Emit `chars` base32 symbols, most-significant-first, from a value < 32^chars. */
function toBase32(value: bigint, chars: number): string {
  const out: string[] = new Array(chars);
  let v = value;
  for (let i = chars - 1; i >= 0; i--) {
    out[i] = ALPHABET[Number(v & 31n)];
    v >>= 5n;
  }
  return out.join("");
}

/**
 * Raw base32 with no check symbol, from `bytes` CSPRNG bytes masked to exactly
 * `bits` bits. This is what a tableId is made of: 40 bits over 8 characters,
 * so an id never contains `-` and never carries a `U`/`I`/`L`/`O` surprise for
 * someone reading it back, while staying outside the code space (codes are
 * 7, 9 and 13 characters, ids are 8).
 */
export function rawBase32(bits: number, bytes?: Buffer): string {
  if (bits < 5 || bits % 5 !== 0) {
    throw new RangeError(`rawBase32 needs a whole number of base32 digits (got ${bits})`);
  }
  const buf = bytes ?? randomBytes(Math.ceil(bits / 8));
  let v = 0n;
  for (const b of buf) {
    v = (v << 8n) | BigInt(b);
  }
  v &= (1n << BigInt(bits)) - 1n;
  return toBase32(v, bits / 5);
}

/** A tableId: 40 bits of CSPRNG rendered as 8 canonical base32 characters. */
export function makeTableId(): string {
  return rawBase32(40);
}

/**
 * Mint a fresh code of a kind. The drawn bits are masked to the kind's exact
 * entropy (30 / 40 / 60), so no residue class is over-represented and every
 * code's data characters carry that entropy. `bytes` is accepted so a test can
 * drive the encoder to a fixed vector.
 */
export function encodeCode(kind: CodeKind, bytes?: Buffer): string {
  const n = CODE_DATA_CHARS[kind];
  if (n === undefined) {
    throw new RangeError(`unknown code kind: ${kind}`);
  }
  const bits = 5 * n;
  const buf = bytes ?? randomBytes(Math.ceil(bits / 8));
  if (buf.length < Math.ceil(bits / 8)) {
    throw new RangeError(`encodeCode(${kind}) needs ${Math.ceil(bits / 8)} bytes`);
  }
  const data = rawBase32(bits, buf);
  return data + checkChar(data);
}

/** Display grouping: naive 4-character chunks from the left, remainder last.
 *  That is exactly the format the spec examples use - 4+3 for a 7-character
 *  watch code, 4+4+1 for 9, 4+4+4+1 for 13 - and the check character ends up
 *  last either way. (Chunking the DATA characters instead would split a watch
 *  code as 4+2+1, which is not what the spec writes.) */
export function groupCode(canon: string): string {
  const groups: string[] = [];
  for (let i = 0; i < canon.length; i += 4) {
    groups.push(canon.slice(i, i + 4));
  }
  return groups.join("-");
}

// ------------------------------------------------------------------ keys

/**
 * The two storage keys. They are read from the environment and validated here,
 * once, at startup - a missing key must stop the process, not silently become a
 * per-process random key, or codes minted before the restart stop resolving.
 */
function keyFromEnv(name: string): Buffer {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) {
    throw new Error(
      `${name} is not set: codes are stored by HMAC and sealed, so the server ` +
        "cannot mint or resolve any code without it",
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${name} must be 32 bytes of hex (64 hex characters)`);
  }
  return Buffer.from(raw, "hex");
}

let lookupsKey: Buffer | null = null;
let sealKey: Buffer | null = null;

/** Read and validate both keys. Call once at startup: a bad key throws there. */
export function loadCodeKeys(): void {
  lookupsKey = keyFromEnv("CODE_LOOKUPS_KEY");
  sealKey = keyFromEnv("CODE_SEAL_KEY");
}

function requireLookupsKey(): Buffer {
  if (!lookupsKey) {
    lookupsKey = keyFromEnv("CODE_LOOKUPS_KEY");
  }
  return lookupsKey;
}

function requireSealKey(): Buffer {
  if (!sealKey) {
    sealKey = keyFromEnv("CODE_SEAL_KEY");
  }
  return sealKey;
}

/**
 * The lookup key for a code: HMAC-SHA256 over the canonical string, no hyphens.
 * A database leak therefore yields no codes: `join` and `invite` share one
 * space, so `lookupHmac` stays a single primary key and `kind` lives in the row.
 */
export function hmacLookup(canon: string): string {
  return createHmac("sha256", requireLookupsKey()).update(canon, "utf8").digest("hex");
}

const SEAL_IV_BYTES = 12;

/**
 * Seal a code for display to the one principal who holds it: AES-256-GCM over
 * the canonical string, stored as base64url( iv || tag || ciphertext ).
 *
 * The server decrypts on request rather than storing plaintext, so the value
 * that survives a DB leak is the HMAC, and the code a holder can re-read is the
 * one they already proved possession of. `iv` is accepted only so the test
 * suite can reproduce a fixed vector; production always draws a fresh one.
 */
export function sealCode(canon: string, iv?: Buffer): string {
  const nonce = iv ?? randomBytes(SEAL_IV_BYTES);
  if (nonce.length !== SEAL_IV_BYTES) {
    throw new RangeError(`sealCode needs a ${SEAL_IV_BYTES}-byte IV`);
  }
  const cipher = createCipheriv("aes-256-gcm", requireSealKey(), nonce);
  const ct = Buffer.concat([cipher.update(canon, "utf8"), cipher.final()]);
  const packed = Buffer.concat([nonce, cipher.getAuthTag(), ct]);
  return packed.toString("base64url");
}

/** Recover a sealed code; null when the bytes are not a valid seal (wrong key
 *  or tampered row), which the caller treats as a server fault, not a miss. */
export function unsealCode(sealed: string): string | null {
  const packed = Buffer.from(sealed ?? "", "base64url");
  if (packed.length < SEAL_IV_BYTES + 16) {
    return null;
  }
  const nonce = packed.subarray(0, SEAL_IV_BYTES);
  const tag = packed.subarray(SEAL_IV_BYTES, SEAL_IV_BYTES + 16);
  const ct = packed.subarray(SEAL_IV_BYTES + 16);
  try {
    const decipher = createDecipheriv("aes-256-gcm", requireSealKey(), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
