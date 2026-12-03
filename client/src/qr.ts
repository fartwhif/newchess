// A dependency-free QR encoder, just for the share panel's links.
//
// The reason it is hand-rolled is the plan's: the client tree stays small, and a
// QR symbol for a 30-character link is a solved, boring problem - byte mode, one
// error-correction level, version 3 or 4. What is NOT boring is the standard's
// detail, so every number here is the standard's, and
// `client/scripts/check-codes.mjs` compares the matrices this file produces with
// matrices captured from an independent reference encoder (`client/scripts/qr-vectors.json`,
// sha256 over the module rows) and renders one as an SVG string it pins.
//
// The encoder is deliberately narrow: byte mode only (codes and share links are
// ASCII, and byte mode is what every reader accepts), versions 1-10, and levels
// L and M (L for the shipped links; M is selectable so a vector can pin both).
// Text too long for version 10 encodes to null, and the share panel prints the
// link as text - which it prints anyway.

/** GF(256) tables for the QR field polynomial x^8+x^4+x^3+x^2+1 (0x11D). */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** The degree-`n` generator polynomial, coefficients highest power first. */
function rsGenerator(n: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < n; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** The `ecLen` Reed-Solomon check bytes: the remainder of the division. */
function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) {
        res[i] ^= gfMul(gen[i + 1], factor);
      }
    }
  }
  return res;
}

/**
 * `[ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]` for the
 * versions this encoder reaches, at levels L and M. Total codewords per version
 * (26, 44, 70, 100, 134, 172, 196, 242, 292, 346) are exactly
 * `blocks * ec + sum(data)` for every row, which is how the table was checked
 * when it was typed.
 */
const RS_BLOCKS: Record<"L" | "M", number[][]> = {
  L: [
    [7, 1, 19, 0, 0],
    [10, 1, 34, 0, 0],
    [15, 1, 55, 0, 0],
    [20, 1, 80, 0, 0],
    [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0],
    [20, 2, 78, 0, 0],
    [24, 2, 97, 0, 0],
    [30, 2, 116, 0, 0],
    [18, 2, 68, 2, 69],
  ],
  M: [
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
  ],
};

/** Alignment-pattern centre coordinates by version (1 has none). */
const ALIGNMENT: number[][] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

/** Level L is 01 and M is 00 in the format info's two error-correction bits. */
const ECL_BITS: Record<"L" | "M", number> = { L: 1, M: 0 };
/** Format info's BCH generator x^10+x^8+x^5+x^4+x^2+x+1, and the fixed XOR. */
const FORMAT_GEN = 0x537;
const FORMAT_MASK = 0x5412;
/** Version info's BCH generator x^12+x^11+x^10+x^9+x^8+x^5+x^2+1. */
const VERSION_GEN = 0x1f25;

function dataCapacityBits(version: number, ecl: "L" | "M"): number {
  const spec = RS_BLOCKS[ecl][version - 1];
  return 8 * (spec[1] * spec[2] + spec[3] * spec[4]);
}

/** The byte-count field is 8 bits through version 9, 16 bits from version 10. */
function charCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function pickVersion(byteLength: number, ecl: "L" | "M"): number | null {
  for (let v = 1; v <= 10; v++) {
    if (4 + charCountBits(v) + 8 * byteLength <= dataCapacityBits(v, ecl)) {
      return v;
    }
  }
  return null;
}

/** 15-bit format info: five data bits, BCH(15,5), then XOR the fixed mask. */
function formatBits(ecl: "L" | "M", mask: number): number {
  const data = ((ECL_BITS[ecl] << 3) | mask) << 10;
  let v = data;
  for (let i = 14; i >= 10; i--) {
    if (v & (1 << i)) {
      v ^= FORMAT_GEN << (i - 10);
    }
  }
  return (data | (v & 0x3ff)) ^ FORMAT_MASK;
}

