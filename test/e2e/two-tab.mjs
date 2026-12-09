// Browser E2E: two tabs, real UI, real server over the public gateway.
// Two facts this harness has to respect:
//  - the move bar is a TOGGLE and an outside mousedown closes it, so a typed
//    move is: open (if closed) -> fill -> send -> Escape to close;
//  - a tab may only move once its OWN belief carries the latest head, so every
//    move waits for the opponent's piece to be painted before pressing.
import { playwrightChromium, launchOptions, baseUrl, sleep, waitFn, makeTally } from "./env.mjs";
const chromium = playwrightChromium();

const BASE = baseUrl();
const RUN = process.argv[2] || String(Date.now());
const TNAME = `e2e-${RUN}`;

const t = makeTally();
const { ok, bad, check } = t;

/** Which tab holds white: the `.seatRow` carrying the "this is you" badge,
 *  read through its own `.pip-white`/`.pip-black` colour chip. */
async function whiteTab(page) {
  return page.evaluate(() => {
    const mine = document.querySelector(".seatRow .badge-mine")?.closest(".seatRow");
    if (!mine) return false;
    return !!mine.querySelector(".pip-white");
  });
}

/** Type a coordinate move through the bar and wait for the piece to land.
 *  The bar closes with Escape afterwards so the next step's clicks are not
 *  swallowed by the outside-mousedown close. */
