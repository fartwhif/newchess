// API-level bug hunt, round 2: corrected command shapes + harder probes.
// cmdId must be 8-64 of [0-9A-Za-z_-]; promoteTo is q/r/b/n; respond uses
// proposalId; an en-passant FEN needs its target square.
const BASE = process.argv[2] || "http://127.0.0.1:8123";
let ipn = 0;
let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));
let cid = 0;
const nextCmdId = () => `cmd-${String(++cid).padStart(5, "0")}`;

async function post(path, body, token) {
  ipn += 1;
  const headers = { "content-type": "application/json", "x-forwarded-for": `10.77.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
async function get(path, token) {
  ipn += 1;
  const headers = { "x-forwarded-for": `10.77.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { headers });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const mkTable = async (extra = {}) => {
  const r = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: null, name: "Alice", tableName: "hunt", ...extra });
  if (r.status !== 200 || !r.json?.projection) throw new Error(`create failed: ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
  return r.json;
};
const join = async (table, name = "Bob") => {
  const inv = table.projection.codes.find(c => c.kind === "invite");
  const r = await post("/api/enter", { code: inv.code, name });
  if (r.status !== 200) throw new Error(`enter failed: ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
  return r.json;
};
const cmd = (table, token, body) => post(`/api/cmd/${table.tableId}`, body, token);

// ---------------------------------------------------------------- 1. promotion (correct shapes)
{
  const t = await mkTable({ start: "k7/4P3/8/8/8/8/8/4K3 w - -" });
  await join(t);
  const mv = await cmd(t, t.token, { type: "move", from: "e7", to: "e8", promoteTo: "q", cmdId: nextCmdId() });
  check(mv.status === 200 && mv.json?.ok === true, `promotion e7e8=q accepted (${mv.status} ${mv.json?.code || ""})`);
  check(mv.json?.projection?.board?.e8 === "queen-white", `e8 holds queen-white (${mv.json?.projection?.board?.e8})`);
  // promote to a knight, explicitly
  const t2 = await mkTable({ start: "k7/4P3/8/8/8/8/8/4K3 w - -" });
  await join(t2);
  const mv2 = await cmd(t2, t2.token, { type: "move", from: "e7", to: "e8", promoteTo: "n", cmdId: nextCmdId() });
  check(mv2.json?.projection?.board?.e8 === "knight-white", `promoteTo n honoured (${mv2.json?.projection?.board?.e8})`);
  // a promotion WITHOUT promoteTo must be refused (the letter is required)
  const t3 = await mkTable({ start: "k7/4P3/8/8/8/8/8/4K3 w - -" });
  await join(t3);
  const mv3 = await cmd(t3, t3.token, { type: "move", from: "e7", to: "e8", cmdId: nextCmdId() });
  check(mv3.status !== 200 || mv3.json?.ok === false, `promotion without promoteTo refused (${mv3.status} ${mv3.json?.code || ""})`);
  // promoteTo on a NON-promotion is refused
  const mv4 = await cmd(t3, t3.token, { type: "move", from: "e1", to: "e2", promoteTo: "q", cmdId: nextCmdId() });
  check(mv4.status !== 200 || mv4.json?.ok === false, `promoteTo on a non-promotion refused (${mv4.status} ${mv4.json?.code || ""})`);
}

// ---------------------------------------------------------------- 2. en passant (with target square)
{
  const t = await mkTable({ start: "k7/8/8/3pP3/8/8/8/4K3 w - d6 0 1" });
  await join(t);
  const ep = await cmd(t, t.token, { type: "move", from: "e5", to: "d6", cmdId: nextCmdId() });
  check(ep.status === 200 && ep.json?.projection?.board?.d6 === "pawn-white" && ep.json?.projection?.board?.d5 === "blank",
    `en passant captures (d6=${ep.json?.projection?.board?.d6}, d5=${ep.json?.projection?.board?.d5})`);
  // and the same position WITHOUT the ep target: e5xd6 is then an illegal move
  const t2 = await mkTable({ start: "k7/8/8/3pP3/8/8/8/4K3 w - - 0 1" });
  await join(t2);
  const noep = await cmd(t2, t2.token, { type: "move", from: "e5", to: "d6", cmdId: nextCmdId() });
  check(noep.status !== 200 || noep.json?.ok === false, `e5xd6 without an ep target refused (${noep.status} ${noep.json?.code || ""})`);
}

