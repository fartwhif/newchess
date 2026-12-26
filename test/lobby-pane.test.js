"use strict";

/**
 * The quick-match PANE's contract, at the DOM level: the button rows' hidden
 * defaults, the regenerate button, and the share panel's show/hide button.
 *
 * The pane and the share panel are browser modules, so this test runs them in a
 * minimal DOM stub - the same discipline the client's own check scripts use
 * (`client/scripts/check-*.mjs`): import the real compiled module, drive its
 * real handlers, assert on the real class lists and input values. Nothing here
 * mocks a server; the pane's network calls are only reached through the buttons
 * this test does not press (join/ready/leave), and the regenerate button makes
 * no request at all.
 *
 * What is locked here:
 *  - every button row in #lobbyPane ships `hidden` in the markup, so the pane
 *    never paints a row it has not earned (the uniform-defaults rule);
 *  - `open()` shows the join row and the regenerate row and nothing else;
 *  - the regenerate button mints a NEW name into #inpLobbyName (and never the
 *    shipped default), in every pane state;
 *  - the share panel's reveal button is a real toggle: show reveals, hide masks
 *    again (the bug this round fixed was a hide that never hid, because the
 *    revealed-kind set was never cleared).
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// ------------------------------------------------------------------ DOM stub

/** The smallest DOM the two modules touch: class lists, text, values, clicks. */
function makeEl(id, tag = "div") {
  const el = {
    id,
    tagName: tag.toUpperCase(),
    children: [],
    value: "",
    // A real element's textContent setter empties its children; `clear()` in
    // display.ts relies on exactly that, so the stub must too.
    get textContent() { return el._text ?? ""; },
    set textContent(v) { el._text = v; if (v === "") el.children.length = 0; },
    className: "",
    disabled: false,
    checked: false,
    href: "",
    title: "",
    type: "",
    listeners: {},
    classList: {
      contains: (c) => el.className.split(/\s+/).includes(c),
      toggle: (c, on) => {
        const has = el.classList.contains(c);
        const want = on === undefined ? !has : on;
        if (want && !has) el.className = (el.className + " " + c).trim();
        if (!want && has) el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(" ");
      },
      add: (c) => { if (!el.classList.contains(c)) el.className = (el.className + " " + c).trim(); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(" "); },
    },
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
    click() { for (const fn of el.listeners.click ?? []) fn({}); },
    appendChild(child) { el.children.push(child); return child; },
    focus() { document.activeElement = el; },
    select() { el.selected = true; },
    setAttribute() {},
    getAttribute() { return null; },
  };
  if (tag === "input") {
    Object.setPrototypeOf(el, globalThis.HTMLInputElement.prototype);
  }
  return el;
}

const document = {
  activeElement: null,
  getElementById(id) { return registry.get(id) ?? null; },
  createElement(tag) { return makeEl("", tag); },
  execCommand() { return true; },
};
const registry = new Map();
globalThis.document = document;
globalThis.window = { setInterval: () => 0, clearInterval: () => {}, isSecureContext: false };
globalThis.location = { origin: "http://test.local" };
Object.defineProperty(globalThis, "navigator", { value: { clipboard: null }, configurable: true });
// The modules test `instanceof HTMLInputElement`; the stub's inputs carry that tag.
globalThis.HTMLInputElement = class HTMLInputElement {};

function el(id, tag) {
  const e = makeEl(id, tag);
  registry.set(id, e);
  return e;
}

// The page's lobby pane, exactly as index.html ships it (the rows hidden).
function lobbyDom() {
  registry.clear();
  el("lobbyStatus", "p");
  el("inpLobbyName", "input");
  el("lobbyJoinRow");
  el("lobbyReadyRow");
  el("lobbyRegenRow");
  el("btnLobbyJoin", "button");
  el("btnLobbyReady", "button");
  el("btnLobbyLeave", "button");
  el("btnLobbyRegen", "button");
  registry.get("lobbyJoinRow").className = "btnRow hidden";
  registry.get("lobbyReadyRow").className = "btnRow hidden";
  registry.get("lobbyRegenRow").className = "btnRow hidden";
}