/** 18-bit version info: six data bits plus their BCH remainder. */
function versionBits(version: number): number {
  const data = version << 12;
  let v = data;
  for (let i = 17; i >= 12; i--) {
    if (v & (1 << i)) {
      v ^= VERSION_GEN << (i - 12);
    }
  }
  return data | (v & 0xfff);
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

/** Row-major grid; `null` is an unassigned (data-shaped) module. */
interface Grid {
  size: number;
  cells: (boolean | null)[];
}

function set(g: Grid, row: number, col: number, dark: boolean): void {
  if (row >= 0 && col >= 0 && row < g.size && col < g.size) {
    g.cells[row * g.size + col] = dark;
  }
}

function isDark(g: Grid, row: number, col: number): boolean {
  return row >= 0 && col >= 0 && row < g.size && col < g.size && g.cells[row * g.size + col] === true;
}

/**
 * The 7x7 finder with its light separator ring, given the pattern's centre.
 * Rings 0-3 are the finder (light at ring 2); ring 4 is the separator, the light
 * band that keeps a finder from ever touching a data module. Clipping the ring
 * at the symbol edge is what makes one call correct at all three corners, and it
 * is why the version-info blocks are reserved separately below.
 */
function placeFinder(g: Grid, r: number, c: number): void {
  for (let dr = -4; dr <= 4; dr++) {
    for (let dc = -4; dc <= 4; dc++) {
      const ring = Math.max(Math.abs(dr), Math.abs(dc));
      set(g, r + dr, c + dc, ring !== 2 && ring !== 4);
    }
  }
}

function placeAlignment(g: Grid, r: number, c: number): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      set(g, r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
}

/** Reserve the format and version information areas, and stamp the dark module. */
function reserveFormatAreas(g: Grid, version: number): void {
  const size = g.size;
  for (let i = 0; i <= 8; i++) {
    if (g.cells[8 * size + i] === null) {
      set(g, 8, i, false);
    }
    if (g.cells[i * size + 8] === null) {
      set(g, i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    set(g, 8, size - 1 - i, false);
    set(g, size - 1 - i, 8, false);
  }
  // The dark module is permanent, not format information: it is the one module
  // that is dark in every version and under every mask, and it sits where copy 2
  // of the format bits would otherwise leave a hole.
  set(g, size - 8, 8, true);
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        set(g, size - 11 + j, i, false);
        set(g, i, size - 11 + j, false);
      }
    }
  }
}

/**
 * Is this module a data module, i.e. may the mask flip it? Function patterns are
 * never masked, and the test is purely geometric: the three 9x9 corner regions
 * (finder, separator, format copy and, bottom-left, the dark module all live
 * inside them), the two timing lines, the alignment blocks actually placed, and
 * from version 7 the two version-info blocks.
 *
 * `placed` is the list of blocks that were really drawn, which is NOT the product
 * of the coordinate table: a centre that lands on a finder corner has no block
 * (the finder and its separator own that space), and treating its phantom 5x5 as
 * reserved would withhold the mask from data modules that merely neighbour a
 * finder - the four modules at (4,16), (8,16), (16,4), (16,8) of a version-2
 * symbol, which is exactly where a diff against a reference encoder finds it.
 */
function isDataModule(version: number, size: number, placed: number[][], r: number, c: number): boolean {
  if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) {
    return false;
  }
  if (r === 6 || c === 6) {
    return false;
  }
  if (version >= 7 && ((r <= 5 && c >= size - 11 && c <= size - 9) || (c <= 5 && r >= size - 11 && r <= size - 9))) {
    return false;
  }
  for (const centre of placed) {
    if (Math.abs(r - centre[0]) <= 2 && Math.abs(c - centre[1]) <= 2) {
      return false;
    }
  }
  return true;
}

/** Data codewords interleaved with their check words, in the standard's order. */
function interleave(data: Uint8Array, version: number, ecl: "L" | "M"): number[] {
  const [ecLen, g1, d1, g2, d2] = RS_BLOCKS[ecl][version - 1];
  const blocks: Uint8Array[] = [];
  const checks: Uint8Array[] = [];
  let pos = 0;
  for (let b = 0; b < g1 + g2; b++) {
    const len = b < g1 ? d1 : d2;
    const chunk = data.subarray(pos, pos + len);
    pos += len;
    blocks.push(chunk);
    checks.push(rsRemainder(chunk, ecLen));
  }
  const out: number[] = [];
  for (let i = 0; i < Math.max(d1, d2); i++) {
    for (const b of blocks) {
      if (i < b.length) {
        out.push(b[i]);
      }
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const c of checks) {
      out.push(c[i]);
    }
  }
  return out;
}

/** Mode indicator, byte count, payload, terminator, then the pad codewords. */
function dataCodewords(text: string, version: number, ecl: "L" | "M"): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const bits: number[] = [0, 1, 0, 0];
  const cc = charCountBits(version);
  for (let i = cc - 1; i >= 0; i--) {
    bits.push((bytes.length >> i) & 1);
  }
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) {
      bits.push((b >> i) & 1);
    }
  }
  const capacity = dataCapacityBits(version, ecl) * 8;
  // The terminator is up to four zero bits; the codeword then fills with the
  // alternating pad pair 0xEC 0x11 the standard prescribes.
  while (bits.length < capacity && bits.length % 8 !== 0) {
    bits.push(0);
  }
  const pad = [0xec, 0x11];
  let p = 0;
  while (bits.length < capacity) {
    const byte = pad[p++ % 2];
    for (let i = 7; i >= 0; i--) {
      bits.push((byte >> i) & 1);
    }
  }
  const out = new Uint8Array(capacity / 8);
  for (let i = 0; i < out.length; i++) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | bits[i * 8 + j];
    }
    out[i] = byte;
  }
  return out;
}

