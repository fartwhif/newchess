// The front door: one box, one verb, and a preview before anything is spent.
//
// The door's job is to make a pasted code safe. Three things happen in order.
//
// (1) The string is verified locally (`codes.ts`), before any request. A wrong
//     length or a character outside the alphabet is answerable from the string
//     alone; saying "that is a typo" costs nothing, whereas asking the server costs
//     a round trip and a rate-limit token - and the two failures read to a human as
//     different problems.
//
// (2) `POST /api/resolve` previews the code: what table it points at, who is in it,
//     what format, how long it lives, whether it is a door at all. The preview is
//     side-effect free, so showing it cannot spend anything.
//
// (3) Only then does the one spend-once verb run (`enter`, or `create` for a new
//     table), and only when the player has said who they are. A resume or watch code
//     needs no name; an invite needs one exactly when the seat is still empty, and
//     the preview is what says whether it is.
//
// The failure classes the door must tell apart are the server's own codes:
// `typo`/`length`/`alphabet` (the string is wrong), `claimed` (somebody got there
// first), `expired` (the table aged out), `rotated` and `revoked` (that credential
// was reissued), `unknown` (nothing ever issued it). Collapsing `typo` into
// `unknown` is what makes a mistyped paste look like a dead invitation, so the door
// keeps them apart on purpose.
import { createTable, enterCode, isApiError, resolveCode } from "./cmd.js";
import { decodeAnyCode, explainCode, groupCode } from "./codes.js";
import { byId, clear, make, replaceText, show } from "./display.js";
import { openScanner } from "./scanner.js";
import { LISTED_LINE, LiveStrip } from "./live.js";
import { suggestNamePermutation, type NamePermutation } from "./names.js";
import { StartBuilder } from "./startbuilder.js";
import { asStyle } from "./personality.js";
import { decodeSession, describePace, type Preview } from "./types.js";

export interface DoorResult {
  /** The canonical code that got this tab in, or null when it created the table. */
  code: string | null;
  /** What this tab holds now, which decides what it may store and nag about. */
  kind: "resume" | "watch";
  session: Record<string, unknown>;
  /** The opponent chosen on Play vs bot, absent for every other entry path. */
  bot?: { name: string; seed: number; style: string; llamaDifficulty: string };
}

export interface DoorHooks {
  onEnter(result: DoorResult): void;
  onStatus(message: string, kind: "error" | "info"): void;
  onNamePermutation?(permutation: NamePermutation): void;
  onTableNameChange?(name: string): void;
}

/**
 * The refusal for a new table with no player name, spelled exactly as `actors.ts`
 * spells the server's own: the door answers this one locally (an empty box is
 * answerable from the box), and a player who gets past the local check with a name
 * that clamps to nothing must not meet a different sentence for the same problem.
 * It names the box by its label - "your name", the one above the table-name box -
 * because the card prefills the TABLE name and used to answer this with a sentence
 * about a table, which landed on the one box the visitor had found filled in.
 * `scripts/verify.sh` §4 compares this literal with the server's answer.
 */
const NO_PLAYER_NAME = "set your player name - the table name is optional";

/** The sentences the door shows for the server's failure names. */
function doorMessage(code: string, message: string): string {
  switch (code) {
    case "claimed":
      return "already claimed - whoever opened that invite first is sitting in that seat";
    case "expired":
      return "expired - that table has aged out; a table lives until 30 days after its last move";
    case "rotated":
      return "that code has been rotated - a new link was issued for it and this one is retired";
    case "revoked":
      return "that invite was rotated - ask for a new link";
    case "unknown":
    case "unknown_table":
      return "no table has ever issued that code - check the characters, or ask for a fresh link";
    default:
      // `bad_name` deliberately falls through: the server has two refusals here and
      // they name different boxes (a create wants the player's name, an enter onto
      // an empty seat wants the name of the player sitting down), and relabelling
      // both with one sentence is what made a full table-name box look at fault.
      return message;
  }
}

export class Door {
  private readonly previewBox: HTMLElement;
  private readonly hooks: DoorHooks;
  private busy = false;
  /** The door's live list, read once per door opening and again on *refresh*.
   *  Public so the page's interface layer can hook its repaints for focus. */
  readonly live: LiveStrip;
  private nameTyped = false;
  /** The exact name this file last wrote there; "" before the first suggestion. */
  private suggestedTableName = "";
  private botMode = false;

