// The watcher's delay control, asserted against the shipped TypeScript with no
// build step and no browser - the shape of `check-bot.mjs`.
//
// Why this file exists: the delay line ("your view is held back 30s - N events
// waiting") is painted from the queue's length, and the queue changes on TWO
// schedules that are NOT board renders: an event arrives (`schedule`) and the
// delay is turned off (`releaseAll`). A held count that only repaints inside
// the page's render path reads "0 events waiting" the moment a watcher sets a
// delay, and then a stale count long after the queue empties - which is what
// happened before `WatchDelay` grew its `onPaint` hook. The claims below are
// the ones a browser tab can only discover by failing:
//
//   1. `schedule` holds the event (the board is NOT applied early) and paints;
//   2. the release timer applies it exactly once, in seq order, and paints;
//   3. turning the delay off releases everything held and paints;
//   4. `set` clamps into 0..300 and keeps the choice (the selector's own
//      range, and `sessionStorage` is the per-tab preference);
//   5. a queue change never reorders: release is by seq, arrival order or not.
//
// `main.ts` wires the hook (`new WatchDelay("delaySelect", () =>
// this.paintDelayLine())`); that wiring is a source claim, checked against the
// file text, because the hook is the whole fix and a dropped argument would
// silently regress it.

import { readFileSync } from "node:fs";

globalThis.document = { getElementById: () => null };
const store = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};
globalThis.HTMLSelectElement = class {};

const { WatchDelay } = await import("../src/watch.ts");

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. schedule holds, and paints. The hold is 1 s so the release timer is the
//    only thing under test; the paint must land WITHOUT any board render.
{
  let paints = 0;
  const applied = [];
  const d = new WatchDelay("delaySelect", () => paints++);
  d.set(1);
  check("set paints the line once", paints, 1);
  d.schedule(() => applied.push("a"), 5);
  check("schedule paints without a render", paints, 2);
  check("the event is held, not applied", applied, []);
  check("the queue holds one event", d.pending(), 1);
  await sleep(1400);
  check("the release timer applies it exactly once", applied, ["a"]);
  check("the release paints the emptied line", paints, 3);
  check("the queue is empty after release", d.pending(), 0);
}

// 2. turning the delay off releases everything held, and paints.
{
  let paints = 0;
  const applied = [];
  const d = new WatchDelay("delaySelect", () => paints++);
  d.set(300);
  check("a set with an empty queue paints once", paints, 1);
  d.schedule(() => applied.push("x"), 3);
  d.schedule(() => applied.push("y"), 1);
  check("two events held", d.pending(), 2);
  check("each schedule paints", paints, 3);
  d.set(0);
  check("release-all applied both, in seq order", applied, ["y", "x"]);
  check("release-all emptied the queue", d.pending(), 0);
  check("release-all painted once (set + releaseAll)", paints, 5);
}

// 2b. `clear` is the drop's answer: a stream that was dropped re-syncs through
//     its snapshot, and the held queue is rows from BEFORE the gap - releasing
//     them afterwards would fold stale events over the fresh board. `clear`
//     discards them without applying, and `main.ts` must call it on the drop.
{
  const applied = [];
  const d = new WatchDelay("delaySelect", () => {});
  d.set(300);
  d.schedule(() => applied.push("stale"), 1, "t:TABLE");
  check("one event held before the drop", d.pending(), 1);
  d.clear();
  check("clear discards the held event without applying it", applied, []);
  check("clear empties the queue", d.pending(), 0);
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  ok(
    "main.ts clears the delay queue on a dropped stream",
    (main.match(/this\.delay\.clear\(\)/g) ?? []).length >= 1,
  );
}

// 3. release is by seq, not arrival order: a late-arriving lower seq still
//    lands first (the queue sorts on insert).
{
  const applied = [];
  const d = new WatchDelay("delaySelect", () => {});
  d.set(300);
  d.schedule(() => applied.push("table-low"), 2, "t:TABLE");
  d.schedule(() => applied.push("game-high"), 9, "g:TABLE-1");
  d.set(0);
  check("arrival order is independent across streams", applied, ["table-low", "game-high"]);
}

// 4. `set` clamps and stores. The selector is absent (getElementById null), so
//    the clamp is the whole contract this can check from Node.
{
  const d = new WatchDelay("delaySelect", () => {});
  d.set(999);
  check("above the cap clamps to 300", d.getSeconds(), 300);
  d.set(-5);
  check("below zero clamps to 0", d.getSeconds(), 0);
  d.set("42");
  check("a numeric string is accepted", d.getSeconds(), 42);
  check("the choice is stored per tab", store.get("watchDelay"), "42");
  d.set("garbage");
  check("garbage reads as 0", d.getSeconds(), 0);
}

// 5. the wiring: `main.ts` must hand the hook in, or the line regresses to the
//    render-only paint this check exists to prevent.
{
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  ok(
    "main.ts wires the paint hook into WatchDelay",
    /new WatchDelay\("delaySelect",\s*\(\)\s*=>\s*this\.paintDelayLine\(\)\)/.test(main),
  );
  const watch = readFileSync(new URL("../src/watch.ts", import.meta.url), "utf8");
  ok("WatchDelay paints from schedule", /schedule\([\s\S]*?\}\s*this\.onPaint\(\)/.test(watch) || /this\.onPaint\(\);\s*\}/.test(watch));
}

console.log(`\n${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);