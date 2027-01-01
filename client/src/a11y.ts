// The interface's foundation: which thing is focused, how it is activated, and
// which input device is driving.
//
// Three exports, each answering a question the page used to leave implicit.
//
// `ACTIONS` is the in-game action vocabulary: the side panel's buttons, the new
// tools, the door's verbs, and the more-disclosure's advanced set, in ONE list.
// The keyboard and gamepad layers name entries from it, and nothing else owns
// the vocabulary of "what can be done in a game".
//
// `FocusCursor` is a keyboard/gamepad focus ring over the page's real elements:
// registered targets, painted with `data-focus`, moved by arrows/d-pad, pressed
// by Enter/A through a REAL `.click()` (so a form, a button and a link keep
// their native behaviour) - and an overlay stack so Escape/B and the gamepad
// BACK button close what is open instead of dying silently. `isHidden()` is
// re-read at every move, so `paintTools` hiding a button needs no notification.
//
// `getMode`/`setMode` is the input device: keyboard or pad. It paints once as
// `document.body.dataset.input`, which is the CSS hook for the pad's stronger
// focus ring, and the first real key or pad button flips it.
//
// Imports: `display.ts` only (`byId`). Everything else in the tree reaches the
// cursor through it, never through each other.

import { byId, boardSquareOf, boardNeighbour } from "./display.js";

// ------------------------------------------------------------ action vocabulary

export type ActionId = string;

export interface ActionEntry {
  id: ActionId;
  label: string;
  hint?: string;
  group: "basic" | "more" | "util";
  key?: string;
}

/** The in-game action vocabulary. `key` is the keyboard shortcut where one exists. */
export const ACTIONS: ActionEntry[] = [
  { id: "move-typed", label: "type a move", group: "basic", key: "T" },
  { id: "flip", label: "flip board", group: "basic", key: "F" },
  { id: "history", label: "replay & history", group: "basic", key: "H" },
  { id: "share", label: "share this table", group: "basic", key: "S" },
  { id: "ready", label: "ready", group: "basic", key: "R" },
  { id: "resign", label: "resign", group: "basic", key: "G" },
  { id: "draw", label: "offer draw", group: "basic", key: "D" },
  { id: "takeback", label: "takeback", group: "basic" },
  { id: "nudge", label: "nudge", group: "basic" },
  { id: "leave", label: "leave", group: "basic", key: "L" },
  { id: "extend", label: "extend the clocks", group: "more" },
  { id: "shorten", label: "shorten the clocks", group: "more" },
  { id: "endseries", label: "end the series", group: "more" },
  { id: "rematch", label: "rematch", group: "more" },
  { id: "claimwin", label: "claim the win", group: "more" },
  { id: "bot", label: "auto player", group: "more" },
  { id: "list", label: "list this table", group: "more" },
  { id: "watchdelay", label: "view delay", group: "more" },
  { id: "help", label: "controls & help", group: "util", key: "?" },
  { id: "about", label: "about", group: "util" },
  { id: "fullscreen", label: "fullscreen", group: "util" },
];

// ------------------------------------------------------------- input device

export type Mode = "kb" | "pad";

let mode: Mode = "kb";

/** The input device currently in use, as `document.body.dataset.input`. */
export function getMode(): Mode {
  return mode;
}

/** The first real key or pad button flips the mode; the body tag is the CSS hook. */
export function setMode(m: Mode): void {
  if (mode === m) {
    return;
  }
  mode = m;
  document.body.dataset.input = m;
}

/** Mac detection, used only for the Ctrl/Cmd glyph in the help text. */
export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

/** "Control" reads as "Ctrl" (⌘ on a Mac), "Escape" as "Esc". */
export function formatKey(key: string): string {
  if (key === "Control") {
    return IS_MAC ? "⌘" : "Ctrl";
  }
  if (key === "Escape") {
    return "Esc";
  }
  return key;
}

// ------------------------------------------------------------- focus targets

export interface FocusTarget {
  el: HTMLElement;
  label: string;
  onActivate(): void;
  isHidden?(): boolean;
}

interface Overlay {
  name: string;
  close: () => void;
}

/** One cursor over the page: registered targets, a ring, an overlay stack. */
export class FocusCursor {
  private readonly targets: FocusTarget[] = [];
  private cur: FocusTarget | null = null;
  private readonly overlays: Overlay[] = [];
  private readonly listeners: (() => void)[] = [];
  /** The last board square the ring stood on, kept after the ring leaves the
   *  board: a move's cleanup takes the ring OFF the square just played (it
   *  would read as "still picked up"), but that square is exactly where the
   *  player's attention is, so the next direction press from a cold cursor
   *  resumes HERE instead of the top-left corner. `null` before the first
   *  board visit, and reset whenever a new board is dealt. */
  private lastSquare: FocusTarget | null = null;