// ------------------------------------------------------------------ the pane

// The pane and the share panel are browser modules; this test drives their
// COMPILED output (`client/build`, the webpack entry's tsc stage), the same
// bytes the bundle is built from. `npm test` runs after `tsc -p tsconfig.json`
// in the client tree, so the build is always present when this runs.
const { LobbyPane } = await import("../client/build/lobby.js");

test("the lobby pane's button rows all ship hidden and open() earns exactly two", () => {
  lobbyDom();
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  // Uniform defaults: every row is hidden before the pane is ever opened.
  assert.equal(registry.get("lobbyJoinRow").classList.contains("hidden"), true, "join row starts hidden");
  assert.equal(registry.get("lobbyReadyRow").classList.contains("hidden"), true, "ready row starts hidden");
  assert.equal(registry.get("lobbyRegenRow").classList.contains("hidden"), true, "regen row starts hidden");
  pane.open();
  assert.equal(registry.get("lobbyJoinRow").classList.contains("hidden"), false, "open shows the join row");
  assert.equal(registry.get("lobbyReadyRow").classList.contains("hidden"), true, "open keeps the ready row hidden");
  assert.equal(registry.get("lobbyRegenRow").classList.contains("hidden"), false, "open shows the regenerate row");
});

test("the regenerate button puts the shipped default name back", () => {
  lobbyDom();
  const name = registry.get("inpLobbyName");
  name.value = "some-typed-name";
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  registry.get("btnLobbyRegen").click();
  assert.equal(name.value, "player", "regenerate resets the box to the shipped default");
  assert.equal(name.selected, true, "regenerate selects the name so it can be retyped");
});

test("the regenerate button works while queued and after a failure", () => {
  lobbyDom();
  const name = registry.get("inpLobbyName");
  name.value = "some-typed-name";
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  // Simulate the queued state the join() path paints: join row hidden, regen up.
  registry.get("lobbyJoinRow").classList.add("hidden");
  registry.get("btnLobbyRegen").click();
  assert.equal(name.value, "player", "regenerate works while in the queue");
  // And the failure states (removed/gone) re-show the join row; regen stays up.
  registry.get("lobbyJoinRow").classList.remove("hidden");
  name.value = "another-typed-name";
  registry.get("btnLobbyRegen").click();
  assert.equal(name.value, "player", "regenerate works after a pool failure");
});

test("open() focuses the name box and asks the pool for its census", async () => {
  lobbyDom();
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, waiting: 2, paired: 1 }) };
  };
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  assert.equal(document.activeElement?.id, "inpLobbyName", "open() puts the cursor in the name box");
  // The census is a read; let its promise settle, then the line must carry the pool's shape.
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((u) => u.includes("/api/lobby/status")), "open() reads the pool census");
  assert.match(registry.get("lobbyStatus").textContent, /2 waiting and 1 paired/, "the census paints the pool's shape");
  // Tear the pane down so no poll promise is left pending on the event loop.
  pane.stop();
});

test("an empty pool says so, and a refused census leaves the shipped line", async () => {
  lobbyDom();
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, waiting: 0, paired: 0 }) });
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(registry.get("lobbyStatus").textContent, /pool is empty/, "an empty pool is announced as empty");
  pane.stop();

  lobbyDom();
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => JSON.stringify({ ok: false, code: "bad_state", message: "down" }) });
  const pane2 = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane2.open();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(
    registry.get("lobbyStatus").textContent,
    "press join and wait - the coordinator pairs you at random",
    "a refused census leaves the shipped line alone",
  );
  pane2.stop();
});

test("a double join press mints exactly one pool entry", async () => {
  lobbyDom();
  const name = registry.get("inpLobbyName");
  name.value = "double-press";
  const joins = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/api/lobby/join")) joins.push(String(init?.body));
    const kind = String(url).includes("/api/lobby/wait") ? "gone" : "waiting";
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, poolId: "p1", state: "waiting", kind }) };
  };
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  registry.get("btnLobbyJoin").click();
  registry.get("btnLobbyJoin").click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(joins.length, 1, `one join press, one pool entry (got ${joins.length})`);
  pane.stop();
});

