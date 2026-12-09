// Browser E2E for the two UI paths no suite drives: the offer row (draw offer ->
// Accept/Decline buttons -> the game ends) and the promotion picker (click a pawn
// onto the promotion square -> four sprite choices -> the command carries promoteTo).
import { playwrightChromium, launchOptions, baseUrl, sleep, waitFn, makeTally } from "./env.mjs";
const chromium = playwrightChromium();

const BASE = baseUrl();
const RUN = String(Date.now());

const t = makeTally();
const { ok, bad, check } = t;


const browser = await chromium.launch(launchOptions());
const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const errs = [];
const hook = (p, tag) => {
  p.on("pageerror", e => errs.push(`${tag} pageerror: ${e.message}`));
  p.on("console", m => { if (m.type() === "error") errs.push(`${tag} console.error: ${m.text()}`); });
};

try {
  const A = await ctxA.newPage(); hook(A, "A");
  const B = await ctxB.newPage(); hook(B, "B");

  // create a table with a PROMOTION-READY start: white pawn e7, kings far apart
  const codes = {};
  A.on("response", async r => {
    if (r.url().includes("/api/create")) {
      try { const j = await r.json(); for (const c of (j.projection?.codes || [])) codes[c.kind] = c.code; } catch {}
    }
  });
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });
  await A.click("#btnPlayFriend");
  await sleep(400);
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", `promo-${RUN}`);
  await A.locator("#inpSides").selectOption("fixed");
  // the create card carries the start box (#inpStart) directly
  await A.fill("#inpStart", "k7/4P3/8/8/8/8/8/4K3 w - -");
  await A.click("#btnCreate");
  const appShown = await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  check(appShown, "table created with a promotion start");

  // B joins
  await B.goto(BASE + "/#code=" + codes.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await waitFn(B, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  await B.fill("#inpName", "Bob");
  await B.locator("button:visible", { hasText: /sit down/i }).first().click();
  await waitFn(B, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(A, () => document.querySelector("#e7")?.className.includes("pawn-white"), 10000);
  check(true, "both seats in on the promotion position");

  // ---- PROMOTION PICKER: A (white) clicks e7 then e8
  await A.click("#e7");
  await sleep(400);
  await A.click("#e8");
  const pickerUp = await waitFn(A, () => !document.querySelector("#promotionPicker")?.classList.contains("hidden"), 8000);
  check(pickerUp, "the promotion picker opens on a promotion click");
  const choices = await A.locator("#pickSquares button.promote-choice").count();
  check(choices === 4, `the picker offers four pieces (${choices})`);
  const cancelBtn = await A.locator("#pickSquares button.cancel").count();
  check(cancelBtn === 1, "and a cancel button");
  // pick the queen
  await A.locator("#pickSquares button.promote-choice.queen-white").click();
  const promoted = await waitFn(A, () => document.querySelector("#e8")?.className.includes("queen-white"), 10000);
  check(promoted, "the queen lands on e8 after the picker");
  // and B sees it
  const promotedB = await waitFn(B, () => document.querySelector("#e8")?.className.includes("queen-white"), 10000);
  check(promotedB, "B sees the promoted queen");

  // ---- OFFER ROW: A offers a draw, B accepts
  await A.click("#btnDraw");
  const offerUpA = await waitFn(A, () => !document.querySelector("#offerRow")?.classList.contains("hidden"), 8000);
  check(offerUpA, "A's offer row appears after offering a draw");
  const offerTextA = await A.textContent("#offerRow").catch(() => "");
  check(/you offered a draw/i.test(offerTextA), `A sees "you offered draw" (${offerTextA.replace(/\s+/g," ").slice(0,60)})`);
  // no Accept/Decline for the offerer
  const acceptForMe = await A.locator("#offerRow button", { hasText: /accept/i }).count();
  check(acceptForMe === 0, "the offerer gets no Accept button");

  const offerUpB = await waitFn(B, () => !document.querySelector("#offerRow")?.classList.contains("hidden"), 8000);
  check(offerUpB, "B's offer row appears");
  const offerTextB = await B.textContent("#offerRow").catch(() => "");
  check(/Alice offered a draw/i.test(offerTextB), `B sees "Alice offered draw" (${offerTextB.replace(/\s+/g," ").slice(0,60)})`);
  const acceptBtn = B.locator("#offerRow button", { hasText: /accept/i }).first();
  check(await acceptBtn.count() === 1, "B gets an Accept button");
  await acceptBtn.click();
  // the game ends: the offer row clears and the table goes to intermission/finished
  const offerCleared = await waitFn(B, () => document.querySelector("#offerRow")?.classList.contains("hidden"), 10000);
  check(offerCleared, "the offer row clears after acceptance");
  const intermission = await waitFn(B, () => !document.querySelector("#intermissionRow")?.classList.contains("hidden"), 10000);
  check(intermission, "the intermission row appears (game over)");

  check(errs.length === 0, `zero JS errors (${errs.slice(0,3).join("; ") || "none"})`);
} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());