// ---------------------------------------------------------------- 3. draw offer (correct cmdId + respond shape)
{
  const t = await mkTable();
  const bob = await join(t);
  const prop = await cmd(t, t.token, { type: "propose", kind: "draw", cmdId: nextCmdId() });
  check(prop.status === 200 && prop.json?.ok === true, `draw proposed (${prop.status} ${prop.json?.code || ""})`);
  const opened = prop.json?.events?.find(e => e.type === "proposal.opened");
  const offerId = opened?.payload?.proposalId;
  check(!!offerId, `proposal.opened carries a proposalId (${offerId})`);
  // answering your own offer is refused
  const self = await cmd(t, t.token, { type: "respond", proposalId: offerId, accept: true, cmdId: nextCmdId() });
  check(self.status !== 200 || self.json?.ok === false, `answering your own offer refused (${self.status} ${self.json?.code || ""})`);
  const acc = await cmd(t, bob.token, { type: "respond", proposalId: offerId, accept: true, cmdId: nextCmdId() });
  check(acc.status === 200 && acc.json?.ok === true, `draw accepted by the other seat (${acc.status} ${acc.json?.code || ""})`);
  const ended = acc.json?.projection?.table?.status;
  check(ended === "finished" || acc.json?.events?.some(e => e.type === "game.ended"), `table finished after accepted draw (status=${ended})`);
  const prop2 = await cmd(t, t.token, { type: "propose", kind: "draw", cmdId: nextCmdId() });
  check(prop2.status !== 200 || prop2.json?.ok === false, `draw after game over refused (${prop2.status} ${prop2.json?.code || ""})`);
}

// ---------------------------------------------------------------- 4. takeback flow
{
  const t = await mkTable();
  const bob = await join(t);
  await cmd(t, t.token, { type: "move", from: "e2", to: "e4", cmdId: nextCmdId() });
  await cmd(t, bob.token, { type: "move", from: "e7", to: "e5", cmdId: nextCmdId() });
  const prop = await cmd(t, t.token, { type: "propose", kind: "takeback", cmdId: nextCmdId() });
  check(prop.status === 200 && prop.json?.ok === true, `takeback proposed (${prop.status} ${prop.json?.code || ""})`);
  const offerId = prop.json?.events?.find(e => e.type === "proposal.opened")?.payload?.proposalId;
  const acc = await cmd(t, bob.token, { type: "respond", proposalId: offerId, accept: true, cmdId: nextCmdId() });
  check(acc.status === 200 && acc.json?.ok === true, `takeback accepted (${acc.status} ${acc.json?.code || ""})`);
  const board = acc.json?.projection?.board;
  check(board?.e2 === "pawn-white" && board?.e4 === "blank" && board?.e7 === "pawn-black" && board?.e5 === "blank",
    `both plies rewound (e2=${board?.e2}, e4=${board?.e4}, e7=${board?.e7}, e5=${board?.e5})`);
}

// ---------------------------------------------------------------- 5. idempotency / replay
{
  const t = await mkTable();
  await join(t);
  const id = nextCmdId();
  const m1 = await cmd(t, t.token, { type: "move", from: "e2", to: "e4", cmdId: id });
  check(m1.status === 200 && m1.json?.ok === true, `first move ok (${m1.status})`);
  const m2 = await cmd(t, t.token, { type: "move", from: "e2", to: "e4", cmdId: id });
  check(m2.status === 200 && m2.json?.replayed === true, `same cmdId replays (${m2.status} replayed=${m2.json?.replayed})`);
  // a DIFFERENT body under the same cmdId: the record is keyed by cmdId, so this
  // must replay the FIRST command, not apply the second
  const m3 = await cmd(t, t.token, { type: "move", from: "d2", to: "d4", cmdId: id });
  check(m3.status === 200 && m3.json?.replayed === true && m3.json?.projection?.board?.d4 === "blank",
    `conflicting body under same cmdId replays the first (${m3.status} d4=${m3.json?.projection?.board?.d4})`);
}