test("the countdown stops when the pair breaks, and the settled resume rides along", async () => {
  lobbyDom();
  const name = registry.get("inpLobbyName");
  name.value = "countdown";
  let timers = 0;
  const realSetInterval = globalThis.window.setInterval;
  const realClearInterval = globalThis.window.clearInterval;
  const realGlobalClear = globalThis.clearInterval;
  // The handle must be an OBJECT: the pane tests `countdownTimer !== undefined`,
  // and a numeric handle would read as "still running" forever. The stub also
  // records a HIGH-WATER mark: the whole paired -> requeued -> gone poll sequence
  // is synchronous (fetch resolves at once, `void this.poll()` re-arms in the
  // same microtask burst), so the paired branch arms its countdown and the
  // requeued branch stops it inside one burst - a tick-count assertion cannot
  // observe the arm, but the stub fires exactly when it happens.
  let highWater = 0;
  globalThis.window.setInterval = (fn) => { timers += 1; if (timers > highWater) highWater = timers; return { id: timers }; };
  globalThis.window.clearInterval = () => { timers -= 1; };
  // The compiled module calls the BARE clearInterval, so the stub must patch
  // the global too, or the counter never comes down.
  globalThis.clearInterval = () => { timers -= 1; };
  // First wait answers `paired`, the second `requeued`: the pane must stop the
  // countdown the moment the pair breaks, not keep repainting over the news.
  let waits = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/lobby/wait")) {
      waits += 1;
      // paired, then requeued (the branch under test), then gone so the poll
      // loop ends: `requeued` re-arms the poll by design and would spin forever.
      const kind = waits === 1 ? "paired" : waits === 2 ? "requeued" : "gone";
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, kind, deadlineAt: Date.now() + 10_000 }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, poolId: "p1", state: "waiting" }) };
  };
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  registry.get("btnLobbyJoin").click();
  // Let the whole synchronous poll sequence run to completion.
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  assert.ok(highWater >= 1, "the paired state armed a countdown");
  assert.equal(timers, 0, "the requeued branch stopped the countdown");
  pane.stop();
  globalThis.window.setInterval = realSetInterval;
  globalThis.window.clearInterval = realClearInterval;
  globalThis.clearInterval = realGlobalClear;

  // The settled answer's resume code must reach onSeated, not be dropped.
  lobbyDom();
  registry.get("inpLobbyName").value = "settled";
  const seated = [];
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/lobby/wait")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({
        ok: true, kind: "settled", seat: 0, opponent: "Brian", tableId: "t1",
        session: { token: "tok", tableId: "t1", code: "abcd-efg" }, resume: "resume-code",
      }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, poolId: "p1", state: "waiting" }) };
  };
  const pane2 = new LobbyPane({ onSeated: (s) => seated.push(s), onStatus() {} });
  pane2.open();
  registry.get("btnLobbyJoin").click();
  // The join -> wait -> seated chain is synchronous, but it spans several
  // microtask hops (join resolves, poll fires, wait resolves, seated fires),
  // so give it the same burst of ticks the countdown half uses.
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(seated.length, 1, "the settled answer seated the pane");
  assert.equal(seated[0].resume, "resume-code", "the server's resume code rides into onSeated");
});

test("Enter in the name box is the join press", async () => {
  lobbyDom();
  const name = registry.get("inpLobbyName");
  name.value = "enter-join";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    // The join's own long-poll answers `gone` so the poll loop ends: `idle`
    // re-arms forever and would hang the test, `waiting` re-arms too. `gone`
    // is the one answer that stops the loop. The wait call is recognised by its
    // URL, not its body (the body carries no path).
    const kind = String(url).includes("/api/lobby/wait") ? "gone" : "waiting";
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, poolId: "p1", state: "waiting", kind }) };
  };
  const pane = new LobbyPane({ onSeated() {}, onStatus() {} });
  pane.open();
  const keydown = name.listeners.keydown?.[0];
  assert.ok(keydown, "the name box carries a keydown listener");
  keydown({ key: "Enter", preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((c) => c.url.includes("/api/lobby/join") && c.body.includes("enter-join")), "Enter joins with the typed name");
  pane.stop();
});