  register(t: FocusTarget): void {
    // One target per ELEMENT: a re-registration replaces what is there (a
    // repaint that rebuilt a row must not stack two claims on one node).
    const i = this.targets.findIndex((x) => x.el === t.el);
    if (i >= 0) {
      this.targets[i] = t;
    } else {
      this.targets.push(t);
    }
  }

  remove(t: FocusTarget): void {
    const i = this.targets.indexOf(t);
    if (i >= 0) {
      this.targets.splice(i, 1);
    }
    if (this.cur === t) {
      this.paint(null);
    }
  }

  /** Every registered target that can currently be focused. */
  private visible(): FocusTarget[] {
    for (let i = this.targets.length - 1; i >= 0; i--) {
      if (!this.targets[i].el.isConnected) this.targets.splice(i, 1);
    }
    if (this.cur !== null && !this.cur.el.isConnected) {
      this.paint(null);
    }
    return this.targets
      .filter((t) => {
        if (t.isHidden !== undefined && t.isHidden()) {
          return false;
        }
        const wrap = t.el.closest(".moreItems");
        if (wrap !== null && wrap.classList.contains("hidden")) {
          return false;
        }
        return true;
      })
      .sort((a, b) =>
        (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? -1 : 1,
      );
  }

  move(dir: -1 | 1): void {
    const vis = this.visible();
    if (vis.length === 0) {
      return;
    }
    const i = this.cur === null ? -1 : vis.indexOf(this.cur);
    const next = i < 0 ? (dir === 1 ? vis[0] : vis[vis.length - 1]) : vis[(i + dir + vis.length) % vis.length];
    this.paint(next);
    next.el.focus({ preventScroll: true });
    next.el.scrollIntoView({ block: "nearest" });
  }

  /**
   * One VISUAL step on the board: `dir` is up/down/left/right as the board is
   * painted, not a position in the focus list. When the ring stands on a board
   * square this walks the grid - up is row - 1, down row + 1, left col - 1,
   * right col + 1 - and wraps at the edge to the opposite edge of the SAME
   * plane (up/down keep the column, left/right keep the row), so a direction
   * that would leave the board lands on the far side of it instead of stopping
   * or jumping to another plane. When the ring is anywhere else on the page
   * (a form control, a button) there is no grid to walk, so this falls back to
   * the linear `move` and the direction reads as "next/previous target".
   *
   * The grid is read from the live DOM (`boardNeighbour`), so a flip - which
   * re-lays the same 64 squares into a different document order - is honoured
   * for free: "up" always means toward the top of the board the player sees.
   */
  moveDir(dir: "up" | "down" | "left" | "right"): void {
    if (this.cur === null) {
      // Nothing to step FROM. The ring was cleared (a move's own cleanup) but
      // the BROWSER may still be focused on a square - the one the player just
      // clicked to move. When that square is a registered target, resume the
      // walk from THERE: the player's cursor is where their hand is, and a ring
      // that jumps to the remembered play square (or the top-left corner) sends
      // it somewhere their hand never went. Only when the browser is focused
      // somewhere else (or nowhere) does the remembered square take over.
      const focused =
        document.activeElement instanceof HTMLElement
          ? this.targets.find((t) => t.el === document.activeElement && (t.isHidden === undefined || !t.isHidden()))
          : undefined;
      const resume =
        focused !== undefined
          ? focused
          : this.lastSquare !== null && this.isUsable(this.lastSquare)
            ? this.lastSquare
            : this.visible().find((t) => boardSquareOf(t.el) !== null);
      if (resume === undefined) {
        this.move(dir === "down" || dir === "right" ? 1 : -1);
        return;
      }
      this.land(resume, dir);
      return;
    }
    const neighbour = boardNeighbour(this.cur.el, dir);
    if (neighbour === null) {
      // Not on the board: the linear walk is the honest answer off the grid.
      this.move(dir === "down" || dir === "right" ? 1 : -1);
      return;
    }
    const target = this.targets.find((t) => t.el === neighbour);
    if (target === undefined || !this.isUsable(target)) {
      // The neighbour exists but is not a registered target (should not happen
      // for a board square); fall back rather than paint an unregistered node.
      this.move(dir === "down" || dir === "right" ? 1 : -1);
      return;
    }
    // One step: the neighbour IS the destination. (The cold path above lands on
    // the resume square and steps ONCE from there via `land`; this path has
    // already computed the one step, so it paints it directly.)
    this.paint(target);
    target.el.focus({ preventScroll: true });
    target.el.scrollIntoView({ block: "nearest" });
  }

  /** Land on `t` (the resume square) and walk ONE visual step in `dir` from
   *  there, wrapping at the edge of the board. */
  private land(t: FocusTarget, dir: "up" | "down" | "left" | "right"): void {
    const neighbour = boardNeighbour(t.el, dir);
    const step =
      neighbour !== null ? this.targets.find((x) => x.el === neighbour) : undefined;
    const dest = step !== undefined && this.isUsable(step) ? step : t;
    this.paint(dest);
    dest.el.focus({ preventScroll: true });
    dest.el.scrollIntoView({ block: "nearest" });
  }

  /** A remembered target is still on the page, still registered and visible. */
  private isUsable(t: FocusTarget): boolean {
    if (!t.el.isConnected || !this.targets.includes(t)) {
      return false;
    }
    if (t.isHidden !== undefined && t.isHidden()) {
      return false;
    }
    const wrap = t.el.closest(".moreItems");
    return wrap === null || !wrap.classList.contains("hidden");
  }

  press(): void {
    if (this.cur === null) {
      return;
    }
    const overlay = this.isActiveOverlay();
    this.cur.onActivate();
    // A press inside an overlay that STAYS open (a suggestion list keeps the
    // move bar up, a tip pins inside the help pane) would leave the ring on a
    // node the press just replaced, so the ring steps to the next target. A
    // press that closed the overlay leaves it alone: `focusin` has already
    // moved the ring to whatever the close focused.
    if (overlay && this.isActiveOverlay()) {
      this.move(1);
    }
  }

  openOverlay(name: string, close: () => void): void {
    this.overlays.push({ name, close });
  }

  popOverlay(): void {
    this.overlays.pop();
  }

  /** A named overlay still in the stack, without removing it. */
  overlayNames(): string[] {
    return this.overlays.map((overlay) => overlay.name);
  }

  /** Close the newest visible overlay, leaving hidden registrations alone. */
  closeTopVisibleOverlay(): boolean {
    for (let i = this.overlays.length - 1; i >= 0; i--) {
      const overlay = this.overlays[i];
      const element = byId(overlay.name);
      if (element !== null && !element.classList.contains("hidden") && !isCssHidden(element)) {
        overlay.close();
        return true;
      }
    }
    return false;
  }

  removeOverlay(name: string): void {
    for (let i = this.overlays.length - 1; i >= 0; i--) {
      if (this.overlays[i].name === name) {
        this.overlays.splice(i, 1);
        return;
      }
    }
  }

  /** The open overlays' closers, innermost last: Escape closes the top one. */
  overlayClosers(): (() => void)[] {
    return this.overlays.map((o) => o.close);
  }

  /** Is the focused target an element inside an open overlay? */
  isActiveOverlay(): boolean {
    if (this.overlays.length === 0 || this.cur === null) {
      return false;
    }
    for (const o of this.overlays) {
      const pane = byId(o.name);
      if (pane !== null && pane.contains(this.cur.el)) {
        return true;
      }
    }
    return false;
  }

  current(): FocusTarget | null {
    return this.cur;
  }

  /** Registered whenever real keyboard/mouse/pad activity lands, so the input
   *  modules can clear a stale mode. */
  onAnyActivity(cb: () => void): void {
    this.listeners.push(cb);
  }

  notifyActivity(): void {
    for (const cb of this.listeners) {
      cb();
    }
  }

  /** The ring itself: `data-focus` on the element, kept in DOM order. A board
   *  square the ring lands on is also REMEMBERED (`lastSquare`), even when the
   *  ring is later cleared - a move's cleanup takes the ring off the square
   *  just played, but the memory keeps that square as the resume point for the
   *  next cold direction press. */
  private paint(next: FocusTarget | null): void {
    if (this.cur !== null) {
      this.cur.el.removeAttribute("data-focus");
    }
    this.cur = next;
    if (next !== null) {
      next.el.setAttribute("data-focus", "");
      if (boardSquareOf(next.el) !== null) {
        this.lastSquare = next;
      }
    }
  }

  /** The ring follows whatever the browser focuses: Tab into a control (or a
   *  square) makes THAT the current target, so the next Enter presses it and
   *  the arrows walk from where the player actually is. */
  syncFrom(el: HTMLElement): void {
    if (!el.isConnected) {
      this.paint(null);
      return;
    }
    const t = this.targets.find((x) => x.el === el && (x.isHidden === undefined || !x.isHidden()));
    if (t !== undefined) {
      this.paint(t);
    }
  }

  /** Take the ring off whatever it is on WITHOUT moving the browser's focus -
   *  a move's own cleanup, so the square that was just played does not keep a
   *  ring that reads as "still picked up". The browser, however, keeps its focus
   *  on the square the player just clicked (the move's destination): a click
   *  focuses it before the click handler runs, and the handler does not blur it.
   *  Leaving the cursor cold there would desync it from the browser - a re-click
   *  on that square fires no `focusin` (it is already focused), so the ring would
   *  never come back and a selected square there would show only the green
   *  selection ring. So the cursor re-syncs to wherever the browser actually is:
   *  the ring lands back on the focused square, composed with its mark. */
  clear(): void {
    this.paint(null);
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      this.syncFrom(active);
    }
  }