  constructor(hooks: DoorHooks) {
    this.hooks = hooks;
    this.previewBox = mustGet("doorPreview");
    // The live strip belongs to the door pane and is read by the door, because it
    // is the door's third face: not "paste a code" and not "make a table", but
    // "there are tables you could be watching and nobody gave you their link".
    this.live = new LiveStrip();
    const form = byId("doorForm");
    if (form) {
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        void this.previewThenWait(hooks);
      });
    }
    const create = byId("createForm");
    if (create) {
      create.addEventListener("submit", (ev) => {
        ev.preventDefault();
        void this.create(hooks);
      });
    }
    on("btnNewTable", () => {
      this.show("new", "friend");
    });
    on("btnDoorBack", () => {
      this.show("door");
    });
    // The format select decides whether a length field is part of the form, and the
    // clock checkbox whether the minutes field is, so both are wired, not guessed at
    // submit time.
    const format = byId("inpFormat");
    if (format) {
      format.addEventListener("change", () => {
        const value = format instanceof HTMLSelectElement ? format.value : "";
        const needs = value === "bestOf" || value === "playN";
        show("seriesLenRow", needs);
        const len = byId("inpSeriesLen");
        if (needs && len instanceof HTMLInputElement && !len.value) {
          len.value = "3";
        }
      });
    }
    const botStyle = byId("inpBotStyle");
    if (botStyle instanceof HTMLSelectElement) {
      botStyle.addEventListener("change", () => {
        show("llamaDifficultyRow", asStyle(botStyle.value) === "chessLlama");
      });
    }
    const clock = byId("inpClock");
    if (clock) {
      clock.addEventListener("change", () => {
        show("clockRows", clock instanceof HTMLInputElement && clock.checked === true);
      });
    }
    // The table-name box is never left blank: a suggestion goes in when the card
    // opens, and *shuffle* mints another. The listener is what keeps a suggestion
    // from landing on top of a name the player is typing.
    const tableName = byId("inpTableName");
    if (tableName instanceof HTMLInputElement) {
      tableName.addEventListener("input", () => {
        this.nameTyped = true;
        this.hooks.onTableNameChange?.(tableName.value);
      });
    }
    on("btnShuffleName", () => {
      this.suggestTableName(true);
    });
    // The builder's tiny door. Its own module owns the board, the palette and
    // the box write, and wires itself in its constructor; the door only hands
    // it the pane id, because the box the builder edits (#inpStart) is already
    // this file's read-on-submit and the whole contract is that the builder
    // never has a second copy of the truth. No field: nothing else in this
    // file touches it after construction.
    new StartBuilder("startBuilderPane");
    // The door's `?` tips are wired generically by `wireHelpTips`, which
    // `initHelp` runs once for the whole page (the door's and the app's tips
    // alike). Wiring them a second time here would put TWO listeners on every
    // tip button, and one press would toggle the pin on and straight back off.

    // The door's play and code verbs. Each is a plain button with its own pane
    // or navigation; main.ts wires quick match.
    on("btnPlayFriend", () => {
      this.show("new", "friend");
    });
    on("btnPlayBot", () => {
      this.show("new", "bot");
    });
    on("btnJoinCode", () => {
      focusField("inpCode");
    });
    on("btnWatchLive", () => {
      // The strip on the door is a headline; the directory is where the browse
      // happens, and the verb's job is to take you there - a navigation the
      // browser does, like every other row on the strip. The focus-first-row
      // hook goes with the old "focus the strip" behaviour; the tables page
      // reads the directory itself when it opens.
      location.assign("/tables");
    });
    // The code box's two tools: paste from the clipboard (with the focus-and-
    // say-so fallback a denied clipboard read leaves), and the QR scanner, which
    // fills the same box through the same grouped form a paste lands in.
    on("btnPasteCode", () => {
      void this.pasteCode();
    });
    on("btnScanCode", () => {
      openScanner((code) => this.setCode(code));
    });
  }

  /** Which face of the door is up, and which opponent the new-table form uses. */
  show(which: "door" | "new", mode: "friend" | "bot" = "friend"): void {
    show("doorPane", which === "door");
    show("newPane", which === "new");
    this.setGameMode(which === "new" ? mode : "friend");
    clear(this.previewBox);
    show("doorPreview", false);
    // Every tip pinned open by a press is closed whenever the face switches:
    // its pane is hidden with it, and coming back should show the card as
    // shipped.
    for (const tip of Array.from(document.querySelectorAll(".tipOpen"))) {
      tip.classList.remove("tipOpen");
    }
    for (const btn of Array.from(document.querySelectorAll('button.helpTip[aria-expanded="true"]'))) {
      btn.setAttribute("aria-expanded", "false");
    }
    const input = byId("inpCode");
    if (which === "door" && input instanceof HTMLInputElement) {
      input.focus();
    }
    if (which === "new") {
      this.suggestTableName(false);
      // The card opens as shipped: the more-options disclosure collapsed, so a
      // visitor meets the seven knobs a table is made of, not twelve.
      const more = byId("createMore");
      if (more instanceof HTMLDetailsElement) {
        more.open = false;
      }
      return;
    }
    // The list is read here, and nowhere else, because this is the one moment the
    // strip is on screen and worth its one request. No timer: `show("door")` also
    // runs on a resume that bounced back to the door and on *back*, which is as
    // fresh as a visitor needs and is not a poll.
    this.live.open();
  }

  private setGameMode(mode: "friend" | "bot"): void {
    this.botMode = mode === "bot";
    show("botSetup", this.botMode);
    const style = byId("inpBotStyle");
    show(
      "llamaDifficultyRow",
      this.botMode && style instanceof HTMLSelectElement && asStyle(style.value) === "chessLlama",
    );
  }

  /**
   * Put a fresh table name in the box, unless the player is using it.
   *
   * `force` is the *shuffle* press: it replaces whatever is there, because that is
   * what asking for another name means. Without it the rule is "the box still says
   * what we wrote (or nothing)": `show("new")` also runs after *back*, so coming
   * back to the card remints the suggestion but never throws away a name somebody
   * typed and then backed out of.
   */
  private suggestTableName(force: boolean): void {
    const el = byId("inpTableName");
    if (!(el instanceof HTMLInputElement)) {
      return;
    }
    if (!force && (this.nameTyped || el.value !== this.suggestedTableName)) {
      return;
    }
    const permutation = suggestNamePermutation();
    this.suggestedTableName = permutation.name;
    this.nameTyped = false;
    el.value = this.suggestedTableName;
    this.hooks.onNamePermutation?.(permutation);
    this.hooks.onTableNameChange?.(permutation.name);
  }

  /** Put a code in the box (a fragment link brought one) without entering it. */
  setCode(code: string): void {
    const input = byId("inpCode");
    if (input instanceof HTMLInputElement) {
      input.value = groupCode(code);
    }
  }

  /** *Paste*: the clipboard's text into the code box, grouped the way a typed
   * one is. A denied clipboard read (an insecure page, a withheld permission)
   * is not a failure to handle: the box takes the focus and the status line
   * says what to press, because the paste is one keystroke from the cursor. */
  private async pasteCode(): Promise<void> {
    const input = byId("inpCode");
    if (!(input instanceof HTMLInputElement)) {
      return;
    }
    try {
      if (navigator.clipboard && window.isSecureContext) {
        const text = await navigator.clipboard.readText();
        if (text.trim() !== "") {
          input.value = groupCode(text.trim());
          input.focus();
          setDoorStatus("", "info");
          return;
        }
      }
    } catch {
      // Denied or unavailable: fall through to the focus-and-say-so path.
    }
    input.focus();
    setDoorStatus("press Ctrl+V to paste", "info");
  }

  /**
   * Verify locally, then preview, then wait for the player's verb. Split out so
   * `main.ts` can run the same sequence for a fragment link, where the code arrives
   * from the URL instead of from the box.
   */
  async previewThenWait(hooks: DoorHooks): Promise<void> {
    const input = byId("inpCode");
    const raw = input instanceof HTMLInputElement ? input.value : "";
    const explained = explainCode(raw);
    if (explained) {
      // Never sent to the server: the string itself says it is wrong, and the
      // server would only agree more expensively.
      hooks.onStatus(explained.message, "error");
      clear(this.previewBox);
      show("doorPreview", false);
      return;
    }
    const canon = decodeAnyCode(raw);
    if (!canon.ok) {
      return;
    }
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const res = await resolveCode(canon.canon);
      if (isApiError(res)) {
        hooks.onStatus(doorMessage(res.code, res.message), "error");
        clear(this.previewBox);
        show("doorPreview", false);
        return;
      }
      const preview = res.preview as Preview | undefined;
      if (!preview) {
        hooks.onStatus("the server answered the preview with nothing to show", "error");
        return;
      }
      this.paintPreview(preview, canon.canon, hooks);
    } finally {
      this.busy = false;
    }
  }

  /** The code the preview currently on screen belongs to. */
  private previewedCanon = "";

  private paintPreview(preview: Preview, canon: string, hooks: DoorHooks): void {
    clear(this.previewBox);
    this.previewedCanon = canon;
    const open = preview.seatNames.map((n) => n ?? "(open seat)");
    const lines: string[] = [];
    if (preview.kind === "watch") {
      lines.push(preview.headline);
      lines.push(`${open[0]} vs ${open[1]} - ${describeSeries(preview)}`);
      lines.push("a watch link opens the board live and asks for nothing - no name, no seat, nothing spent");
    } else if (preview.kind === "invite" || preview.kind === "join") {
      const seat = preview.seat === 0 ? "A" : preview.seat === 1 ? "B" : "one";
      lines.push(`${preview.seatNames[0] ?? "A player"} invited you to seat ${seat}`);
      lines.push(`${describeSeries(preview)} - the table is kept ${preview.expiresInDays} more days after the last move`);
      lines.push("sitting down gives you your own resume code - that is the one to keep");
    } else {
      lines.push(preview.headline);
      lines.push(`${describeSeries(preview)} - the table is kept ${preview.expiresInDays} more days after the last move`);
      lines.push("this is a resume code: it takes the seat it belongs to");
    }
    // A handicap is news, so it gets its own line rather than riding inside the
    // series description: an invitee is about to sit into a table whose setup may
    // hide their own move dots, and this preview is their last look before they
    // spend the code.
    const handicap = describeHandicap(preview);
    if (handicap !== null) {
      lines.push(handicap);
    }
    // A pasted start position is news for the same reason a handicap is: it changes
    // what the game IS, and this preview is the last look before the code is spent.
    // The standard start gets no line, because "the usual chess start" is not worth
    // saying about every table on the page.
    const startLine = describeStart(preview);
    if (startLine !== null) {
      lines.push(startLine);
    }
    // Hidden information is news for the same reason, and it comes from the preview
    // (`hides`), not from this file knowing which variant names mean fog: the module
    // declares that it hides, the preview reports that, and a door that guessed from
    // the variant string would show a dark table as an ordinary one the day a second
    // hiding variant appeared.
    if (preview.hides === true) {
      lines.push("hidden information - you see only what your pieces can see");
    }
    // Whether the table is already findable without this code is news about the
    // table, not about the code: an invite into a listed table points at a game
    // anybody could have found from the door anyway, and that is worth knowing
    // before you treat the link as a secret. The words are the live module's own,
    // so the preview and the organizer's checkbox cannot phrase one state twice.
    if (preview.listed === true) {
      lines.push(LISTED_LINE);
    }
    for (const line of lines) {
      this.previewBox.appendChild(make("p", "previewLine", line));
    }

    const actions = make("div", "previewActions");
    const seatTaken = preview.seatNames[preview.seat ?? 0] !== null;
    if (preview.myRole === "player" && !seatTaken) {
      // The seat is empty, so a name is needed, and this is the only moment the
      // door asks for one: an occupied resume code is the same person coming back.
      const label = make("label", "field", "your name");
      const name = document.createElement("input");
      name.id = "inpName";
      name.className = "inp";
      name.maxLength = 48;
      name.autocomplete = "name";
      label.appendChild(name);
      actions.appendChild(label);
    }
    const go = make("button", "btn primary", preview.myRole === "watcher" ? "Watch the game" : "Sit down and play");
    go.type = "button";
    go.addEventListener("click", () => {
      const nameInput = byId("inpName");
      const name = nameInput instanceof HTMLInputElement ? nameInput.value.trim() : "";
      void this.enter(this.previewedCanon, name || undefined, hooks);
    });
    actions.appendChild(go);
    this.previewBox.appendChild(actions);
    show("doorPreview", true);
    const focus = byId("inpName");
    if (focus instanceof HTMLInputElement) {
      focus.focus();
      focus.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          go.click();
        }
      });
    }
  }

  /** The one spend-once request. `main.ts` calls this too, for a fragment link. */
  async enter(canon: string, name: string | undefined, hooks: DoorHooks): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const res = await enterCode(canon, name);
      if (isApiError(res)) {
        hooks.onStatus(doorMessage(res.code, res.message), "error");
        return;
      }
      const session = decodeSession(res);
      if (!session) {
        hooks.onStatus("the server let that code in but sent no session back", "error");
        return;
      }
      // A watch code opens a view; anything else this tab now holds is a seat's
      // credential, which is what the storage and the leave-nag are about.
      hooks.onEnter({ code: canon, kind: session.role === "watcher" ? "watch" : "resume", session: res });
    } finally {
      this.busy = false;
    }
  }

  /** *New table*: the door's other verb, and the only entry that needs no code. */
  private async create(hooks: DoorHooks): Promise<void> {
    if (this.busy) {
      return;
    }
    const value = (id: string): string => {
      const el = byId(id);
      return el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.value : "";
    };
    const name = value("inpMyName").trim();
    if (!name) {
      // Answered from the box, so no request and no rate-limit token - the same
      // rule that keeps a mistyped paste off the wire. The sentence is the server's
      // own wording, and the cursor goes to the box that is actually empty, so the
      // full TABLE-name box cannot take the blame for it.
      hooks.onStatus(NO_PLAYER_NAME, "error");
      focusField("inpMyName");
      return;
    }
    const format = value("inpFormat") || "single";
    const seriesLen = format === "single" ? 1 : Math.max(1, Math.trunc(Number(value("inpSeriesLen")) || 1));
    const clockEl = byId("inpClock");
    // The bank and the deadline are two independent settings that land in one field: the
    // minutes box counts only when its checkbox is on, the deadline box counts whenever
    // it holds a number, and a table with neither sends no pace at all. Nothing here
    // clamps the deadline to the box's own min/max, because the server owns the range and
    // its refusal is the sentence that reaches the door status line.
    const pace: { wMs?: number; bMs?: number; perMoveMs?: number } = {};
    if (clockEl instanceof HTMLInputElement && clockEl.checked) {
      const minutes = Math.max(1, Math.trunc(Number(value("inpClockMinutes")) || 10));
      pace.wMs = minutes * 60_000;
      pace.bMs = minutes * 60_000;
    }
    const deadlineMinutes = Math.trunc(Number(value("inpMoveDeadline")) || 0);
    if (deadlineMinutes > 0) {
      pace.perMoveMs = deadlineMinutes * 60_000;
    }
    const clock = pace.wMs !== undefined || pace.perMoveMs !== undefined ? pace : null;
    // The per-seat knobs, read as checkbox state in the order the boxes sit in the
    // form: `[this seat, the other seat]`. A seat's dots are on unless its box was
    // unchecked - the same rule the server reads the body by (`hintsOf` in
    // `src/actors.ts`), so a form and an API body cannot mean different things.
    const checked = (id: string): boolean => {
      const el = byId(id);
      return el instanceof HTMLInputElement ? el.checked !== false : true;
    };
    const hints: [boolean, boolean] = [checked("inpHintMe"), checked("inpHintOther")];
    // Blank means "the standard start", and it travels as an omitted field rather than
    // as something the server has to recognize as empty: the validator's whole job is
    // answering what a pasted FEN means, and an empty string is a string it would have
    // to refuse. Trimming is the paste's trailing newline, not an edit of the position.
    const start = value("inpStart").trim();
    const variant = value("inpVariant") || "chess:standard";
    const [game, variantName] = variant.includes(":") ? variant.split(":") : ["chess", variant];
    const bot = this.botMode
      ? {
          name: value("inpBotName").trim() || "Auto",
          seed: seedFrom(value("inpSeed")),
          style: value("inpBotStyle") || "chessLlama",
          llamaDifficulty: value("inpLlamaDifficulty") || "intermediate",
        }
      : undefined;
    this.busy = true;
    try {
      const res = await createTable({
        game,
        variant: variantName || "standard",
        format,
        seriesLen,
        sides: value("inpSides") || "alternate",
        clock,
        name,
        tableName: value("inpTableName").trim() || undefined,
        hints,
        ...(start ? { start } : {}),
      });
      if (isApiError(res)) {
        hooks.onStatus(doorMessage(res.code, res.message), "error");
        return;
      }
      hooks.onEnter({ code: null, kind: "resume", session: res, ...(bot ? { bot } : {}) });
    } finally {
      this.busy = false;
    }
  }
}

