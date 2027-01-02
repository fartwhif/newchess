import { FocusCursor, registerFormControls } from "./a11y.js";
import { byId, replaceText, show } from "./display.js";
import { setDoorStatus as setDoorStatusFromConsole } from "./door.js";
import { tableOf, type Projection } from "./types.js";

interface OriginalLocation {
  element: HTMLElement;
  marker: Comment;
}

const RELOCATIONS: Record<string, string> = {
  board3d: "consoleScene",
  promotionPicker: "consoleUI",
  sidePanel: "consoleGameContent",
  viewControls: "consoleToolsContent",
  watchControls: "consoleToolsContent",
  autoRow: "consoleToolsContent",
  utilRow: "consoleToolsContent",
  historyPanel: "consoleReplayContent",
  sharePanel: "consoleShareContent",
  moveBar: "consoleMoveContent",
  flowPane: "consoleUI",
  doorPane: "consoleUI",
  newPane: "consoleUI",
  doorStatus: "consoleUI",
  tablesPane: "consoleUI",
  lobbyPane: "consoleUI",
  helpPane: "consoleUI",
  scanPane: "consoleUI",
};
const PANELS = ["consoleGamePanel", "consoleToolsPanel", "consoleMovePanel", "consoleReplayPanel", "consoleSharePanel"];
const PANE_IDS = ["doorPane", "newPane", "tablesPane", "lobbyPane", "appPane", "flowPane", "doorStatus"];
const SETUP_PANES = ["doorPane", "newPane", "tablesPane", "lobbyPane", "flowPane"];

interface ConsoleActions {
  classic(): void;
  menu(): void;
  move(): void;
  closeMove(): void;
  flip(): void;
  replay(open: boolean): void;
  share(open: boolean): void;
  help(): void;
  fullscreen(): void;
  mute(): void;
}

/** Layout only. Existing controllers keep ownership of every game action. */
export class Console3D {
  private readonly originals = new Map<string, OriginalLocation>();
  private readonly focus: FocusCursor;
  private readonly actions: ConsoleActions;
  private active = false;
  private readonly paneVisibility = new Map<string, boolean>();
  private hasProjection = false;

  constructor(focus: FocusCursor, actions: ConsoleActions) {
    this.focus = focus;
    this.actions = actions;
    this.wire();
  }

  private wire(): void {
    on("btnConsoleMenu", () => {
      this.close();
      this.actions.menu();
    });
    on("btnConsoleGame", () => this.toggle("consoleGamePanel"));
    on("btnConsoleTools", () => this.toggle("consoleToolsPanel"));
    on("btnConsoleCloseGame", () => this.close());
    on("btnConsoleCloseTools", () => this.close());
    on("btnConsoleCloseMove", () => this.close());
    on("btnConsoleCloseReplay", () => this.close());
    on("btnConsoleCloseShare", () => this.close());
    on("btnConsoleScrim", () => this.close());
    on("btnConsoleClassic", () => {
      this.close();
      this.actions.classic();
    });
    on("btnConsoleMove", () => this.move());
    on("btnConsoleFlip", () => this.flip());
    on("btnConsoleReplay", () => this.openReplay());
    on("btnConsoleShare", () => this.openShare());
    on("btnConsoleHelp", () => this.help());
    on("btnConsoleFullscreen", () => this.fullscreen());
    on("btnConsoleMute", () => this.mute());
    on("btnHistory", (event) => {
      if (!this.active) return;
      event.stopImmediatePropagation();
      this.openReplay();
    }, true);
    on("btnShare", (event) => {
      if (!this.active) return;
      event.stopImmediatePropagation();
      this.openShare();
    }, true);
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    if (active) {
      this.paneVisibility.clear();
      this.hasProjection = false;
      for (const id of PANE_IDS) {
        const element = byId(id);
        if (element) this.paneVisibility.set(id, element.classList.contains("hidden"));
      }
    }
    this.active = active;
    document.body.classList.toggle("console-active", active);
    show("consoleUI", active);
    if (active) {
      this.enter();
      this.hidePanels();
      show("btnConsoleMenu", true);
      show("btnConsoleTools", true);
      show("btnConsoleGame", false);
      show("btnConsoleHelp", true);
      show("btnConsoleFullscreen", true);
      replaceText(byId("consoleStatus"), "Choose a game");
      this.registerControls();
    } else {
      this.hidePanels();
      this.closeMoveBar();
      this.exit();
    }
  }