  /** Remember a board square as the resume point for the next cold direction
   *  press, WITHOUT painting a ring on it: the move's cleanup has just taken
   *  the ring off the square the player played to, and the ring must not come
   *  back (a ring on the played square reads as "still picked up"), but the
   *  square is exactly where the player's attention is - so a direction press
   *  from a cold cursor resumes the walk there instead of the top-left corner.
   *  The element must be a registered, visible target; anything else is
   *  ignored rather than remembered as a stale node. */
  rememberSquare(el: HTMLElement): void {
    const t = this.targets.find((x) => x.el === el && (x.isHidden === undefined || !x.isHidden()));
    if (t !== undefined) {
      this.lastSquare = t;
    }
  }

  /** Forget the resume point: a new board is dealt, so the old play squares
   *  belong to a game this page is no longer showing. */
  forgetSquare(): void {
    this.lastSquare = null;
  }

  /** One `focusin` listener for the whole page; `wireKeys` calls this. */
  wireFollowFocus(): void {
    document.addEventListener("focusin", (ev) => {
      const el = ev.target;
      if (el instanceof HTMLElement) {
        this.syncFrom(el);
      }
    });
  }
}

/** Register every focusable control under `root` (a pane or a form) in DOM
 *  order. Inputs get a real `.focus()` as their activation - which is also what
 *  a focus ring is FOR - buttons and links get `.click()`, so the native
 *  behaviour survives the press. Re-register after a repaint: rows the live
 *  strip or the tables page write are built after this runs. */
