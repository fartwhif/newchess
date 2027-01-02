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
    value: "",
    dataset: {},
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
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
    click() { for (const fn of el.listeners.click ?? []) fn({}); },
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
    setAttribute() {},
    removeAttribute() {},
    contains() { return false; },
    closest() { return null; },
    isConnected: true,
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
  addEventListener() {},
};

globalThis.document = document;
globalThis.window = {
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
  addEventListener() {},
};
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "test", clipboard: null, vibrate() {} }, configurable: true });
globalThis.HTMLElement = class HTMLElement {};
globalThis.HTMLInputElement = class HTMLInputElement {};
globalThis.HTMLSelectElement = class HTMLSelectElement {};
globalThis.HTMLTextAreaElement = class HTMLTextAreaElement {};
globalThis.HTMLButtonElement = class HTMLButtonElement {};
globalThis.HTMLAnchorElement = class HTMLAnchorElement {};
globalThis.Node = { TEXT_NODE: 3, DOCUMENT_POSITION_FOLLOWING: 4 };
globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.location = { origin: "http://test.local" };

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
  "flowMenu", "flowQueue", "flowReady", "flowMatch", "flowIntro", "flowResult", "flowStatus",
  "btnFlowResumeMatch", "btnFlowQuick", "btnFlowFriend", "btnFlowCode", "btnFlowWatch",
  "btnFlowBack", "btnFlowJoin", "btnFlowCancel", "btnFlowReady", "btnFlowRejoin", "btnFlowSkipIntro",
  "btnFlowClassic", "btnFlowMenuClassic", "btnFlowReadyBack", "btnFlowResultMenu", "btnFlowRematch",
  "btnFlowAccept", "btnFlowDecline", "btnFlowMute", "btnFlowMenuMute", "btnFlowIntermissionReady",
  "btnFlowMenu", "flowClocks", "flowClockWhite", "flowClockBlack", "flowNameWhite", "flowNameBlack",
  "flowOffer", "flowOfferText", "flowOfferActions", "flowResume", "flowQueueWaited", "flowPool",
  "flowOutcome", "flowQueueJoin", "flowQueueCancel", "flowRejoin", "flowReadyButton", "flowReadyPressed",
  "flowReadyCountdown", "flowReadyRing", "inpFlowName", "flowResultOutcome", "flowResultReason",
  "flowResultSeries", "flowVersusMine", "flowVersusOpponent", "flowMuteLabel", "flowMenuMuteLabel",
];

for (const id of ids) {
  const element = makeEl(id, id.startsWith("btn") ? "button" : id.startsWith("inp") ? "input" : "div");
  Object.setPrototypeOf(element, globalThis.HTMLElement.prototype);
  elements.set(id, element);
  document.body.appendChild(element);
  if (id !== "doorPane") element.classList.add("hidden");
}

const { Console3D } = await import("../client/build/console3d.js");
const { FlowController } = await import("../client/build/flow.js");

function hidden(id) {
  return elements.get(id).classList.contains("hidden");
}

function projection(role = "watcher") {
  return {
    myRole: role,
    mySeat: role === "player" ? 0 : null,
    status: "checkmate - white wins",
    result: { reason: "mate", winnerSeat: 0 },
    table: {
      name: "Finished table",
      status: "finished",
      gameNo: 1,
      seatNames: ["Alice", "Bob"],
      wins: { 0: 1, 1: 0 },
      seriesResult: { reason: "seriesComplete", winnerSeat: 0 },
      intermission: false,
      clocks: null,
      serverTime: Date.now(),
    },
  };
}

function makeFlow() {
  return new FlowController({
    onMode() {}, onMenu() {}, onJoin() {}, onCancel() {}, onReady() {}, onRejoin() {},
    onClassic() {}, async command() { return { ok: true }; }, note() {},
  });
}

function makeConsole() {
  return new Console3D({}, {
    classic() {}, menu() {}, move() {}, closeMove() {}, flip() {}, replay() {}, share() {},
    help() {}, fullscreen() {}, mute() {},
  });
}

function resetDom() {
  document.body.children = [];
  for (const id of ids) {
    const element = elements.get(id);
    element.className = "";
    element.parentNode = document.body;
    document.body.appendChild(element);
    if (id !== "doorPane") element.classList.add("hidden");
  }
  elements.get("doorPane").classList.remove("hidden");
}

test("a completed watcher projection stays on the non-blocking match screen", () => {
  resetDom();
  const flow = makeFlow();
  flow.setActive(true);
  flow.match(projection("watcher"));
  assert.equal(hidden("flowResult"), true);
  assert.equal(hidden("flowMatch"), false);
  assert.equal(document.body.dataset.flowScreen, "match");

  flow.render(projection("watcher"));
  assert.equal(hidden("flowResult"), true);
  assert.equal(document.body.dataset.flowScreen, "match");
});

test("a seated player keeps the modal result and rematch controls", () => {
  resetDom();
  const flow = makeFlow();
  flow.setActive(true);
  flow.match(projection("player"));
  assert.equal(hidden("flowResult"), false);
  assert.equal(document.body.dataset.flowScreen, "result");
  assert.equal(hidden("btnFlowRematch"), false);
  assert.equal(elements.get("flowResultOutcome").textContent, "Alice wins the series");
});

test("a watcher can open the Game panel", () => {
  resetDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  console3d.render(projection("watcher"));
  assert.equal(hidden("btnConsoleGame"), false);
  elements.get("btnConsoleGame").click();
  assert.equal(hidden("consoleGamePanel"), false);
});

test("a seated player still has the Game button without a duplicate play strip", () => {
  resetDom();
  const console3d = makeConsole();
  console3d.setActive(true);
  console3d.render(projection("player"));
  assert.equal(hidden("btnConsoleGame"), false);
  assert.equal(hidden("utilRow"), true);
  assert.equal(elements.get("utilRow").parentNode, elements.get("consoleToolsContent"));
});
