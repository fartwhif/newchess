// The focus cursor's geometry, asserted against the shipped TypeScript with no
// build step and no browser - the shape of `check-structure.mjs`.
//
// Why this file exists: `boardSquareOf` and `boardNeighbour` in `display.ts`
// decide which square the directional walk steps to, and the whole board walk
// is built on the claim that DOCUMENT order is visual order ("the board is
// eight `.sq-row` of eight `.sq`, there is no CSS `order` anywhere"). A flip
// re-lays the same 64 elements into a different document order, and a walk
// that indexes the flat `.sq` list by `row * 8 + col` reads the wrong square
// whenever document order and visual order disagree. These checks are the ones
// a browser tab can only discover by failing:
//
//   1. the geometry reads the board's OWN row structure, not a flat list -
//      a square's row is its `.sq-row` parent's index among `#board`'s rows,
//      its column its index among that row's `.sq` children;
//   2. `boardNeighbour` steps in the direction the player SEES and wraps at
//      the edge within the SAME plane (up/down keep the column, left/right
//      keep the row);
//   3. a square outside the board reads as "no geometry", so the caller falls
//      back to the linear walk instead of painting an unregistered node;
//   4. `FocusCursor.moveDir` steps VISUALLY: on a board re-laid into another
//      document order (the flip case), "up" still means row - 1.
//
// `display.ts` and `a11y.ts` import each other (`.js` specifiers webpack
// resolves and Node does not), so - like `check-watch.mjs` does for `main.ts`
// - the geometry is asserted against the file TEXT: the exact shape of the
// two functions, and the wiring that makes the walk read the row structure.

import { readFileSync } from "node:fs";

const display = readFileSync(new URL("../src/display.ts", import.meta.url), "utf8");
const a11y = readFileSync(new URL("../src/a11y.ts", import.meta.url), "utf8");

let failures = 0;
let checks = 0;

function check(name, actual, expected) {
  checks++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures++;
    console.log(`FAIL ${name}\n  got      ${a}\n  expected ${e}`);
  }
}

function ok(name, condition, detail = "") {
  checks++;
  if (condition !== true) {
    failures++;
    console.log(`FAIL ${name}${detail ? `  (${detail})` : ""}`);
  }
}

// The two functions, extracted by name so a rename cannot silently pass.
function bodyOf(src, name) {
  const at = src.indexOf(`export function ${name}(`);
  if (at === -1) {
    return null;
  }
  // The return type can carry braces of its own
  // (`: { row: number; col: number } | null {`), so the body is the `{` that
  // opens after the signature's `)` and is NOT a type annotation: skip every
  // `{...}` group until one is followed by something other than `|`, `&`,
  // `null`, a newline-continuation or another `{` - that one is the body.
  const close = src.indexOf(")", src.indexOf("(", at));
  if (close === -1) {
    return null;
  }
  let i = close + 1;
  for (;;) {
    const open = src.indexOf("{", i);
    if (open === -1) {
      return null;
    }
    let depth = 0;
    let j = open;
    for (; j < src.length; j++) {
      if (src[j] === "{") depth++;
      if (src[j] === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    // What follows the group decides: an annotation is followed by `|`,
    // `&`, `null`, `=>`, a comma or another `{`; the body is followed by
    // anything else (a statement, a newline, end of function).
    const after = src.slice(j + 1, j + 4).trimStart();
    if (/^[|&]|^null|^=>|^,|^\{|^$/.test(after) === false) {
      return src.slice(open + 1, j);
    }
    i = j + 1;
  }
}

const squareOf = bodyOf(display, "boardSquareOf");
const neighbour = bodyOf(display, "boardNeighbour");

// 0. The extraction itself: a null here would make every "found" check below
//    pass on nothing, which is the false conclusion this file exists to prevent.
{
  ok("boardSquareOf extracted", squareOf !== null && squareOf.length > 50);
  ok("boardNeighbour extracted", neighbour !== null && neighbour.length > 50);
}

/** The function's code with its comments stripped: a comment that NAMES the
 *  old flat-list shape must not read as the shape itself. */
function codeOf(body) {
  return (body ?? "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

// 1. The geometry reads the row structure, not a flat list.
{
  ok("boardSquareOf exists", squareOf !== null);
  ok(
    "boardSquareOf reads the row structure (`.sq-row` parents), not `row * 8 + col`",
    squareOf !== null && /parentElement/.test(codeOf(squareOf)) && !/row \* 8 \+ col/.test(codeOf(squareOf)),
    squareOf === null ? "function missing" : "flat-list indexing found",
  );
  ok(
    "boardSquareOf still gates on the board and the `.sq` class",
    squareOf !== null &&
      /getElementById\("board"\)/.test(squareOf) &&
      /classList\.contains\("sq"\)/.test(squareOf) &&
      /board\.contains\(el\)/.test(squareOf),
  );
  ok(
    "boardSquareOf returns null for a non-square",
    squareOf !== null && /return null/.test(squareOf),
  );
}

// 2. The neighbour steps visually and wraps within the plane.
{
  ok("boardNeighbour exists", neighbour !== null);
  ok(
    "boardNeighbour wraps up/down in the column and left/right in the row",
    neighbour !== null &&
      /row = \(row \+ 7\) % 8/.test(neighbour) &&
      /row = \(row \+ 1\) % 8/.test(neighbour) &&
      /col = \(col \+ 7\) % 8/.test(neighbour) &&
      /col = \(col \+ 1\) % 8/.test(neighbour),
  );
  ok(
    "boardNeighbour resolves through boardSquareOf, not a second opinion",
    neighbour !== null && /boardSquareOf\(from\)/.test(neighbour),
  );
  ok(
    "boardNeighbour reads the row structure for its target too",
    neighbour !== null && /rows\[row\]\?\.children\[col\]/.test(codeOf(neighbour)) && !/row \* 8 \+ col/.test(codeOf(neighbour)),
  );
  ok(
    "boardNeighbour returns null off the board",
    neighbour !== null && /return null/.test(neighbour),
  );
}

// 3. The walk itself consumes the geometry, and the board is built as rows of
//    eight (the structure the geometry reads).
{
  ok(
    "a11y.ts imports the geometry helpers from display.ts",
    /import \{[^}]*boardSquareOf[^}]*\} from "\.\/display\.js"/.test(a11y) &&
      /import \{[^}]*boardNeighbour[^}]*\} from "\.\/display\.js"/.test(a11y),
  );
  ok(
    "moveDir steps through boardNeighbour",
    /boardNeighbour\(this\.cur\.el, dir\)/.test(a11y),
  );
  ok(
    "layout writes eight `.sq` per `.sq-row` (the structure the geometry reads)",
    /sq-row/.test(display) && /row\.appendChild\(sq\.el\)/.test(display),
  );
}

console.log(`\n${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);