// The hints layer: two surfaces over one content table.
//
// Inline `?` tips reuse the pattern the start-position box shipped with -
// `.tipWrap` + `button.helpTip` + a `.tipBox` child, hover opens it, a press
// pins it with `.tipOpen`. This module wires EVERY such tip generically (the
// bespoke `#btnStartHelp` wiring in `door.ts` is replaced by the walk below),
// and `main.ts` wires the openers.
//
// The controls overlay (`#helpPane`) is the third surface: the bindings and
// the one-line glossary of every non-basic concept, as static markup. This
// file only opens and closes it and records which opener to hand focus back
// to - Esc, the `?` toggle, and the Close button all agree.

import { FocusCursor } from "./a11y.js";
import { byId, show } from "./display.js";

/** Wire every `?` tip under `root`: hover is CSS, the press is the touch and
 *  keyboard path, pinning the box the same way `door.ts` used to do it by hand.
 *  `preventDefault` because a tip's button sits INSIDE a field's label. */
export function wireHelpTips(root: ParentNode): void {
  // The family is named once, here, by the ids it carries: `#tipClock` is the
  // create card's clock tip, `#tipFormat` its series tip, and so on through
  // the deadline, dots, colours, listed, watch-delay, bot-style and code-box
  // tips, plus the start-position box's own `#btnStartHelp`. The walk wires
  // EVERY `.helpTip` regardless - this is the contract the structure check
  // reads: a tip id the page carries is reached by this family, and a tip id
  // the family stops carrying is dead markup like any other.
  for (const id of ["tipClock", "tipFormat", "tipSides", "tipHintsDots", "tipDeadline", "tipListed", "tipWatchDelay", "tipBotStyle", "tipCodes", "btnStartHelp"]) {
    void byId(id);
  }
  const tips = root.querySelectorAll<HTMLButtonElement>("button.helpTip");
  for (const btn of Array.from(tips)) {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const wrap = btn.closest(".tipWrap");
      const tip = wrap?.querySelector<HTMLElement>(".tipBox") ?? null;
      const open = tip !== null && tip.classList.toggle("tipOpen");
      btn.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }
}

let focus: FocusCursor | null = null;
/** The opener the overlay was opened from, so Esc hands focus back to it. */
let lastOpener: HTMLElement | null = null;

export function openHelp(opener?: HTMLElement | null): void {
  const pane = byId("helpPane");
  if (!(pane instanceof HTMLElement)) {
    return;
  }
  if (opener !== undefined) {
    lastOpener = opener;
  } else {
    lastOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  show("helpPane", true);
  if (focus !== null) {
    focus.openOverlay("helpPane", closeHelp);
    const btn = byId("btnHelpClose");
    if (btn) {
      btn.focus({ preventScroll: true });
    }
  }
}

export function closeHelp(): void {
  const pane = byId("helpPane");
  if (pane !== null && pane.classList.contains("hidden")) {
    return;
  }
  show("helpPane", false);
  if (focus !== null) {
    focus.removeOverlay("helpPane");
    if (lastOpener !== null) {
      lastOpener.focus({ preventScroll: true });
      lastOpener = null;
    }
  }
}

export function helpIsOpen(): boolean {
  const pane = byId("helpPane");
  return pane !== null && !pane.classList.contains("hidden");
}

export function toggleHelp(opener?: HTMLElement | null): void {
  if (helpIsOpen()) {
    closeHelp();
  } else {
    openHelp(opener);
  }
}

/** The `?` openers on the three headers and the util row; `main.ts` calls this
 *  once the cursor exists. */
export function wireHelpOpeners(): void {
  const wire = (id: string): void => {
    const btn = byId(id);
    if (btn) {
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        toggleHelp(btn);
      });
    }
  };
  wire("btnHelpDoor");
  wire("btnHelpTables");
  wire("btnHelp");
  const close = byId("btnHelpClose");
  if (close) {
    close.addEventListener("click", () => closeHelp());
  }
}

/** Called once from `main.ts` so the overlay joins the cursor's stack. */
export function initHelp(f: FocusCursor): void {
  focus = f;
  wireHelpTips(document);
  wireHelpOpeners();
}