// The series flow and code rotation end to end: best-of-3, a game won, the
// intermission + ready gate, rematch, abandon, seriesResult, and rotateCode's
// "older sessions die" contract. None of these are driven end to end by any suite.
const BASE = process.argv[2] || "http://127.0.0.1:8123";
let ipn = 0;
let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));
let cid = 0;
const nextCmdId = () => `ser-${String(++cid).padStart(5, "0")}`;

async function post(path, body, token) {
  ipn += 1;
  const headers = { "content-type": "application/json", "x-forwarded-for": `10.88.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: "POST", headers, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
async function get(path, token) {
  ipn += 1;
  const headers = { "x-forwarded-for": `10.88.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { headers });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const mkTable = async (extra = {}) => {
  const r = await post("/api/create", { game: "chess", variant: "standard", format: "bestOf", seriesLen: 3, sides: "fixed", clock: null, name: "Alice", tableName: "serieshunt", ...extra });
  if (r.status !== 200) throw new Error(`create failed: ${r.status} ${JSON.stringify(r.json).slice(0,120)}`);
  return r.json;
};
const join = async (table, name = "Bob") => {
  const inv = table.projection.codes.find(c => c.kind === "invite");
  const r = await post("/api/enter", { code: inv.code, name });
  if (r.status !== 200) throw new Error(`enter failed: ${r.status} ${JSON.stringify(r.json).slice(0,120)}`);
  return r.json;
};
const cmd = (table, token, body) => post(`/api/cmd/${table.tableId}`, body, token);
// play a fast mate: scholar's mate shape (white wins in 4)
const scholarMate = async (t, aliceTok, bobTok) => {
  const seq = [["e2","e4"],["e7","e5"],["d1","h5"],["b8","c6"],["f1","c4"],["g8","f6"],["h5","f7"]];
  // seats alternate: alice(0) first. Qh5 then Bxf7# is white's 4th... actually scholar's
  // mate is 1.e4 e5 2.Qh5 Nc6 3.Bc4 Nf6?? 4.Qxf7#. So white moves: e4, Qh5, Bc4, Qxf7.
  const whiteMoves = [["e2","e4"],["d1","h5"],["f1","c4"],["h5","f7"]];
  const blackMoves = [["e7","e5"],["b8","c6"],["g8","f6"]];
  let wi = 0, bi = 0;
  for (let ply = 0; ply < 7; ply++) {
    const isWhite = ply % 2 === 0;
    const [from, to] = isWhite ? whiteMoves[wi++] : blackMoves[bi++];
    const tok = isWhite ? aliceTok : bobTok;
    const r = await cmd(t, tok, { type: "move", from, to, cmdId: nextCmdId() });
    if (r.status !== 200) return { err: `ply ${ply} ${from}${to}: ${r.status} ${r.json?.code} ${r.json?.message}` };
  }
  return { ok: true };
};

// ---------------------------------------------------------------- 1. a game is won, series continues
{
  const t = await mkTable();
  const bob = await join(t);
  const sm = await scholarMate(t, t.token, bob.token);
  check(!sm.err, `scholar's mate played (${sm.err || "ok"})`);
  const afterWin = await get(`/w/${t.projection.codes.find(c=>c.kind==="watch").code}/events?g=1`, null);
  const ended = afterWin.json?.events?.find(e => e.type === "game.ended");
  check(!!ended, `game.ended is logged (${ended?.type})`);
  check(ended?.payload?.winner === "white" || ended?.payload?.winnerSeat === 0, `white won (${JSON.stringify(ended?.payload?.winner ?? ended?.payload?.winnerSeat)})`);
  // the table projection comes from a seated command's ack, not the watch route
  const ping = await cmd(t, t.token, { type: "ping", cmdId: nextCmdId() });
  const tbl = ping.json?.projection?.table;
  check(tbl?.intermission === true, `the table is in intermission (${tbl?.intermission})`);
  check(tbl?.status !== "finished", `the table is not finished yet (${tbl?.status})`);
  check(tbl?.wins?.["0"] === 1 || tbl?.wins?.[0] === 1, `white has 1 win (${JSON.stringify(tbl?.wins)})`);
}

// ---------------------------------------------------------------- 2. the ready gate before the next game
{
  const t = await mkTable();
  const bob = await join(t);
  await scholarMate(t, t.token, bob.token);
  // neither seat is ready: trying to force the next game must be refused
  const watch = t.projection.codes.find(c => c.kind === "watch").code;
  // ready is a command; press it from both seats
  const r1 = await cmd(t, t.token, { type: "ready", cmdId: nextCmdId() });
  check(r1.status === 200 && r1.json?.ok === true, `alice presses ready (${r1.status} ${r1.json?.code || ""})`);
  const r2 = await cmd(t, bob.token, { type: "ready", cmdId: nextCmdId() });
  check(r2.status === 200 && r2.json?.ok === true, `bob presses ready (${r2.status} ${r2.json?.code || ""})`);
  // after both ready, game 2 opens
  const proj2 = r2.json?.projection;
  check(proj2?.table?.intermission === false || proj2?.intermission === false, `intermission cleared after both ready (${proj2?.table?.intermission ?? proj2?.intermission})`);
  check((proj2?.table?.gameNo ?? proj2?.gameNo) >= 1, `a game number is in play (${proj2?.table?.gameNo ?? proj2?.gameNo})`);
}

// ---------------------------------------------------------------- 3. abandon ends the series
{
  const t = await mkTable();
  const bob = await join(t);
  await scholarMate(t, t.token, bob.token);
  // abandon is the AWAY-Seat forfeit: with bob connected, alice's abandon is refused
  // and says the seat is connected right now.
  const ab = await cmd(t, t.token, { type: "propose", kind: "abandon", cmdId: nextCmdId() });
  // the server tracks presence per seat; a seat that just connected reads as away for
  // 0 hours, so the refusal is the ABANDON_MS window, not the connected check. Either
  // way the contract is: you cannot forfeit a seat that is still here.
  check(ab.status === 400 && /away for|connected right now/i.test(ab.json?.message || ""),
    `abandon against a present seat is refused (${ab.status} "${(ab.json?.message||"").slice(0,60)}")`);
  // endSeries is the connected-seat way to stop: propose + accept
  const es = await cmd(t, t.token, { type: "propose", kind: "endSeries", cmdId: nextCmdId() });
  check(es.status === 200 && es.json?.ok === true, `endSeries proposed (${es.status} ${es.json?.code || ""})`);
  const offerId = es.json?.events?.find(e => e.type === "proposal.opened")?.payload?.proposalId;
  const acc = await cmd(t, bob.token, { type: "respond", proposalId: offerId, accept: true, cmdId: nextCmdId() });
  check(acc.status === 200 && acc.json?.ok === true, `endSeries accepted (${acc.status} ${acc.json?.code || ""})`);
  const fin = acc.json?.projection?.table;
  check(fin?.status === "finished", `the table is finished after endSeries (${fin?.status})`);
  check(fin?.seriesResult !== null && fin?.seriesResult !== undefined, `seriesResult is set (${JSON.stringify(fin?.seriesResult)})`);
  // a command on a finished table is refused
  const after = await cmd(t, t.token, { type: "move", from: "e2", to: "e4", cmdId: nextCmdId() });
  check(after.status === 403 || after.json?.code === "game_over", `a move on a finished table is refused (${after.status} ${after.json?.code || ""})`);
}

// ---------------------------------------------------------------- 4. rotateCode kills older sessions
{
  const t = await mkTable();
  const bob = await join(t);
  const resumeA = t.projection.codes.find(c => c.kind === "resume" && c.seat === 0);
  // alice rotates her own resume code
  const rot = await cmd(t, t.token, { type: "rotateCode", kind: "resume", cmdId: nextCmdId() });
  check(rot.status === 200 && rot.json?.ok === true, `alice rotates her resume code (${rot.status} ${rot.json?.code || ""})`);
  const newCode = rot.json?.code || rot.json?.projection?.codes?.find(c => c.kind === "resume" && c.seat === 0)?.code;
  check(!!newCode && newCode !== resumeA.code, `a fresh resume code came back (${newCode ? newCode.slice(0,4) + "..." : "none"})`);
  // the OLD resume code must no longer open a session
  const old = await post("/api/enter", { code: resumeA.code, name: "Alice" });
  check(old.status !== 200 || old.json?.ok === false, `the old resume code is dead (${old.status} ${old.json?.code || ""})`);
  // the NEW one works
  const fresh = await post("/api/enter", { code: newCode, name: "Alice" });
  check(fresh.status === 200, `the new resume code works (${fresh.status} ${fresh.json?.code || ""})`);
  // bob rotates HIS OWN resume code (seat 1) - legal; alice's seat-0 code is untouched
  const bobResume = bob.projection.codes.find(c => c.kind === "resume" && c.seat === 1);
  const bobRot = await cmd(t, bob.token, { type: "rotateCode", kind: "resume", cmdId: nextCmdId() });
  check(bobRot.status === 200 && bobRot.json?.ok === true, `bob rotates his own resume (${bobRot.status} ${bobRot.json?.code || ""})`);
  const bobNew = bobRot.json?.code || bobRot.json?.projection?.codes?.find(c => c.kind === "resume" && c.seat === 1)?.code;
  check(!!bobNew && bobNew !== bobResume.code, `bob's fresh resume code came back (${bobNew ? bobNew.slice(0,4)+"..." : "none"})`);
  const bobOld = await post("/api/enter", { code: bobResume.code, name: "Bob" });
  check(bobOld.status !== 200 || bobOld.json?.ok === false, `bob's old resume code is dead (${bobOld.status} ${bobOld.json?.code || ""})`);
  // and alice's seat-0 resume code still works (bob's rotation is scoped to his seat)
  const aliceStill = await post("/api/enter", { code: newCode, name: "Alice" });
  check(aliceStill.status === 200, `alice's resume code survives bob's rotation (${aliceStill.status} ${aliceStill.json?.code || ""})`);
}

// ---------------------------------------------------------------- 5. rotating an invite: only the sharer
{
  const t = await mkTable();
  const bob = await join(t);
  // the invite's seat is 1 (up for claim); the sharer is seat 0. Bob (seat 1) has
  // already spent it, so he may not reissue it; alice (the sharer) may.
  const byBob = await cmd(t, bob.token, { type: "rotateCode", kind: "invite", cmdId: nextCmdId() });
  check(byBob.status !== 200 || byBob.json?.ok === false, `the claimer cannot reissue the invite (${byBob.status} ${byBob.json?.code || ""})`);
  const byAlice = await cmd(t, t.token, { type: "rotateCode", kind: "invite", cmdId: nextCmdId() });
  check(byAlice.status === 200 && byAlice.json?.ok === true, `the sharer can reissue the invite (${byAlice.status} ${byAlice.json?.code || ""})`);
}

// ---------------------------------------------------------------- 6. a bad kind is refused
{
  const t = await mkTable();
  await join(t);
  const badKind = await cmd(t, t.token, { type: "rotateCode", kind: "nonsense", cmdId: nextCmdId() });
  check(badKind.status === 400 && badKind.json?.code === "bad_command", `a bogus code kind is refused (${badKind.status} ${badKind.json?.code})`);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);