// ---------------------------------------------------------------- 6. wrong seat / out of turn / from==to
{
  const t = await mkTable();
  const bob = await join(t);
  // Bob (seat 1, black) tries to move a white piece
  const wrong = await cmd(t, bob.token, { type: "move", from: "e2", to: "e4", cmdId: nextCmdId() });
  check(wrong.status !== 200 || wrong.json?.ok === false, `black moving white's piece refused (${wrong.status} ${wrong.json?.code || ""})`);
  // white moves twice in a row
  await cmd(t, t.token, { type: "move", from: "e2", to: "e4", cmdId: nextCmdId() });
  const again = await cmd(t, t.token, { type: "move", from: "g1", to: "f3", cmdId: nextCmdId() });
  check(again.status !== 200 || again.json?.ok === false, `white moving out of turn refused (${again.status} ${again.json?.code || ""})`);
  // from == to
  const same = await cmd(t, bob.token, { type: "move", from: "e7", to: "e7", cmdId: nextCmdId() });
  check(same.status !== 200 || same.json?.ok === false, `from==to refused (${same.status} ${same.json?.code || ""})`);
}

// ---------------------------------------------------------------- 7. two racers on one invite
{
  const t = await mkTable();
  const inv = t.projection.codes.find(c => c.kind === "invite");
  const [a, b] = await Promise.all([
    post("/api/enter", { code: inv.code, name: "First" }),
    post("/api/enter", { code: inv.code, name: "Second" }),
  ]);
  // the invite is claim-once: one enter takes the seat, the other is refused.
  // (A serial second enter is the same contract; the parallel race is verify.sh §8's.)
  const one = a.status === 200 ? a : b.status === 200 ? b : null;
  const other = a.status === 200 ? b : a;
  check(!!one && one.json?.seat === 1, `first enter takes seat 1 (${one?.status} seat ${one?.json?.seat})`);
  check(other.status === 403 && other.json?.code === "claimed", `second enter refused as claimed (${other.status} ${other.json?.code})`);
}

// ---------------------------------------------------------------- 8. clock bounds
{
  const zero = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: 0, name: "Alice", tableName: "clk0" });
  check(zero.status === 400 || zero.status === 200, `clock 0 handled (${zero.status} ${zero.json?.code || ""})`);
  const neg = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: { wMs: -5, bMs: -5 }, name: "Alice", tableName: "clkneg" });
  check(neg.status === 400 && neg.json?.code === "bad_config", `negative clock bank refused (${neg.status} ${neg.json?.code})`);
  const oneSided = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: { wMs: 60000 }, name: "Alice", tableName: "clkone" });
  check(oneSided.status === 400, `one-sided clock bank refused (${oneSided.status} ${oneSided.json?.code})`);
  const noBank = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: {}, name: "Alice", tableName: "clkempty" });
  check(noBank.status === 400, `empty clock object refused (${noBank.status} ${noBank.json?.code})`);
  const huge = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: 1e9, name: "Alice", tableName: "clkhuge" });
  check(huge.status === 400 || huge.status === 200, `huge clock handled (${huge.status} ${huge.json?.code || ""})`);
  const series = await post("/api/create", { game: "chess", variant: "standard", format: "bestOf", seriesLen: 0, sides: "fixed", clock: null, name: "Alice", tableName: "ser0" });
  check(series.status === 400 || series.status === 200, `seriesLen 0 handled (${series.status} ${series.json?.code || ""})`);
}

// ---------------------------------------------------------------- 9. rotated / unknown codes
{
  const t = await mkTable();
  await join(t);
  const inv = t.projection.codes.find(c => c.kind === "invite");
  // rotate the invite (the share panel has a rotate control); the old code must die
  const rot = await post(`/api/cmd/${t.tableId}`, { type: "rotate", kind: "invite", cmdId: nextCmdId() }, t.token);
  // (rotate may not be a command; if so, this is just a refusal - the point is
  // that an UNKNOWN code is refused cleanly)
  const unk = await post("/api/enter", { code: "ZZZZZZZZZ", name: "Nobody" });
  check(unk.status === 400 || unk.status === 404 || unk.json?.ok === false, `unknown code refused cleanly (${unk.status} ${unk.json?.code || ""})`);
  const shortCode = await post("/api/enter", { code: "ABC", name: "Nobody" });
  check(shortCode.status === 400, `3-char code refused (${shortCode.status} ${shortCode.json?.code || ""})`);
}

// ---------------------------------------------------------------- 10. watch code on an unlisted table
{
  const t = await mkTable({ listed: false });
  await join(t);
  const watch = t.projection.codes.find(c => c.kind === "watch");
  check(!!watch, "unlisted table still has a watch code");
  const v = await get(`/w/${watch.code}`, null);
  check(v.status === 200 || v.status === 302, `watch route answers for an unlisted table (${v.status})`);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);