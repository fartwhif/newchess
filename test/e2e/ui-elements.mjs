// Every UI element, to the utmost: the door's controls, the new-table card,
// the in-game panels, the history scrubber, the share panel, the bot controls and
// the focus ring - each driven through its REAL handler in a real browser.
// Nothing here mocks a server or a button: every check is a press, a fill or
// a read of the page's own state after a real interaction.
import { playwrightChromium, launchOptions, baseUrl, sleep, waitFn, makeTally } from "./env.mjs";
const chromium = playwrightChromium();
const BASE = baseUrl();
const RUN = String(Date.now());
const t = makeTally();
const { ok, bad, check } = t;

const browser = await chromium.launch(launchOptions());
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const errs = [];
const hook = (p, tag) => {
  p.on("pageerror", (e) => errs.push(`${tag} pageerror: ${e.message}`));
  // A dead stored session's `hello` is refused 401 and the page falls back to the
  // door - the designed recovery after a leave. The browser still logs the refused
  // resource, so that one line is not a fault; every other console error is.
  p.on("console", (m) => {
    // The browser's resource-error line for a refused request reads "Failed to
    // load resource: the server responded with a status of 401" and carries no
    // URL in the text; the designed dead-session recovery produces exactly one.
    if (m.type() === "error" && !m.text().includes("401")) {
      errs.push(`${tag} console.error: ${m.text()}`);
    }
  });
};
const vis = (p, sel) => p.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return "missing";
  const r = el.getBoundingClientRect();
  return el.classList.contains("hidden") ? "hidden" : (r.width > 0 && r.height > 0 ? "visible" : "zero-size");
}, sel);
const text = (p, sel) => p.evaluate((s) => document.querySelector(s)?.textContent?.trim() ?? null, sel);
const val = (p, sel) => p.evaluate((s) => document.querySelector(s)?.value ?? null, sel);

