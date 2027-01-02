"use strict";

import test from "node:test";
import assert from "node:assert/strict";

function makeEl(id, tag = "div") {
  const el = {
    id,
    tagName: tag.toUpperCase(),
    children: [],
    parentNode: null,
    className: "",
    textContent: "",
    listeners: {},
    classList: {
      contains: (name) => el.className.split(/\s+/).includes(name),
      toggle: (name, on) => {
        const has = el.classList.contains(name);
        const wanted = on === undefined ? !has : on;
        if (wanted && !has) el.className = `${el.className} ${name}`.trim();
        if (!wanted && has) el.className = el.className.split(/\s+/).filter((part) => part && part !== name).join(" ");
      },
      add: (name) => { if (!el.classList.contains(name)) el.className = `${el.className} ${name}`.trim(); },
      remove: (name) => { el.className = el.className.split(/\s+/).filter((part) => part && part !== name).join(" "); },
    },
    addEventListener(type, fn, capture = false) { (el.listeners[type] ??= []).push({ fn, capture }); },
    click() {
      const event = { stopped: false, stopImmediatePropagation() { this.stopped = true; }, preventDefault() {} };
      const listeners = el.listeners.click ?? [];
      for (const listener of listeners.filter((item) => item.capture)) {
        listener.fn(event);
        if (event.stopped) return;
      }
      for (const listener of listeners.filter((item) => !item.capture)) {
        listener.fn(event);
        if (event.stopped) return;
      }
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((item) => item !== child);
      el.children.push(child);
      child.parentNode = el;
      return child;
    },
    insertBefore(child, marker) {
      if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((item) => item !== child);
      const index = el.children.indexOf(marker);
      el.children.splice(index < 0 ? el.children.length : index, 0, child);
      child.parentNode = el;
      return child;
    },
    replaceChild(child, old) {
      const index = el.children.indexOf(old);
      el.children[index] = child;
      child.parentNode = el;
      old.parentNode = null;
      return old;
    },
    focus() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  return el;
}

const elements = new Map();
const document = {
  body: makeEl("body"),
  activeElement: null,
  getElementById(id) { return elements.get(id) ?? null; },
  createElement(tag) { return makeEl("", tag); },
  createComment(text) {
    const comment = makeEl("", "comment");
    comment.textContent = text;
    return comment;
  },
};
globalThis.document = document;
globalThis.window = { setInterval: () => 0, clearInterval: () => {} };
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "test", clipboard: null }, configurable: true });
globalThis.HTMLElement = class HTMLElement {};
globalThis.HTMLInputElement = class HTMLInputElement {};
globalThis.HTMLSelectElement = class HTMLSelectElement {};
globalThis.HTMLTextAreaElement = class HTMLTextAreaElement {};
for (const element of [document.body]) Object.setPrototypeOf(element, globalThis.HTMLElement.prototype);

const ids = [
  "consoleUI", "consoleScene", "consoleGamePanel", "consoleToolsPanel", "consoleMovePanel",
  "consoleReplayPanel", "consoleSharePanel", "consoleToolsContent", "consoleGameContent",
  "consoleMoveContent", "consoleReplayContent", "consoleShareContent", "board3d",
  "promotionPicker", "sidePanel", "viewControls", "watchControls", "autoRow", "utilRow", "historyPanel",
  "sharePanel", "moveBar", "flowPane", "doorPane", "newPane", "doorStatus", "tablesPane",
  "lobbyPane", "helpPane", "scanPane", "appPane", "btnConsoleMenu", "btnConsoleGame",
  "btnConsoleTools", "btnConsoleClassic", "btnConsoleMove", "btnConsoleFlip", "btnConsoleReplay",
  "btnConsoleShare", "btnConsoleHelp", "btnConsoleFullscreen", "btnConsoleMute", "btnConsoleCloseGame",
  "btnConsoleCloseTools", "btnConsoleCloseMove", "btnConsoleCloseReplay", "btnConsoleCloseShare",
  "btnConsoleScrim", "btnHistory", "btnShare", "consoleStatus",
];
for (const id of ids) {
  const element = makeEl(id, id.startsWith("btn") ? "button" : "div");
  Object.setPrototypeOf(element, globalThis.HTMLElement.prototype);
  elements.set(id, element);
  document.body.appendChild(element);
}
for (const id of ["consoleUI", "appPane", "flowPane", "newPane", "tablesPane", "lobbyPane", "doorStatus", "board3d", "promotionPicker", "moveBar"]) {
  elements.get(id).classList.add("hidden");
}
elements.get("doorPane").classList.remove("hidden");