/** The standard's four penalty conditions, summed for one finished grid. */
function penalty(g: Grid): number {
  const size = g.size;
  let score = 0;
  let dark = 0;
  const runsIn = (line: boolean[]): number => {
    let s = 0;
    let len = 1;
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) {
        len++;
      } else {
        if (len >= 5) {
          s += 3 + (len - 5);
        }
        len = 1;
      }
    }
    if (len >= 5) {
      s += 3 + (len - 5);
    }
    return s;
  };
  for (let r = 0; r < size; r++) {
    const row: boolean[] = [];
    for (let c = 0; c < size; c++) {
      const d = g.cells[r * size + c] === true;
      if (d) {
        dark++;
      }
      row.push(d);
    }
    score += runsIn(row);
  }
  for (let c = 0; c < size; c++) {
    const col: boolean[] = [];
    for (let r = 0; r < size; r++) {
      col.push(g.cells[r * size + c] === true);
    }
    score += runsIn(col);
  }
  // Condition 3: the 1:1:3:1:1 finder-like pattern, counted once for each side
  // that carries four light modules of quiet zone. Out-of-bounds reads as light,
  // which is exactly how a reader sees a module at the symbol's own edge.
  const pat = [true, false, true, true, true, false, true];
  const matchesAt = (r: number, c: number, horiz: boolean): boolean => {
    for (let i = 0; i < 7; i++) {
      if (isDark(g, horiz ? r : r + i, horiz ? c + i : c) !== pat[i]) {
        return false;
      }
    }
    return true;
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      for (const horiz of [true, false]) {
        if (!matchesAt(r, c, horiz)) {
          continue;
        }
        let before = true;
        let after = true;
        for (let i = 1; i <= 4; i++) {
          if (isDark(g, horiz ? r : r - i, horiz ? c - i : c)) {
            before = false;
          }
          if (isDark(g, horiz ? r : r + 6 + i, horiz ? c + 6 + i : c)) {
            after = false;
          }
        }
        if (before || after) {
          score += 40;
        }
      }
    }
  }
  // Condition 4: distance from a 50% dark/light balance, counted in 5% bands.
  const ratio = Math.abs((dark * 100) / (size * size) - 50) / 5;
  score += 10 * Math.floor(ratio);
  return score;
}

/** Write the 15 format bits (both copies) and, from version 7, the 18 version bits. */
function writeFormat(g: Grid, version: number, ecl: "L" | "M", mask: number): void {
  const size = g.size;
  const bits = formatBits(ecl, mask);
  const bit = (i: number): boolean => ((bits >> i) & 1) === 1;
  // Copy 1: up the top-left finder's right edge, across the corner, then back
  // along its bottom edge - skipping the timing row and column that cross it.
  for (let i = 0; i <= 5; i++) {
    set(g, i, 8, bit(i));
  }
  set(g, 7, 8, bit(6));
  set(g, 8, 8, bit(7));
  set(g, 8, 7, bit(8));
  for (let i = 9; i <= 14; i++) {
    set(g, 8, 14 - i, bit(i));
  }
  // Copy 2: up the bottom-left finder's right edge, then along the top-right
  // finder's bottom edge. Bit 7's slot in this copy is the dark module's place,
  // so it is written last and stays dark whatever the mask says.
  for (let i = 0; i <= 7; i++) {
    set(g, 8, size - 1 - i, bit(i));
  }
  for (let i = 8; i <= 14; i++) {
    set(g, size - 15 + i, 8, bit(i));
  }
  set(g, size - 8, 8, true);
  if (version >= 7) {
    const vb = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const b = ((vb >> i) & 1) === 1;
      set(g, Math.floor(i / 3), size - 11 + (i % 3), b);
      set(g, size - 11 + (i % 3), Math.floor(i / 3), b);
    }
  }
}

/** The data walk: two-module columns, right to left, alternating up and down. */
function placeData(g: Grid, bits: number[]): void {
  const size = g.size;
  let i = 0;
  let upward = true;
  // The pairs run leftwards from the two rightmost columns, and the vertical
  // timing line at column 6 is stepped over by moving the pair, not by nudging
  // one column of an otherwise unchanged pair: after (8,7) comes (5,4), then
  // (3,2) then (1,0). That is what makes column 0 get written at all. Shifting
  // the pair by one instead leaves the leftmost columns holding the tail of the
  // stream, which is the block of rows a diff against a reference encoder lights
  // up - and the reason this comment names the mechanism rather than the shape.
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let sub = 0; sub < 2; sub++) {
        const c = right - sub;
        if (g.cells[row * size + c] === null) {
          g.cells[row * size + c] = bits[i++] === 1;
        }
      }
    }
    upward = !upward;
  }
}