  render(projection: Projection): void {
    if (!this.active) return;
    this.hasProjection = true;
    const table = tableOf(projection);
    const seated = projection.myRole === "player" && (projection.mySeat === 0 || projection.mySeat === 1);
    replaceText(byId("consoleStatus"), seated ? projection.status || table.name : table.name);
    show("btnConsoleMove", seated);
    show("btnConsoleFlip", seated || projection.myRole === "watcher");
    show("btnConsoleReplay", true);
    show("btnConsoleShare", true);
    show("btnConsoleHelp", true);
    show("btnConsoleFullscreen", true);
    // Watchers cannot move or rematch, but the Game panel is still their route
    // to the headline, status and completed-game result without the flow modal.
    show("btnConsoleGame", seated || projection.myRole === "watcher");
    this.registerControls();
  }

  move(): void {
    this.open("consoleMovePanel", true);
    this.actions.move();
  }

  flip(): void {
    this.close();
    this.actions.flip();
  }

  openReplay(): void {
    if (!this.active) return;
    const open = byId("consoleReplayPanel")?.classList.contains("hidden") ?? true;
    this.actions.replay(open);
    if (open) this.open("consoleReplayPanel");
    else this.hidePanels();
  }

  openShare(): void {
    if (!this.active) return;
    const open = byId("consoleSharePanel")?.classList.contains("hidden") ?? true;
    this.actions.share(open);
    if (open) this.open("consoleSharePanel");
    else this.hidePanels();
  }

  help(): void {
    this.close();
    this.actions.help();
  }

  fullscreen(): void {
    this.close();
    this.actions.fullscreen();
  }

  setupStatus(message: string, kind: "error" | "info"): void {
    if (this.active) setDoorStatusFromConsole(message, kind);
  }

  mute(): void {
    this.close();
    this.actions.mute();
  }

  close(): void {
    this.hidePanels();
    this.closeMoveBar();
  }

  private enter(): void {
    if (this.originals.size > 0) return;
    for (const [id, targetId] of Object.entries(RELOCATIONS)) {
      const element = byId(id);
      const target = byId(targetId);
      if (!(element instanceof HTMLElement) || !target || !element.parentNode) continue;
      const marker = document.createComment(id);
      element.parentNode.insertBefore(marker, element);
      this.originals.set(id, { element, marker });
      target.appendChild(element);
    }
  }

  private exit(): void {
    // The entry snapshot predates a game or setup screen opened in 3D. Capture
    // the visible console panes before moving them back to their 2D parents.
    // With no game or setup screen, keep the original pre-3D door/menu state.
    const setupVisible = SETUP_PANES.some((id) => {
      const element = byId(id);
      return element !== null && !element.classList.contains("hidden");
    });
    if (this.hasProjection || setupVisible) {
      for (const id of PANE_IDS) {
        const element = byId(id);
        if (element) this.paneVisibility.set(id, element.classList.contains("hidden"));
      }
    }
    this.hasProjection = false;
    for (const original of [...this.originals.values()].reverse()) {
      original.marker.parentNode?.replaceChild(original.element, original.marker);
    }
    this.originals.clear();
    for (const [id, hidden] of this.paneVisibility) show(id, !hidden);
    this.paneVisibility.clear();
    this.registerControls();
  }

  private registerControls(): void {
    registerFormControls(this.focus, byId("consoleUI"));
  }

  private toggle(id: string): void {
    if (byId(id)?.classList.contains("hidden")) this.open(id);
    else this.close();
  }

  private open(id: string, keepMoveBar = false): void {
    if (!keepMoveBar) this.closeMoveBar();
    this.hidePanels();
    show(id, true);
    show("btnConsoleScrim", true);
    this.registerControls();
    const first = byId(id)?.querySelector<HTMLElement>("button, input, select, a[href]");
    first?.focus({ preventScroll: true });
  }

  private closeMoveBar(): void {
    const moveBar = byId("moveBar");
    if (moveBar && !moveBar.classList.contains("hidden")) this.actions.closeMove();
  }

  private hidePanels(): void {
    for (const id of PANELS) show(id, false);
    show("btnConsoleScrim", false);
  }

}

function on(id: string, fn: (event: Event) => void, capture = false): void {
  byId(id)?.addEventListener("click", fn, capture);
}