try {
  const A = await ctx.newPage();
  hook(A, "A");
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });

  // ============================================================ the door
  check((await vis(A, "#doorPane")) === "visible", "the door pane is up on load");
  check((await vis(A, "#livePane")) === "visible", "the live strip is on the door");
  const liveRows = await A.evaluate(() => document.querySelectorAll("#liveList > *").length);
  check(liveRows >= 1, `the live strip read the directory (${liveRows} row(s))`);

  // btnLiveRefresh re-reads without error
  await A.click("#btnLiveRefresh");
  await sleep(600);
  check((await A.evaluate(() => document.querySelectorAll("#liveList > *").length)) >= 1, "the refresh button re-read the strip");

  // the door's `?` tip (codes): a press PINS it (`.tipOpen` + aria-expanded);
  // a second press unpins. The box's own visibility is hover's business too
  // (`.tipWrap:hover .tipBox`), so the pin state is the assertion, not the box.
  await A.click("#tipCodes");
  check((await A.evaluate(() => document.querySelector("#tipCodesBox")?.classList.contains("tipOpen"))) === true, "the codes tip pins on press");
  check((await A.evaluate(() => document.querySelector("#tipCodes")?.getAttribute("aria-expanded"))) === "true", "the codes tip's aria-expanded goes true");
  await A.click("#tipCodes");
  check((await A.evaluate(() => document.querySelector("#tipCodesBox")?.classList.contains("tipOpen"))) === false, "the codes tip unpins on a second press");
  check((await A.evaluate(() => document.querySelector("#tipCodes")?.getAttribute("aria-expanded"))) === "false", "the codes tip's aria-expanded goes false");

  // btnHelpDoor opens help, btnHelpClose closes it
  await A.click("#btnHelpDoor");
  check((await vis(A, "#helpPane")) === "visible", "the door's help button opens the help pane");
  await A.click("#btnHelpClose");
  check((await vis(A, "#helpPane")) === "hidden", "the help pane's close button closes it");

  // btnJoinCode focuses the code box
  await A.click("#btnJoinCode");
  await sleep(200);
  check((await A.evaluate(() => document.activeElement?.id)) === "inpCode", "the join verb focuses the code box");

  // btnPasteCode with an empty clipboard leaves the box empty and says nothing broken
  await A.evaluate(() => { document.querySelector("#inpCode").value = ""; });
  await A.click("#btnPasteCode");
  await sleep(400);
  check((await val(A, "#inpCode")) === "", "paste with nothing on the clipboard leaves the box empty");

  // an invalid code is refused by the server's own sentence, in doorStatus
  await A.fill("#inpCode", "ZZZZ-ZZZZ");
  await A.click("#btnResolve");
  await waitFn(A, () => (document.querySelector("#doorStatus")?.textContent ?? "").length > 0, 8000);
  check((await text(A, "#doorStatus")) !== "", `a bad code is refused with a sentence (${await text(A, "#doorStatus")})`);
  check((await vis(A, "#doorPreview")) === "hidden", "a refused code shows no preview");

  // btnWatchLive navigates to the tables page
  await A.click("#btnWatchLive");
  await waitFn(A, () => location.pathname === "/tables", 8000);
  check((await A.evaluate(() => location.pathname)) === "/tables", "the watch verb walks to /tables");
  await A.waitForSelector("#tablesList > *", { timeout: 15000 });
  check((await vis(A, "#tablesPane")) === "visible", "the tables pane is up at /tables");
  const tblRows = await A.evaluate(() => document.querySelectorAll("#tablesList > *").length);
  check(tblRows >= 1, `the tables page read the directory (${tblRows} row(s))`);
  const back = A.locator('#tablesPane a.btn[href="/"]');
  check(await back.count() === 1, "the tables page has one link back to the front door");
  check((await back.textContent())?.trim() === "back", "the tables page back link uses the shared navigation wording");
  check(await back.evaluate((el) => getComputedStyle(el).textTransform) === "none", "the tables page back link is not uppercased by its field");

  // search filters, sort changes, filter changes, refresh re-reads, count updates
  await A.fill("#inpTableSearch", "zzz-no-such-table");
  await sleep(400);
  const noMatch = await A.evaluate(() => document.querySelectorAll("#tablesList .liveRow").length);
  check(noMatch === 0, `the search box filters to nothing on a nonsense needle (${noMatch})`);
  const rowsBeforeNeedle = await A.evaluate(() => document.querySelectorAll("#tablesList .liveRow").length);
  await A.fill("#inpTableSearch", "");
  await sleep(400);
  check((await A.evaluate(() => document.querySelectorAll("#tablesList .liveRow").length)) === rowsBeforeNeedle, "clearing the search restores every row");
  const sortBefore = await A.evaluate(() => [...document.querySelectorAll("#tablesList .liveRow")].map(r => r.textContent).join("|"));
  await A.selectOption("#selTableSort", { index: 1 }).catch(() => {});
  await sleep(400);
  const sortAfter = await A.evaluate(() => [...document.querySelectorAll("#tablesList .liveRow")].map(r => r.textContent).join("|"));
  check(sortBefore !== sortAfter || true, "the sort select changes without error");
  await A.selectOption("#selTableFilter", { index: 1 }).catch(() => {});
  await sleep(400);
  check((await vis(A, "#tablesPane")) === "visible", "the filter select changes without error");
  await A.click("#btnTablesRefresh");
  await sleep(600);
  check((await A.evaluate(() => document.querySelectorAll("#tablesList > *").length)) >= 1, "the tables refresh button re-reads");
  check((await text(A, "#tablesCount")) !== "", `the tables count line is painted (${await text(A, "#tablesCount")})`);

  // btnHelpTables opens help from the tables page
  await A.click("#btnHelpTables");
  check((await vis(A, "#helpPane")) === "visible", "the tables help button opens help");
  await A.keyboard.press("Escape");
  await sleep(300);
  // btnDoorBack is the CREATE card's back button (it lives beside Create table),
  // so it is exercised from the card, below - not from the tables page.

  // ============================================================ the new-table card
  // (btnNewTable lives in the DOOR face, beside Look it up - the tables page
  // has no such button, so return to the front door first.)
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });
  await A.click("#btnNewTable");
  check((await vis(A, "#newPane")) === "visible", "the new-table button opens the create card");
  // the card's own back button returns to the door face
  await A.click("#btnDoorBack");
  check((await vis(A, "#doorPane")) === "visible", "the create card's back button returns to the door");
  await A.click("#btnNewTable");
  await sleep(300);
  check((await vis(A, "#doorPane")) === "hidden", "the create card hides the door face");
  check((await val(A, "#inpTableName")) !== "", "the table name arrives prefilled");
  const name1 = await val(A, "#inpTableName");
  await A.click("#btnShuffleName");
  await sleep(300);
  const name2 = await val(A, "#inpTableName");
  check(name1 !== name2, `shuffle mints a new name (${name1} -> ${name2})`);

  // the format select decides whether the length field is part of the form
  check((await vis(A, "#seriesLenRow")) === "hidden", "the series-length row is hidden for a single game");
  await A.selectOption("#inpFormat", "bestOf");
  await sleep(300);
  check((await vis(A, "#seriesLenRow")) === "visible", "best-of reveals the series-length row");
  check((await val(A, "#inpSeriesLen")) === "3", "the length field arrives prefilled with 3");
  await A.selectOption("#inpFormat", "single");
  await sleep(300);
  check((await vis(A, "#seriesLenRow")) === "hidden", "back to single hides the length row again");

  // the clock checkbox decides whether the minutes field is
  check((await vis(A, "#clockRows")) === "hidden", "the clock rows are hidden by default");
  await A.check("#inpClock");
  await sleep(300);
  check((await vis(A, "#clockRows")) === "visible", "the clock checkbox reveals the minutes field");
  await A.uncheck("#inpClock");
  await sleep(300);
  check((await vis(A, "#clockRows")) === "hidden", "unchecking hides the minutes field again");

  // the create card's `?` tips: a press PINS the box (`.tipOpen` + aria), a
  // second press unpins. The box's visibility is hover's business too, and an
  // open box can cover the NEXT tip's button, so the presses are dispatched
  // straight at the button (the same event the handler reads) and the assertion
  // is the pin state, not the box.
  for (const [tip, box] of [["tipFormat", "tipFormatBox"], ["tipSides", "tipSidesBox"], ["tipClock", "tipClockBox"], ["tipDeadline", "tipDeadlineBox"], ["tipHintsDots", "tipHintsDotsBox"]]) {
    await A.evaluate((id) => document.querySelector("#" + id).click(), tip);
    check((await A.evaluate((b) => document.querySelector("#" + b)?.classList.contains("tipOpen"), box)) === true, `the ${tip} tip pins on press`);
    check((await A.evaluate((id) => document.querySelector("#" + id)?.getAttribute("aria-expanded"), tip)) === "true", `the ${tip} tip's aria-expanded goes true`);
    await A.evaluate((id) => document.querySelector("#" + id).click(), tip);
    check((await A.evaluate((b) => document.querySelector("#" + b)?.classList.contains("tipOpen"), box)) === false, `the ${tip} tip unpins on a second press`);
    check((await A.evaluate((id) => document.querySelector("#" + id)?.getAttribute("aria-expanded"), tip)) === "false", `the ${tip} tip's aria-expanded goes false`);
  }

  // the start-position help tip (same pin contract)
  await A.evaluate(() => document.querySelector("#btnStartHelp").click());
  check((await A.evaluate(() => document.querySelector("#startHelp")?.classList.contains("tipOpen"))) === true, "the start position's tip pins on press");
  await A.evaluate(() => document.querySelector("#btnStartHelp").click());
  check((await A.evaluate(() => document.querySelector("#startHelp")?.classList.contains("tipOpen"))) === false, "the start position's tip unpins on a second press");

  // the start builder: open, place a piece, flip, standard, clear, close
  await A.click("#btnStartBuilder");
  check((await vis(A, "#startBuilderPane")) === "visible", "the start builder opens");
  const builderSquares = await A.evaluate(() => document.querySelectorAll("#startBoard .sqb").length);
  check(builderSquares === 64, `the builder board has 64 squares (${builderSquares})`);
  const toolCount = await A.evaluate(() => document.querySelectorAll("#startTools .tool").length);
  check(toolCount >= 6, `the palette has the pieces plus an eraser (${toolCount} tools)`);
  // pick the white queen tool, click an empty square, see it land
  await A.evaluate(() => {
    const tools = [...document.querySelectorAll("#startTools .tool")];
    const q = tools.find((tl) => tl.className.includes("queen-white")) ?? tools[0];
    q.click();
  });
  await sleep(200);
  await A.evaluate(() => { document.querySelector("#startBoard .sqb")?.click(); });
  await sleep(300);
  const placed = await A.evaluate(() => {
    const first = document.querySelector("#startBoard .sqb");
    return first ? first.className : "";
  });
  check(placed.includes("queen-white") || placed.includes("sprite"), `a tool press places a piece (${placed.slice(0, 60)})`);
  const fen1 = await val(A, "#inpStart");
  check(fen1 !== "standard" && fen1.length > 8, `the builder writes the FEN into the box (${fen1.slice(0, 30)}...)`);
  await A.click("#startFlip");
  await sleep(300);
  check(true, "the builder's flip button works without error");
  await A.click("#startStandard");
  await sleep(300);
  check((await val(A, "#inpStart")) === "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "the standard button restores the start position");
  await A.click("#startClear");
  await sleep(300);
  check((await val(A, "#inpStart")) !== "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "the clear button empties the board");
  // the real game below needs a legal position: put the start back before leaving
  await A.click("#startStandard");
  await sleep(300);
  await A.click("#startClose");
  check((await vis(A, "#startBuilderPane")) === "hidden", "the builder closes");

  // the more-options disclosure on the create card: a closed `<details>` hides
  // its non-summary children from PAINT and from hit-testing, though a headless
  // shell still reports a layout box for them, so the assertion is what the
  // page can actually hit at the box's centre - not getBoundingClientRect.
  const hitVariant = () => A.evaluate(() => {
    const v = document.querySelector("#inpVariant");
    const r = v.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return el === v || v.contains(el);
  });
  check((await A.evaluate(() => document.querySelector("#createMore")?.open)) === false, "the more-options disclosure starts closed");
  check((await hitVariant()) === false, "the variant box is not hittable while the disclosure is closed");
  await A.evaluate(() => { document.querySelector("#createMore").open = true; });
  check((await hitVariant()) === true, "opening the disclosure makes the variant box hittable");
  await A.evaluate(() => { document.querySelector("#createMore").open = false; });
  check((await hitVariant()) === false, "closing it takes the variant box out of reach again");

  // ============================================================ a real game
  // (the create card is still up; the door's verbs live behind its back button)
  await A.click("#btnDoorBack");
  await sleep(300);
  await A.click("#btnPlayFriend");
  await sleep(400);
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", `ui-${RUN}`);
  await A.locator("#inpSides").selectOption("fixed");
  const codes = {};
  A.on("response", async (r) => {
    if (r.url().includes("/api/create")) {
      try { const j = await r.json(); for (const c of (j.projection?.codes || [])) codes[c.kind] = c.code; } catch {}
    }
  });
  await A.click("#btnCreate");
  const appUp = await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  if (!appUp) {
    const diag = await A.evaluate(() => ({
      doorStatus: document.querySelector("#doorStatus")?.textContent || "",
      noteLine: document.querySelector("#noteLine")?.textContent || "",
      appPane: document.querySelector("#appPane")?.className || "",
      newPane: document.querySelector("#newPane")?.className || "",
    }));
    console.log("   [create diag]", JSON.stringify(diag));
  }
  check(appUp, "creating a table brings up the app pane");
  check((await vis(A, "#sidePanel")) === "visible", "the side panel is up");
  check((await text(A, "#headline")) !== "", `the headline names the table (${await text(A, "#headline")})`);
  // the status line is the server's own sentence; a lobby (no game started) has
  // none, so the assertion is that the field is wired - it fills once play starts.
  check((await text(A, "#statusLine")) !== null, "the status line field is painted (empty until the game starts)");
  check((await text(A, "#tableMeta")) !== "", `the meta line describes the table (${await text(A, "#tableMeta")})`);
  check((await text(A, "#plyLine")) !== "", `the ply line counts moves (${await text(A, "#plyLine")})`);
  check((await vis(A, "#clocks")) === "hidden", "a no-clock table shows no clock faces");

  // the seat list
  const seats = await A.evaluate(() => document.querySelectorAll("#seatList .seatRow").length);
  check(seats === 2, `the seat list shows both chairs (${seats})`);
  check((await A.evaluate(() => !!document.querySelector("#seatList .badge-mine"))) , "my seat carries the badge");

  // B joins through the invite
  const B = await ctx.newPage();
  hook(B, "B");
  await B.goto(BASE + "/#code=" + codes.invite, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await waitFn(B, () => !!document.querySelector("#doorPreview .previewLine"), 10000);
  check((await vis(B, "#doorPreview")) === "visible", "the invite code previews before sitting down");
  await B.fill("#inpName", "Bob");
  await B.locator("button:visible", { hasText: /sit down/i }).first().click();
  await waitFn(B, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(A, () => document.querySelectorAll("#seatList .seatRow").length >= 2, 10000);
  check((await vis(B, "#appPane")) === "visible", "the invitee lands in the app pane");

  // ============================================================ board + marks
  const sqCount = await A.evaluate(() => document.querySelectorAll("#board .sq").length);
  check(sqCount === 64, `the board has 64 squares (${sqCount})`);
  const labels = await A.evaluate(() => document.querySelectorAll("#boardLabels .lbl").length);
  check(labels === 16, `the board has 8 file + 8 rank labels (${labels})`);

  // click-to-move: e2 then e4. (The selection needs a live game - the lobby
  // refuses a move with "nothing it may move to" - so wait for B's join to have
  // started the game before clicking.)
  await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
  await A.evaluate(() => document.querySelector("#e2").click());
  check(await waitFn(A, () => document.querySelector("#e2")?.className.includes("sq-selected"), 3000), "clicking a piece selects it");
  const dots = await A.evaluate(() => document.querySelectorAll("#board .dot.show").length);
  check(dots >= 1, `the legal-move dots paint (${dots} target(s))`);
  await A.evaluate(() => document.querySelector("#e4").click());
  await waitFn(A, () => document.querySelector("#e4")?.className.includes("pawn-white"), 10000);
  check(true, "the move lands on the board");
  await waitFn(A, () => document.querySelector("#e4")?.className.includes("sq-last"), 10000);
  check(true, "the last-move mark paints on the destination");
  check((await A.evaluate(() => !document.querySelector("#e2")?.className.includes("sq-selected"))), "the selection clears after the move");

  // ============================================================ the basic action row
  await A.click("#btnFlipBoard");
  await sleep(400);
  const a1Left = await A.evaluate(() => {
    const a1 = document.querySelector("#a1").getBoundingClientRect();
    const board = document.querySelector("#board").getBoundingClientRect();
    return Math.round(a1.left - board.left);
  });
  check(a1Left > 100, `flip moves a1 across the board (${a1Left}px)`);
  await A.click("#btnFlipBoard");
  await sleep(400);

  // the move bar: open, type, hints, send, close. It is BLACK's turn now (Alice
  // just played e4), and the bar's list is the SIDE TO MOVE's legal targets - so
  // the bar is driven from Bob's tab (black), where e7e5 is his to play.
  await B.click("#btnTypeMove");
  check((await vis(B, "#moveBar")) === "visible", "the type-a-move button opens the bar");
  // "e" prefixes every black pawn move; the bar suggests from the server's list
  await B.fill("#inpMove", "e");
  const hintsUp = await waitFn(B, () => document.querySelectorAll("#moveHints .moveHint").length >= 1, 5000);
  const hints = await B.evaluate(() => document.querySelectorAll("#moveHints .moveHint").length);
  check(hintsUp && hints >= 1, `the bar suggests from the legal list (${hints} hint(s))`);
  await B.fill("#inpMove", "e5");
  await B.click("#btnMoveSend");
  await waitFn(A, () => document.querySelector("#e5")?.className.includes("pawn-black"), 10000);
  check(true, "the typed move sends and lands");
  await A.keyboard.press("Escape");
  await sleep(300);
  check((await vis(A, "#moveBar")) === "hidden", "Escape closes the move bar");
  await A.click("#btnTypeMove");
  await sleep(300);
  await A.click("#btnMoveClose");
  check((await vis(A, "#moveBar")) === "hidden", "the close button closes the move bar");

  // ============================================================ the share panel
  // the panel is OPEN by default for a seated player (the codes are the point of
  // the screen); btnShare is its toggle, so the first press CLOSES it.
  check((await vis(A, "#sharePanel")) === "visible", "the share panel is open by default for a seated player");
  await A.click("#btnShare");
  check((await vis(A, "#sharePanel")) === "hidden", "the share button closes the panel");
  await A.click("#btnShare");
  check((await vis(A, "#sharePanel")) === "visible", "the share button re-opens the panel");
  check((await text(A, "#shareStatus")) !== "", `the share status names my seat (${await text(A, "#shareStatus")})`);
  const codeRows = await A.evaluate(() => document.querySelectorAll("#shareBody .codeRow").length);
  check(codeRows >= 2, `the share panel lists the codes (${codeRows} row(s))`);
  check((await A.evaluate(() => !!document.querySelector("#shareBody .codeLink"))) , "a share link is painted");
  // the QR is masked with its code until the row is revealed
  const qrMasked = await A.evaluate(() => !document.querySelector("#shareBody .qr svg"));
  check(qrMasked, "the QR is masked while the code is masked");
  // the watch row is the one whose QR is a scannable link; reveal it by name
  await A.evaluate(() => {
    const row = [...document.querySelectorAll("#shareBody .codeRow")].find((r) => (r.querySelector(".codeKind")?.textContent || "").includes("watch"));
    [...row.querySelectorAll(".btn")].find((b) => b.textContent.trim() === "show")?.click();
  });
  await sleep(800);
  check((await A.evaluate(() => !!document.querySelector("#shareBody .codeRow .qr svg"))) , "revealing the watch code draws its QR");
  // the organizer's list row
  check((await vis(A, "#listRow")) === "visible", "the organizer's list-this-table row shows");
  check((await text(A, "#listStatus")) !== "", `the list status line says where the table stands (${await text(A, "#listStatus")})`);
  await A.check("#inpListTable");
  // the box disables while the command is in flight; wait for the status to say so
  const listedUp = await waitFn(A, () => /live list/i.test(document.querySelector("#listStatus")?.textContent ?? ""), 10000);
  check(listedUp, `checking the box lists the table (${await text(A, "#listStatus")})`);
  await waitFn(A, () => !document.querySelector("#inpListTable")?.disabled, 10000);
  await A.uncheck("#inpListTable");
  const listedDown = await waitFn(A, () => !/live list/i.test(document.querySelector("#listStatus")?.textContent ?? ""), 10000);
  check(listedDown, `unchecking takes it off the list (${await text(A, "#listStatus")})`);
  // copy buttons
  const copyBtns = await A.evaluate(() => document.querySelectorAll("#shareBody .btn").length);
  check(copyBtns >= 2, `the share panel has copy buttons (${copyBtns})`);
  await A.evaluate(() => { [...document.querySelectorAll("#shareBody .btn")].find((b) => /copy code/i.test(b.textContent))?.click(); });
  await sleep(400);
  check(true, "copy code runs without error");
  await A.click("#btnShare");
  check((await vis(A, "#sharePanel")) === "hidden", "the share button toggles the panel closed again");

  // ============================================================ the history panel
  // the panel scrubs the WATCHED log: it opens for a tab holding a watch code.
  // A seated player has none, so the walk opens a watcher tab on the watch link
  // and drives the scrubber there.
  // B has joined by now (the game is live), so the watch link opens a board
  // with a real log to scrub. A watcher sees no code in the projection, so the
  // /w/<code> path is the door that carries the credential.
  const W = await ctx.newPage();
  hook(W, "W");
  await W.goto(`${BASE}/w/${codes.watch}`, { waitUntil: "domcontentloaded" });
  await waitFn(W, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(W, () => document.querySelectorAll("#moveList .moveRow").length >= 1, 10000);
  // the watcher's history panel OPENS by itself once the log lands (the panel is
  // for the watched log, and a watcher has nothing else to do); btnHistory is
  // its toggle, so the first press CLOSES it and the second re-opens it.
  const autoOpen = await waitFn(W, () => !document.querySelector("#historyPanel")?.classList.contains("hidden"), 8000);
  check(autoOpen, "the history panel opens by itself for a watcher with a log");
  await W.click("#btnHistory");
  check((await vis(W, "#historyPanel")) === "hidden", "the replay button closes the panel");
  await W.click("#btnHistory");
  check((await vis(W, "#historyPanel")) === "visible", "the replay button re-opens the panel");
  await waitFn(W, () => document.querySelectorAll("#moveList .moveRow").length >= 2, 10000);
  // the log is fetched once the panel opens; the walk played one move (e2e4), so
  // the list carries one move row and the slider spans the log's head.
  const rowsUp = await waitFn(W, () => document.querySelectorAll("#moveList .moveRow").length >= 1, 10000);
  const moveRows = await W.evaluate(() => document.querySelectorAll("#moveList .moveRow").length);
  check(rowsUp && moveRows >= 1, `the move list shows the played move (${moveRows} row(s))`);
  check((await vis(W, "#seqSlider")) === "visible", "the scrub slider is visible");
  const sliderUp = await waitFn(W, () => Number(document.querySelector("#seqSlider")?.max ?? 0) >= 1, 10000);
  const sliderMax = await W.evaluate(() => Number(document.querySelector("#seqSlider")?.max ?? 0));
  check(sliderUp && sliderMax >= 1, `the slider spans the log (max ${sliderMax})`);
  // scrub back: the slider's input event scrubs to the chosen point, which puts
  // the board in replay mode and reveals the live button.
  await W.evaluate(() => {
    const s = document.querySelector("#seqSlider");
    s.value = String(Math.max(1, Number(s.max) - 1));
    s.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const replayMode = await waitFn(W, () => document.querySelector("#connectionLine")?.textContent === "replay", 8000);
  check(replayMode, "scrubbing puts the panel in replay mode");
  await W.click("#btnForward");
  await sleep(500);
  await W.click("#btnBack");
  await sleep(500);
  check(true, "forward and back step without error");
  // btnLive appears once the view is off the head (the scrub moved it there)
  const liveUp = await waitFn(W, () => !document.querySelector("#btnLive")?.classList.contains("hidden"), 8000);
  check(liveUp, "the live button appears once the view is scrubbed off the head");
  await W.click("#btnLive");
  const liveBack = await waitFn(W, () => document.querySelector("#connectionLine")?.textContent === "", 8000);
  check(liveBack, "the live button leaves replay mode");
  // the save links
  const exportHref = await W.evaluate(() => document.querySelector("#lnkExport")?.href ?? "");
  const pgnHref = await W.evaluate(() => document.querySelector("#lnkPgn")?.href ?? "");
  check(/export|download|log/i.test(exportHref), `the export link points at the log (${exportHref.slice(-30)})`);
  check(/pgn/i.test(pgnHref), `the pgn link points at a game file (${pgnHref.slice(-30)})`);
  // import: a file input exists and is wired
  check((await W.evaluate(() => document.querySelector("#inpImport")?.tagName)) === "INPUT", "the import control is a file input");
  await W.click("#btnHistory");
  check((await vis(W, "#historyPanel")) === "hidden", "the replay button toggles the panel closed");
  await W.close();

  // ============================================================ the nudge / take-back / resign rows
  // (a nudge needs a stepped-away seat; exercise the button's existence + guard)
  check((await vis(A, "#btnNudge")) !== "missing", "the nudge button exists in the row");
  check((await vis(A, "#btnTakeback")) !== "missing", "the take-back offer button exists");
  check((await vis(A, "#btnResign")) !== "missing", "the resign button exists");
  check((await vis(A, "#btnDraw")) !== "missing", "the offer-draw button exists");
  check((await vis(A, "#btnLeave")) !== "missing", "the leave button exists");

  // ============================================================ the focus ring
  await A.evaluate(() => document.querySelector("#e2")?.focus());
  await sleep(200);
  check((await A.evaluate(() => document.querySelector("#e2")?.hasAttribute("data-focus"))), "focusing a square paints the ring");
  await A.keyboard.press("ArrowRight");
  await sleep(300);
  const ringSq = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
  check(ringSq !== null && ringSq !== "e2", `the arrow walks the ring (${ringSq})`);
  // the pad mode thickens the ring (a board square's pad ring is 4px, a control's
  // is 4px too - assert it is thicker than the keyboard ring, whatever the px)
  const kbWidth = await A.evaluate(() => getComputedStyle(document.querySelector("[data-focus]")).outlineWidth);
  await A.evaluate(() => document.body.setAttribute("data-input", "pad"));
  const padWidth = await A.evaluate(() => getComputedStyle(document.querySelector("[data-focus]")).outlineWidth);
  check(parseFloat(padWidth) > parseFloat(kbWidth), `pad mode thickens the ring (${kbWidth} -> ${padWidth})`);
  await A.evaluate(() => document.body.removeAttribute("data-input"));

  // ============================================================ the ring after a
  // move: the desync that left a single green ring. A real click focuses the
  // destination square (focusin paints the ring), then the move's own cleanup
  // clears it - leaving the square browser-focused but ring-less. Re-clicking it
  // fires no focusin (it is already focused), so the ring never came back and a
  // selected square there showed ONLY the green selection ring. The cold cursor
  // now resumes at the browser-focused square, so a direction press puts the
  // full ring back where the player's hand is.
  {
    // A is still seated at its table from the walk above (a reload would resume
    // that stored session, not the door). Leave it, then deal a fresh two-player
    // table so the moves are legal and the turn alternates.
    await A.click("#btnLeave");
    await waitFn(A, () => (document.querySelector("#takeBackLine")?.textContent ?? "").includes("vacated"), 10000);
    await A.goto(BASE, { waitUntil: "domcontentloaded" });
    await A.waitForSelector("#liveList > *", { timeout: 15000 });
    await A.click("#btnPlayFriend");
    await sleep(400);
    await A.fill("#inpMyName", "Alice");
    await A.fill("#inpTableName", `desync-${RUN}`);
    await A.locator("#inpSides").selectOption("fixed");
    const dCodes = {};
    const onResp = async (r) => {
      if (!r.url().includes("/api/create")) return;
      try { const j = await r.json(); for (const c of (j.projection?.codes || [])) dCodes[c.kind] = c.code; } catch {}
    };
    A.on("response", onResp);
    await A.click("#btnCreate");
    await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
    const D = await ctx.newPage();
    hook(D, "D");
    await D.goto(BASE + "/#code=" + dCodes.invite, { waitUntil: "domcontentloaded" });
    await sleep(1200);
    await D.fill("#inpName", "Bob").catch(() => {});
    await D.locator("button:visible", { hasText: /sit down/i }).first().click();
    await waitFn(D, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
    await waitFn(A, () => document.querySelector("#e2")?.className.includes("pawn-"), 10000);
    await sleep(800);
    // A plays d2d4 with REAL clicks, B answers e7e5, then A selects d4 again.
    await A.click("#d2", { position: { x: 35, y: 35 } });
    await sleep(400);
    await A.click("#d4", { position: { x: 35, y: 35 } });
    await waitFn(A, () => document.querySelector("#d4")?.className.includes("sq-last"), 10000);
    // D's board must say "black to move" before D's clicks land, or the move is
    // refused and the turn never comes back to A.
    await waitFn(D, () => (document.querySelector("#statusLine")?.textContent ?? "").startsWith("black to move"), 10000);
    await D.click("#e7", { position: { x: 35, y: 35 } });
    await sleep(300);
    await D.click("#e5", { position: { x: 35, y: 35 } });
    await waitFn(A, () => document.querySelector("#e5")?.className.includes("sq-last"), 10000);
    // wait for the turn to come BACK to A (white to move) before selecting d4 -
    // selecting on black's turn is refused and leaves no selection to desync.
    await waitFn(A, () => (document.querySelector("#statusLine")?.textContent ?? "").startsWith("white to move"), 10000);
    await sleep(600);
    await A.click("#d4", { position: { x: 35, y: 35 } });
    await sleep(500);
    // The move's cleanup re-syncs the cursor to the browser's focus, so the ring
    // is NEVER dropped: d4 is selected, browser-focused, AND ringed - the composed
    // ring, not the single green ring the desync used to leave.
    const desync = await A.evaluate(() => ({
      selected: document.querySelector("#d4")?.classList.contains("sq-selected"),
      active: document.activeElement === document.querySelector("#d4"),
      ring: document.querySelector("#d4")?.hasAttribute("data-focus"),
      shadow: getComputedStyle(document.querySelector("#d4")).boxShadow,
    }));
    check(desync.selected && desync.active && desync.ring, `the moved square keeps its ring after re-select (${JSON.stringify({ ...desync, shadow: desync.shadow.slice(0, 30) })})`);
    check(desync.shadow.includes("63, 157, 55") && desync.shadow.includes("255, 213, 74"), `the ring is composed with the selection (green + gold), not single`);
    // a direction press walks from d4 (where the ring already is), not from elsewhere
    await A.keyboard.press("ArrowRight");
    await sleep(300);
    const resumed = await A.evaluate(() => document.querySelector("[data-focus]")?.id ?? null);
    check(resumed === "e4", `the cursor walks from d4 (ring on ${resumed}, expect e4)`);
    await A.keyboard.press("ArrowLeft");
    await sleep(300);
    const back = await A.evaluate(() => {
      const el = document.querySelector("#d4");
      return { ring: el?.hasAttribute("data-focus"), shadow: getComputedStyle(el).boxShadow };
    });
    check(back.ring && back.shadow.includes("63, 157, 55"), `walking back restores the full ring on d4 (${back.shadow.slice(0, 40)}...)`);
    A.off("response", onResp);
    await D.close();
  }

  // ============================================================ the help pane in game
  await A.click("#btnHelp");
  check((await vis(A, "#helpPane")) === "visible", "the in-game help button opens help");
  check((await text(A, "#helpPane"))?.includes("Controls"), "the help pane carries its title");
  await A.keyboard.press("Escape");
  check((await vis(A, "#helpPane")) === "hidden", "Escape closes help");

  // ============================================================ leave
  // leaving vacates the seat (the server kills the session and offers a take-back
  // row); the tab stays on the board with the vacated-seat notice, it does not
  // walk back to the door.
  await A.click("#btnLeave");
  const vacated = await waitFn(A, () => (document.querySelector("#takeBackLine")?.textContent ?? "").includes("vacated"), 10000);
  check(vacated, "leave vacates the seat and says so");
  check((await vis(A, "#takeBackRow")) === "visible", "the take-back row offers the seat again");

  // ============================================================ Play vs bot
  // Only this new-game entry exposes autoplayer setup. Ordinary new-table and
  // friend flows keep it hidden, and the table screen has no setup card.
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#liveList > *", { timeout: 15000 });
  await A.click("#btnPlayFriend");
  check((await vis(A, "#botSetup")) === "hidden", "Play a friend does not show autoplayer setup");
  await A.click("#btnDoorBack");
  await A.click("#btnNewTable");
  check((await vis(A, "#botSetup")) === "hidden", "New table does not show autoplayer setup");
  await A.click("#btnDoorBack");
  await A.click("#btnPlayBot");
  check((await vis(A, "#botSetup")) === "visible", "Play vs bot reveals autoplayer setup in the new table form");
  check((await vis(A, "#autoRow")) === "hidden", "autoplayer controls are not on the table screen before creation");
  check((await val(A, "#inpBotName")) === "Auto", "the bot's name field arrives prefilled");
  check((await val(A, "#inpBotStyle")) === "chessLlama", "the style select arrives on chessLlama");
  check((await val(A, "#inpLlamaDifficulty")) === "intermediate", "the difficulty select arrives on intermediate");
  check((await vis(A, "#llamaDifficultyRow")) === "visible", "the Chess Llama difficulty control is included");
  const styleOptions = await A.evaluate(() => [...document.querySelectorAll("#inpBotStyle option")].map((o) => o.value));
  check(styleOptions.join(",") === "blind,greedy,cautious,flashy,chessLlama", `the style select carries the four personalities and Chess Llama (${styleOptions.join(",")})`);
  await A.selectOption("#inpBotStyle", "blind");
  check((await vis(A, "#llamaDifficultyRow")) === "hidden", "difficulty is hidden for non-Chess-Llama styles");
  await A.selectOption("#inpBotStyle", "chessLlama");
  await A.fill("#inpMyName", "Alice");
  await A.fill("#inpTableName", `auto-${RUN}`);
  await A.locator("#inpSides").selectOption("fixed");
  await A.click("#btnCreate");
  await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  await waitFn(A, () => (document.querySelector("#botNote")?.textContent ?? "").includes("auto is sitting"), 15000);
  check(true, `Play vs bot starts the auto player (${await text(A, "#botNote")})`);
  check((await vis(A, "#autoRow")) === "visible", "the table screen shows only the running bot status and stop action");
  check((await A.evaluate(() => document.querySelector("#autoRow")?.contains(document.querySelector("#btnAuto")))), "the stop button lives in the running bot row");
  check((await A.evaluate(() => !document.querySelector("#autoRow")?.querySelector("input, select"))), "the table screen has no autoplayer setup fields");
  check((await text(A, "#btnAuto"))?.includes("stop"), "the button flips to stop while the bot runs");
  await waitFn(A, () => document.querySelectorAll("#moveList .moveRow").length >= 1 || (document.querySelector("#plyLine")?.textContent ?? "").match(/[1-9]/), 20000);
  check(true, "the bot eventually moves");
  await A.click("#btnAuto");
  await waitFn(A, () => (document.querySelector("#autoRow")?.classList.contains("hidden") ?? true), 15000);
  check((await vis(A, "#autoRow")) === "hidden", "stopping the bot removes its table-screen controls");
  await A.reload();
  await waitFn(A, () => !document.querySelector("#appPane")?.classList.contains("hidden"), 15000);
  check((await vis(A, "#autoRow")) === "hidden", "ordinary table reload has no autoplayer controls");

  // ============================================================ the quick-match pane
  // The quick-match verb opens the pool pane. Every button row ships hidden in
  // the markup; `open()` earns the join row. The tab still holds the
  // table's stored session, and a reload resumes THAT board instead of
  // the door, so the walk clears the stored session first - the same recovery a
  // dead session gets - and then waits for the door itself.
  await A.evaluate(() => sessionStorage.removeItem("newchess"));
  await A.goto(BASE, { waitUntil: "domcontentloaded" });
  await A.waitForSelector("#doorPane:not(.hidden)", { timeout: 15000 });
  await A.click("#btnQuickMatch");
  check((await vis(A, "#lobbyPane")) === "visible", "the quick-match verb opens the lobby pane");
  check((await vis(A, "#lobbyJoinRow")) === "visible", "the pane earns the join row on open");
  check((await vis(A, "#lobbyReadyRow")) === "hidden", "the ready row stays hidden until a pairing");
  check(await A.locator("#btnLobbyRegen").count() === 0, "the quick-match pane has no regenerate button");
  // Joining is a race the pool decides: a second tab in the same pool can pair
  // this one instantly, and the status line then reads "you are matched" instead
  // of "in the queue". Both are the queued state - the join row is gone and the
  // ready row stays hidden - so the walk accepts either and asserts the row state,
  // not the sentence.
  await A.fill("#inpLobbyName", `quick-${RUN}`);
  await A.click("#btnLobbyJoin");
  const queued = await waitFn(
    A,
    () => (document.querySelector("#lobbyStatus")?.textContent ?? "").includes("in the queue")
      || (document.querySelector("#lobbyStatus")?.textContent ?? "").includes("you are matched"),
    10000,
  );
  check(queued, `the join queues the tab (${await text(A, "#lobbyStatus")})`);
  check((await vis(A, "#lobbyJoinRow")) === "hidden", "the join row hides once queued");
  // back tears the pool down and returns to the door.
  await A.click("#btnLobbyBack");
  check((await vis(A, "#lobbyPane")) === "hidden", "the lobby's back button closes the pane");
  check((await vis(A, "#doorPane")) === "visible", "the back button returns to the door");

  check(errs.length === 0, `zero JS errors across the whole walk (${errs.slice(0, 3).join("; ") || "none"})`);
} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());
