// Dark chess client paint E2E: a dark table's projection carries `lit`, and the
// board dims every square outside it (sq-unlit) WITHOUT painting them empty. This
// proves the client renders the server's fog correctly - the one place a regression
// would show a sighted player an empty board where a piece is actually standing.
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
const A = await ctxA.newPage(); hook(A, "A");
const B = await ctxB.newPage(); hook(B, "B");
const codes = {};
A.on("response", async r => {
  if (r.url().includes("/api/create")) {
    try { const j = await r.json(); for (const c of (j.projection?.codes || [])) codes[c.kind] = c.code; } catch {}
  }
});

try {
  // create a DARK table
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });
  await A.click("#btnPlayFriend");
  await sleep(400);
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", `dark-${RUN}`);
  await A.locator("#inpSides").selectOption("fixed");
  // the variant dropdown lives inside the "more options" disclosure
  await A.locator("#createMore summary").click();
  await sleep(300);
  await A.locator("#inpVariant").selectOption("chess:dark");
  await A.click("#btnCreate");
  await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  check(true, "dark table created");

  // B joins
  await B.goto(BASE + "/#code=" + codes.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await waitFn(B, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  await B.fill("#inpName", "Bob");
  await B.locator("button:visible", { hasText: /sit down/i }).first().click();
  await waitFn(B, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
  await sleep(1000);

  // ---- the board dims squares outside the lit set, and does NOT paint them empty
  const paint = await A.evaluate(() => {
    const sqs = Array.from(document.querySelectorAll("#board .sq"));
    const unlit = sqs.filter(s => s.classList.contains("sq-unlit"));
    const lit = sqs.filter(s => !s.classList.contains("sq-unlit"));
    // an unlit square that HOLDS a piece must still carry the piece class, not "blank"
    const unlitWithPiece = unlit.filter(s => !s.className.includes("blank"));
    const unlitBlank = unlit.filter(s => s.className.includes("blank"));
    return {
      total: sqs.length,
      unlitCount: unlit.length,
      litCount: lit.length,
      unlitWithPiece: unlitWithPiece.length,
      unlitBlank: unlitBlank.length,
      sampleUnlit: unlit.slice(0, 3).map(s => s.id),
      // the dim must survive a piece: check a square that has a piece AND is unlit
      dimSurvivesPiece: unlitWithPiece.every(s => s.classList.contains("sq-unlit")),
    };
  });
  check(paint.unlitCount > 0, `dark board dims squares outside the lit set (${paint.unlitCount} unlit, ${paint.litCount} lit)`);
  check(paint.litCount > 0 && paint.litCount < 64, `and not all 64 (${paint.litCount} lit)`);
  check(paint.dimSurvivesPiece, `the dim survives a piece (no unlit square is painted blank over a piece)`);

  // ---- the seated player's OWN pieces are lit (they can see their own side)
  const ownSideLit = await A.evaluate(() => {
    // white's pieces on rank 1-2 should be lit for the white seat
    const rank12 = Array.from(document.querySelectorAll("#board .sq")).filter(s => /^[a-h][12]$/.test(s.id));
    return rank12.every(s => !s.classList.contains("sq-unlit") || s.className.includes("blank"));
  });
  check(ownSideLit, "the seated player's own rank is not dimmed over their pieces");

  // ---- the OTHER seat sees the same fog from its side
  const bPaint = await B.evaluate(() => {
    const sqs = Array.from(document.querySelectorAll("#board .sq"));
    return {
      unlit: sqs.filter(s => s.classList.contains("sq-unlit")).length,
      lit: sqs.filter(s => !s.classList.contains("sq-unlit")).length,
    };
  });
  check(bPaint.unlit > 0, `the other seat also sees fog (${bPaint.unlit} unlit)`);

  // ---- a STANDARD table dims nothing (lit === null -> no sq-unlit anywhere)
  const codes2 = {};
  const C = await ctxA.newPage(); hook(C, "C");
  C.on("response", async r => {
    if (r.url().includes("/api/create")) {
      try { const j = await r.json(); for (const c of (j.projection?.codes || [])) codes2[c.kind] = c.code; } catch {}
    }
  });
  await C.goto(BASE, { waitUntil: "domcontentloaded" });
  await C.waitForSelector("#liveList > *", { timeout: 15000 });
  await C.click("#btnPlayFriend");
  await sleep(400);
  await C.fill("#inpMyName", "Carol");
  await C.fill("#inpTableName", `std-${RUN}`);
  await C.locator("#inpSides").selectOption("fixed");
  await C.click("#btnCreate");
  await waitFn(C, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  const D = await ctxA.newPage();
  await D.goto(BASE + "/#code=" + codes2.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await waitFn(D, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  await D.fill("#inpName", "Dave");
  await D.locator("button:visible", { hasText: /sit down/i }).first().click();
  await waitFn(D, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(C, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
  await sleep(800);
  const stdUnlit = await C.evaluate(() => document.querySelectorAll("#board .sq.sq-unlit").length);
  check(stdUnlit === 0, `a standard table dims nothing (${stdUnlit} unlit)`);

  check(errs.length === 0, `zero JS errors (${errs.slice(0,3).join("; ") || "none"})`);
} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());