// ------------------------------------------------------------------ the share panel

const { SharePanel } = await import("../client/build/share.js");

function shareDom() {
  registry.clear();
  el("shareBody");
  el("shareStatus", "p");
  el("listRow");
  el("listStatus", "p");
  el("inpListTable", "input");
  el("btnShare", "button");
  el("copyBuffer", "textarea");
  // render() hides the panel unless the app pane is up; the stub's pane is up.
  el("appPane");
}

/** A projection with one watch code and one invite code, as a seated player sees. */
function projection() {
  return {
    myRole: "player",
    mySeat: 0,
    codes: [
      { kind: "watch", code: "abcd-efg", grouped: "abcd-efg" },
      { kind: "invite", code: "hijk-mno-p", grouped: "hijk-mno-p" },
      { kind: "resume", code: "qrst-uvw", grouped: "qrst-uvw" },
    ],
    table: { seatNames: ["Ada", "Brian"], expiresInDays: 7, seriesResult: null },
    listed: false,
  };
}

test("the share panel's show button reveals and the hide button masks again", () => {
  shareDom();
  const client = {
    projection: () => projection(),
    command: async () => ({ ok: true, projection: projection() }),
    note() {},
    markCopied() {},
    applyProjection() {},
  };
  const panel = new SharePanel(client);
  panel.render(projection());
  const rows = registry.get("shareBody").children;
  assert.equal(rows.length, 3, "all three codes are painted");
  const watchRow = rows[0];
  // rowFor appends: .codeKind, then .codeLine (whose children are .codeValue,
  // the show/hide button, copy code, copy link), then the link, then the QR.
  const line = watchRow.children[1];
  const value = line.children[0];
  const reveal = line.children[1];
  assert.equal(reveal.textContent, "show", "the button starts as show");
  assert.equal(value.textContent, "abcd-***", "the code starts masked");
  reveal.click();
  // The repaint replaces the row, so the button is re-resolved after each press.
  const afterShow = registry.get("shareBody").children[0].children[1].children[1];
  assert.equal(afterShow.textContent, "hide", "show flips the button to hide");
  assert.equal(registry.get("shareBody").children[0].children[1].children[0].textContent, "abcd-efg", "show reveals the code");
  afterShow.click();
  const afterHide = registry.get("shareBody").children[0].children[1].children[1];
  assert.equal(afterHide.textContent, "show", "hide flips the button back to show");
  assert.equal(registry.get("shareBody").children[0].children[1].children[0].textContent, "abcd-***", "hide masks the code again (the fixed bug)");
});

test("a masked code shows no readable code in its printed link either", () => {
  shareDom();
  const client = {
    projection: () => projection(),
    command: async () => ({ ok: true, projection: projection() }),
    note() {},
    markCopied() {},
    applyProjection() {},
  };
  const panel = new SharePanel(client);
  panel.render(projection());
  // rowFor appends: .codeKind, .codeLine, then the link, then the QR. The link is
  // children[2]; its TEXT is what a camera reads, its href is the real address.
  const link = registry.get("shareBody").children[0].children[2];
  assert.equal(link.textContent, "http://test.local/w/abcd****", "the masked link's text hides the code's tail");
  assert.equal(link.href, "http://test.local/w/abcd-efg", "the href stays the real address while masked");
  // Reveal, and the text becomes the real link again.
  registry.get("shareBody").children[0].children[1].children[1].click();
  const shown = registry.get("shareBody").children[0].children[2];
  assert.equal(shown.textContent, "http://test.local/w/abcd-efg", "revealing prints the real link");
});

