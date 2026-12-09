// Dark chess through the wire: the redaction contract end to end.
// A dark table's log is redacted while it runs and whole the moment it ends;
// the start position is withheld from the table stream while it is secret.
const BASE = process.argv[2] || "http://127.0.0.1:8123";
let ipn = 0;
let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));
let cid = 0;
const nextCmdId = () => `dark-${String(++cid).padStart(5, "0")}`;

async function post(path, body, token) {
  ipn += 1;
  const headers = { "content-type": "application/json", "x-forwarded-for": `10.86.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: "POST", headers, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
async function get(path, token) {
  ipn += 1;
  const headers = { "x-forwarded-for": `10.86.${Math.floor(ipn / 254) + 1}.${ipn % 254}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { headers });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

// a dark table with a NON-STANDARD start (so the start itself is withholdable)
const start = "k7/8/8/8/8/8/8/4K3 w - -";
const t = await post("/api/create", { game: "chess", variant: "dark", format: "single", seriesLen: 1, sides: "fixed", clock: null, name: "Alice", tableName: "darkhunt", start });
check(t.status === 200, `dark table created (${t.status})`);
const tid = t.json.projection.table.tableId;
const inv = t.json.projection.codes.find(c => c.kind === "invite");
const watch = t.json.projection.codes.find(c => c.kind === "watch");
const bob = await post("/api/enter", { code: inv.code, name: "Bob" });
check(bob.status === 200, `bob joined (${bob.status})`);

// 1. the table stream's seq 1 (table.created) must NOT carry the start while secret
const log1 = await get(`/w/${watch.code}/events?from=1&to=1`, null);
check(log1.status === 200, `table log readable (${log1.status})`);
const created = log1.json?.events?.[0];
check(created?.type === "table.created", `seq 1 is table.created (${created?.type})`);
check(created?.payload?.start === null || created?.payload?.start === undefined,
  `the start is withheld from the table stream while secret (${JSON.stringify(created?.payload?.start)})`);
check(log1.json?.redacted === true, `the read says it redacted something (${log1.json?.redacted})`);

// 2. a game move's log is redacted while the game runs
await post(`/api/cmd/${tid}`, { type: "move", from: "e1", to: "e2", cmdId: nextCmdId() }, t.json.token);
const log2 = await get(`/w/${watch.code}/events?g=1`, null);
check(log2.status === 200, `game log readable (${log2.status})`);
const moveEv = log2.json?.events?.find(e => e.type === "game.move");
check(!!moveEv, `a game.move row exists (${moveEv?.type})`);
// in dark, the piece/san/captures fields are withheld from a reader who should not see them
check(moveEv?.payload?.piece === null || moveEv?.payload?.piece === undefined,
  `the moved piece is withheld in dark (${JSON.stringify(moveEv?.payload?.piece)})`);
check(log2.json?.redacted === true, `the game log read says it redacted (${log2.json?.redacted})`);

// 3. the SEATED player sees their own game redacted the same way (the log is the record)
const seated = await get(`/w/${watch.code}/events?g=1`, t.json.token);
check(seated.json?.redacted === true, `a seated player's read is redacted too (${seated.json?.redacted})`);

// 4. play the game to its end (both kings, no pawns: force a draw or mate).
//    Simplest legal end: resign. Black resigns -> white wins -> game.ended.
const res = await post(`/api/cmd/${tid}`, { type: "resign", cmdId: nextCmdId() }, bob.json.token);
check(res.status === 200 && res.json?.ok === true, `black resigned (${res.status})`);

// 5. after the game ends, the log is WHOLE - no redaction
const log3 = await get(`/w/${watch.code}/events?g=1`, null);
check(log3.json?.redacted === undefined || log3.json?.redacted === false,
  `the log is whole after the game ends (${log3.json?.redacted})`);
const moveEv3 = log3.json?.events?.find(e => e.type === "game.move");
check(moveEv3?.payload?.piece !== null && moveEv3?.payload?.piece !== undefined,
  `the moved piece is now visible (${JSON.stringify(moveEv3?.payload?.piece)})`);
// and the start is public once one game has had its last word
const log4 = await get(`/w/${watch.code}/events?from=1&to=1`, null);
const created3 = log4.json?.events?.[0];
check(created3?.payload?.start === start || created3?.payload?.start === `${start} 0 1`,
  `the start is public after the game ended (${JSON.stringify(created3?.payload?.start)})`);

// 6. a STANDARD table's log is never redacted
const t2 = await post("/api/create", { game: "chess", variant: "standard", format: "single", seriesLen: 1, sides: "fixed", clock: null, name: "Alice", tableName: "stdhunt", start });
const inv2 = t2.json.projection.codes.find(c => c.kind === "invite");
const watch2 = t2.json.projection.codes.find(c => c.kind === "watch");
await post("/api/enter", { code: inv2.code, name: "Bob" });
await post(`/api/cmd/${t2.json.projection.table.tableId}`, { type: "move", from: "e1", to: "e2", cmdId: nextCmdId() }, t2.json.token);
const logS = await get(`/w/${watch2.code}/events?g=1`, null);
check(logS.json?.redacted === undefined, `a standard table's log is never redacted (${logS.json?.redacted})`);
const moveS = logS.json?.events?.find(e => e.type === "game.move");
check(moveS?.payload?.piece !== null && moveS?.payload?.piece !== undefined,
  `a standard table's moved piece is visible (${JSON.stringify(moveS?.payload?.piece)})`);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