export function registerFormControls(focus: FocusCursor, root: HTMLElement | null): void {
  if (root === null) {
    return;
  }
  const els = root.querySelectorAll<HTMLElement>(
    'input, select, textarea, button, summary, a[href], [tabindex], .sq[role="button"]',
  );
  for (const el of Array.from(els)) {
    registerOne(focus, el);
  }
}

function isClosedDetailsControl(el: HTMLElement): boolean {
  const details = el.closest("details");
  return details !== null && !details.open && el !== details.querySelector(":scope > summary");
}

/** CSS-hidden ancestors are not keyboard targets. Opacity is deliberately not
 * included: the 64 DOM squares stay transparent in 3D but remain the accessible
 * keyboard/gamepad/screen-reader surface over the canvas. */
function isCssHidden(el: HTMLElement): boolean {
  if (typeof getComputedStyle !== "function") return false;
  for (let current: HTMLElement | null = el; current !== null; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
      return true;
    }
  }
  return false;
}
function registerOne(focus: FocusCursor, el: HTMLElement): void {
  const label = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? el.id;
  focus.register({
    el,
    label,
    isHidden: () => el.closest(".hidden") !== null || isClosedDetailsControl(el) || isCssHidden(el),
    onActivate: () => {
      if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
        el.focus();
      } else {
        el.click();
      }
    },
  });
}

/** Register one control explicitly: squares (they are divs, so the walker's
 *  `.sq` selector would catch them, but the label is the square's name),
 *  promotion-picker buttons (rebuilt per open), and anything else built at
 *  run time. Idempotent by element. */
export function registerSquare(focus: FocusCursor, el: HTMLElement, label: string, onActivate: () => void): void {
  focus.register({
    el,
    label,
    onActivate,
    isHidden: () => el.closest(".hidden") !== null || isClosedDetailsControl(el) || isCssHidden(el),
  });
}

/** The promotion picker's own registration: five buttons rebuilt per open. */
export function registerPickerButtons(
  focus: FocusCursor,
  buttons: HTMLElement[],
): FocusTarget[] {
  const out: FocusTarget[] = [];
  for (const el of buttons) {
    const t: FocusTarget = {
      el,
      label: el.getAttribute("aria-label") ?? "pick",
      onActivate: () => el.click(),
      isHidden: () => el.closest(".hidden") !== null || isClosedDetailsControl(el) || isCssHidden(el),
    };
    focus.register(t);
    out.push(t);
  }
  return out;
}