const { Console3D } = await import("../client/build/console3d.js");
const projection = { table: { name: "Test table" }, myRole: "player", mySeat: 0, status: "white to move" };

function hidden(id) {
  return elements.get(id).classList.contains("hidden");
}

function consoleDom() {
  document.body.children = [];
  for (const id of ids) {
    const element = elements.get(id);
    element.className = "";
    element.listeners = {};
    element.parentNode = document.body;
    document.body.appendChild(element);
  }
  for (const id of ["consoleUI", "appPane", "flowPane", "newPane", "tablesPane", "lobbyPane", "doorStatus", "board3d", "promotionPicker", "moveBar"]) {
    elements.get(id).classList.add("hidden");
  }
  for (const id of ["btnConsoleGame", "btnConsoleMove", "btnConsoleFlip", "btnConsoleReplay", "btnConsoleShare", "btnConsoleHelp", "btnConsoleFullscreen"]) {
    elements.get(id).classList.add("hidden");
  }
  elements.get("doorPane").classList.remove("hidden");
}

function makeConsole() {
  return new Console3D({}, {
    classic() {}, menu() {}, move() {}, closeMove() {}, flip() {}, replay() {}, share() {},
    help() {}, fullscreen() {}, mute() {},
  });
}

test("the game chooser keeps Help and Fullscreen available", () => {
  consoleDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  assert.equal(hidden("btnConsoleHelp"), false);
  assert.equal(hidden("btnConsoleFullscreen"), false);
  assert.equal(hidden("btnConsoleGame"), true);
  assert.equal(hidden("btnConsoleReplay"), true);
});

test("leaving 3D restores the original door when no game was rendered", () => {
  consoleDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  console3d.setActive(false);
  assert.equal(hidden("doorPane"), false);
  assert.equal(hidden("appPane"), true);
});

test("the flow menu opened in 3D remains visible when returning to 2D", () => {
  consoleDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  elements.get("flowPane").classList.remove("hidden");
  console3d.setActive(false);
  assert.equal(hidden("flowPane"), false);
  assert.equal(hidden("appPane"), true);
});

test("a game started inside 3D returns to its 2D game pane", () => {
  consoleDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  elements.get("doorPane").classList.add("hidden");
  elements.get("newPane").classList.add("hidden");
  elements.get("appPane").classList.remove("hidden");
  console3d.render(projection);
  console3d.setActive(false);
  assert.equal(hidden("appPane"), false);
  assert.equal(hidden("doorPane"), true);
  assert.equal(hidden("newPane"), true);
});

test("3D keeps explicit actions and opens Replay / History and Share", () => {
  consoleDom();
  const calls = [];
  const console3d = new Console3D({}, {
    classic() {}, menu() {}, move() {}, closeMove() {}, flip() {},
    replay(open) { calls.push(["replay", open]); }, share(open) { calls.push(["share", open]); },
    help() {}, fullscreen() {}, mute() {},
  });
  console3d.setActive(true);
  console3d.render(projection);
  for (const id of ["btnConsoleMove", "btnConsoleFlip", "btnConsoleReplay", "btnConsoleShare", "btnConsoleHelp", "btnConsoleFullscreen"]) {
    assert.equal(hidden(id), false, id);
  }
  elements.get("btnConsoleReplay").click();
  assert.equal(hidden("consoleReplayPanel"), false);
  assert.equal(hidden("historyPanel"), false);
  elements.get("btnConsoleShare").click();
  assert.equal(hidden("consoleSharePanel"), false);
  assert.equal(hidden("consoleReplayPanel"), true);
  assert.equal(hidden("sharePanel"), false);
  assert.deepEqual(calls, [["replay", true], ["share", true]]);
});

test("watchers keep Replay, Share, Flip and the utility actions", () => {
  consoleDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  console3d.render({ ...projection, myRole: "watcher", mySeat: null });
  for (const id of ["btnConsoleFlip", "btnConsoleReplay", "btnConsoleShare", "btnConsoleHelp", "btnConsoleFullscreen"]) {
    assert.equal(hidden(id), false, id);
  }
  assert.equal(hidden("btnConsoleMove"), true);
});

test("setup opened over an existing game remains the visible 2D pane", () => {
  consoleDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  console3d.render(projection);
  elements.get("doorPane").classList.add("hidden");
  elements.get("appPane").classList.remove("hidden");
  elements.get("newPane").classList.remove("hidden");
  console3d.setActive(false);
  assert.equal(hidden("newPane"), false);
  assert.equal(hidden("appPane"), false);
  assert.equal(hidden("doorPane"), true);
});
