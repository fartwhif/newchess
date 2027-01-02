import assert from "node:assert/strict";
import { Bot } from "../build/bot.js";

globalThis.window = { setTimeout, clearTimeout };
globalThis.crypto ??= await import("node:crypto").then((crypto) => crypto.webcrypto);

const eventsResponse = {
  ok: true,
  events: [
    { seq: 1, ts: 1, actor: "table", type: "game.started", payload: {} },
    { seq: 2, ts: 2, actor: "table", type: "game.move", payload: { uci: "e2e4" } },
    { seq: 3, ts: 3, actor: "table", type: "game.move", payload: { uci: "e7e5" } },
  ],
};
globalThis.fetch = async (url) => {
  assert.match(String(url), /\/events\?from=1&g=1$/);
  return new Response(JSON.stringify(eventsResponse), { status: 200, headers: { "content-type": "application/json" } });
};

const target = (uci, promotes = false) => ({
  from: uci.slice(0, 2), to: uci.slice(2, 4), san: null, fide: null, uci,
  captures: false, ep: false, castle: false, promotes,
});
const projection = {
  seq: 4, mySeat: 0, myColor: "white", myRole: "player", status: "white to move", turn: "white",
  table: { tableId: "table-1", gameNo: 1, game: "chess", variant: "standard", start: null, seriesResult: null, intermission: false },
  codes: [{ kind: "watch", code: "watch-code", grouped: "w", seat: null }],
  legalTargets: [target("g1f3"), target("d2d4")],
};
const session = {
  ok: true, type: "session", token: "token", tableId: "table-1", role: "player", seat: 0,
  generation: 1, seq: 4, projection, code: null, groupedCode: null, tails: {}, replay: [],
};
const sent = [];
let onFrame;
const link = {
  send(frame) { sent.push(frame); },
  reopen() {},
  close() {},
};
const transport = {
  open(_handshake, receive) {
    onFrame = receive;
    return link;
  },
};
const note = () => {};
const status = () => {};
const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

{
  sent.length = 0;
  const prompts = [];
  let chooseCalls = 0;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "easy",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      async choose(prompt, legal) {
        chooseCalls++;
        prompts.push({ prompt, legal });
        return "g1f3";
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait(500);
  assert.equal(chooseCalls, 1, "one pending decision cannot start a second inference");
  assert.deepEqual(prompts[0].legal, ["g1f3", "d2d4"]);
  assert.equal(prompts[0].prompt, "0-1 e2e4 e7e5");
  const move = sent.find((frame) => frame.type === "move");
  assert.deepEqual({ from: move.from, to: move.to }, { from: "g1", to: "f3" });
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  let resolveChoice;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "hard",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      async choose() {
        chooseCalls++;
        return "g1f3";
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait();
  onFrame({ ok: true, type: "ack", projection, seq: 4 }, "reply");
  await wait(500);
  assert.equal(chooseCalls, 1, "a ping reply during the think delay does not start another inference");
  assert.equal(sent.filter((frame) => frame.type === "move").length, 1, "the delayed move is sent once");
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  let resolveChoice;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "hard",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      choose() {
        chooseCalls++;
        return new Promise((resolve) => { resolveChoice = resolve; });
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait();
  onFrame({ ok: true, type: "ack", projection: { ...projection, seq: 5, legalTargets: [target("d2d4")] } }, "reply");
  resolveChoice("g1f3");
  await wait(500);
  assert.equal(chooseCalls, 2, "a changed position requests a fresh inference");
  assert.equal(sent.some((frame) => frame.type === "move"), false, "the stale result is not sent");
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  let resolveChoice;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "hard",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      choose() {
        chooseCalls++;
        return new Promise((resolve) => { resolveChoice = resolve; });
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait();
  onFrame({ ok: true, type: "ack", projection: { ...projection, table: { ...projection.table, gameNo: 2 }, seq: 5, legalTargets: [target("d2d4")] } }, "reply");
  resolveChoice("g1f3");
  await wait(500);
  assert.equal(sent.some((frame) => frame.type === "move"), false, "a result from another game is not sent");
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "hard",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      async choose() {
        chooseCalls++;
        return "g1f3";
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait(500);
  assert.equal(sent.filter((frame) => frame.type === "move").length, 1, "the model move is sent");
  await wait(7000);
  assert.equal(chooseCalls, 2, "an unacknowledged move gets one fresh inference");
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "hard",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      async choose() {
        chooseCalls++;
        return "g1f3";
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait(500);
  const ackProjection = {
    ...projection,
    seq: 5,
    mySeat: 1,
    myColor: "black",
    turn: "black",
    status: "black to move",
    legalTargets: [target("e7e5"), target("c7c5")],
  };
  onFrame({ ok: true, type: "ack", projection: ackProjection }, "reply");
  onFrame({ ok: true, type: "pong", seq: 5, projection: ackProjection }, "reply");
  await wait(500);
  assert.equal(chooseCalls, 2, "a move reply clears the pending move and requests the next inference");
  assert.equal(sent.filter((frame) => frame.type === "move").length, 1, "the acknowledged move is not duplicated");
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1, style: "chessLlama", llamaDifficulty: "hard",
    transport, onNote: note, onStatus: status,
    chessLlama: {
      async choose() {
        chooseCalls++;
        throw new Error("model unavailable");
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait(500);
  assert.equal(chooseCalls, 1, "a failed load is not retried in a tight loop");
  assert.notEqual(bot.statusLine(), "auto is off", "a model failure leaves the seat running");
  bot.stop();
}

{
  sent.length = 0;
  let chooseCalls = 0;
  const bot = new Bot({
    code: "invite", name: "Llama", seed: 1,
    transport, onNote: note, onStatus: status,
    chessLlama: {
      async choose() {
        chooseCalls++;
        return "g1f3";
      },
      dispose() {},
    },
  });
  bot.start();
  onFrame(session, "session");
  await wait(500);
  assert.equal(chooseCalls, 1, "omitted settings default to Chess Llama");
  assert.match(bot.statusLine(), /chessLlama/);
  bot.stop();
}

console.log("Chess Llama bot checks passed");