function describeSeries(preview: Preview): string {
  const format =
    preview.format === "single"
      ? "one game"
      : preview.format === "bestOf"
        ? `best of ${preview.seriesLen}`
        : `play ${preview.seriesLen} games`;
  const sides =
    preview.sides === "alternate"
      ? "colours alternate"
      : preview.sides === "random"
        ? "colours drawn at random"
        : "fixed colours";
  return `${format} - ${sides} - ${describePace(preview.clocks)}`;
}

/**
 * What the per-seat display knobs say about this table, or null when they say
 * nothing a visitor needs to hear (both seats keep their dots, which is every
 * table's setup before the knob existed).
 *
 * Seat A/B are the labels the rest of the preview uses. When the seat this code
 * leads to is the blind one, the sentence says "you", because what an invitee
 * needs to know is whether THEIR board will be bare.
 */
function describeHandicap(preview: Preview): string | null {
  const hints = Array.isArray(preview.hints) ? preview.hints : [];
  const blind = [0, 1].filter((seat) => hints[seat] === false);
  if (blind.length === 0) {
    return null;
  }
  const mine = preview.seat === 0 || preview.seat === 1 ? preview.seat : null;
  const label = (seat: number): string => `seat ${seat === 0 ? "A" : "B"}`;
  if (mine !== null && blind.includes(mine)) {
    const others = blind.filter((seat) => seat !== mine).map(label);
    const stillSee = others.length > 0 ? ` - ${others.join(" and ")} still sees them` : "";
    return `you will play without the legal move dots${stillSee} - that is how this table was set up`;
  }
  const names = blind.map(label);
  return `${names.join(" and ")} play${names.length === 1 ? "s" : ""} without the legal move dots - that is how this table was set up`;
}

