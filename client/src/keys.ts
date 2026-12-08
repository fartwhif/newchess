// The keyboard layer, and the ONE place its semantics live.
//
// `dispatchKey(name)` is the dispatch table: every action the keyboard and the
// gamepad can perform is a name in it, and `gamepad.ts` maps buttons to those
// same names, so the two devices can never drift into answering one action two
// ways. The ready/resign/draw/leave names CLICK THE BUTTON rather than sending
// a command, because `paintTools`' visibility and the server's own refusals
// stay the single source of what a press means.
//
// The listener is ONE `document.addEventListener("keydown", …)` for the whole
// page, wired from `main.ts`. The rules, in order:
//
//   1. a focused `<input>`/`<select>`/`<textarea>` is typing - the browser has
//      it - EXCEPT Escape (close the overlay, blur) and the `?` shortcut;
//   2. Tab/Shift+Tab stay native; the cursor syncs from `focusin` instead;
//   3. arrows move the focus cursor; Enter/Space press it (a button target
//      gets the browser's native press, nothing is doubled);
//   4. Escape closes the top overlay, else clears the board selection, else
//      closes the move bar;
//   5. the letter shortcuts fire only outside a text input.

import { FocusCursor, setMode, toggleMoreActions } from "./a11y.js";
import { byId } from "./display.js";
import { toggleHelp } from "./help.js";
import type { MoveBar } from "./movebar.js";

/** Everything the dispatch table needs to reach. */
export interface KeyDeps {
  focus: FocusCursor;
  /** Activate one square: the board's public click path. */
  activateSquare(name: string): void;
  /** Clear the board's selection (Escape's second job). */
  clearSelection(): void;
  moveBar: MoveBar;
}

let deps: KeyDeps | null = null;

/** A button that exists and is on screen. `paintTools`' visibility is the
 *  single source, so the dispatch table never re-derives a condition. */
function visibleButton(id: string): HTMLElement | null {
  const el = byId(id);
  if (el === null || el.classList.contains("hidden")) {
    return null;
  }
  return el;
}

/** One action by name. The keyboard maps its keys here, the gamepad its
 *  buttons; nothing else is allowed a second opinion about what a press means. */
export function dispatchKey(name: string): void {
  const d = deps;
  if (d === null) {
    return;
  }
  switch (name) {
    case "focus-left":
      d.focus.move(-1);
      return;
    case "focus-right":
      d.focus.move(1);
      return;
    case "focus-up":
    case "focus-down":
      // The page walks its focus in DOM order, so up/down are the same walk.
      d.focus.move(name === "focus-down" ? 1 : -1);
      return;
    case "press": {
      const cur = d.focus.current();
      if (cur === null) {
        return;
      }
      if (cur.el instanceof HTMLButtonElement || cur.el instanceof HTMLAnchorElement) {
        cur.el.click();
      } else {
        d.focus.press();
      }
      return;
    }
    case "escape":
      if (d.focus.isActiveOverlay()) {
        // The topmost overlay closes itself (its registered close pops the
        // stack, as the move bar and the help pane both register).
        const stack = d.focus.overlayClosers();
        if (stack.length > 0) {
          stack[stack.length - 1]();
        }
        return;
      }
      d.clearSelection();
      if (d.moveBar.isOpen()) {
        d.moveBar.close();
      }
      return;
    case "move-bar":
      d.moveBar.open();
      return;
    case "flip": {
      const btn = byId("btnFlipBoard");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "history": {
      const btn = visibleButton("btnHistory");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "share": {
      const btn = visibleButton("btnShare");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "help":
      toggleHelp(document.activeElement instanceof HTMLElement ? document.activeElement : null);
      return;
    case "ready": {
      const btn = visibleButton("btnReady");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "resign": {
      const btn = visibleButton("btnResign");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "draw": {
      const btn = visibleButton("btnDraw");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "leave": {
      const btn = visibleButton("btnLeave");
      if (btn) {
        btn.click();
      }
      return;
    }
    case "more":
      toggleMoreActions();
      return;
    default:
      return;
  }
}

function isTextEntry(el: EventTarget | null): boolean {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    return true;
  }
  if (el instanceof HTMLInputElement) {
    return el.type !== "checkbox" && el.type !== "radio" && el.type !== "range" && el.type !== "file";
  }
  return false;
}

/** Wire the page's one keydown listener. `main.ts` calls this once. */
export function wireKeys(d: KeyDeps): void {
  deps = d;
  // The ring follows whatever the browser focuses (`syncFrom`), so the next
  // Enter presses what the player is actually standing on.
  d.focus.wireFollowFocus();
  document.addEventListener("keydown", (ev: KeyboardEvent) => {
    setMode("kb");
    const typing = isTextEntry(ev.target);
    // `?` works from a text input too (it is shift+/ and nothing types it
    // while playing); the letters below never do.
    if (ev.key === "?" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      dispatchKey("help");
      return;
    }
    if (typing) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        dispatchKey("escape");
      }
      return;
    }
    switch (ev.key) {
      case "ArrowLeft":
        ev.preventDefault();
        dispatchKey("focus-left");
        return;
      case "ArrowRight":
        ev.preventDefault();
        dispatchKey("focus-right");
        return;
      case "ArrowUp":
        ev.preventDefault();
        dispatchKey("focus-up");
        return;
      case "ArrowDown":
        ev.preventDefault();
        dispatchKey("focus-down");
        return;
      case "Enter":
      case " ": {
        const cur = deps?.focus.current();
        if (cur === null || cur === undefined) {
          return;
        }
        // A BUTTON target gets the browser's native press (nothing doubled);
        // every other target - a square div with a click path, a link - goes
        // through the cursor's own activation.
        if (cur.el instanceof HTMLButtonElement) {
          return;
        }
        ev.preventDefault();
        dispatchKey("press");
        return;
      }
      case "Escape":
        ev.preventDefault();
        dispatchKey("escape");
        return;
      default:
        break;
    }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) {
      return;
    }
    switch (ev.key) {
      case "t":
      case "T":
        dispatchKey("move-bar");
        return;
      case "f":
      case "F":
        dispatchKey("flip");
        return;
      case "h":
      case "H":
        dispatchKey("history");
        return;
      case "s":
      case "S":
        dispatchKey("share");
        return;
      case "r":
      case "R":
        dispatchKey("ready");
        return;
      case "g":
      case "G":
        dispatchKey("resign");
        return;
      case "d":
      case "D":
        dispatchKey("draw");
        return;
      case "l":
      case "L":
        dispatchKey("leave");
        return;
      default:
        break;
    }
  });
}

/** Is the app pane up? (The gamepad's START only means "more" in a game.) */
export function appPaneUp(): boolean {
  const pane = byId("appPane");
  return pane !== null && !pane.classList.contains("hidden");
}