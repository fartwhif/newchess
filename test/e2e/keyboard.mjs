// Keyboard dispatch E2E: drive the page with REAL key events and check every
// dispatch-table action fires. keys.ts is one document keydown listener routing
// to dispatchKey(); this proves the wiring end to end in a browser, not in source.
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

try {
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });

  // get into a game so the app pane (and its key handlers) are live
  await A.click("#btnPlayFriend");
  await sleep(400);
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", `kbd-${RUN}`);
  await A.locator("#inpSides").selectOption("fixed");
  await A.click("#btnCreate");
  await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  // join a second tab so the game is live and moves are legal
  const B = await ctx.newPage();
  await B.goto(BASE + "/#code=" + codes.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await waitFn(B, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  await B.fill("#inpName", "Bob");
  await B.locator("button:visible", { hasText: /sit down/i }).first().click();
  await waitFn(B, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
  await sleep(800);

  // focus the board so the keydown listener is not swallowed by a text input
  await A.evaluate(() => document.querySelector("#e2")?.focus());

  // ---- "?" opens help (works from anywhere, even a text input)
  await A.keyboard.press("?");
  const helpOpen = await waitFn(A, () => !document.querySelector("#helpPane")?.classList.contains("hidden"), 5000);
  check(helpOpen, '"?" opens the help pane');
  await A.keyboard.press("Escape");
  const helpClosed = await waitFn(A, () => document.querySelector("#helpPane")?.classList.contains("hidden"), 5000);
  check(helpClosed, "Escape closes the help pane");

  // ---- "f" flips the board
  const beforeFlip = await A.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  await A.keyboard.press("f");
  await sleep(500);
  const afterFlip = await A.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  check(beforeFlip !== afterFlip, `"f" flips the board (${beforeFlip} -> ${afterFlip})`);
  await A.keyboard.press("f");
  await sleep(400);

  // ---- "t" opens the move bar
  await A.keyboard.press("t");
  const barOpen = await waitFn(A, () => !document.querySelector("#moveBar")?.classList.contains("hidden"), 5000);
  check(barOpen, '"t" opens the move bar');
  // and the bar's input has focus, so typing goes to it not the dispatch table
  const barFocused = await A.evaluate(() => document.activeElement?.id === "inpMove");
  check(barFocused, "the move bar's input takes focus");
  await A.keyboard.press("Escape");
  await sleep(300);
  const barClosed = await waitFn(A, () => document.querySelector("#moveBar")?.classList.contains("hidden"), 5000);
  check(barClosed, "Escape closes the move bar");

  // ---- "h" toggles history. A prior step left the panel open (the click path
  // and the key path both toggle), so assert the TOGGLE, not the open state.
  const histBefore = await A.evaluate(() => !document.querySelector("#historyPanel")?.classList.contains("hidden"));
  await A.keyboard.press("h");
  await sleep(500);
  const histAfter = await A.evaluate(() => !document.querySelector("#historyPanel")?.classList.contains("hidden"));
  check(histBefore !== histAfter, `"h" toggles the history panel (${histBefore} -> ${histAfter})`);
  // and make sure it ends closed for the next step
  if (histAfter) { await A.keyboard.press("Escape"); await sleep(300); }

  // ---- arrows move the focus ring across the board
  await A.evaluate(() => document.querySelector("#a1")?.focus());
  await sleep(200);
  const ringStart = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  await A.keyboard.press("ArrowRight");
  await sleep(250);
  const ringAfterRight = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  check(ringAfterRight !== null && ringAfterRight !== ringStart, `ArrowRight moves the ring (${ringStart} -> ${ringAfterRight})`);
  await A.keyboard.press("ArrowDown");
  await sleep(250);
  const ringAfterDown = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  check(ringAfterDown !== ringAfterRight, `ArrowDown moves the ring (${ringAfterRight} -> ${ringAfterDown})`);

  // ---- Enter on a square activates it (selects the piece / completes a move)
  // put the ring on e2 and press Enter to select the white pawn
  await A.evaluate(() => document.querySelector("#e2")?.focus());
  await sleep(200);
  await A.keyboard.press("Enter");
  await sleep(300);
  const e2Selected = await waitFn(A, () => document.querySelector("#e2")?.className.includes("sq-selected"), 5000);
  check(e2Selected, "Enter on e2 selects the white pawn");
  // move the ring to e4 and Enter to play the move
  await A.evaluate(() => document.querySelector("#e4")?.focus());
  await sleep(200);
  await A.keyboard.press("Enter");
  const played = await waitFn(A, () => document.querySelector("#e4")?.className.includes("pawn-white"), 8000);
  check(played, "Enter on e4 plays the move (keyboard-only move)");

  // ---- typing in a text input does NOT trigger dispatch (the "f" guard)
  await A.click("#btnTypeMove").catch(() => {});
  await sleep(300);
  // ensure the move bar input is focused and type "f" - it must land in the input
  await A.evaluate(() => document.querySelector("#inpMove")?.focus());
  await A.keyboard.type("f");
  await sleep(200);
  const inputVal = await A.evaluate(() => document.querySelector("#inpMove")?.value ?? "");
  check(inputVal.includes("f"), `typing "f" in the move bar lands in the input, not the flip (${JSON.stringify(inputVal)})`);
  await A.keyboard.press("Escape");
  await sleep(300);

  check(errs.length === 0, `zero JS errors (${errs.slice(0,3).join("; ") || "none"})`);
} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());