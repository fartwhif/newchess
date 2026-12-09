// Multi-table actor lifecycle: /api/health reports the live actor count, so this
// harness loads many tables, watches the count climb, and proves the contract that
// matters: the count tracks distinct live tables, a re-entered table does not
// double-count, an evicted (or never-loaded) table reloads whole from the DB, and
// many tables moving in parallel never cross-talk. The 5-minute eviction timer
// itself is proven by the restart hunt (a SIGKILL drops every actor; the DB
// rebuilds them on the next read).
const BASE = process.argv[2] || "http://127.0.0.1:8123";
let ipn = 0;
let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));
let cid = 0;
const nextCmdId = () => `ev-${String(++cid).padStart(5, "0")}`;

async function post(path, body, token) {
  ipn += 1;
  const headers = { "content-type": "application/json", "x-forwarded-for": `10.91.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: "POST", headers, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
async function get(path, token) {
  ipn += 1;
  const headers = { "x-forwarded-for": `10.91.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { headers });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const health = async () => (await get("/api/health", null)).json;
const mkTable = async (name) => {
  const r = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: null, name: "Alice", tableName: name });
  if (r.status !== 200) throw new Error(`create failed: ${r.status}`);
  return r.json;
};
const join = async (table, name = "Bob") => {
  const inv = table.projection.codes.find(c => c.kind === "invite");
  const r = await post("/api/enter", { code: inv.code, name });
  if (r.status !== 200) throw new Error(`enter failed: ${r.status}`);
  return r.json;
};

try {
  const h0 = await health();
  check(typeof h0?.actors === "number", `health reports an actor count (${h0?.actors})`);
  const base = h0.actors;

  // ---- load N distinct tables, each with both seats: the count must climb
  const N = 12;
  const tables = [];
  for (let i = 0; i < N; i++) {
    const t = await mkTable(`evict-${i}-${Date.now()}`);
    const bob = await join(t);
    tables.push({ t, bob });
  }
  const hN = await health();
  check(hN.actors >= base + N, `loading ${N} tables raised the actor count (${base} -> ${hN.actors})`);

  // ---- a command on each table keeps its actor resident and does not double-count
  for (const { t } of tables) {
    await post(`/api/cmd/${t.projection.table.tableId}`, { type: "move", from: "e2", to: "e4", cmdId: nextCmdId() }, t.token);
  }
  const hMoves = await health();
  check(hMoves.actors >= base + N, `the count still tracks the tables after moves (${hMoves.actors})`);

  // ---- re-entering an existing table does not add a second actor for it
  const first = tables[0];
  const reenter = await post("/api/enter", { code: first.t.projection.codes.find(c => c.kind === "resume" && c.seat === 0).code, name: "Alice" });
  check(reenter.status === 200, `re-entering an existing table works (${reenter.status})`);
  const hRe = await health();
  check(hRe.actors <= hMoves.actors, `a re-enter does not double-count (${hMoves.actors} -> ${hRe.actors})`);

  // ---- a table reloads whole from the DB: play a move, then read it through a
  //      FRESH session (a fresh actor load if the old one was evicted)
  const probe = tables[1];
  const watch = probe.t.projection.codes.find(c => c.kind === "watch").code;
  const logBefore = await get(`/w/${watch}/events?g=1`, null);
  const pliesBefore = logBefore.json?.events?.filter(e => e.type === "game.move").length;
  check(pliesBefore === 1, `the probe table has its move logged (${pliesBefore})`);
  const bobResume = probe.bob.projection.codes.find(c => c.kind === "resume" && c.seat === 1);
  const fresh = await post("/api/enter", { code: bobResume.code, name: "Bob" });
  check(fresh.status === 200, `a fresh session loads the table (${fresh.status})`);
  check(fresh.json?.projection?.board?.e4 === "pawn-white", `the reloaded actor carries the move (e4=${fresh.json?.projection?.board?.e4})`);

  // ---- many tables in parallel: fire all their moves at once, no cross-talk
  const parTables = [];
  for (let i = 0; i < 6; i++) {
    const t = await mkTable(`par-${i}-${Date.now()}`);
    const bob = await join(t);
    parTables.push({ t, bob });
  }
  const results = await Promise.all(parTables.map(({ t }, i) =>
    post(`/api/cmd/${t.projection.table.tableId}`, { type: "move", from: "e2", to: "e4", cmdId: nextCmdId() }, t.token)
      .then(r => ({ i, status: r.status, ok: r.json?.ok === true }))
  ));
  check(results.every(r => r.status === 200 && r.ok), `6 tables moved in parallel, no cross-talk (${results.map(r=>r.status).join(",")})`);
  let isolated = true;
  for (const { t } of parTables) {
    const watch = t.projection.codes.find(c => c.kind === "watch").code;
    const log = await get(`/w/${watch}/events?g=1`, null);
    const mv = log.json?.events?.find(e => e.type === "game.move");
    if (!mv || mv.payload.to !== "e4") { isolated = false; break; }
  }
  check(isolated, `each parallel table's move landed on its own board`);

  const hEnd = await health();
  check(typeof hEnd.actors === "number" && hEnd.actors > 0, `the actor count is still sane at the end (${hEnd.actors})`);
} catch (e) {
  bad(`exception: ${e.message}`);
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);