/**
 * The one line a pasted start position deserves on the preview, or null when this
 * table starts where chess starts.
 *
 * The test is the server's own: `start` is the normalized FEN, or null for the
 * standard start. The door never parses the FEN to work out whether it is the
 * standard one, because that question has a right answer only in the validator
 * that owns the position, and a preview that disagreed with the create call about
 * it would promise one game and deliver another.
 */
function describeStart(preview: Preview): string | null {
  return typeof preview.start === "string" && preview.start !== ""
    ? "starts from a position you pasted, not the standard one"
    : null;
}

function seedFrom(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") return Math.floor(Math.random() * 4294967296);
  const asNumber = Number(trimmed);
  if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber <= 4294967295) return asNumber >>> 0;
  let h = 2166136261;
  for (const ch of trimmed) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function on(id: string, fn: () => void): void {
  const el = byId(id);
  if (el) {
    el.addEventListener("click", fn);
  }
}

/** Put the cursor in a box the player has to fix; a missing box is not an error. */
function focusField(id: string): void {
  const el = byId(id);
  if (el instanceof HTMLInputElement) {
    el.focus();
  }
}

function mustGet(id: string): HTMLElement {
  const el = byId(id);
  if (!el) {
    throw new Error(`the page has no #${id}`);
  }
  return el;
}

/** The door's one visible status line, which both faces share. */
export function setDoorStatus(message: string, kind: "error" | "info"): void {
  const el = byId("doorStatus");
  if (!el) {
    return;
  }
  replaceText(el, message);
  el.classList.toggle("error", kind === "error");
  show("doorStatus", message.length > 0);
}

/** The variant list is the server's own, read from `/api/version` when the door opens. */
export function fillVariants(games: { id: string; variants: Record<string, string> }[]): void {
  const select = byId("inpVariant");
  if (!(select instanceof HTMLSelectElement)) {
    return;
  }
  clear(select);
  for (const game of games) {
    for (const [variant, label] of Object.entries(game.variants)) {
      const opt = document.createElement("option");
      opt.value = `${game.id}:${variant}`;
      opt.textContent = `${game.id} - ${label}`;
      select.appendChild(opt);
    }
  }
  if (select.options.length === 0) {
    const opt = document.createElement("option");
    opt.value = "chess:standard";
    opt.textContent = "chess - Standard";
    select.appendChild(opt);
  }
}