/** One masked candidate symbol: patterns, data, mask, format bits. */
function buildGrid(text: string, version: number, ecl: "L" | "M", mask: number): Grid {
  const size = 17 + 4 * version;
  const g: Grid = { size, cells: new Array<boolean | null>(size * size).fill(null) };
  placeFinder(g, 3, 3);
  placeFinder(g, 3, size - 4);
  placeFinder(g, size - 4, 3);
  for (let i = 8; i < size - 8; i++) {
    // Both timing lines start dark and alternate, so module 8 of the line is dark.
    const d = i % 2 === 0;
    set(g, 6, i, d);
    set(g, i, 6, d);
  }
  const coords = ALIGNMENT[version - 1];
  const placed: number[][] = [];
  for (const r of coords) {
    for (const c of coords) {
      // An alignment block whose centre lands on a finder corner is dropped,
      // because the finder (and its separator) already owns that space.
      const onFinder = (r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8);
      if (!onFinder) {
        placeAlignment(g, r, c);
        placed.push([r, c]);
      }
    }
  }
  reserveFormatAreas(g, version);

  // Codeword bits, most significant first within each byte, then the remainder
  // bits: some versions have a few modules the codewords do not fill, and the
  // standard leaves those light at the end of the walk rather than shifting
  // every later module by one.
  const stream = interleave(dataCodewords(text, version, ecl), version, ecl);
  const bits: number[] = [];
  for (const byte of stream) {
    for (let i = 7; i >= 0; i--) {
      bits.push((byte >> i) & 1);
    }
  }
  let free = 0;
  for (const cell of g.cells) {
    if (cell === null) {
      free++;
    }
  }
  while (bits.length < free) {
    bits.push(0);
  }
  placeData(g, bits);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (isDataModule(version, size, placed, r, c) && maskBit(mask, r, c)) {
        g.cells[r * size + c] = g.cells[r * size + c] !== true;
      }
    }
  }
  writeFormat(g, version, ecl, mask);
  return g;
}

export interface QrSymbol {
  version: number;
  ecl: "L" | "M";
  mask: number;
  size: number;
  /** Row-major modules, true = dark. */
  modules: boolean[];
  /** The symbol's own penalty score, for the vector file to compare against. */
  score: number;
}

/**
 * Encode `text`. `want` pins version, level and mask so a test vector can name
 * the exact symbol; left free, the smallest version at level L and the
 * lowest-penalty mask win, which is what the share panel renders. Null when the
 * text is too long for version 10, which the share panel answers with text.
 */
export function encodeQr(text: string, want?: { version?: number; ecl?: "L" | "M"; mask?: number }): QrSymbol | null {
  const ecl = want?.ecl ?? "L";
  const version = want?.version ?? pickVersion(new TextEncoder().encode(text).length, ecl);
  if (version === null) {
    return null;
  }
  const masks = want?.mask !== undefined ? [want.mask] : [0, 1, 2, 3, 4, 5, 6, 7];
  let best: QrSymbol | null = null;
  for (const mask of masks) {
    const g = buildGrid(text, version, ecl, mask);
    const score = penalty(g);
    if (best === null || score < best.score) {
      best = { version, ecl, mask, size: g.size, score, modules: g.cells.map((c) => c === true) };
    }
  }
  return best;
}

/** The module rows as text, which is the form the vector file pins them in. */
export function qrRows(sym: QrSymbol): string[] {
  const rows: string[] = [];
  for (let r = 0; r < sym.size; r++) {
    let line = "";
    for (let c = 0; c < sym.size; c++) {
      line += sym.modules[r * sym.size + c] ? "1" : "0";
    }
    rows.push(line);
  }
  return rows;
}

/**
 * The shipped renderer: one path segment per run of dark modules, so a 29x29
 * symbol is a few dozen commands rather than 841 rectangles. Coordinates are in
 * modules, so the share panel scales it with CSS and it stays crisp at any zoom.
 */
export function qrSvg(sym: QrSymbol, quiet = 4): string {
  const size = sym.size;
  const w = size + 2 * quiet;
  let d = "";
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (sym.modules[r * size + c]) {
        let run = 1;
        while (c + run < size && sym.modules[r * size + c + run]) {
          run++;
        }
        d += `M${c + quiet} ${r + quiet}h${run}v1h-${run}z`;
        c += run;
      } else {
        c++;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${w}" width="${w}" height="${w}" shape-rendering="crispEdges"><rect width="${w}" height="${w}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

/** The share panel needs to know whether a QR is possible before asking for one. */
export function qrFits(text: string): boolean {
  return pickVersion(new TextEncoder().encode(text).length, "L") !== null;
}