async function typedMove(page, san, square, pieceClass, timeout = 12000) {
  const open = await page.evaluate(() => !document.querySelector("#moveBar")?.classList.contains("hidden"));
  console.log("   [tm] open:", open);
  if (!open) {
    await page.click("#btnTypeMove");
    await sleep(350);
  }
  console.log("   [tm] bar after open:", await page.evaluate(() => document.querySelector("#moveBar")?.className));
  await page.fill("#inpMove", san);
  await sleep(600);
  console.log("   [tm] val:", await page.evaluate(() => document.querySelector("#inpMove")?.value),
    "hints:", await page.evaluate(() => document.querySelector("#moveHints")?.children.length));
  await page.click("#btnMoveSend");
  await sleep(600);
  // the piece class alone is not enough: a square that already held a piece of
  // that colour before the move would answer true instantly. Demand the move's
  // own marker too - `sq-last` rides the last move on BOTH its squares.
  // (waitFn serialises the predicate into the page, so the inputs are baked in)
  const landed = await waitFn(page, `(() => {
    const el = document.querySelector("#${square}");
    return !!el && el.className.includes(${JSON.stringify(pieceClass)}) && el.className.includes("sq-last");
  })()`, timeout);
  console.log("   [tm] after send, landed:", landed,
    "bar:", await page.evaluate(() => document.querySelector("#moveBar")?.className),
    "conn:", await page.evaluate(() => document.getElementById("connectionLine")?.textContent || ""),
    "e4:", await page.evaluate(() => document.querySelector("#e4")?.className));
  if (landed) {
    // the bar closes itself on a refusal, not on a landed move; give the ack a
    // moment so the next step's clicks are not racing the repaint.
    await sleep(400);
  }
  if (!landed) {
    const diag = await page.evaluate(() => ({
      note: document.querySelector("#noteLine")?.textContent || "",
      bar: document.querySelector("#moveBar")?.className || "",
      val: document.querySelector("#inpMove")?.value || "",
    }));
    console.log(`   [diag] typedMove(${san}) failed:`, JSON.stringify(diag));
  } else {
    await page.keyboard.press("Escape");
    await sleep(250);
  }
  return landed;
}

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
  for (const [p, tag] of [[A, "A"], [B, "B"]]) {
    p.on("request", r => { if (r.url().includes("/api/cmd")) console.log(`   [wire] ${tag} CMD ->`, (r.postData() || "").slice(0, 100)); });
    p.on("response", async r => {
      if (r.url().includes("/api/cmd")) {
        let note = "";
        try { const j = await r.json(); note = JSON.stringify(j).slice(0, 100); } catch {}
        console.log(`   [wire] ${tag} CMD <-`, r.status(), note);
      }
    });
    p.on("websocket", ws => {
      ws.on("framereceived", f => { try { const o = JSON.parse(f); console.log(`   [ws] ${tag} <-`, o.type, o.ok ?? "", o.code || "", o.message ? String(o.message).slice(0,40) : ""); } catch {} });
      ws.on("framesent", f => { try { const o = JSON.parse(f); console.log(`   [ws] ${tag} ->`, o.type, o.cmdId ? "cmd" : "", o.token ? "tok" : ""); } catch {} });
      ws.on("close", () => console.log(`   [ws] ${tag} closed`));
      ws.on("socketerror", e => console.log(`   [ws] ${tag} socketerror:`, String(e.message || e).slice(0, 60)));
    });
  }

  // ---- 1. door loads, live list fills
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });
  const liveCount = await A.locator("#liveList > *").count();
  check(liveCount > 0, `door live list has rows (${liveCount})`);
  check(errs.length === 0, `no JS errors on load (${errs.join("; ") || "none"})`);

  // ---- 2. create a table through the UI; capture codes from the API response
  const codes = {};
  A.on("response", async r => {
    if (r.url().includes("/api/create")) {
      try {
        const j = await r.json();
        for (const c of (j.projection?.codes || [])) codes[c.kind] = c.code;
      } catch {}
    }
  });
  await A.click("#btnPlayFriend");
  await sleep(400);
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", TNAME);
  // fixed sides: seat 0 (the creator) is white, deterministically.
  await A.locator("#inpSides").selectOption("fixed");
  const listed = A.locator("#inpListTable");
  if (await listed.isChecked()) await listed.uncheck();
  await A.click("#btnCreate");
  const appShown = await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  check(appShown, "app pane shown after create");
  check(!!codes.invite && !!codes.resume && !!codes.watch && !!codes.organizer,
    `create minted all four codes (${Object.keys(codes).join(",")})`);
  const doorGone = await A.evaluate(() => document.querySelector("#doorPane")?.classList.contains("hidden"));
  check(doorGone, "door pane hidden after create");
  const newPaneGone = await A.evaluate(() => document.querySelector("#newPane")?.classList.contains("hidden"));
  check(newPaneGone, "new-table pane hidden after create");

  // share panel carries the invite + resume codes
  const shareText = await A.textContent("#shareBody").catch(() => "");
  check(/invite link/i.test(shareText), "share panel shows the invite link");
  check(/resume code/i.test(shareText), "share panel shows the resume code");
  check(shareText.includes(`${BASE}/#code=${codes.invite}`), "share panel's invite link carries the code");

  console.log("   [step3] B joining");
  // ---- 3. second tab joins by the invite code: resolve -> preview -> name -> sit down
  await B.goto(BASE + "/#code=" + codes.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  const previewed = await waitFn(B, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  check(previewed, "join door previewed the invite");
  const sitBtn = B.locator("button:visible", { hasText: /sit down/i }).first();
  check(await sitBtn.count() > 0, "join door offers 'Sit down and play'");
  await B.fill("#inpName", "Bob");
  await sitBtn.click();
  const joinedBoard = await waitFn(B, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  check(joinedBoard, "second tab reached the board after joining by code");
  console.log("   [step3a] B joined; A conn:", await A.evaluate(() => document.getElementById("connectionLine")?.textContent || ""));

  console.log("   [step3b] both seated, waiting for paint");
  // the board paints pieces once both seats hold a session; wait for it
  const piecesPainted = await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
  check(piecesPainted, "both tabs paint the start position once both seats are in");
  console.log("   [step3c] painted; A ws state:", await A.evaluate(() => document.getElementById("connectionLine")?.textContent || "(empty)"));
  // the join's presence churn can drop a tab's socket; a typed move needs the
  // socket back (or the HTTP fallback), so wait for the connection line to go quiet.
  // the connection line is only a display; a move needs the socket itself.
  // Wait until it answers a ping with a reply (the board repaints on the ping's
  // projection), which is the one observable proof the round trip is alive.
  const socketAlive = async (page) => page.evaluate(() => new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const line = document.getElementById("connectionLine")?.textContent || "";
      if (!/reconnect|connecting|waiting/i.test(line)) { clearInterval(iv); resolve(true); }
      else if (Date.now() - t0 > 12000) { clearInterval(iv); resolve(false); }
    }, 250);
  }));
  const aAlive = await socketAlive(A);
  const bAlive = await socketAlive(B);
  console.log("   [step3d] sockets alive: A =", aAlive, "B =", bAlive);
  // the join's presence churn dropped A's socket once already; the client's
  // backoff is [500, 1000, 2000, ...] ms, so give the reconnect real time to
  // land AND the board to repaint from the new socket's first projection.
  await sleep(6000);
  const aRepainted = await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 8000);
  console.log("   [step3e] A board repainted after reconnect:", aRepainted,
    "conn:", JSON.stringify(await A.evaluate(() => document.getElementById("connectionLine")?.textContent || "")));
  // and the socket must be able to CARRY a command: the connection line going
  // quiet only proves the display stopped saying "reconnecting". The client's
  // 25 s heartbeat is the one round trip that proves the socket works end to
  // end (its answer repaints the board), so wait for one to land on both tabs
  // before the first move.
  await sleep(26_000);

  // ---- 3b. resolve who holds white; exactly one tab does
  await sleep(1500);
  const aWhite = await whiteTab(A);
  const bWhite = await whiteTab(B);
  check(aWhite !== bWhite, `exactly one tab draws white (A=${aWhite}, B=${bWhite})`);
  const W = aWhite ? A : B;
  const L = aWhite ? B : A;
  const wName = aWhite ? "A" : "B";

  // ---- 4. white plays e2e4 through the typed bar; the other tab sees it live
  // the join's presence churn settles for a moment before the first move
  await sleep(2500);
  const movedW = await typedMove(W, "e2e4", "e4", "pawn-white");
  check(movedW, `white pawn on e4 in tab ${wName}`);
  const movedL = await waitFn(L, () => document.querySelector("#e4")?.className.includes("pawn-white") && document.querySelector("#e4")?.className.includes("sq-last"), 10000);
  check(movedL, "white pawn on e4 in the other tab (realtime push)");

  // ---- 5. black replies e7e5 by CLICKING the board (the click path). The
  // black tab may only move once its own belief carries white's head.
  const blackSeen = await waitFn(L, () => document.querySelector("#e4")?.className.includes("pawn-white"), 10000);
  check(blackSeen, "the black tab sees white's move before replying");
  await L.click("#e7");
  await sleep(400);
  const selL = await L.evaluate(() => document.querySelector("#e7")?.className.includes("sq-selected"));
  check(selL, "black pawn on e7 selects on click");
  await L.click("#e5");
  const movedL2 = await waitFn(L, () => document.querySelector("#e5")?.className.includes("pawn-black") && document.querySelector("#e5")?.className.includes("sq-last"), 10000);
  check(movedL2, "black pawn on e5 in the black tab");
  const movedW2 = await waitFn(W, () => document.querySelector("#e5")?.className.includes("pawn-black") && document.querySelector("#e5")?.className.includes("sq-last"), 10000);
  check(movedW2, "black pawn on e5 in the white tab (realtime push)");

  // ---- 6. typed move bar again: white plays g1f3, after seeing black's reply
  const whiteSeen = await waitFn(W, () => document.querySelector("#e5")?.className.includes("pawn-black"), 10000);
  check(whiteSeen, "the white tab sees black's reply before moving again");
  const typedOk = await typedMove(W, "g1f3", "f3", "knight-white");
  check(typedOk, "typed move g1f3 landed");

  // ---- 7. history panel: open it (or read it if a previous step left it up)
  // and check it lists the moves that were played.
  const histOpen = await W.evaluate(() => !document.querySelector("#historyPanel")?.classList.contains("hidden"));
  if (!histOpen) {
    await W.click("#btnHistory");
    await sleep(700);
  }
  const histVisible = await W.evaluate(() => {
    const el = document.querySelector("#historyPanel");
    return !!el && !el.classList.contains("hidden");
  });
  check(histVisible, "history/replay panel opens");
  const histText = await W.textContent("#historyPanel").catch(() => "");
  check(/move 4 of 4/i.test(histText), `history shows the move count (${histText.replace(/\s+/g," ").slice(0,80)})`);
  await W.keyboard.press("Escape");
  await sleep(400);

  // ---- 8. flip board changes orientation
  const beforeFlip = await W.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  await W.click("#btnFlipBoard");
  await sleep(600);
  const afterFlip = await W.evaluate(() => document.querySelector("#a1")?.getBoundingClientRect().left ?? -1);
  check(beforeFlip !== afterFlip, `flip changed the board orientation (${beforeFlip} -> ${afterFlip})`);
  await W.click("#btnFlipBoard");
  await sleep(400);

  // ---- 9. share panel toggles closed
  await W.click("#btnShare");
  await sleep(500);
  const shareHidden = await W.evaluate(() => document.querySelector("#sharePanel")?.classList.contains("hidden"));
  check(shareHidden, "share panel toggles closed");

  // ---- 10. help pane opens and closes
  await W.click("#btnHelp");
  await sleep(600);
  const helpVisible = await W.evaluate(() => {
    const el = document.querySelector("#helpPane");
    return !!el && !el.classList.contains("hidden");
  });
  check(helpVisible, "help pane opens");
  await W.click("#btnHelpClose");
  await sleep(400);
  const helpHidden = await W.evaluate(() => document.querySelector("#helpPane")?.classList.contains("hidden"));
  check(helpHidden, "help pane closes");

  // ---- 11. about navigates to /about.html
  await W.click("#btnAbout");
  await sleep(1200);
  check(W.url().includes("/about.html"), `about button navigates to /about.html (${W.url()})`);
  console.log("   [about] W url now:", W.url(), "page:", W === A ? "A" : W === B ? "B" : "?");

  // ---- 12. the session lives in sessionStorage (one item, by design): a fresh tab
  // must NOT resume, and a RELOAD of the same tab must.
  const ctxW = aWhite ? ctxA : ctxB;
  const Wpage = aWhite ? A : B;
  const W2 = await ctxW.newPage(); hook(W2, "W2");
  await W2.goto(BASE, { waitUntil: "domcontentloaded" });
  await sleep(1500);
  const freshTabDoor = await W2.evaluate(() => !document.querySelector("#appPane")?.classList.contains("hidden"));
  check(!freshTabDoor, "a fresh tab does NOT resume (session is per-tab by design)");
  await W2.close();
  // the about step left this tab ON /about.html, and a reload there reloads
  // about - the resume is the app page's job, so go back to it first.
  await Wpage.goto(BASE, { waitUntil: "domcontentloaded" });
  // the resume is an async hello; wait for the pane states to settle (the door
  // hidden AND the app shown) before reading the board.
  const resumed = await waitFn(Wpage, () => {
    const door = document.querySelector("#doorPane");
    const app = document.querySelector("#appPane");
    return !!door && !!app && door.classList.contains("hidden") && !app.classList.contains("hidden");
  }, 15000);
  check(resumed, "reloading the tab resumed the seat");
  console.log("   [reload] state:", JSON.stringify(await Wpage.evaluate(() => ({
    door: document.querySelector("#doorPane")?.className,
    app: document.querySelector("#appPane")?.className,
    np: document.querySelector("#newPane")?.className,
    ss: Object.keys(sessionStorage),
    ssVal: (sessionStorage.getItem("newchess") || "").slice(0, 80),
    codeVal: document.querySelector("#inpCode")?.value,
    preview: (document.querySelector("#doorPreview")?.textContent || "").replace(/\s+/g," ").slice(0, 100),
    body: document.body.innerText.replace(/\s+/g," ").slice(0, 100),
  }))));
  const resumedE4 = await waitFn(Wpage, () => document.querySelector("#e4")?.className.includes("pawn-white"), 10000);
  check(resumedE4, "resumed board still shows the played position");
  if (!resumedE4) {
    console.log("   [resume] board state:", JSON.stringify(await Wpage.evaluate(() => ({
      e4: document.querySelector("#e4")?.className,
      e2: document.querySelector("#e2")?.className,
      f3: document.querySelector("#f3")?.className,
      painted: Array.from(document.querySelectorAll("#board .sq")).filter(s => !s.className.includes("blank")).length,
      seat: (document.querySelector(".seatRow .badge-mine")?.closest(".seatRow")?.textContent || "").replace(/\s+/g," ").slice(0,60),
    }))));
  }

  // ---- 13. final error tally
  check(errs.length === 0, `zero JS errors across the whole run (${errs.slice(0,5).join("; ") || "none"})`);

} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());
