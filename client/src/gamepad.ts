// The gamepad layer: a controller drives the same dispatch table the keyboard
// does, so the two devices can never answer one action two ways.
//
// Standard mapping only (`navigator.getGamepads()`, `mapping === "standard"`),
// polled at 10 Hz with per-button edge detection and a re-arming axis threshold
// - a pad that does not report the standard mapping is ignored rather than
// guessed at. Every press routes through `dispatchKey` (keys.ts), the
// keyboard's table too; the two exceptions are the focus ring's own press and
// the history panel's step buttons, which are not actions in that table.
//
// No vibration: nice-to-have, not load-bearing, and a rumble motor is the one
// feature a pad's absence would hide.

import { FocusCursor, setMode } from "./a11y.js";
import { dispatchKey } from "./keys.js";
import { toggleHelp } from "./help.js";
import { byId } from "./display.js";

const AXIS_THRESHOLD = 0.6;
const AXIS_REPEAT_MS = 140;

/** The standard mapping's button indices. */
const BTN_A = 0;
const BTN_B = 1;
const BTN_X = 2;
const BTN_Y = 3;
const BTN_LB = 4;
const BTN_RB = 5;
const BTN_SELECT = 8;
const BTN_START = 9;
const BTN_DPAD_UP = 12;
const BTN_DPAD_DOWN = 13;
const BTN_DPAD_LEFT = 14;
const BTN_DPAD_RIGHT = 15;

let focus: FocusCursor | null = null;
let activity: (() => void) | null = null;
let note: ((message: string, kind: "error" | "info") => void) | null = null;
/** The previous frame's button states, for edge detection. */
let prev: boolean[] = [];
let axisArmed = true;
let lastAxisAt = 0;
let timer: number | undefined = undefined;

function firstStandardPad(): Gamepad | null {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  for (const p of pads) {
    if (p !== null && p.mapping === "standard") {
      return p;
    }
  }
  return null;
}

function pressed(p: Gamepad, i: number): boolean {
  const b = p.buttons[i];
  return b !== undefined && b.pressed;
}

/** One poll: every press is an edge, every direction one dispatch name. */
function poll(): void {
  const p = firstStandardPad();
  if (p === null) {
    prev = [];
    return;
  }
  let any = false;
  const edge = (i: number): boolean => {
    const d = pressed(p, i);
    const was = prev[i] === true;
    prev[i] = d;
    return d && !was;
  };
  const press = (name: string): void => {
    any = true;
    dispatchKey(name);
  };

  if (edge(BTN_A)) {
    any = true;
    const cur = focus?.current();
    if (cur !== null && cur !== undefined) {
      if (cur.el instanceof HTMLButtonElement || cur.el instanceof HTMLAnchorElement) {
        cur.el.click();
      } else {
        focus?.press();
      }
    }
  }
  if (edge(BTN_B)) {
    press("escape");
  }
  if (edge(BTN_X)) {
    press("flip");
  }
  if (edge(BTN_Y)) {
    press("move-bar");
  }
  const lb = edge(BTN_LB);
  const rb = edge(BTN_RB);
  if (lb || rb) {
    any = true;
    const panel = byId("historyPanel");
    if (panel !== null && !panel.classList.contains("hidden")) {
      const step = byId(lb ? "btnBack" : "btnForward");
      if (step) {
        step.click();
      }
    }
  }
  if (edge(BTN_START)) {
    any = true;
    // START opens help everywhere: the `more` disclosure it used to open in a
    // game is gone (the advanced buttons are always in view), so there is no
    // second meaning left for it in a game.
    toggleHelp(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }
  if (edge(BTN_SELECT)) {
    press("help");
  }

  // D-pad and the left stick are one direction, with a re-arming threshold so
  // a held stick walks at a pace instead of every poll.
  const axes = p.axes;
  const ax = axes.length > 0 ? axes[0] : 0;
  const ay = axes.length > 1 ? axes[1] : 0;
  let dir: string | null = null;
  if (pressed(p, BTN_DPAD_LEFT) || ax < -AXIS_THRESHOLD) {
    dir = "focus-left";
  } else if (pressed(p, BTN_DPAD_RIGHT) || ax > AXIS_THRESHOLD) {
    dir = "focus-right";
  } else if (pressed(p, BTN_DPAD_UP) || ay < -AXIS_THRESHOLD) {
    dir = "focus-up";
  } else if (pressed(p, BTN_DPAD_DOWN) || ay > AXIS_THRESHOLD) {
    dir = "focus-down";
  }
  const now = Date.now();
  if (dir !== null) {
    if (axisArmed || now - lastAxisAt > AXIS_REPEAT_MS) {
      axisArmed = false;
      lastAxisAt = now;
      any = true;
      dispatchKey(dir);
    }
  } else {
    axisArmed = true;
  }
  if (any) {
    setMode("pad");
    if (activity !== null) {
      activity();
    }
  }
}

/** Start polling, and announce connects once per event. `main.ts` calls this. */
export function startGamepad(
  cursor: FocusCursor,
  onNote: (message: string, kind: "error" | "info") => void,
): void {
  focus = cursor;
  note = onNote;
  activity = () => cursor.notifyActivity();
  window.addEventListener("gamepadconnected", (ev: Event) => {
    const gp = (ev as GamepadEvent).gamepad;
    onNote(`gamepad connected - A presses, B backs out, X flips, Y types a move (${gp.id})`, "info");
  });
  window.addEventListener("gamepaddisconnected", () => {
    if (note !== null) {
      note("gamepad disconnected", "info");
    }
    prev = [];
  });
  timer = window.setInterval(poll, 100);
}

export function stopGamepad(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
}