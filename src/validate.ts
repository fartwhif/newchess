import { SQUARES, TYPES, VALID_ID_CHARS, isPieceWire, isSquare } from "./constants";

/**
 * PHP's `(int)` cast: it reads a leading numeric prefix and truncates toward zero, so
 * `"1e1"` is 10, `"1x"` is 1, `"0x2"` is 0 and `"2e0x"` is 2. That is neither `parseInt`
 * (which stops at `e` and accepts a `0x` prefix) nor `Number` (which refuses trailing
 * garbage and hex-less spaces). Verified cast-for-cast against PHP 7.4 and 8.3.
 */
export function phpInt(s: string): number {
  // PHP skips exactly this whitespace set before a numeric prefix - not NBSP, not U+FEFF
  // - so \s is deliberately spelled out.
  const m = /^[ \t\n\r\f\v]*([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s);
  if (!m) {
    return 0;
  }
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * PHP's string conversion, the thing `strlen` measured. An array became `"Array"`,
 * `null`/`false` the empty string, `true` `"1"`, a number its decimal text. JSON can put
 * any of those where the old code expected a string, so the legs that called `strlen` and
 * `str_split` on them are ported against this conversion rather than against JS's.
 *
 * PHP formatted non-integer floats with `%.14G`, which can differ from JS's shortest
 * round-trip form; that only changes a byte length for values no client produced here (a
 * history entry is a string, or a plain integer like `500000`).
 */
export function phpString(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return "Array";
  }
  if (typeof value === "boolean") {
    return value ? "1" : "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : value > 0 ? "INF" : Number.isNaN(value) ? "NAN" : "-INF";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object") {
    // json_decode gives stdClass for an object literal; PHP's (string) of one is a notice
    // and "Object", and of a resource-like value the same. Neither is 6 bytes.
    return "Object";
  }
  return String(value);
}

/** `strlen()` - the length of the converted value in BYTES, not characters. */
export function phpStrLen(value: unknown): number {
  return Buffer.byteLength(phpString(value), "utf8");
}

/**
 * Port of util.php validateStageId - the author's *intent*, not the shipped behaviour.
 *
 * The shipped test was `strpos($VALID_ID_CHARS, $value) < 0`, and `strpos` returns `false`
 * when the needle is absent, which PHP compares as `false < 0` = `false`; on both 7.4.33
 * and 8.3.37 the condition is therefore never true and the shipped helper returned `true`
 * for every value `str_split` accepted ("!!!!!!", six spaces, tabs, "éééééé", a 6-digit
 * number). Byte length was the only thing the old server ever checked. See A11: this port
 * enforces the alphabet the client actually produces.
 */
export function validateStageId(stageId: string): boolean {
  for (const c of stageId) {
    if (!VALID_ID_CHARS.includes(c)) {
      return false;
    }
  }
  return true;
}

/**
 * Port of util.php validateState: at most 8 cells per row, at most 64 cells *cumulative
 * across all rows*, and per cell - in this order - a known piece type, a known coordinate,
 * then a 5-byte id that passes validateStageId.
 *
 * Like the PHP original this accepts 8 or more rows (the `count() != 8` bound is the
 * caller's leg), and like the PHP original a row that is a scalar or null is invisible
 * here: PHP's inner `foreach` over a non-array iterates zero times with a warning, so only
 * the caller's `count()` notices it. A *cell* that is a scalar, null, an array or a
 * property-less object fails, because PHP's `$cell->type` then reads as null and null is
 * not one of `$TYPES`.
 *
 * The PHP used loose `in_array`, so on 7.4 a cell of `{"type":0,...}` validated
 * (`in_array(0, $TYPES)` was true); on 8.0+ and here it is rejected. The client only ever
 * sends piece names.
 */
export function validateState(state: unknown): boolean {
  if (!Array.isArray(state)) {
    return false;
  }
  let total = 0;
  for (const row of state) {
    let rowLen = 0;
    // PHP foreach: arrays iterate in order, an object iterates its property values, a
    // scalar or null iterates nothing (and is silently accepted, as above).
    const cells = Array.isArray(row)
      ? row
      : row !== null && typeof row === "object"
        ? Object.values(row)
        : [];
    for (const cell of cells) {
      total++;
      rowLen++;
      if (rowLen > 8) {
        return false;
      }
      if (total > 64) {
        return false;
      }
      // PHP read $cell->type / ->coords / ->id: on a null, scalar or property-less cell
      // those are null with a warning, and null is not one of $TYPES - so such a cell fails
      // here on the type test rather than throwing a property read, exactly as the shipped
      // helper behaved.
      const piece = cell as { type?: unknown; coords?: unknown; id?: unknown } | null;
      const type = piece === null ? undefined : piece.type;
      if (typeof type !== "string" || !isPieceWire(type)) {
        return false;
      }
      const coords = piece === null ? undefined : piece.coords;
      if (typeof coords !== "string" || !isSquare(coords)) {
        return false;
      }
      const id = piece === null ? undefined : piece.id;
      if (phpStrLen(id) !== 5 || !validateStageId(phpString(id))) {
        return false;
      }
    }
  }
  return true;
}

/**
 * The only piece-vocabulary guard that exists on this deployment: Prisma 6.19.3 has no
 * `@@check` attribute and SQLite cannot carry the old `enum('rook-white', ...)` column
 * type, so the 13-name domain is enforced here before any value reaches a column.
 */
export function validatePieceWires(values: readonly unknown[]): boolean {
  for (const v of values) {
    if (typeof v !== "string" || !isPieceWire(v)) {
      return false;
    }
  }
  return true;
}

