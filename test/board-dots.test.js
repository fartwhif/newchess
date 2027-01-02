import test from "node:test";
import assert from "node:assert/strict";

const { BoardController } = await import("../client/build/board.js");

const targets = [
  { from: "e2", to: "e3", captures: false },
  { from: "e2", to: "e4", captures: false },
];

function projection(hints = [true, true]) {
  return {
    myRole: "player",
    mySeat: 0,
    myColor: "white",
    turn: "white",
    check: false,
    board: { e2: "pawn-white" },
    legalTargets: targets,
    table: { hints },
  };
}

function controller(p, initiallyShown = true) {
  let shown = initiallyShown;
  const renders = [];
  const view = {
    render(_board, nextTargets, _marks, showDots) {
      renders.push({ targets: nextTargets, showDots });
    },
    setFlipped() {},
    elementOf() { return null; },
    isFlipped() { return false; },
  };
  const client = {
    projection: () => p,
    greenDotsShown: () => shown,
  };
  const ctl = new BoardController(client, view, {});
  return {
    ctl,
    renders,
    setShown(value) { shown = value; },
  };
}

test("the local green-dots switch repaints without removing legal targets", () => {
  const p = projection();
  const { ctl, renders, setShown } = controller(p);

  ctl.render(p);
  assert.equal(renders.at(-1).showDots, true);
  assert.deepEqual(renders.at(-1).targets, targets);

  setShown(false);
  ctl.refreshDots();
  assert.equal(renders.at(-1).showDots, false);
  assert.deepEqual(renders.at(-1).targets, targets, "hiding paint does not trim the click/legality list");

  setShown(true);
  ctl.refreshDots();
  assert.equal(renders.at(-1).showDots, true);
  assert.deepEqual(renders.at(-1).targets, targets);
});

test("the table's disabled dots remain disabled for the local switch", () => {
  const p = projection([false, true]);
  const { ctl, renders, setShown } = controller(p);

  setShown(true);
  ctl.render(p);
  assert.equal(renders.at(-1).showDots, false);
  assert.deepEqual(renders.at(-1).targets, targets);

  p.myRole = "watcher";
  p.mySeat = null;
  ctl.render(p);
  assert.equal(renders.at(-1).showDots, true, "watchers retain the mover's dots when the local switch is on");

  setShown(false);
  ctl.refreshDots();
  assert.equal(renders.at(-1).showDots, false);
});
