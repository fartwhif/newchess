// The client half of the code format. It must behave identically to
// `src/codes.ts`, and the reason it is duplicated rather than imported is that
// the two trees compile against different worlds: the server's copy needs
// `node:crypto` for HMAC and AES, and a browser bundle that pulled it in would
// be pulling in a Node dependency. This file is the same arithmetic with no
// crypto at all, and `scripts/check-codes.mjs` asserts it against the same
// fixture vectors the server suite asserts.
//
// Why the client verifies a code before asking anything: the server's own
// answers for a typo are correct but expensive to reach (a round trip that
// rate-limits), and the two failures read to a human as different problems -
// "one character is wrong, fix it" versus "no table has ever issued that". The
// door can tell those apart from the string alone, so it does, before it spends
// a request and a bucket token.

/** Crockford base32: no `I L O U`, so nothing here has to be read aloud. */
export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Every kind's data-character count; entropy is exactly 5 * data. */
export const CODE_DATA_CHARS: Record<string, number> = {
  watch: 6,
  join: 8,
  invite: 8,
  resume: 12,
  entrant: 12,
  organizer: 12,
};

const INDEX_OF = new Map<string, number>();
for (let i = 0; i < ALPHABET.length; i++) {
  INDEX_OF.set(ALPHABET[i] as string, i);
}

export type CodeKind = "watch" | "join" | "invite" | "resume" | "entrant" | "organizer";
export type DecodeFailure = "length" | "alphabet" | "check";
export type DecodeResult = { ok: true; canon: string } | { ok: false; why: DecodeFailure };

/**
 * Canonicalize: uppercase, drop `-` and whitespace, fold the three ambiguous
 * letters. Unknown characters are LEFT IN, because this function is also the
 * one that decides *which* character is wrong: folding `U` away would report a
 * length problem when the honest report is an alphabet problem.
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

/** Weighted mod-32 accumulator over the data characters, left to right. */
function accumulate(data: string): number {
  let acc = 0;
  for (let i = 0; i < data.length; i++) {
    acc = (acc + (INDEX_OF.get(data.slice(i, i + 1)) ?? -1) * (2 * i + 1)) % 32;
  }
  return (acc + 32) % 32;
}

/** The check character a given data string requires. */
export function checkChar(data: string): string {
  return ALPHABET[accumulate(data)] as string;
}

/** Does the canonical string verify (length, alphabet and check symbol)? */
export function verifyCanon(kind: CodeKind, canon: string): boolean {
  const n = CODE_DATA_CHARS[kind];
  if (n === undefined || canon.length !== n + 1) {
    return false;
  }
  for (let i = 0; i <= n; i++) {
    if (!INDEX_OF.has(canon.slice(i, i + 1))) {
      return false;
    }
  }
  return checkChar(canon.slice(0, n)) === canon.slice(n);
}

/** Verify one code against one kind, with the three reasons kept distinct. */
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
    if (!INDEX_OF.has(canon.slice(i, i + 1))) {
      return { ok: false, why: "alphabet" };
    }
  }
  if (checkChar(canon.slice(0, n)) !== canon.slice(n)) {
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
 * Verify without being told the family: `join`/`invite` share a format and
 * `resume`/`entrant`/`organizer` share theirs, and the row on the server
 * carries the kind. Entry therefore needs only the family.
 */
export function decodeAnyCode(input: string): DecodeResult {
  const canon = normCode(input);
  const family = familyOfLength(canon.length);
  if (!family) {
    return { ok: false, why: "length" };
  }
  return decodeCode(family, canon);
}

/**
 * Display grouping: 4-character chunks from the left, remainder last, which is
 * what the specs write (4+3, 4+4+1, 4+4+4+1) and leaves the check character
 * last either way.
 */
export function groupCode(canon: string): string {
  const groups: string[] = [];
  for (let i = 0; i < canon.length; i += 4) {
    groups.push(canon.slice(i, i + 4));
  }
  return groups.join("-");
}

/**
 * Is this a well-formed watch code, i.e. the one kind that may appear in a URL?
 * The share panel and the page router both need this question, because putting
 * a resume code in a link is the leak the whole format exists to avoid.
 */
export function isWatchCode(canon: string): boolean {
  return verifyCanon("watch", canon);
}

/**
 * Which character of a canonical string is out of the alphabet, for the door's
 * message. Null when every character is legal (then the failure was the length
 * or the check symbol, and the sentence is different).
 */
export function badCharIndex(canon: string): number | null {
  for (let i = 0; i < canon.length; i++) {
    if (!INDEX_OF.has(canon.slice(i, i + 1))) {
      return i;
    }
  }
  return null;
}

/**
 * The door's sentence, from the string alone. `typo`/`length`/`alphabet` are the
 * server's own failure codes for the same three properties, so the door and the
 * server name the same thing the same way, and a code that passes here but
 * fails there failed for a reason the client could not know (it is somebody
 * else's, retired, or spent).
 */
export function explainCode(input: string): { code: string; message: string } | null {
  const r = decodeAnyCode(input);
  if (r.ok) {
    return null;
  }
  if (r.why === "length") {
    return {
      code: "length",
      message: "that is not the length of any code this server issues (7, 9 or 13 characters)",
    };
  }
  if (r.why === "alphabet") {
    const at = badCharIndex(normCode(input));
    return {
      code: "alphabet",
      message:
        at === null
          ? "that code uses characters outside the code alphabet"
          : `"${normCode(input).slice(at, at + 1)}" is not a character codes use (there is no I, L, O or U)`,
    };
  }
  return { code: "typo", message: "one character in that code is wrong, so it is a typo rather than a missing table" };
}

/**
 * Emit `chars` base32 symbols, most significant first, from a value below
 * 32^chars. The client never mints a code (only the server does), but this is
 * the other half of the same arithmetic, and `scripts/check-codes.mjs` drives
 * it to the plan's fixture vectors (entropy 0, 1 and the kind's maximum) to
 * prove this file's copy of the format agrees with the server's.
 */
function toBase32(value: bigint, chars: number): string {
  const out: string[] = new Array(chars);
  let v = value;
  for (let i = chars - 1; i >= 0; i--) {
    out[i] = ALPHABET[Number(v & 31n)] as string;
    v >>= 5n;
  }
  return out.join("");
}

/** The canonical code whose data characters carry `bytes` as their entropy. */
export function encodeCodeFromBytes(kind: CodeKind, bytes: Uint8Array): string {
  const n = CODE_DATA_CHARS[kind];
  if (n === undefined) {
    throw new RangeError(`unknown code kind: ${kind}`);
  }
  const bits = 5 * n;
  let v = 0n;
  for (const b of bytes) {
    v = (v << 8n) | BigInt(b);
  }
  v &= (1n << BigInt(bits)) - 1n;
  const data = toBase32(v, n);
  return data + checkChar(data);
}