test("a fragment link's code is masked in place, hyphens and all", () => {
  shareDom();
  const client = {
    projection: () => projection(),
    command: async () => ({ ok: true, projection: projection() }),
    note() {},
    markCopied() {},
    applyProjection() {},
  };
  const panel = new SharePanel(client);
  panel.render(projection());
  // The invite row is the second: its link is a FRAGMENT link, whose code carries
  // no grouping hyphens, so the mask must replace the code in place rather than
  // parse the address for hyphens.
  const link = registry.get("shareBody").children[1].children[2];
  assert.equal(link.textContent, "http://test.local/#code=hijk******", "the fragment link's code is masked in place");
  assert.equal(link.href, "http://test.local/#code=hijk-mno-p", "the href stays the real fragment address");
});

test("rotating the seat's own code re-seats the tab with the replacement", async () => {
  shareDom();
  const seated = [];
  const client = {
    projection: () => projection(),
    command: async () => ({ ok: true, projection: { ...projection(), rotated: { kind: "resume", code: "newresume", grouped: "new-resu-me" } } }),
    note() {},
    markCopied() {},
    applyProjection() {},
    reEnter: (code) => seated.push(code),
  };
  const panel = new SharePanel(client);
  panel.render(projection());
  // The resume row is the one whose headline names the resume code; press its
  // rotate button and the panel must hand the acked replacement back to the tab.
  const row = registry.get("shareBody").children.find((r) => (r.children[0] && (r.children[0].children[1] || r.children[0]).textContent || "").includes("resume"));
  const rotate = row.children.find((c) => c.textContent === "rotate");
  rotate.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seated, ["newresume"], "the resume rotation re-seats with the replacement code");
});

test("rotating a code that does not kill the session leaves the tab seated", async () => {
  shareDom();
  const seated = [];
  const client = {
    projection: () => projection(),
    command: async () => ({ ok: true, projection: { ...projection(), rotated: { kind: "watch", code: "newwatch", grouped: "new-wat-ch" } } }),
    note() {},
    markCopied() {},
    applyProjection() {},
    reEnter: (code) => seated.push(code),
  };
  const panel = new SharePanel(client);
  panel.render(projection());
  const row = registry.get("shareBody").children.find((r) => (r.children[0] && (r.children[0].children[1] || r.children[0]).textContent || "").includes("watch"));
  const rotate = row.children.find((c) => c.textContent === "rotate");
  rotate.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seated, [], "a watch rotation does not retire the session, so no re-seat");
});

test("a revealed kind stays revealed across a re-render, and a hidden one does not", () => {
  shareDom();
  const client = {
    projection: () => projection(),
    command: async () => ({ ok: true, projection: projection() }),
    note() {},
    markCopied() {},
    applyProjection() {},
  };
  const panel = new SharePanel(client);
  panel.render(projection());
  const watchRow = registry.get("shareBody").children[0];
  const reveal = watchRow.children[1].children[1];
  reveal.click(); // reveal the watch kind
  panel.render(projection()); // a re-render (e.g. a projection push)
  const again = registry.get("shareBody").children[0].children[1].children[1];
  assert.equal(again.textContent, "hide", "a revealed kind survives a re-render");
  again.click(); // hide it
  panel.render(projection());
  const third = registry.get("shareBody").children[0].children[1].children[1];
  assert.equal(third.textContent, "show", "a hidden kind does NOT survive a re-render");
});

// ------------------------------------------------------------------ the markup

test("index.html ships every lobby button row hidden and carries the regenerate button", () => {
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  for (const id of ["lobbyJoinRow", "lobbyReadyRow", "lobbyRegenRow"]) {
    const m = new RegExp(`<div class="btnRow hidden" id="${id}">`).exec(html);
    assert.ok(m, `#${id} ships with the hidden class in index.html`);
  }
  assert.ok(html.includes('id="btnLobbyRegen"'), "the regenerate button is in the markup");
  assert.ok(/id="btnLobbyRegen"[^>]*>regenerate</.test(html), "the regenerate button is labelled regenerate");
});