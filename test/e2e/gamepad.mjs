// Gamepad E2E: inject a fake STANDARD-mapping pad via navigator.getGamepads and
// drive every press through the real poll loop. gamepad.ts polls at 100 ms and
// routes each edge through dispatchKey, so this proves the pad path end to end.
import { playwrightChromium, launchOptions, baseUrl, sleep, waitFn, makeTally } from "./env.mjs";
const chromium = playwrightChromium();

const BASE = baseUrl();
const RUN = String(Date.now());

const t = makeTally();
const { ok, bad, check } = t;

const browser = await chromium.launch(launchOptions());
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const errs = [];
const A = await ctx.newPage();
A.on("pageerror", e => errs.push(`pageerror: ${e.message}`));
A.on("console", m => { if (m.type() === "error") errs.push(`console.error: ${m.text()}`); });
const codes = {};
A.on("response", async r => {
  if (r.url().includes("/api/create")) {
    try { const j = await r.json(); for (const c of (j.projection?.codes || [])) codes[c.kind] = c.code; } catch {}
  }
});

// The fake pad: standard mapping, 17 buttons, 2 axes. `setPad` swaps the state
// the page's navigator.getGamepads returns.
const PAD_INSTALL = `
  window.__pad = {
    connected: true, id: "fake-standard-pad", mapping: "standard", index: 0,
    buttons: Array.from({length: 17}, () => ({pressed: false, touched: false, value: 0})),
    axes: [0, 0], timestamp: 0,
  };
  navigator.getGamepads = () => [window.__pad];
  window.__press = (i, ms = 250) => new Promise((resolve) => {
    window.__pad.buttons[i].pressed = true;
    window.__pad.timestamp = performance.now();
    setTimeout(() => { window.__pad.buttons[i].pressed = false; resolve(); }, ms);
  });
  window.__axis = (x, y, ms = 250) => new Promise((resolve) => {
    window.__pad.axes = [x, y];
    setTimeout(() => { window.__pad.axes = [0, 0]; resolve(); }, ms);
  });
`;

try {
  await A.addInitScript(PAD_INSTALL);
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });

  // get into a game
  await A.click("#btnPlayFriend");
  await sleep(400);
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", `pad-${RUN}`);
  await A.locator("#inpSides").selectOption("fixed");
  await A.click("#btnCreate");
  await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  const B = await ctx.newPage();
  await B.goto(BASE + "/#code=" + codes.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await waitFn(B, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  await B.fill("#inpName", "Bob");
  await B.locator("button:visible", { hasText: /sit down/i }).first().click();
  await waitFn(B, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
  await sleep(800);
  await A.evaluate(() => document.querySelector("#e2")?.focus());

  check(await A.evaluate(() => navigator.getGamepads()[0]?.mapping === "standard"), "the fake standard pad is visible to the page");

  // ---- SELECT (btn 8) opens help
  await A.evaluate(() => window.__press(8));
  const helpOpen = await waitFn(A, () => !document.querySelector("#helpPane")?.classList.contains("hidden"), 5000);
  check(helpOpen, "SELECT (btn 8) opens help");
  // B (btn 1) closes it
  await A.evaluate(() => window.__press(1));
  const helpClosed = await waitFn(A, () => document.querySelector("#helpPane")?.classList.contains("hidden"), 5000);
  check(helpClosed, "B (btn 1) closes help");

  // ---- X (btn 2) flips the board
  const beforeFlip = await A.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  await A.evaluate(() => window.__press(2));
  await sleep(500);
  const afterFlip = await A.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  check(beforeFlip !== afterFlip, `X (btn 2) flips the board (${beforeFlip} -> ${afterFlip})`);
  await A.evaluate(() => window.__press(2));
  await sleep(400);

  // ---- Y (btn 3) opens the move bar
  await A.evaluate(() => window.__press(3));
  const barOpen = await waitFn(A, () => !document.querySelector("#moveBar")?.classList.contains("hidden"), 5000);
  check(barOpen, "Y (btn 3) opens the move bar");
  await A.evaluate(() => window.__press(1)); // B closes it
  await sleep(400);

  // ---- D-pad left/right (btn 14/15) move the focus ring
  await A.evaluate(() => document.querySelector("#a1")?.focus());
  await sleep(200);
  const ringStart = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  await A.evaluate(() => window.__press(14)); // dpad-left
  await sleep(300);
  const ringLeft = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  // from a1, left wraps or stays; move right first to have room
  await A.evaluate(() => window.__press(15)); // dpad-right
  await sleep(300);
  const ringRight = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  check(ringRight !== ringStart || ringLeft !== ringStart, `D-pad moves the ring (${ringStart} -> ${ringLeft}/${ringRight})`);

  // ---- A (btn 0) presses what the ring stands on: focus e2, press A to select
  await A.evaluate(() => document.querySelector("#e2")?.focus());
  await sleep(200);
  await A.evaluate(() => window.__press(0));
  const e2Selected = await waitFn(A, () => document.querySelector("#e2")?.className.includes("sq-selected"), 5000);
  check(e2Selected, "A (btn 0) presses the focused square (selects e2)");

  // ---- left stick (axes) moves the ring with the re-arm threshold
  await A.evaluate(() => document.querySelector("#a1")?.focus());
  await sleep(200);
  const stickStart = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  await A.evaluate(() => window.__axis(1, 0)); // right
  await sleep(400);
  const stickAfter = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  check(stickAfter !== stickStart, `left stick moves the ring (${stickStart} -> ${stickAfter})`);

  // ---- a NON-standard pad is ignored, not guessed at
  await A.evaluate(() => { navigator.getGamepads = () => [{ mapping: "nonstandard", buttons: [], axes: [] }]; });
  const beforeNonStd = await A.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  await A.evaluate(() => { const p = navigator.getGamepads()[0]; p.buttons[2] = {pressed:true}; setTimeout(()=>{p.buttons[2].pressed=false;}, 250); });
  await sleep(500);
  const afterNonStd = await A.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  check(beforeNonStd === afterNonStd, "a non-standard pad's X press is ignored (no flip)");

  check(errs.length === 0, `zero JS errors (${errs.slice(0,3).join("; ") || "none"})`);
} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());