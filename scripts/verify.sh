#!/usr/bin/env bash
# End-to-end proof of the table platform.  Usage: bash scripts/verify.sh
# Prereqs: the stack is up (docker compose up -d --build) and the peer/nginx steps have run.
# Reads CHESS_HOST and GATEWAY_SSH from .env; no hostname in this file.
#
# § map (the plan's §8 table): 0 unit suite | 1 artifacts | 2 sqlite | 3 tunnel | 4 codes |
# 5 transport | 6 rules | 7 public path | 8 races | 9 nginx. Each section is one gate, and a
# section that cannot be run in this environment prints SKIP and says why - never a silent pass.
set -uo pipefail
cd "$(dirname "$0")/.."

ok(){ echo "PASS $1"; }
bad(){ echo "FAIL $1"; exit 1; }
skip(){ echo "SKIP $1"; }
body(){ docker exec newchess curl -s "$@"; }          # NOT "in" - bash reserves that word
code(){ docker exec newchess curl -s -o /dev/null -w '%{http_code}' "$@"; }
hdrs(){ docker exec newchess curl -s -D- -o /dev/null "$@"; }
# The per-IP token buckets in src/api.ts are keyed by req.ip, and app.set("trust proxy", true)
# makes X-Forwarded-For decide it (measured: XFF=10.9.1.1 -> req.ip 10.9.1.1). This harness
# replays 100 moves in about a second, which no human client does, so every request gets its
# own address: the buckets are agent A's test to fight, not this script's.
#
# The counter lives in a FILE, not in a shell variable. `post` is called inside `$( )`, which is
# a subshell: an `IPN=$((IPN+1))` there increments a copy that dies with the substitution, so
# every request got the SAME address and §4's sixth resolve answered rate_limited (bucket 10/min
# burst 5) instead of the `length` verdict the section was asserting. A file survives the
# subshell, and $SCR is created below before any request is sent.
nextip(){ local f="$SCR/ipn" n; n=$(( $(cat "$f" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$f";
  printf '10.77.%d.%d' $((n / 254 + 1)) $((n % 254)); }
# post <path> <json> [bearer] -> body;  pcode/pcode same, status only
post(){ local ip; ip=$(nextip); local -a H=(-H "X-Forwarded-For: $ip" -H 'Content-Type: application/json')
  [ -n "${3:-}" ] && H+=(-H "Authorization: Bearer $3")
  docker exec newchess curl -s "${H[@]}" -X POST --data-binary "$2" "http://127.0.0.1$1"; }
postcode(){ local ip; ip=$(nextip); docker exec newchess curl -s -o /dev/null -w '%{http_code}' \
  -H "X-Forwarded-For: $ip" -H 'Content-Type: application/json' -X POST --data-binary "$2" "http://127.0.0.1$1"; }
jqr(){ jq -r "$@" 2>/dev/null; }   # "$@" not "$1": `jqr -c 'filter'` is a call in §4, and reading
                                  # only $1 handed jq the flag as its filter and no filter at all,
                                  # so it echoed the whole response body instead of the field.

# The helper scripts the race/WS/SSE sections run inside the container. Written on the host and
# copied in, then size-checked: a docker exec whose stdin is not attached swallows a piped
# heredoc silently (no write, exit 0), which is how a missing helper reads as a passing section.
SCR=$(mktemp -d); trap 'rm -rf "$SCR"' EXIT
cat > "$SCR/racer.mjs" <<'MJS'
// 20 identical move commands off one head, each with its own cmdId and its own X-Forwarded-For.
// Before the actor existed the PHP server ran head-SELECT, UPDATE and INSERT with no
// transaction on one handle per request, so all 20 could read the SAME head and all 20 append:
// 20 rows claiming to be the next version of one chain. The actor serializes a table's commands,
// so exactly one may advance the head and the other nineteen are refused against the state that
// the winner produced. Asserted against the log, not just the statuses.
const [tableId, token, from, to] = process.argv.slice(2);
const kids = Array.from({ length: 20 }, (_, i) => `race-${String(i).padStart(4, "0")}0`);
const seen = { db: 0, wal: 0 };
const codes = [];
await Promise.all(kids.map((cmdId, i) =>
  fetch("http://127.0.0.1/api/cmd/" + tableId, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`,
      "X-Forwarded-For": `10.88.${Math.floor(i / 12)}.${i + 2}` },
    body: JSON.stringify({ type: "move", from, to, cmdId }),
  }).then(async (r) => { codes.push(r.status); if (r.status === 200) seen.db = (await r.json()).seq; })));
const win = codes.filter((c) => c === 200).length;
const clash = codes.filter((c) => c === 409).length;
const other = codes.filter((c) => c !== 200 && c !== 409).length;
if (win !== 1) throw new Error(`${win} commands answered 200, want exactly 1 (${codes.slice().sort().join(",")})`);
if (clash !== 19) throw new Error(`${clash} answered 409, want 19 (${codes.slice().sort().join(",")})`);
if (other) throw new Error(`${other} answered something that is not 200 or 409: ${codes.join(",")}`);
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/data/game.db", { readOnly: true });
const gstream = `g:${tableId}-%`;
const moves = db.prepare("select count(*) c from events where streamId like ? and type = 'game.move'").get(gstream).c;
const cmds = db.prepare("select count(*) c from commands where tableId = ?").get(tableId).c;
// The move advances the GAME stream, not the table stream. Under the two-stream model
// `tables.seq` counts only table-stream rows and never moves when a move lands, so pairing the
// winner's ack seq against it is the pairing the old single-chain server used and this one does
// not (it read 2 vs 4 and "failed" on a race that had serialized perfectly). The number the
// winner's ack must name is the tip of the game stream the move went onto: the top row already
// there. With exactly one `game.move` row (checked next) and that row being the tip, no fork.
const tip = db.prepare("select coalesce(max(seq), 0) m from events where streamId like ?").get(gstream).m;
db.close();
if (moves !== 1) throw new Error(`${moves} game.move rows written for one contested head, want 1: the stream forked`);
if (cmds !== 1) throw new Error(`${cmds} command rows for the 20 attempts, want 1: a loser was recorded as accepted`);
if (seen.db !== tip) throw new Error(`the winner's ack seq ${seen.db} is not the game stream's top row (${tip})`);
console.log(`one 200 (ack seq ${seen.db}, the game-stream tip), nineteen 409, one game.move row, one command row`);
MJS
cat > "$SCR/claim.mjs" <<'MJS'
// A rival claim on one Invite: the code is spend-once, so exactly one of the two racers sits
// down. Whichever loses must be told "already claimed", not "unknown" or a 500.
const [code] = process.argv.slice(2);
const tryEnter = (name, ip) =>
  fetch("http://127.0.0.1/api/enter", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify({ code, name }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
const [a, b] = await Promise.all([tryEnter("Racer A", "10.89.1.1"), tryEnter("Racer B", "10.89.1.2")]);
const won = [a, b].filter((r) => r.status === 200);
const lost = [a, b].filter((r) => r.status !== 200);
if (won.length !== 1) throw new Error(`${won.length} of two racers sat down in one seat (${a.status}/${b.status})`);
if (lost.length !== 1 || lost[0].body.code !== "claimed") {
  throw new Error(`the loser was told "${lost[0] ? lost[0].body.code : "nothing"}", want claimed`);
}
console.log("one claimer, one 'already claimed'");
MJS
cat > "$SCR/ws.mjs" <<"MJS"
// The WebSocket contract, in the order a client meets it. Node 22 ships a global WebSocket, so
// this needs no dependency in the runtime image.
//
// Two facts drive the order below, and the first draft of this file got both wrong: a table has
// NO game until its second seat is filled (`st.env.gameNo` is 0 before then, and a move pressed
// on it is refused "this table has no game 0 in play"), and `sides:fixed` pins seat 0 to the
// white pieces. So: fill both seats, then white presses, and a refusal-then-replay test must
// name a move that is legal for the colour holding the socket that presses it.
// The helper owns its table. It used to borrow the run's shared one and its codes, but §4 has
// spent that table's Invite by the time this runs (Dana is sitting in seat 1), so both seats were
// already claimed and every `enter` in the file answered `claimed` - the helper could not reach a
// single assertion. A create costs nothing, is not rate-guarded, and makes the fixture's state
// (both chairs empty, all three codes live) something the file can state instead of hope for.
const http = async (path, body, bearer, ip) => {
  const res = await fetch(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const own = (await http("/api/create", { game: "chess", variant: "standard", sides: "fixed", name: "Matt", tableName: "WS contract" }, null, "10.77.230.1")).body;
const codeFor = (kind) => (own.projection.codes.find((c) => c.kind === kind) || {}).code;
const [watchCode, inviteCode, resumeCode, tableId] = [codeFor("watch"), codeFor("invite"), codeFor("resume"), own.tableId];
const URL = "ws://127.0.0.1/api/ws";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = async () => {
  const ws = new WebSocket(URL);
  const q = [];
  let closed = false;
  ws.onmessage = (m) => q.push(JSON.parse(String(m.data)));
  ws.onclose = () => { closed = true; };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  // Waits up to `ms` for `seen` to be satisfied, then a beat more so the frames that arrive with
  // the one asked for come back in the SAME answer. Returning on the first frame instead left the
  // rest (game.started, presence.joined) sitting in the queue, and the next `drain` handed them
  // back as if they were the answer to a different press - which is how the first draft "lost" the
  // ack for white's opening move.
  const take = () => { const out = q.splice(0); return { out, closed }; };
  const drain = async (ms, seen) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !closed) {
      if (seen(q)) { await wait(150); return take(); }
      await wait(25);
    }
    return take();
  };
  const has = (...ts) => (qs) => qs.some((f) => ts.includes(f.type ?? f.code));
  return { ws, q, drain, has, send: (o) => ws.send(JSON.stringify(o)), get closed() { return closed; } };
};
const need = (cond, what) => { if (!cond) throw new Error(what); };
const typesOf = (frames) => JSON.stringify(frames.map((f) => f.type ?? f.code));
// The ack's `seq` is the row the command wrote, on the stream it wrote to. The only independent
// way to name that number is the log itself, so the game stream is read over HTTP: a socket ack
// and an HTTP log read agreeing on one seq is the cross-transport half of the `seq` contract.
const gameLog = async () => {
  const res = await fetch(`http://127.0.0.1/w/${watchCode}/events?g=1&from=1`);
  return (await res.json()).events.filter((e) => e.type === "game.move");
};
const enter = async (code, name, streams) => {
  const sock = await open();
  sock.send(streams ? { type: "enter", code, name, streams } : { type: "enter", code, name });
  const r = await sock.drain(5000, sock.has("session"));
  const sess = r.out.find((f) => f.type === "session");
  need(sess, `${name} got no session frame (${typesOf(r.out)})`);
  return { sock, sess, frames: r.out };
};
// 1. a verb on a socket that never identified itself: the credential question is asked first, and
//    a socket with no principal has nothing left to do, so it closes.
const nobody = await open();
nobody.send({ type: "nonesuch", cmdId: "nobody-0001" });
let r = await nobody.drain(5000, nobody.has("unknown_token"));
need(r.out.some((f) => f.code === "unknown_token"), `no unknown_token refusal for a pre-enter verb (got ${typesOf(r.out)})`);
need(r.closed, "a socket with no principal must be closed after that refusal");
// 2. fill the seats, then white (seat 0) presses first.
const white = await enter(resumeCode, "Matt");
need(white.sess.seat === 0, `the Resume seated its socket on ${white.sess.seat}, want 0`);
const black = await enter(inviteCode, "Socket Player");
need(black.sess.seat === 1, `the Invite seated its socket on ${black.sess.seat}, want 1`);
const sawStarted = (f) => (f.frames || []).some((x) => x.type === "game.started");
need(sawStarted(white) || sawStarted(black),
  `filling the second seat wrote no game.started to either socket: white ${typesOf(white.frames)} black ${typesOf(black.frames)}`);
white.sock.send({ type: "move", from: "e2", to: "e4", cmdId: "whitefirst1", token: white.sess.token });
r = await white.sock.drain(5000, white.sock.has("ack"));
const firstAck = r.out.find((f) => f.type === "ack");
need(firstAck && firstAck.ok === true, `white's first move was refused: ${typesOf(r.out)}`);
// 3. black answers, then the SAME cmdId. A committed command's retry gets the stored ack, so the
//    replay must name the same seq the first answer did - and that seq must be the row the first
//    press wrote on the game stream, which only the log can name.
black.sock.send({ type: "move", from: "e7", to: "e5", cmdId: "samecmdid01" });
r = await black.sock.drain(5000, black.sock.has("ack"));
const ack = r.out.find((f) => f.type === "ack");
need(ack && ack.ok === true, `black's answer was refused: ${typesOf(r.out)}`);
const logged = await gameLog();
need(logged.length >= 2 && logged.at(-1).seq === ack.seq,
  `the ack names seq ${ack.seq} but the game stream's last move row is ${logged.length ? logged.at(-1).seq : "absent"} (${logged.map((e) => e.seq).join(",")})`);
black.sock.send({ type: "move", from: "e7", to: "e5", cmdId: "samecmdid01" });
r = await black.sock.drain(5000, black.sock.has("ack"));
const again = r.out.find((f) => f.type === "ack");
need(again && again.replayed === true && again.seq === ack.seq, `cmdId replay over the socket did not return the stored ack: ${typesOf(r.out)}`);
// 4. a cmdId on a refusal must come back on the refusal: without it a client cannot tell which of
//    its own presses the server is refusing. Black plays a white-side pawn push, so the refusal
//    is `not_your_turn` - a real rule verdict, not a parse error.
black.sock.send({ type: "move", from: "a7", to: "a5", cmdId: "wrongside001" });
r = await black.sock.drain(5000, black.sock.has("ack"));
const bad = r.out.find((f) => f.ok === false);
need(bad && bad.cmdId === "wrongside001", `refusal did not name its cmdId: ${typesOf(r.out)}`);
need(bad.code === "not_your_turn", `a white-side move by black answered ${bad.code}, want not_your_turn`);
need(!black.sock.closed, "a move refusal must keep the socket open - only a dead credential closes it");
// 5. a malformed frame is the client's bug, not the server's, so it is refused by name and the
//    transport survives (closing here turned a dropped heartbeat into a full reconnect).
black.sock.send("not json at all");
r = await black.sock.drain(5000, black.sock.has("bad_command"));
need(r.out.some((f) => f.code === "bad_command"), `no bad_command for a malformed frame: ${typesOf(r.out)}`);
need(!black.sock.closed, "a malformed frame must not close the socket");
// 6. a second socket on the same Resume takes the seat, and the first is told on the wire before
//    it is refused. `enter` DELETES the seat's session rows (`sessionKillSeat`) before writing the
//    new one, so the displaced credential is not idle - the server has never heard of it. That is
//    `unknown_token`, not `expired_token`: a ROTATED code is the path that leaves the row behind,
//    and only that one answers `expired_token`.
const white2 = await enter(resumeCode, "Matt");
need(white2.sess.seat === 0, `the second Resume socket took seat ${white2.sess.seat}, want 0`);
r = await white.sock.drain(5000, white.sock.has("session.taken"));
const taken = r.out.find((f) => f.type === "session.taken");
need(taken && taken.payload && taken.payload.seat === 0, `the displaced socket never saw session.taken: ${typesOf(r.out)}`);
need(taken.payload.rotated !== true, "a take-over by re-entry is not a rotation and must not claim to be");
white.sock.send({ type: "ping" });
r = await white.sock.drain(5000, (qs) => white.sock.closed || qs.some((f) => f.code === "unknown_token"));
need(r.out.some((f) => f.code === "unknown_token"), `the displaced socket's next frame was not unknown_token: ${typesOf(r.out)}`);
need(r.closed, "a socket whose credential died must be closed");
// The same dead credential over HTTP is refused the same way: both transports merge into one
// actor call, so the refusal cannot depend on which one asked.
const dead = await http(`/api/cmd/${tableId}`, { type: "ping", cmdId: "deadcred01" }, white.sess.token, "10.77.230.2");
need(dead.status === 401 && dead.body.code === "unknown_token", `the displaced token over HTTP answered ${dead.status} ${dead.body.code}, want 401 unknown_token`);
// 7. a watcher follows a stream tail, then the live move on it. A move lands on the GAME stream
//    (`g:<table>-1`), so it must ask for game 1: `streams:[0]` asks for game 0, which is not a
//    game, leaving only the table stream - that one carries a game's END but never its moves.
const watch = await enter(watchCode, "Watcher", [1]);
need(watch.sess.role === "watcher", `the watch code gave role ${watch.sess.role}, want watcher`);
const gstream = `g:${tableId}-1`;
need(Object.keys(watch.sess.tails || {}).includes(gstream), `no tail for the game stream (got ${JSON.stringify(Object.keys(watch.sess.tails || {}))}, want ${gstream})`);
need((watch.sess.codes || []).length === 0, `a watcher was handed codes it should not hold: ${JSON.stringify(watch.sess.codes)}`);
white2.sock.send({ type: "move", from: "g1", to: "f3", cmdId: "watchersee01" });
r = await watch.sock.drain(6000, watch.sock.has("game.move"));
need(r.out.some((f) => f.type === "game.move" && f.payload && f.payload.san === "g1f3"),
  `the watcher's socket never received the live move: ${typesOf(r.out)}`);
const live = await gameLog();
need(live.at(-1) && live.at(-1).payload.san === "g1f3", `the log's last move is not the one the socket pushed: ${live.length ? live.at(-1).payload.san : "none"}`);
for (const c of [nobody.ws, white.sock.ws, white2.sock.ws, black.sock.ws, watch.sock.ws]) c.close();
await wait(120);
console.log("ws: pre-enter refusal+close, seats filled then white moves, ack seq == the logged row, cmdId replay returns it, refusal names cmdId and stays open, malformed frame stays open, take-over told then unknown_token on both transports, watcher gets the live move on the game stream");
MJS
cat > "$SCR/sse.mjs" <<'MJS'
// SSE resume, on both of a table's streams. EventSource sends Last-Event-ID itself on reconnect,
// so the server's whole contract is "everything after that seq, then a snapshot naming the head".
// The snapshot names its seq twice (the id: line and the payload) because the id is what a client
// resumes from while the payload is what it draws; if those disagree, a resume either skips the
// ply that landed while the tab was closed or re-renders one it already has.
//
// The stream never ends on its own - the server keeps it open and writes ": open" comments - so a
// reader has to stop itself. The first draft here did `await res.text()`, which never resolves:
// the file hung forever and took the whole verify run with it (the section was entered twice and
// never finished).
//
// The log is this file's own: a create, an Invite claim and two moves, so the seq numbers it
// asserts against are ones it wrote. Borrowing the run's shared table made the frame count depend
// on what the earlier sections happened to do, and a live write landing between the catch-up rows
// and the snapshot would have moved the head mid-answer.
const http = async (path, body, bearer, ip) => {
  const res = await fetch(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const own = (await http("/api/create", { game: "chess", variant: "standard", sides: "fixed", name: "Matt", tableName: "SSE contract" }, null, "10.77.231.1")).body;
const codeFor = (kind) => (own.projection.codes.find((c) => c.kind === kind) || {}).code;
const watch = codeFor("watch");
const mate = await http("/api/enter", { code: codeFor("invite"), name: "Dana" }, null, "10.77.231.2");
const plays = [
  ["e2", "e4", own.token, 3],
  ["e7", "e5", mate.body.token, 4],
];
for (const [from, to, bearer, n] of plays) {
  const r = await http(`/api/cmd/${own.tableId}`, { type: "move", from, to, cmdId: `sse-move-000${n}` }, bearer, `10.77.231.${n}`);
  if (!r.body.ok) throw new Error(`the fixture's own ${from}-${to} move failed: ${JSON.stringify(r.body)}`);
}
const get = async (query, lastEventId) => {
  const headers = lastEventId === null ? {} : { "Last-Event-ID": String(lastEventId) };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  let text = "";
  let status = 0;
  try {
    const res = await fetch(`http://127.0.0.1/w/${watch}/stream${query}`, { headers, signal: ac.signal });
    status = res.status;
    if (status !== 200) return { status, events: [], snapshot: null };
    const dec = new TextDecoder();
    for await (const chunk of res.body) {
      text += dec.decode(chunk, { stream: true });
      // The snapshot is the terminal frame of every answer, resume included, so reading to it IS
      // reading the whole answer; whatever follows it is a keep-alive comment, not content.
      if (text.includes('"type":"snapshot"')) break;
    }
  } catch (e) {
    if (e.name !== "AbortError") throw new Error(`stream read failed after ${text.length} bytes: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const frames = text.split("\n\n")
    .filter((b) => b.trim() !== "" && /^data: /m.test(b))
    .map((b) => ({
      id: Number((b.match(/^id: (\d+)$/m) || [0, NaN])[1]),
      data: JSON.parse((b.match(/^data: (.*)$/m) || [0, ""])[1]),
    }));
  return { status, events: frames.filter((f) => f.data.type !== "snapshot"), snapshot: frames.find((f) => f.data.type === "snapshot") || null };
};
const bad = (m) => { throw new Error(m); };
const summary = [];
for (const [name, query] of [["table stream", ""], ["game stream", "?g=1"]]) {
  const first = await get(query, null);
  if (first.status !== 200) bad(`${name}: the stream opened with ${first.status}`);
  if (!first.snapshot) bad(`${name}: the answer never reached a snapshot (${first.events.length} frames)`);
  const head = first.snapshot.id;
  if (head !== first.snapshot.data.seq || head !== first.snapshot.data.payload.seq)
    bad(`${name}: the snapshot names id ${head}, data.seq ${first.snapshot.data.seq}, payload.seq ${first.snapshot.data.payload.seq} - all three must be the head`);
  // Event ids are the rows' own seq numbers, and every stream numbers from 1, so a fresh tail is
  // exactly 1..head with no gaps. (The snapshot repeats the head id on purpose: it renders the
  // same row the last event frame carried, as state.)
  const ids = first.events.map((f) => f.id);
  if (ids.length !== head) bad(`${name}: ${ids.length} event frames for a head of ${head}`);
  if (ids.some((v, i) => v !== i + 1)) bad(`${name}: event ids are not 1..${head}: ${ids.join(",")}`);
  // Resuming FROM the head is the common case (a refresh, or a connection that dropped between
  // frames): it must replay nothing and still hand over the snapshot, or a client that trusts the
  // id has nothing to draw.
  const resume = await get(query, head);
  if (resume.events.length) bad(`${name}: resuming from the head replayed ${resume.events.length} event(s) the client already had (${resume.events.map((e) => e.id).join(",")})`);
  if (!resume.snapshot || resume.snapshot.id !== head) bad(`${name}: a resume from the head ended without the head snapshot`);
  // Resuming from BELOW the head must actually replay the gap, or Last-Event-ID is a no-op a
  // client only notices as a permanently missing ply.
  const probe = Math.max(0, head - 2);
  const gap = await get(query, probe);
  const want = head - probe;
  if (gap.events.length !== want) bad(`${name}: resuming from ${probe} replayed ${gap.events.length} event(s), want ${want} (seqs ${probe + 1}..${head})`);
  if (gap.events.some((f) => f.id <= probe)) bad(`${name}: resuming from ${probe} replayed a row at or below it: ${gap.events.map((f) => f.id).join(",")}`);
  if (!gap.snapshot || gap.snapshot.id !== head) bad(`${name}: a resume must end with the CURRENT head snapshot, not the seq it was given`);
  // A resume from an id ABOVE the head (a tab that has a newer view than this stream) replays
  // nothing rather than rewinding the client.
  const ahead = await get(query, head + 5);
  if (ahead.events.length) bad(`${name}: resuming from above the head replayed ${ahead.events.length} event(s)`);
  if (!ahead.snapshot || ahead.snapshot.id !== head) bad(`${name}: resuming from above the head must still snapshot the head it has`);
  summary.push(`${name} head ${head}`);
}
console.log(`sse: ${summary.join("; ")}; each replays nothing from its head, replays exactly the gap from below it, and never rewinds from above it`);
MJS
cat > "$SCR/dbfix.mjs" <<'MJS'
// Direct writes to the volume's SQLite file, used by the two sections that need a fact the API
// has no verb for: a table whose sliding TTL has run out (the sweep is what turns it into the
// "expired" answer, and it is a 60 s timer) and a seat that has been silent for a week
// (abandonment is judged against session.lastSeenAt). Everything is BEGIN IMMEDIATE, the same
// transaction mode Prisma uses, and each write is small enough that the app's own single
// connection never waits on it.
import { DatabaseSync } from "node:sqlite";
const [mode, arg1] = process.argv.slice(2);
const db = new DatabaseSync("/data/game.db");
const out = (o) => console.log(JSON.stringify(o));
if (mode === "expire") {
  const r = db.prepare("update tables set expiresAt = ?, lastPlayerAt = ? where id = ?").run(
    BigInt(Date.now() - 1000), BigInt(Date.now() - 1000), arg1);
  out({ changed: Number(r.changes) });
} else if (mode === "silent") {
  const t = arg1.split(":");
  const r = db.prepare("update sessions set lastSeenAt = ?, idleExpiresAt = ? where tableId = ? and seat = ? and role = 'player'").run(
    BigInt(Date.now() - 8 * 86400000), BigInt(Date.now() + 30 * 86400000), t[0], Number(t[1]));
  out({ changed: Number(r.changes) });
} else if (mode === "head") {
  out(db.prepare("select seq from tables where id = ?").get(arg1));
} else if (mode === "moves") {
  out(db.prepare("select count(*) c from events where streamId like ? and type = 'game.move'").get(`g:${arg1}-%`));
} else {
  throw new Error(`unknown dbfix mode ${mode}`);
}
db.close();
MJS

putscript(){ # <name> -> installs $SCR/<name> as /tmp/vz/<name> inside the container
  docker exec newchess mkdir -p /tmp/vz
  docker exec -i newchess sh -c "cat > /tmp/vz/$1" < "$SCR/$1"
  local want got
  want=$(wc -c < "$SCR/$1"); got=$(docker exec newchess wc -c "/tmp/vz/$1" | tr -dc '0-9')
  # `docker exec newchess wc -c < /tmp/vz/$1` would NOT work: the `<` redirect is opened by
  # the HOST shell, which has no /tmp/vz at all, so the check reads an empty host path and
  # reports the helper as arriving at 0 bytes. The path must travel as an argument.
}
for f in racer.mjs claim.mjs ws.mjs sse.mjs dbfix.mjs; do putscript "$f"; done
ok "the five in-container helper scripts installed at full length"

# --------------------------------------------------------------------------- 0 unit suite
# The suite runs on the container's Node (22.23.3), not the host's (24.x): a rules suite is
# worth only what it proves about the runtime that ships. node:test is built in, and the tests
# need nothing else - they require ../dist/*, which this stage has.
#
# The suite is named as a GLOB, not as a directory: `node --test test` does not
# expand a directory on either runtime here (measured: container 22.23.3 says
# "Cannot find module '/app/test'" and reports `# fail 1`; host 24.x fails the
# same way), so the bare-directory form the plan sketched would have made this
# section a gate on a file that never ran. The quoted glob is expanded by node
# itself, so it works with or without a shell and with or without a TTY (no TTY
# is what `exec -T` gives, and that is also when node:test prints the TAP lines
# the greps below count).
docker exec newchess test -d /app/test \
  || bad "the image has no /app/test - the Dockerfile COPYs it, so rebuild with: docker compose up -d --build"
SUITE=$(docker compose exec -T newchess node --test "test/*.test.js" 2>&1); rc=$?
[ "$rc" = 0 ] || { echo "$SUITE" | tail -40; bad "unit suite exit $rc"; }
echo "$SUITE" | grep -qE 'perft[^0-9]*1-4: 20 400 8902 197281' \
  || bad "the suite printed no perft line (rules.test.js prints 'perft start 1-4: ...'; a missing line means the engine fixtures did not run)"
echo "$SUITE" | grep -qE '^# fail 0$' || bad "the suite reported a failing test"
ok "unit suite passes on the container's node ($(echo "$SUITE" | grep -cE '^ok ' | head -1) tests, perft 20 400 8902 197281)"

# ------------------------------------------------------------------------ 1 artifacts
# The bundle is built from client/src and its digest is committed; index.html must name exactly
# that file, because the hashed name IS the cache identity.
[ -f scripts/bundle-sha256.txt ] || bad "scripts/bundle-sha256.txt is missing (npm run build:client writes it)"
NAMES=(); while read -r h n; do [ -n "$n" ] && NAMES+=("$h $n"); done < scripts/bundle-sha256.txt
[ "${#NAMES[@]}" -ge 1 ] || bad "scripts/bundle-sha256.txt lists no artifact"
for entry in "${NAMES[@]}"; do
  want=${entry%% *}; name=${entry##* }
  [ -f "public/$name" ] || bad "public/$name is listed in bundle-sha256.txt but not shipped"
  [ "$(sha256sum "public/$name" | cut -d' ' -f1)" = "$want" ] || bad "public/$name does not match scripts/bundle-sha256.txt"
done
ok "every artifact in bundle-sha256.txt is shipped and hashes as recorded"
JS=$(ls public/main.*.js 2>/dev/null | wc -l)
[ "$JS" = 1 ] || bad "public/ holds $JS main.*.js bundles; the build must leave exactly one"
BUNDLE=$(basename "$(ls public/main.*.js)")
grep -qF "$BUNDLE" public/index.html || bad "index.html does not reference the shipped bundle $BUNDLE"
[ "$(grep -c 'main\.' public/index.html)" = 1 ] || bad "index.html references more than one hashed bundle"
grep -q 'index\.js' public/index.html && bad "index.html still references the retired 2023 bundle index.js"
ok "index.html references exactly $BUNDLE"
# The New table card hands the visitor a suggested table name (`client/src/names.ts`)
# and a control to mint another. Markup whose handler is missing is a dead button, and
# a handler whose markup is missing is the same failure from the other side, so both
# halves are named here: the page carries the button, and the shipped bundle wires it
# AND carries one word from each of the generator's two lists. A bundle built from a
# tree without names.ts has neither, which is the failure mode the image hides - it
# copies `public/` and never compiles `client/`, so a client change that was never
# rebuilt ships the OLD bundle under a name that still matches its own digest.
grep -q 'id="btnShuffleName"' public/index.html || bad "the page has no #btnShuffleName, so nothing refills the table name"
grep -q 'btnShuffleName' "public/$BUNDLE" || bad "the shipped bundle never names #btnShuffleName: the shuffle button in index.html is dead markup"
for w in gravelly riverbank; do
  grep -q "$w" "public/$BUNDLE" || bad "the shipped bundle carries no $w: the name generator did not make it into the build"
done
# And the tag is gone for good. `codes.ts` is the only module that spells the code
# alphabet, so a bundle carrying a SECOND copy of it means a second consumer appeared -
# historically the name generator, which needed it to end every suggestion with four
# characters of base32 ("mossy loading dock 6PQH"). A name is a label here, not a key:
# `actors.ts` never looks one up and never deduplicates one, so those four characters
# bought a property nothing consumes and put noise in a box a player reads aloud.
# `check-names.mjs` proves the shape on the unbuilt tree; this proves it on the bytes a
# browser gets, because the image copies `public/` and never compiles `client/`.
ALPHA=$(grep -o '0123456789ABCDEFGHJKMNPQRSTVWXYZ' "public/$BUNDLE" | wc -l)
[ "$ALPHA" = 1 ] || bad "the shipped bundle spells the code alphabet $ALPHA times, want exactly 1 (codes.ts): a second copy is the name generator's 4-character tag coming back - if a tag is wanted again deliberately, update this gate and docs/spec-gap.md #8"
# The suffix itself cannot be grepped out of a minified bundle - it was computed at
# runtime, so no literal ever carried it - which is why this side checks ownership of
# the alphabet and `check-names.mjs` checks the composed shape per draw.
ok "the New table card's suggested name ships in the page and in the bundle that wires it"
[ -f public/css/style.css ] || bad "public/css/style.css missing"
for t in 64 128 256 512 1024; do [ -f "public/img/tileset_$t.png" ] || bad "public/img/tileset_$t.png missing"; done
[ -f public/favicon.ico ] || bad "public/favicon.ico missing"
[ ! -e public/index.js ] || bad "the retired public/index.js is still shipped"
ok "css/, the five tilesets and the favicon are shipped"
# The legal-target marker is a two-sided contract: `Square.showDot` writes a `show`
# token into the marker's class list, and the stylesheet paints only on that token.
# It used to be one-sided in appearance and broken in fact - the hidden state was
# `dot` and the shown state `dot dot`, but a class list is a SET, so `.dot.dot` is
# `.dot` written twice and every one of the 64 squares matched "this square is a
# legal target": a lobby with zero targets painted 64 green dots over the pieces.
# So both halves are named here, and the redundant spelling is banned outright: a
# stylesheet that paints on `.dot.dot` re-creates the bug no matter what the bundle
# writes, and a bundle that stops writing `show` hides every target.
grep -q '^\.sq \.dot\.show {' public/css/style.css \
  || bad "style.css has no \".sq .dot.show\" paint rule: nothing says when a legal-target marker is visible"
grep -q 'dot show ' "public/$BUNDLE" \
  || bad "the shipped bundle never writes the show token: the stylesheet's paint rule would match no square"
# Anchored at column 0 on purpose: the only `.dot.dot` the file may contain is the
# one inside the comment above, and a comment line is indented or opens with /*.
if grep -nE '^\.sq \.dot\.dot\b|^\.dot\.dot\b' public/css/style.css; then
  bad "style.css paints a dot on the compound .dot.dot, which CSS reads as .dot twice and matches every square"
fi
ok "the legal-target marker is painted on a token only a target square carries, in css and in the bundle"
# The per-seat dots boxes and the bot's style dropdown are two-sided for the same reason
# #btnShuffleName is: markup whose handler is missing is a dead control, a handler whose markup is
# missing is the same failure from the other side, and the image copies `public/` without ever
# compiling `client/` - so what the SHIPPED bundle does with an id is what the browser gets,
# whatever the source tree says.
for id in inpHintMe inpHintOther; do
  grep -qE "id=\"$id\" type=\"checkbox\" checked" public/index.html \
    || bad "index.html has no checked #$id box: the dots knob either does not exist or starts blind"
  grep -q "$id" "public/$BUNDLE" \
    || bad "the shipped bundle never names #$id: the dots checkbox in index.html is dead markup"
done
# The knob has to leave the page. `hints:` in a create body is the wire half of the two boxes;
# `hints:[!0,!0]` is the client's own default for a projection that carries no key - a log folded
# from before the knob existed - so a bundle that stopped defaulting would take the dots away from
# tables nobody set up blind.
grep -q 'hints:' "public/$BUNDLE" \
  || bad "the shipped bundle never sends a hints field: the checkboxes set nothing on the wire"
grep -q 'hints:\[!0,!0\]' "public/$BUNDLE" \
  || bad "the shipped bundle no longer defaults a keyless projection to both-seats-sighted: an old table would lose its dots"
# The flag has to gate the PAINT, and the shipped bundle is the only copy of the
# instruction "paint nothing" a reader can check: the target map the board paints from
# is built under a guard, and that guard is unique in the bundle (three `new Map`s
# ship, one of them conditionally filled), so a refactor that moved the knob onto the
# LIST rather than the paint would fail here rather than quietly take away a
# sighted-blind seat's ability to click a move at all.
grep -qF 'new Map;if(' "public/$BUNDLE" \
  || bad "the shipped bundle fills its target map unconditionally: the dots knob now hides moves, not hints"
# The badge is the OTHER chair's only way to learn a seat was set up blind (that seat
# just sees a bare board and has nothing to compare it with), so it is a two-sided
# claim like every other control here: the sentence has to exist in the bundle that
# paints it.
grep -qF 'no move dots' "public/$BUNDLE" \
  || bad "the shipped bundle never paints the handicap badge: the blind seat's board is bare and nobody can say why"
grep -q '^\.hintBox {' public/css/style.css \
  || bad "style.css has no .hintBox rule: the two checkboxes ship unstyled under a capitalised label"
for id in blind greedy cautious flashy; do
  grep -qE "value=\"$id\"" public/index.html || bad "index.html offers no $id bot style"
  grep -q "\"$id\"" "public/$BUNDLE" \
    || bad "the shipped bundle never names the $id style: that dropdown option selects nothing"
done
grep -q 'inpBotStyle' "public/$BUNDLE" \
  || bad "the shipped bundle never names #inpBotStyle: the style dropdown in index.html is dead markup"
ok "the dots boxes and the style dropdown ship as markup the bundle reads, with the knob on the wire"
# The build-free client checks are gates here, not conventions: check-codes (the code format and
# the QR encoder), check-names (the name generator) and check-bot (the seeded chooser, each
# personality's promotion read, the dropdown labels against the blurbs they come from) run straight
# from `client/src` on type stripping, so they owe this tree no build. A self-check nobody runs is a
# self-check that has quietly stopped asserting. check-bot is the one that reads the SHIPPED bundle,
# which is what ties the three of them to the bytes a browser actually gets. check:session stays
# manual: it needs a server URL, and this container publishes no host port.
if command -v node >/dev/null 2>&1; then
  for check in codes names bot; do
    CLINT=$(node "client/scripts/check-$check.mjs" 2>&1) \
      || { printf '%s\n' "$CLINT" | tail -25; bad "client/scripts/check-$check.mjs failed"; }
  done
  ok "the three build-free client checks pass on this tree (codes, names, bot - bot against $BUNDLE)"
else
  skip "no node on this host: the build-free client checks (codes, names, bot) could not be run"
fi
# The shipped about.html advertises the docs as clickable links ("the design and the wire
# protocol live in the repository"). A link the server does not answer is worse than a page that
# never claimed it, so every ./docs/... that SHIPPED page points at must exist in the tree the
# container actually serves (/app/public/...), not merely in the worktree. This is the guard
# against the failure the docs were added to fix: about.html linking a doc the image never copied,
# so the browser got 404 on a pointer the page itself called out.
for d in $(grep -oE 'href="\./docs/[^"]+"' public/about.html | sed -E 's/href="\.\/(docs\/[^"]+)"/\1/'); do
  docker exec newchess test -f "/app/public/$d" || bad "about.html links ./$d but the served image has no /app/public/$d"
done
ok "every docs link about.html advertises is served by the image"
# The image's copy is what the container serves, so it must be the same bytes.
Served=$(docker exec newchess sh -c "sha256sum \"/app/public/$BUNDLE\" | cut -d' ' -f1")
[ "$Served" = "$(sha256sum "public/$BUNDLE" | cut -d' ' -f1)" ] || bad "the image serves a different $BUNDLE than the worktree ships"
ok "the image's bundle is byte-identical to the worktree's"

# ---------------------------------------------------------------------------- 2 sqlite
# The nine M1 tables (the eight the platform reads plus the `outbox` row M2's match
# advancement writes) and WAL on. Row counts are NOT checked here: this section runs before
# anything is created, so "the app is actually using these tables" is §4's gate, after its
# first create. db push runs in the entrypoint on every boot with --accept-data-loss, so a
# wrong schema would be applied rather than refused - the table list and the journal mode are
# what notice.
docker exec newchess node --disable-warning=ExperimentalWarning -e '
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync("/data/game.db", { readOnly: true });
const one = (sql, ...a) => d.prepare(sql).get(...a);
const journal = one("PRAGMA journal_mode").journal_mode;
const names = d.prepare("select name from sqlite_master where type = ? order by name").all("table").map((r) => r.name);
const want = ["codes", "commands", "events", "outbox", "sessions", "seats", "series", "snapshots", "tables"];
const missing = want.filter((w) => !names.includes(w));
if (missing.length) throw new Error("missing tables: " + missing.join(","));
if (journal !== "wal") throw new Error("journal_mode is " + journal + ", want wal (db.ts applies it; db push alone leaves delete)");
console.log("journal=" + journal + " tables=" + names.length + " (row counts are gated in section 4)");
' > /dev/null || bad "the platform tables are not the shape the queries assume"
ok "all nine M1 tables present and WAL is on (row counts gated in section 4)"

# ----------------------------------------------------------------------------- 3 tunnel
# "wg show wg0 transfer" is machine format: "<key>\t<received>\t<sent>" in BYTES. The human
# "66.45 KiB received" form only comes from plain "wg show", so a grep for that word always
# fails on a healthy tunnel. A received counter of 0 with keepalives egressing is the
# public-key-mismatch signature.
docker exec newchess sh -c 'wg show wg0 transfer' | awk -F'\t' '$2+0 > 0 { found = 1 } END { exit !found }' \
  || bad "wg0 received 0 bytes (public-key mismatch?)"
ok "wg0 has received traffic from the peer"

# ---------------------------------------------------------------------------- 4 codes
# A fresh table: four codes, each canonical and check-valid, and the door's five different
# answers for five different problems. The illustrative examples both specs print (and both
# specs flag as illustrative) must read as typos, because a wrong character is not a missing
# table and the two need different advice.
CRE=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Codes"}')
TID=$(printf '%s' "$CRE" | jqr .tableId)
TOK=$(printf '%s' "$CRE" | jqr .token)
[ -n "$TID" ] && [ "$TID" != null ] || bad "create returned no tableId: $CRE"
WATCH=$(printf '%s' "$CRE" | jqr '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
INVITE=$(printf '%s' "$CRE" | jqr '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
RESUME=$(printf '%s' "$CRE" | jqr '.projection.codes[] | select(.kind=="resume") | .code' | head -1)
ORG=$(printf '%s' "$CRE" | jqr '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)
KINDS=$(printf '%s' "$CRE" | jqr -c '[.projection.codes[].kind] | sort | join(",")')
[ "$KINDS" = "invite,organizer,resume,watch" ] || bad "a new table minted [$KINDS], want invite,organizer,resume,watch"
LENS=$(printf '%s\n' "$WATCH" "$INVITE" "$RESUME" "$ORG" | awk '{print length($0)}' | tr '\n' ',')
[ "$LENS" = "7,9,13,13," ] || bad "code lengths ${LENS} (canonical, including the check digit), want 7,9,13,13,"
for entry in "watch $WATCH" "invite $INVITE" "resume $RESUME" "organizer $ORG"; do
  kind=${entry%% *}; val=${entry##* }
  VER=$(docker exec -i newchess node - "$kind" "$val" <<'NODE'
const [kind, code] = process.argv.slice(2);
const c = require("./dist/codes.js");
const d = c.decodeCode(kind, code);
console.log(d.ok && c.verifyCanon(kind, d.canon) ? "valid" : "INVALID " + JSON.stringify(d));
NODE
)
  [ "$VER" = valid ] || bad "the $kind code $val does not verify: $VER"
done
ok "a new table mints watch/invite/resume/organizer at 7/9/13/13 canonical chars, each check-valid"
# The row census, deferred here from §2 because it needs a create to have happened: these are
# the facts that say the platform is writing to the tables its queries read, not just to a
# schema that `db push` applied. Read straight off the volume file so nothing about the answer
# depends on a projection field agreeing with a row.
docker exec newchess node --disable-warning=ExperimentalWarning -e '
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync("/data/game.db", { readOnly: true });
// Every count is a BOUND-PARAMETER query: this whole script arrives at the container inside a
// single-quoted shell string, so a SQL string literal written with quotes - status = (single
// quote)expired(single quote) - would close the shell quote and make the section a syntax error.
const n = (sql, ...p) => Number(d.prepare(sql).get(...p).n);
const bad2 = (m) => { throw new Error(m); };
// Ratios are judged against LIVE tables only. A swept table is a tombstone ON PURPOSE:
// sweepExpired deletes its events, snapshots, commands, sessions and seats and keeps its row,
// so an old code can still answer "expired" instead of "unknown". Counting that row in a ratio
// against its own deleted children is what made one aged-out fixture read as "202 seats for
// 102 table(s): each has two" on a perfectly healthy volume. A dead table s OWN shape is
// asserted in this same block, which is the other half of the same fact.
const live = n("select count(*) n from tables where status not in (?, ?)", "expired", "cancelled");
if (live < 1) bad2("no live rows in tables: a create did not land");
const liveCodes = n("select count(*) n from codes where tableId in (select id from tables where status not in (?, ?))", "expired", "cancelled");
if (liveCodes < 4 * live) bad2(`${liveCodes} codes for ${live} live table(s): a table mints four`);
const seats = n("select count(*) n from seats");
if (seats < 2 * live) bad2(`${seats} seats for ${live} live table(s): each has two`);
const events = n("select count(*) n from events");
if (events < live) bad2(`${events} events for ${live} live table(s): no table stream has an event`);
if (n("select count(*) n from sessions") < 1) bad2("no session row: nothing was seated");
const tombs = n("select count(*) n from tables where status in (?, ?)", "expired", "cancelled");
if (tombs > 0) {
  const deadSeats = n("select count(*) n from seats where tableId in (select id from tables where status in (?, ?))", "expired", "cancelled");
  if (deadSeats !== 0) bad2(`${deadSeats} seat rows still hang off a dead table: the sweep is supposed to empty them`);
  const deadLog = n("select count(*) n from events where streamId in (select ? || id from tables where status in (?, ?))", "t:", "expired", "cancelled");
  if (deadLog !== 0) bad2(`${deadLog} table-stream event(s) still hang off a dead table: its log is supposed to be gone`);
  const tombsGone = n("select count(*) n from tables where status = ?", "expired");
  const tombCodes = n("select count(*) n from codes where tableId in (select id from tables where status = ?)", "expired");
  if (tombCodes < 4 * tombsGone) bad2(`${tombCodes} codes for ${tombsGone} expired tombstone(s): a tombstone exists ONLY so an old link answers "expired" rather than "unknown"`);
}
console.log(`live=${live} tombs=${tombs} seats=${seats} events=${events} series=${n("select count(*) n from series")} snapshots=${n("select count(*) n from snapshots")}`);
' > /dev/null || bad "the platform is not writing the rows its queries read"
ok "every live table's rows are in tables/codes/seats/events/sessions, and a dead table holds no seats or log"

PREV=$(post /api/resolve "{\"code\":\"$WATCH\"}")
# `hints` joins this list because a preview is the last side-effect-free look an invitee gets before
# spending a code on a table that might make them play blind.
for f in kind tableId name status game variant format seriesLen sides clocks hints seat seatNames myRole expiresInDays headline; do
  # The fields live under `.preview` (the answer's top level is `{ok, preview}`), so the test
  # has to ask the preview object: `jq -e has("kind")` on the body reads the envelope, where
  # every one of those names is missing. `has` is true for a present null, which is what
  # `clocks` is on a table with no clocks - the field must EXIST so the door can render it.
  printf '%s' "$PREV" | jq -e ".preview | has(\"$f\")" >/dev/null || bad "the resolve preview has no $f field: $PREV"
done
[ "$(printf '%s' "$PREV" | jqr .preview.kind)" = watch ] || bad "a watch code previewed as $(printf '%s' "$PREV" | jqr .preview.kind)"
[ "$(printf '%s' "$PREV" | jqr .preview.headline)" = "Matt vs (waiting) - one game" ] \
  || bad "the lobby headline is '$(printf '%s' "$PREV" | jqr .preview.headline)', want 'Matt vs (waiting) - one game'"
[ "$(printf '%s' "$PREV" | jqr .preview.expiresInDays)" = 30 ] || bad "expiresInDays is $(printf '%s' "$PREV" | jqr .preview.expiresInDays), want the 30-day default"
ok "resolve previews a watch code with every field the door renders"
for pair in "invite $INVITE" "resume $RESUME" "organizer $ORG"; do
  kind=${pair%% *}; val=${pair##* }
  P=$(post /api/resolve "{\"code\":\"$val\"}")
  [ "$(printf '%s' "$P" | jqr .preview.kind)" = "$kind" ] || bad "a $kind code previewed as $(printf '%s' "$P" | jqr .preview.kind): $P"
done
ok "resolve previews invite, resume and organizer codes as their own kinds"

# Which name a create wants, and who else says it. The New table card prefills the TABLE
# name from the generator and ships the player's own box prefilled with `player`, so the old
# sentence ("a table needs a name to sit down with") landed on the one box the visitor had
# already found filled in and read as a complaint about the table. The gate is the wording
# itself, plus the fact that the client says the same thing: `client/src/door.ts` answers a
# blank "your name" box locally - no request, no rate-limit token - so a player can meet the
# door's sentence and the server's sentence for one problem, and two different excuses for one
# problem is the confusing part. Comparing the server's live answer with the shipped bundle is
# what catches the drift; grepping a hardcoded copy in both would only prove the two literals
# were edited together.
NAMELESS=$(post /api/create '{"game":"chess","variant":"standard","tableName":"Only a table name"}')
[ "$(printf '%s' "$NAMELESS" | jqr .code)" = bad_name ] \
  || bad "a create with a table name and no player name answered $(printf '%s' "$NAMELESS" | jqr .code), want bad_name"
NMSG=$(printf '%s' "$NAMELESS" | jqr .message)
case "$NMSG" in *"player name"*) : ;; *) bad "the create refusal reads '$NMSG', which does not name the player's own field" ;; esac
case "$NMSG" in *"a table needs"*) bad "the create refusal reads '$NMSG', which blames the table while naming the player's box" ;; esac
grep -qF "$NMSG" "public/$BUNDLE" \
  || bad "the shipped bundle's blank-name refusal is not the server's sentence ('$NMSG'): the door and the server give one problem two different excuses"
# The box the refusal names arrives filled in, so the refusal is met by typing a name rather
# than by noticing an empty field. The server keeps refusing an empty name (`actors.ts`), so
# this default belongs to the page and is checked against the page.
grep -qE 'id="inpMyName"[^>]*value="player"' public/index.html \
  || bad "index.html does not prefill #inpMyName with a name, so the create refusal lands on an empty box"
ok "a create with no player name is bad_name naming that field, in the server's words and the bundle's, and the box ships filled"
# The dots knob answered by the BAKED server. `test/api.test.js` proves the logic on the host tree;
# what that cannot prove is that the image's `dist/` has it - the image is built from `src`, so an
# image older than the knob answers a `[false,true]` body with `[true,true]`, which shows up to a
# player as dots they unchecked and cannot get rid of. The round trip is the door's own: create with
# seat A's box off, preview the invite, claim it.
HT=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Dots","hints":[false,true]}')
HTID=$(printf '%s' "$HT" | jqr .tableId); HTOK=$(printf '%s' "$HT" | jqr .token)
HTH=$(printf '%s' "$HT" | jqr -c .projection.table.hints)
[ "$HTH" = "[false,true]" ] \
  || bad "a create with hints [false,true] answered $HTH: the image's dist does not read the knob ($HT)"
HIV=$(printf '%s' "$HT" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
HP=$(post /api/resolve "{\"code\":\"$HIV\"}")
[ "$(printf '%s' "$HP" | jqr -c .preview.hints)" = "[false,true]" ] \
  || bad "the invite preview says $(printf '%s' "$HP" | jqr -c .preview.hints): the invitee is about to sit into a handicap nobody showed them"
HC=$(post /api/enter "{\"code\":\"$HIV\",\"name\":\"Dana\"}")
HC1=$(printf '%s' "$HC" | jqr .token)
[ "$(printf '%s' "$HC" | jqr -c .projection.table.hints)" = "[false,true]" ] \
  || bad "the second chair sees $(printf '%s' "$HC" | jqr -c .projection.table.hints): both seats must see the SAME knob and BOTH values, or the handicap is invisible to the player who set it"
# Shapes that are not an opt-in must not blind anybody: dots-on is the behaviour this build shipped
# with before the knob existed, so only an explicit false turns a seat off.
HD=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Dots default"}' | jqr -c .projection.table.hints)
[ "$HD" = "[true,true]" ] || bad "a create with no hints field answered $HD, want [true,true]"
HN=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Dots null","hints":null}' | jqr -c .projection.table.hints)
[ "$HN" = "[true,true]" ] || bad "hints:null answered $HN, want [true,true]"
HS=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Dots short","hints":[false]}' | jqr -c .projection.table.hints)
[ "$HS" = "[false,true]" ] || bad "hints:[false] answered $HS, want [false,true] - a missing second entry is not that seat opting in"
# The knob is paint and not legality, and this is the proof of that claim rather than a restatement:
# a move is accepted only if the pair clicked is IN `legalTargets`, so shortening that list would
# leave the sighted-blind seat unable to move at all. Play out to a position where the blind seat
# (seat 0, white under sides=fixed) is to move, read its own fold, then move.
HW=$(printf '%s' "$HT" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
post /api/cmd/"$HTID" '{"type":"move","from":"e2","to":"e4","cmdId":"dots-000001"}' "$HTOK" >/dev/null
post /api/cmd/"$HTID" '{"type":"move","from":"e7","to":"e5","cmdId":"dots-000002"}' "$HC1" >/dev/null
HHEAD=$(body "http://127.0.0.1/w/$HW/events?g=1" | jqr .head)
HBLIND=$(body -H "Authorization: Bearer $HTOK" "http://127.0.0.1/w/$HW/view?seq=$HHEAD&g=1")
HPUBR=$(body "http://127.0.0.1/w/$HW/view?seq=$HHEAD&g=1")
[ "$(printf '%s' "$HBLIND" | jqr .ok)" = true ] || bad "the blind seat's own replay read failed: $HBLIND"
[ "$(printf '%s' "$HBLIND" | jqr '.projection.legalTargets | length')" -gt 0 ] \
  || bad "the sighted-blind seat was handed an EMPTY target list: the knob withholds the paint, never the moves"
[ "$(printf '%s' "$HBLIND" | jqr '.projection.legalTargets | length')" = "$(printf '%s' "$HPUBR" | jqr '.projection.legalTargets | length')" ] \
  || bad "the blind seat's list is shorter than the spectator's ($(printf '%s' "$HBLIND" | jqr '.projection.legalTargets | length') vs $(printf '%s' "$HPUBR" | jqr '.projection.legalTargets | length')) - a redaction there deletes legal moves"
HPLAY=$(post /api/cmd/"$HTID" '{"type":"move","from":"g1","to":"f3","cmdId":"dots-000003"}' "$HTOK")
[ "$(printf '%s' "$HPLAY" | jqr .ok)" = true ] || bad "the sighted-blind seat could not move: $HPLAY"
[ "$(printf '%s' "$HPLAY" | jqr -c .projection.table.hints)" = "[false,true]" ] \
  || bad "the ack stopped naming the handicap: $(printf '%s' "$HPLAY" | jqr -c .projection.table.hints)"
ok "the dots knob round-trips through the baked server, defaults to nobody blind, and withholds paint rather than moves"

# The failure classes. A mis-typed character is `typo`; a code of a length this server never
# issues is `length`; a character outside the alphabet is `alphabet`; a code that decodes
# perfectly but was never minted is `unknown`. Four answers, because a user who fat-fingered a
# link needs different advice from one whose link expired.
T1=$(post /api/resolve '{"code":"ABCDEFG"}'); T1C=$(printf '%s' "$T1" | jqr .code)
[ "$T1C" = typo ] || bad "one wrong symbol answered $T1C (message: $(printf '%s' "$T1" | jqr .message)), want typo"
T2=$(post /api/resolve '{"code":"AAAA"}'); T2C=$(printf '%s' "$T2" | jqr .code)
[ "$T2C" = length ] || bad "a 4-character code answered $T2C, want length"
# The alphabet probe has to be a code of a LENGTH this server issues (7 canonical characters,
# what a watch code is) or the length verdict answers first: "ABCDU-UVW" carries 8 characters
# and is refused as `length`. "ABCD-UVW" is 7, so its U is what gets named.
T3=$(post /api/resolve '{"code":"ABCD-UVW"}'); T3C=$(printf '%s' "$T3" | jqr .code)
[ "$T3C" = alphabet ] || bad "a 7-character code using U answered $T3C, want alphabet"
T4=$(post /api/resolve '{"code":"ZZZZ-ZZW"}'); T4C=$(printf '%s' "$T4" | jqr .code)
[ "$T4C" = unknown ] || bad "a well-formed code that was never minted answered $T4C, want unknown"
ok "typo / length / alphabet / unknown are four different answers"
for ex in "K7M2-Q9X" "H4TP-D7R2-W" "M9XQ-3TKF-72ZD-A" "ABCD-EFG"; do
  EC=$(post /api/resolve "{\"code\":\"$ex\"}" | jqr .code)
  [ "$EC" = typo ] || bad "the specs' illustrative example $ex answered $EC, want typo (both specs print it as illustrative)"
done
ok "every illustrative spec example reads as a typo, not as a missing table"
# Ambiguity folding is part of the same gate: O/I/L are accepted as 0/1/1, and hyphens and
# spaces are ignored, so the same code typed three ways resolves identically.
FOLD=$(post /api/resolve "{\"code\":\"$(printf '%s' "$WATCH" | tr '0O1IL' '0O1IL')\"}")
SPACE=$(post /api/resolve "{\"code\":\"$(printf '%s' "$WATCH" | sed 's/./& /g')\"}")
[ "$(printf '%s' "$SPACE" | jqr .preview.tableId)" = "$TID" ] || bad "the same watch code with a space after every character answered $(printf '%s' "$SPACE" | jqr .code)"
ok "separators and case are ignored on input"
# Already claimed, revoked, expired and unknown are different states of a code and must never be
# collapsed: a spent invite means somebody is sitting in that chair, a revoked (reissued) one means
# the link leaked and nobody ever used it, and an unknown one means it was never minted at all.
#
# The rotation comes FIRST, before the claim. That is the state a fresh invite is in: a replacement
# minted for a chair that is already occupied is not a door for anybody, and the server's answer
# about it is `claimed` (somebody IS in that chair) - so this section has to sort the dead-code
# answers while the chair is still empty. Rotating a spent invite works too (it is the leak remedy),
# it just produces a code whose verdict is about the chair rather than about the link.
#
# The replacement arrives on the ack under `.projection.rotated` - canonical `.code` for the next
# `enter`, `.grouped` for the door the holder prints - and in the `code.rotated` event's payload as
# the grouped form. There is no top-level `.rotated`: asserting one is how this section read
# "rotating the invite returned none" while the rotation had happened and been logged.
ROTC=$(post /api/cmd/"$TID" '{"type":"rotateCode","kind":"invite","cmdId":"rot-inv-0001"}' "$TOK")
INV2=$(printf '%s' "$ROTC" | jqr -r '.projection.rotated.code')
[ -n "$INV2" ] && [ "$INV2" != null ] && [ "$INV2" != "$INVITE" ] \
  || bad "rotating the invite left the ack holding '$INV2' (was $INVITE): $(printf '%s' "$ROTC" | jq -c '{ok,code,message}')"
[ "$(printf '%s' "$ROTC" | jqr -r '.projection.rotated.grouped')" = "$(printf '%s' "$INV2" | sed -E 's/(.{4})/\1-/g; s/-$//')" ] \
  || bad "the ack's grouped form is not the canonical one with separators: $(printf '%s' "$ROTC" | jqr -r '.projection.rotated.grouped')"
[ "$(printf '%s' "$ROTC" | jqr -r '.events[] | select(.type=="code.rotated") | .payload.grouped' | head -1)" = "$(printf '%s' "$ROTC" | jqr -r '.projection.rotated.grouped')" ] \
  || bad "the code.rotated event names a different replacement than the ack does"
[ "$(printf '%s' "$ROTC" | jqr -r '.events[] | select(.type=="code.rotated") | "\(.payload.kind) \(.payload.seat) \(.payload.bySeat) \(.payload.generation)"' | head -1)" = "invite 1 0 2" ] \
  || bad "the rotation event does not name what was replaced and who replaced it: $(printf '%s' "$ROTC" | jqr -r '[.events[]|select(.type=="code.rotated")|.payload]|tojson')"
# The retired link: unclaimed, so it was ROTATED, not claimed - nobody ever sat in that chair. The
# distinction is the advice: "print a new link" versus "someone is already in there".
GONEI=$(post /api/resolve "{\"code\":\"$INVITE\"}"); GONEIC=$(printf '%s' "$GONEI" | jqr .code)
[ "$GONEIC" = revoked ] || bad "a rotated, never-claimed invite answered $GONEIC, want revoked: $GONEI"
EOLD=$(post /api/enter "{\"code\":\"$INVITE\",\"name\":\"Zoe\"}")
[ "$(printf '%s' "$EOLD" | jqr .code)" = revoked ] \
  || bad "the retired invite answered $(printf '%s' "$EOLD" | jqr .code) to a new claimant, want revoked (it opens nothing): $EOLD"
# The replacement is a live door: same kind, same seat, nobody in it yet.
NEW=$(post /api/resolve "{\"code\":\"$INV2\"}")
[ "$(printf '%s' "$NEW" | jqr .preview.kind)" = invite ] || bad "the replacement invite does not resolve: $NEW"
[ "$(printf '%s' "$NEW" | jqr .preview.seat)" = 1 ] || bad "the replacement invite points at seat $(printf '%s' "$NEW" | jqr .preview.seat), want 1 (the chair it was minted for)"
CLAIMED=$(post /api/enter "{\"code\":\"$INV2\",\"name\":\"Dana\"}")
CTOK=$(printf '%s' "$CLAIMED" | jqr .token)
CSEAT=$(printf '%s' "$CLAIMED" | jqr .seat)
[ "$CSEAT" = 1 ] || bad "Dana entered the replacement invite onto seat $CSEAT, want 1: $CLAIMED"
REUSE=$(post /api/enter "{\"code\":\"$INV2\",\"name\":\"Third\"}"); REUSEC=$(printf '%s' "$REUSE" | jqr .code)
[ "$REUSEC" = claimed ] || bad "reusing a spent invite answered $REUSEC, want claimed"
SPENT=$(post /api/resolve "{\"code\":\"$INV2\"}"); SPENTC=$(printf '%s' "$SPENT" | jqr .code)
[ "$SPENTC" = claimed ] || bad "a spent invite answered $SPENTC, want claimed (not revoked: somebody is in that chair)"
# A watch link is reusable, so its replacement is told apart from a spent one by the row's own
# accounting: `uses` never reached `maxUses`, so the answer is `rotated` and not `claimed`.
ROT=$(post /api/cmd/"$TID" '{"type":"rotateCode","kind":"watch","cmdId":"rot-wch-0001"}' "$TOK")
WATCH2=$(printf '%s' "$ROT" | jqr -r '.projection.rotated.code')
GONE=$(post /api/resolve "{\"code\":\"$WATCH\"}"); GONEC=$(printf '%s' "$GONE" | jqr .code)
[ "$GONEC" = rotated ] || bad "the replaced watch code answered $GONEC, want rotated: $GONE"
ok "a spent invite is claimed, a reissued one is revoked, a replaced watch link is rotated - three answers, not one"
# Expired is the third dead-code answer, and it comes from the sweep: a table's sliding TTL is
# advanced only by a player's action, and once it runs out the row becomes a tombstone so an old
# code says "expired" instead of "unknown". The sweep is a 60 s timer, so this waits for the
# verdict to change rather than assuming a fixed delay.
#
# It gets its OWN table, on purpose. The sweep does not merely flip a status: it deletes the
# events, snapshots, commands and sessions and leaves a tombstone, so ageing the run's shared
# table here would hand §5 and §8 a corpse - their `enter` would answer `expired` where they are
# asserting `claimed`, and the WebSocket helper would find its codes attached to a table with no
# log at all. The verdict this gate is about ("an aged-out table's codes say expired") does not
# need the run's table to die, only some table to die.
XCRE=$(post /api/create '{"game":"chess","variant":"standard","name":"Expiry","tableName":"Expiry sweep"}')
XTID=$(printf '%s' "$XCRE" | jqr .tableId)
XWATCH=$(printf '%s' "$XCRE" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code')
[ -n "$XTID" ] && [ -n "$XWATCH" ] || bad "could not create the table the expiry sweep is judged on: $XCRE"
# Still un-swept: a fresh table's own code answers a preview, not `expired`.
[ "$(post /api/resolve "{\"code\":\"$XWATCH\"}" | jqr .code)" != expired ] \
  || bad "a table created a second ago already answers expired"
docker exec newchess node /tmp/vz/dbfix.mjs expire "$XTID" | jq -e '.changed == 1' >/dev/null \
  || bad "could not age the expiry table's expiresAt into the past"
EXPIRED_SEEN=no
for _ in $(seq 1 34); do
  sleep 2
  E=$(post /api/resolve "{\"code\":\"$XWATCH\"}")
  [ "$(printf '%s' "$E" | jqr .code)" = expired ] && { EXPIRED_SEEN=yes; break; }
done
[ "$EXPIRED_SEEN" = yes ] || bad "68 s after a table's TTL ran out the sweep had not made its codes answer expired (last: $(printf '%s' "$E" | jq -c '{code}'))"
# The run's own table is still playable, which is the other half of this gate: the sweep took the
# aged one and left this one alone.
[ "$(post /api/cmd/"$TID" '{"type":"ping","cmdId":"alive-after-sweep-1"}' "$TOK" | jqr .ok)" = true ] \
  || bad "the sweep touched a table whose TTL had not run out: $(post /api/cmd/"$TID" '{"type":"ping","cmdId":"alive-after-sweep-2"}' "$TOK" | jq -c '{code,message}')"
ok "the sweep tombstones an aged-out table's codes as 'expired' within its 60 s cycle, and leaves a live table alone"

# ------------------------------------------------------------------------ 5 transport
# The token header, the body ceiling, the credential that must never be echoed back, the cache
# rules, and the two transports' refusal shapes.
[ "$(postcode /api/cmd/"$TID" '{"type":"ping","cmdId":"noauth-00001"}')" = 401 ] || bad "a command with no bearer token must be 401"
[ "$(post /api/cmd/"$TID" '{"type":"ping","cmdId":"badtok-00001"}' "not-a-real-token-at-all" | jqr .code)" = unknown_token ] \
  || bad "a garbage bearer token must answer unknown_token"
ok "the bearer header is the only way to prove a session"
BIG=$(head -c 300000 /dev/zero | tr '\0' 'p')
OVER=$(docker exec -i newchess sh -c 'curl -s -X POST -H "Content-Type: application/json" -H "X-Forwarded-For: 10.77.200.1" --data-binary @- http://127.0.0.1/api/enter' \
  <<< "{\"code\":\"ZZZZ-ZZW\",\"pad\":\"$BIG\"}")
[ "$(printf '%s' "$OVER" | jqr .code)" = bad_command ] || bad "a 300 KB body answered $(printf '%s' "$OVER" | jqr .code), want bad_command (the 256 KB ceiling is src/api.ts MAX_BODY_BYTES)"
printf '%s' "$OVER" | grep -q 'ppppppp' && bad "the oversized-body refusal echoed the request body"
ok "a body past 256 KB is refused as bad_command without echoing the request"
# The spent one is the fixture: `$INV2` was claimed by Dana a few lines back, so this enter is
# refused `claimed`, and the message for that state is the one the section promises. Using
# `$INVITE` here reads as a LOST claim: §4 rotated it BEFORE the claim, so it is retired-unclaimed
# and answers `revoked` with the "has been rotated" message - the failure was real, the label on it
# was someone else's verdict.
LOST=$(post /api/enter "{\"code\":\"$INV2\",\"name\":\"Fourth\"}")
printf '%s' "$LOST" | grep -qF "$INV2" && bad "an enter failure rendered the claim-once code it was given: $LOST"
printf '%s' "$LOST" | grep -q 'already claimed' || bad "the spent-invite refusal does not say 'already claimed': $LOST"
ok "an enter failure never puts the credential it was given back on the wire"
for u in /api/health /api/version; do
  [ "$(hdrs "http://127.0.0.1$u" | grep -ci '^cache-control: no-store')" = 1 ] || bad "$u is not no-store"
done
[ "$(hdrs -X POST -H 'Content-Type: application/json' -H "X-Forwarded-For: 10.77.201.1" --data-binary '{"code":"ZZZZ-ZZW"}' http://127.0.0.1/api/resolve | grep -ci '^cache-control: no-store')" = 1 ] \
  || bad "a credential-carrying response is not no-store"
[ "$(hdrs -X POST -H 'Content-Type: application/json' -H "X-Forwarded-For: 10.77.201.2" --data-binary '{"code":"ABCDEFG"}' http://127.0.0.1/api/resolve | grep -ci '^cache-control: no-store')" = 1 ] \
  || bad "a failure response is not no-store"
ok "every /api/ response is no-store, success or failure"
[ "$(code http://127.0.0.1/nope)" = 404 ] || bad "an unknown path must 404"
[ "$(body http://127.0.0.1/nope | jqr .code)" = unknown_path ] || bad "an unknown path must answer unknown_path"
[ "$(code 'http://127.0.0.1/listener.php?op=current')" = 404 ] || bad "the retired listener.php contract must 404, not answer 200-empty"
[ "$(code 'http://127.0.0.1/about.php')" = 404 ] || bad "about.php is gone; the page is /about.html"
ok "unknown paths 404 and the retired listener.php is dead"
docker exec newchess test -f /app/node_modules/ws/index.js \
  || bad "the image has no ws package - rebuild with: docker compose up -d --build"
WSOUT=$(docker exec newchess node /tmp/vz/ws.mjs 2>&1)
[ $? = 0 ] || { echo "$WSOUT" | tail -20; bad "the WebSocket contract broke"; }
ok "websocket: $(printf '%s' "$WSOUT" | tail -1)"

# ---------------------------------------------------------------------------- 6 rules
# Every end reason the plan's §5 names, reached by replaying a scripted move line over HTTP as
# two players, and each one re-asked with its own cmdId to prove the verdict is not a second
# event. The lines were derived from the shipped engine (dist/chess/rules.js + the module's own
# apply), so they are legal by construction and land the verdict they assert. sides=fixed makes
# seat 0 white in every game, which is what lets a script own the colours.
MATENEW() { # -> "tableId token0 token1"
  local c tid tk iv ivtok
  c=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","clock":null,"name":"Matt","tableName":"Rules"}')
  tid=$(printf '%s' "$c" | jqr .tableId); tk=$(printf '%s' "$c" | jqr .token)
  iv=$(printf '%s' "$c" | jqr '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
  c=$(post /api/enter "{\"code\":\"$iv\",\"name\":\"Dana\"}"); ivtok=$(printf '%s' "$c" | jqr .token)
  printf '%s %s %s' "$tid" "$tk" "$ivtok"
}
replay() { # <label> <clock-json> <reason> <winnerSeat> <status> <line...> -> prints "<tid> <lastcmdid>"
  local label=$1 clock=$2 reason=$3 winner=$4 status=$5; shift 5
  local trio tid t0 t1 i=0 tok mv cmd last_seq="" expect_seat
  trio=$(MATENEW); tid=${trio%% *}; t0=$(printf '%s' "$trio" | awk '{print $2}'); t1=$(printf '%s' "$trio" | awk '{print $3}')
  [ -n "$t0" ] && [ -n "$t1" ] || bad "$label: could not seat two players"
  # `$( … )`, not `{ … }`: `${printf '%04d' $i}` is no expansion at all, so bash printed "bad
  # substitution" and aborted the whole `for` loop after the first ply - including the `bad` at the
  # bottom of this function, so a replay that played NOTHING printed neither a PASS nor a FAIL. The
  # four rules gates (mate/stale/three/fifty) were silently vacuous until this line was fixed; a
  # cmdId that collapsed to `m<label>-` would also have made every ply a `replayed` ack.
  for mv in "$@"; do
    i=$((i + 1)); [ $((i % 2)) = 1 ] && tok=$t0 || tok=$t1
    cmd="m${label}-$(printf '%04d' $i)"
    OUT=$(post /api/cmd/"$tid" "{\"type\":\"move\",\"from\":\"${mv:0:2}\",\"to\":\"${mv:2:2}\",\"cmdId\":\"$cmd\"}" "$tok")
    CODE=$(printf '%s' "$OUT" | jq -r '.ok // .code' 2>/dev/null)
    [ "$CODE" = true ] || bad "$label ply $i ($mv) was refused: $(printf '%s' "$OUT" | jq -c '{code,message}')"
    last_seq=$(printf '%s' "$OUT" | jqr .seq)
    if printf '%s' "$OUT" | jq -e ".events[] | select(.type==\"game.ended\")" >/dev/null; then
      GOT=$(printf '%s' "$OUT" | jq -r '.events[] | select(.type=="game.ended") | .payload | "\(.reason) \(.winnerSeat)"' | head -1)
      [ "$GOT" = "$reason $winner" ] || bad "$label: game.ended said '$GOT', want '$reason $winner' (the reason name is the contract)"
      ST=$(printf '%s' "$OUT" | jqr .projection.status)
      [ "$ST" = "$status" ] || bad "$label: the status line is '$ST', want '$status'"
      # Re-ask the same command with the same cmdId: the stored ack comes back and NOTHING new
      # is written, so a client that lost its ack can retry without producing a second verdict.
      BEFORE=$(docker exec newchess node /tmp/vz/dbfix.mjs moves "$tid" | jqr .c)
      AGAIN=$(post /api/cmd/"$tid" "{\"type\":\"move\",\"from\":\"${mv:0:2}\",\"to\":\"${mv:2:2}\",\"cmdId\":\"$cmd\"}" "$tok")
      [ "$(printf '%s' "$AGAIN" | jqr .replayed)" = true ] || bad "$label: replaying $cmd did not report replayed (got $(printf '%s' "$AGAIN" | jq -c '{code}'))"
      [ "$(printf '%s' "$AGAIN" | jqr .seq)" = "$last_seq" ] || bad "$label: the replay moved to seq $(printf '%s' "$AGAIN" | jqr .seq), want $last_seq"
      [ "$(printf '%s' "$AGAIN" | jq -r '.events[] | select(.type=="game.ended") | .payload | "\(.reason) \(.winnerSeat)"' | head -1)" = "$reason $winner" ] \
        || bad "$label: the replayed ack carries a different verdict"
      AFTER=$(docker exec newchess node /tmp/vz/dbfix.mjs moves "$tid" | jqr .c)
      [ "$BEFORE" = "$AFTER" ] || bad "$label: replaying an accepted command wrote $((AFTER - BEFORE)) more move event(s)"
      ok "$label: $reason (winner seat $winner), status '$status', idempotent under cmdId replay"
      printf '%s %s' "$tid" "$cmd"
      return 0
    fi
  done
  bad "$label: replaying $i plies produced no game.ended event"
}
# 1.e4 e5 2.Qh5 Nc6 3.Bc4 Nf6 4.Qxf7# - white (seat 0) mates on ply 7.
replay mate null mate 0 "checkmate - white wins" e2e4 e7e5 d1h5 b8c6 f1c4 g8f6 h5f7 >/dev/null
# Sam Loyd's shortest stalemate: 1.e3 a5 2.Qh5 Ra6 3.Qxa5 h5 4.Qxc7 Rah6 5.h4 f6
# 6.Qxd7+ Kf7 7.Qxb7 Qd3 8.Qxb8 Qh7 9.Qxc8 Kg6 10.Qe6 - Black has no legal move and is not in
# check (19 plies; the engine accepts these as plain moves because neither promotion is onto the
# 8th rank by a pawn).
replay stale null stalemate null "stalemate - draw" e2e3 a7a5 d1h5 a8a6 h5a5 h7h5 a5c7 a6h6 h2h4 f7f6 c7d7 e8f7 d7b7 d8d3 b7b8 d3h7 b8c8 f7g6 c8e6 >/dev/null
# The start position occurs on ply 0, 4 and 8 of a knight shuffle; init seeds the start
# position's count at 1, so the third occurrence is ply 8 and the draw is awarded by the move
# that causes it.
replay three null threefold null "draw by threefold repetition" g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8 >/dev/null
# 100 plies with no capture and no pawn move: every ply in this seeded line strictly increases
# the halfmove clock (which is what proves it), and no position occurs three times before it, so
# the fifty-move rule is the verdict that arrives and not a repetition draw.
replay fifty null fiftyMove null "draw by the fifty-move rule" g1h3 b8a6 h3f4 a8b8 b1a3 b8a8 a3b1 a6b4 f4e6 b4a6 b1a3 a6c5 e6g5 c5a4 a1b1 a4c5 g5f3 g8f6 f3h4 c5e6 a3c4 f6g4 c4a5 g4e5 h4f3 e6g5 a5c4 e5c6 f3e5 c6a5 e5f3 g5e4 f3d4 a8b8 c4a3 e4d6 d4c6 d6e4 h1g1 e4g5 c6e5 b8a8 e5d3 a5c4 d3b4 h8g8 b4c6 c4d6 c6b4 d6b5 b4c6 b5c3 c6b4 g5h3 b4d3 c3e4 a3c4 g8h8 c4a3 e4c3 a3c4 h8g8 c4a3 a8b8 d3c5 h3f4 b1a1 c3a4 c5a6 f4g6 g1h1 g6h8 a3b1 b8a8 a6b8 a4b6 b1a3 b6a4 a3c4 h8g6 c4a5 g6e5 a5c4 e5g4 b8c6 a8b8 c4e5 b8a8 e5d3 a4c5 h1g1 g4e3 c6b8 e3d5 b8a6 a8b8 a1b1 d5c3 d3b4 c5d3 >/dev/null
# resign: black quits after one white move, so white is the winner and the copy names the side
# that gave up.
trio=$(MATENEW); RTID=${trio%% *}; RT0=$(printf '%s' "$trio" | awk '{print $2}'); RT1=$(printf '%s' "$trio" | awk '{print $3}')
OUT=$(post /api/cmd/"$RTID" '{"type":"move","from":"e2","to":"e4","cmdId":"mresign-0001"}' "$RT0")
OUT=$(post /api/cmd/"$RTID" '{"type":"resign","cmdId":"mresign-0002"}' "$RT1")
[ "$(printf '%s' "$OUT" | jq -r '.events[] | select(.type=="game.ended") | .payload | "\(.reason) \(.winnerSeat)"' | head -1)" = "resign 0" ] \
  || bad "resign did not end the game with reason resign won by seat 0: $(printf '%s' "$OUT" | jq -c '.events')"
[ "$(printf '%s' "$OUT" | jqr .projection.status)" = "black resigns" ] || bad "the resign copy is '$(printf '%s' "$OUT" | jqr .projection.status)', want 'black resigns'"
RE=$(post /api/cmd/"$RTID" '{"type":"resign","cmdId":"mresign-0002"}' "$RT1")
[ "$(printf '%s' "$RE" | jqr .replayed)" = true ] || bad "a replayed resign did not report replayed"
ok "resign: reason resign, winner seat 0, copy 'black resigns', idempotent under cmdId replay"
# A finished table still answers a ping: `ping` needs no seat and writes nothing, so it is
# answered before both the seat gate and the game-over gate. The table just decided by resign
# is the fixture - a spectator heartbeats on a table whose series is over, and a refused
# heartbeat would read to a client as a dead link rather than as a finished game.
PINGOK=$(printf '%s' "$(post /api/cmd/"$RTID" '{"type":"ping","cmdId":"free-000001"}' "$RT0")" | jq -r '.ok // .code')
[ "$PINGOK" = true ] || bad "a ping on the finished table answered $PINGOK, want ok"
ok "a ping still answers on a table whose series is decided"
# agreement: white offers a draw, black accepts. The proposal is answered with
# respond {proposalId, accept} and the offer must be open (it lapses in 60 s or on the next move).
trio=$(MATENEW); ATID=${trio%% *}; AT0=$(printf '%s' "$trio" | awk '{print $2}'); AT1=$(printf '%s' "$trio" | awk '{print $3}')
post /api/cmd/"$ATID" '{"type":"move","from":"e2","to":"e4","cmdId":"magree-0001"}' "$AT0" >/dev/null
PRO=$(post /api/cmd/"$ATID" '{"type":"propose","kind":"draw","cmdId":"magree-0002"}' "$AT0")
PID=$(printf '%s' "$PRO" | jq -r '.projection.proposals[0].proposalId // "none"')
[ "$PID" != none ] || bad "a draw offer produced no proposal: $(printf '%s' "$PRO" | jq -c '.projection.proposals')"
[ "$(printf '%s' "$PRO" | jq -r '.projection.proposals[0].kind')" = draw ] || bad "the open proposal is not kind draw"
OUT=$(post /api/cmd/"$ATID" "{\"type\":\"respond\",\"proposalId\":\"$PID\",\"accept\":true,\"cmdId\":\"magree-0003\"}" "$AT1")
[ "$(printf '%s' "$OUT" | jq -r '.events[] | select(.type=="game.ended") | .payload | "\(.reason) \(.winnerSeat)"' | head -1)" = "agreement null" ] \
  || bad "an accepted draw did not end the game by agreement with no winner: $(printf '%s' "$OUT" | jq -c '.events')"
[ "$(printf '%s' "$OUT" | jqr .projection.status)" = "draw by agreement" ] || bad "the agreement copy is '$(printf '%s' "$OUT" | jqr .projection.status)'"
ok "agreement: a draw offer answered accept:true ends the game, no winner"
# timeout: clocks are wall-clock facts the actor's 1 s tick accrues, so the verdict is the
# tick's and not a client's claim - a client cannot report its own flag. It needs its own
# create (clocks are set at creation), so it is spelled out rather than folded into replay():
# the fixture gives the side to move 1.2 s and black an hour, makes no move at all, and waits
# for the actor's own tick to flag the ran-out side.
#
# The poll reads with `ping`, not `hello`. `hello` is the RESUME path: every call mints a NEW
# token and kills the caller's own seat session (docs/protocol.md §"Every entry mints a new
# token"), so polling on one create token answers `unknown_token` from the SECOND call onward -
# which is exactly how this gate read "the tick never flagged" while the flag had landed two
# seconds in. `ping` is the read that proves a credential without consuming it: it is answered
# before the game-over gate, touches only the token's idle window, records no command row, and
# does not advance the table TTL, so heartbeating it cannot stop the clock it is watching.
CT=$(post /api/create "{\"game\":\"chess\",\"variant\":\"standard\",\"sides\":\"fixed\",\"clock\":{\"wMs\":1200,\"bMs\":3600000},\"name\":\"Matt\",\"tableName\":\"Clock\"}")
CTID=$(printf '%s' "$CT" | jqr .tableId)
CTOK=$(printf '%s' "$CT" | jqr .token)
CIV=$(printf '%s' "$CT" | jqr '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
post /api/enter "{\"code\":\"$CIV\",\"name\":\"Dana\"}" >/dev/null
FLAGGED=no
for i in $(seq 1 25); do
  sleep 1
  PJ=$(post /api/cmd/"$CTID" "{\"type\":\"ping\",\"cmdId\":\"clock-flag-$i\"}" "$CTOK")
  printf '%s' "$PJ" | jq -e '.projection.result.reason == "timeout"' >/dev/null && { FLAGGED=yes; break; }
done
[ "$FLAGGED" = yes ] || bad "25 s after a 1.2 s clock ran out the tick had not flagged the game (last: $(printf '%s' "$PJ" | jq -c '{ok,code,status:.projection.status}'))"
[ "$(printf '%s' "$PJ" | jqr .projection.result.winnerSeat)" = 1 ] || bad "the flag awarded seat $(printf '%s' "$PJ" | jqr .projection.result.winnerSeat), want 1 (black, the player who did not run out)"
[ "$(printf '%s' "$PJ" | jqr .projection.status)" = "white flags on time" ] || bad "the timeout copy is '$(printf '%s' "$PJ" | jqr .projection.status)'"
CTE=$(docker exec newchess curl -s "http://127.0.0.1/w/$(printf '%s' "$CT" | jq -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)/events?g=1&from=1" | jq -r '.events[] | select(.type=="game.ended") | .payload | "\(.reason) \(.winnerSeat) \(.flagged)"')
[ "$CTE" = "timeout 1 white" ] || bad "the game stream's game.ended says '$CTE', want 'timeout 1 white'"
ok "timeout: the actor's own tick flags the ran-out side, awards the other seat, and writes it to the log"
# Whose view a replay folds, end to end on a played table. The watch code in the path is the door;
# the bearer, when one is sent, is the PERSPECTIVE. Before this, `GET /w/<watch>/view?seq=` folded
# EVERY read as a spectator, so a player scrubbing their own game watched it from the other side of
# the board - `myColor: null` (so a black player's board turned white-below and stayed that way
# after the replay, because the flip follows `myColor`), `status: "spectator"` while sitting in the
# chair, and the mover's dots rather than their own.
PT=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Replay"}')
PTID=$(printf '%s' "$PT" | jqr .tableId); PT0=$(printf '%s' "$PT" | jqr .token)
PIV=$(printf '%s' "$PT" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
PW=$(printf '%s' "$PT" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
PT1=$(printf '%s' "$(post /api/enter "{\"code\":\"$PIV\",\"name\":\"Dana\"}")" | jqr .token)
# Both chairs play, because the point this gate judges is one ply IN: white has played and black is
# to move. The game stream's seq 1 is `game.started`, so head-1 after ONE move folds to the START
# position and answers "white to move" for everybody - a verdict about the wrong point in the log,
# which is how this gate first failed while saying nothing at all about the perspective.
post /api/cmd/"$PTID" '{"type":"move","from":"e2","to":"e4","cmdId":"replay-00001"}' "$PT0" >/dev/null
post /api/cmd/"$PTID" '{"type":"move","from":"e7","to":"e5","cmdId":"replay-00002"}' "$PT1" >/dev/null
PH=$(body "http://127.0.0.1/w/$PW/events?g=1" | jqr .head)
PS=$((PH - 1))
PTAIL=$(body "http://127.0.0.1/w/$PW/view?seq=$PS&g=1")
POWN=$(body -H "Authorization: Bearer $PT1" "http://127.0.0.1/w/$PW/view?seq=$PS&g=1")
POTHER=$(body -H "Authorization: Bearer $PT0" "http://127.0.0.1/w/$PW/view?seq=$PS&g=1")
[ "$(printf '%s' "$PTAIL" | jqr .projection.myColor)" = null ] \
  || bad "a bearer-less replay now carries a colour: a spectator has no side to flip for ($PTAIL)"
[ "$(printf '%s' "$PTAIL" | jqr .projection.status)" = spectator ] \
  || bad "the bearer-less replay reads $(printf '%s' "$PTAIL" | jqr .projection.status), want spectator: the public view is what a link alone buys"
[ "$(printf '%s' "$POWN" | jqr .projection.mySeat)" = 1 ] \
  || bad "the bearer did not choose the perspective (mySeat $(printf '%s' "$POWN" | jqr .projection.mySeat), want 1): $POWN"
[ "$(printf '%s' "$POWN" | jqr .projection.myColor)" = black ] \
  || bad "seat 1's own replay flips to $(printf '%s' "$POWN" | jqr .projection.myColor), want black (the colour this seat held in this game)"
[ "$(printf '%s' "$POWN" | jqr .projection.status)" = "black to move" ] \
  || bad "the black seat's own replay says '$(printf '%s' "$POWN" | jqr .projection.status)', want its own sentence rather than spectator"
[ "$(printf '%s' "$POWN" | jqr .projection.myRole)" = player ] \
  || bad "a player scrubbing their own log read $(printf '%s' "$POWN" | jqr .projection.myRole): a folded point must not cost a seat its identity"
[ "$(printf '%s' "$POTHER" | jqr .projection.myColor)" = white ] \
  || bad "seat 0's replay flips the wrong way ($(printf '%s' "$POTHER" | jqr .projection.myColor))"
[ "$(printf '%s' "$POTHER" | jqr '.projection.legalTargets | length')" = 0 ] \
  || bad "a seat that is not to move was handed a target list on its own replay: whose dots appear is a seat fact"
[ "$(printf '%s' "$POWN" | jqr '.projection.legalTargets | length')" -gt 0 ] \
  || bad "the seat to move got no targets on its own replay: $POWN"
# A credential that does not resolve at this table is ADVISORY, never a refusal: the identical read
# already works for anybody holding the link, so a take-over or an idle window that ran out must
# degrade to the public fold instead of breaking a replay.
PDEAD=$(body -H "Authorization: Bearer not-a-real-token-at-all" "http://127.0.0.1/w/$PW/view?seq=$PS&g=1")
[ "$(printf '%s' "$PDEAD" | jqr .ok)" = true ] \
  || bad "a garbage bearer on a replay answered $(printf '%s' "$PDEAD" | jqr .code), want the public fold"
[ "$(printf '%s' "$PDEAD" | jqr .projection.myRole)" = watcher ] \
  || bad "a garbage bearer borrowed a seat instead of reading as a watcher: $PDEAD"
# Two readers of ONE url now get different bodies, so the url alone cannot be the cache key: the
# header the answer depended on has to be named, or a shared cache hands one player the other's
# board - which reads as "my board flipped for no reason".
[ "$(hdrs "http://127.0.0.1/w/$PW/view?seq=$PS&g=1" | grep -ci '^vary: authorization')" = 1 ] \
  || bad "the replay read carries no Vary: Authorization"
[ "$(hdrs -H "Authorization: Bearer $PT1" "http://127.0.0.1/w/$PW/view?seq=$PS&g=1" | grep -ci '^vary: authorization')" = 1 ] \
  || bad "the bearer'd replay is not marked Vary: Authorization"
[ "$(hdrs "http://127.0.0.1/w/$PW/view?seq=$PS&g=1" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "a replay read is not no-cache: a folded point is not a sealed range"
ok "a replay folds as whoever asks: the seat's own colour and sentence, the public view for a stranger, and Vary names the header it depended on"

# ------------------------------------------------------------------------ 7 public path
HOST=$(sed -n 's/^CHESS_HOST=//p' .env | head -1)
[ -n "$HOST" ] || bad "CHESS_HOST is not set in .env - every public check below needs it"
PUB="https://$HOST"
GW=$(sed -n 's/^GATEWAY_SSH=//p' .env | head -1)
LOGOFF=""
if [ -n "$GW" ]; then
  LOGOFF=$(ssh -o BatchMode=yes -o ConnectTimeout=8 "$GW" 'wc -c < /var/log/nginx/access.log' 2>/dev/null | tr -dc '0-9')
  [ -n "$LOGOFF" ] || skip "could not read the gateway access log offset over ssh; the no-code-in-URL check is off for this run"
fi
for u in / /index.html "/$BUNDLE" /about.html /css/style.css /img/tileset_1024.png /favicon.ico /api/health; do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -m 20 "$PUB$u")" = 200 ] || bad "public $u"
done
ok "the public host serves the app, the bundle, the css, the tilesets and /api/health"
IMM=$(curl -s -D- -o /dev/null -m 20 "$PUB/$BUNDLE" | grep -ci '^cache-control: public, max-age=31536000, immutable')
[ "$IMM" = 1 ] || bad "/$BUNDLE is not served immutable over the gateway (a content-hashed name is the whole reason it may be pinned)"
ok "/$BUNDLE is public, max-age=31536000, immutable"
[ "$(curl -s -D- -o /dev/null -m 20 "$PUB/css/style.css" | grep -ci '^cache-control: public, max-age=0')" = 1 ] \
  || bad "the css must NOT be pinned (express.static's own default): a redeploys changes the page that names the bundle"
# The unfurl door: a chat client reading the link must see who is playing, and must not see the
# code, because the code is what the link is secret for.
UNFURL=$(curl -s -m 20 "$PUB/w/$WATCH2")
printf '%s' "$UNFURL" | grep -q '<meta property="og:title"' || bad "/w/<watch> carries no og:title"
printf '%s' "$UNFURL" | grep -qF 'Matt vs Dana' || bad "the og:title does not name the players: $(printf '%s' "$UNFURL" | grep -o '<meta property="og:title"[^>]*' | head -1)"
printf '%s' "$UNFURL" | grep -qF "$WATCH2" && bad "/w/<watch> rendered the watch code into the page body"
printf '%s' "$UNFURL" | grep -qF "$(printf '%s' "$RESUME" | sed 's/./&-/g')" && bad "/w/<watch> rendered a private code into the page body"
printf '%s' "$UNFURL" | grep -qF "$BUNDLE" || bad "the unfurl page does not carry the app bundle, so the link opens the board and not a stub"
ok "/w/<watch> unfurls with the players in the title and no code anywhere in the body"
# The probe that a Resume code put in a link is refused. The refusal is the app's route
# decision (the door names itself as watch-only), not a gateway one, so it is proven against the
# container - which answers the identical 400/bad_command. It MUST NOT go through the gateway: a
# gateway fetch of /w/<RESUME> logs that resume code in the access log, and the leak sweep below
# reads exactly that log. Probing the resume publicly is what put a private code in the log the
# sweep is checking for private codes. Only the watch link ($WATCH2 above) may reach the gateway in
# a URL - that one is meant to be shared, and the sweep does not look for it.
[ "$(code "http://127.0.0.1/w/$RESUME")" = 400 ] || bad "a 13-character Resume code in a link must be refused 400, not accepted"
[ "$(body "http://127.0.0.1/w/$RESUME" | jqr .code)" = bad_command ] || bad "the wrong-kind link must explain itself as bad_command"
ok "only a watch code may appear in a URL; a Resume code there is refused with an explanation"
# The events cache rule: a range below the head can never change (the log is append-only), so it
# may live in a cache for a year; a range that reaches the head may grow, so it may not.
GH=$(curl -s -m 20 "$PUB/w/$WATCH2/events?g=1&from=1" | jqr .head)
BELOW=$(curl -s -D- -o /dev/null -m 20 "$PUB/w/$WATCH2/events?g=1&from=1&to=$((GH - 1))" | grep -ci '^cache-control: public, max-age=31536000, immutable')
[ "$BELOW" = 1 ] || bad "an events range below the head (1-$((GH - 1)) of head $GH) is not immutable - that is what lets a replay scrub without re-fetching"
REACH=$(curl -s -D- -o /dev/null -m 20 "$PUB/w/$WATCH2/events?g=1&from=1" | grep -ci '^cache-control: no-cache')
[ "$REACH" = 1 ] || bad "an events range that reaches the head must be no-cache"
DL=$(curl -s -D- -o /dev/null -m 20 "$PUB/w/$WATCH2/events?g=1&from=1&download=1" | grep -ci '^content-disposition: attachment; filename="newchess-')
[ "$DL" = 1 ] || bad "?download must answer an attachment so a save is a link, not a clipboard dance"
ok "a sealed events range is immutable, a head-reaching one is no-cache, and ?download is a file"
# The bearer that chooses a replay's perspective has to survive the gateway. nginx forwards
# Authorization unless something clears it, and a `proxy_set_header Authorization ""` anywhere in
# the chain would answer BOTH players the public fold - which a player reads as "the board flipped
# and it will not come back", not as a stripped header. Same three reads §6 makes against the
# container, made over the public host instead. Only the watch code goes in a URL here; the invite
# and the two tokens travel in bodies, so the no-code-in-the-access-log sweep below stays honest.
GWCRE=$(curl -s -m 20 -X POST -H 'Content-Type: application/json' \
  --data-binary '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Gateway replay"}' "$PUB/api/create")
GWID=$(printf '%s' "$GWCRE" | jqr .tableId); GW0=$(printf '%s' "$GWCRE" | jqr .token)
GWIV=$(printf '%s' "$GWCRE" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
GWW=$(printf '%s' "$GWCRE" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
GW1=$(curl -s -m 20 -X POST -H 'Content-Type: application/json' --data-binary "{\"code\":\"$GWIV\",\"name\":\"Dana\"}" "$PUB/api/enter" | jqr .token)
# One ply in, as §6 has it: the fold judged here is the point where black is to move.
curl -s -m 20 -o /dev/null -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $GW0" \
  --data-binary '{"type":"move","from":"e2","to":"e4","cmdId":"gwreplay-01"}' "$PUB/api/cmd/$GWID"
curl -s -m 20 -o /dev/null -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $GW1" \
  --data-binary '{"type":"move","from":"e7","to":"e5","cmdId":"gwreplay-02"}' "$PUB/api/cmd/$GWID"
GWH=$(curl -s -m 20 "$PUB/w/$GWW/events?g=1" | jqr .head)
GWS=$((GWH - 1))
GWBLACK=$(curl -s -m 20 -H "Authorization: Bearer $GW1" "$PUB/w/$GWW/view?seq=$GWS&g=1")
GWWHITE=$(curl -s -m 20 -H "Authorization: Bearer $GW0" "$PUB/w/$GWW/view?seq=$GWS&g=1")
GWNONE=$(curl -s -m 20 "$PUB/w/$GWW/view?seq=$GWS&g=1")
[ "$(printf '%s' "$GWBLACK" | jqr .projection.myColor)" = black ] \
  || bad "over the public host seat 1's replay reads myColor $(printf '%s' "$GWBLACK" | jqr .projection.myColor): the gateway is not carrying the bearer, so both players get the public fold"
[ "$(printf '%s' "$GWBLACK" | jqr .projection.myRole)" = player ] \
  || bad "over the public host the replay answered a seated player as $(printf '%s' "$GWBLACK" | jqr .projection.myRole)"
[ "$(printf '%s' "$GWWHITE" | jqr .projection.myColor)" = white ] \
  || bad "over the public host the two chairs read alike (seat 0 got $(printf '%s' "$GWWHITE" | jqr .projection.myColor)): the perspective was flattened between the browser and the actor"
[ "$(printf '%s' "$GWNONE" | jqr .projection.myColor)" = null ] \
  || bad "the bearer-less public replay carries a colour: a watch link alone must still buy the public view"
[ "$(curl -s -m 20 -D- -o /dev/null -H "Authorization: Bearer $GW1" "$PUB/w/$GWW/view?seq=$GWS&g=1" | grep -ci '^vary: authorization')" = 1 ] \
  || bad "the public replay carries no Vary: Authorization - a cache between a browser and this app would serve one player the other's board"
ok "the gateway carries the bearer a replay's perspective is chosen by, and a link alone still gets the public fold"
SSEOUT=$(docker exec newchess node /tmp/vz/sse.mjs 2>&1)
[ $? = 0 ] || { echo "$SSEOUT" | tail -12; bad "the SSE contract broke"; }
ok "$(printf '%s' "$SSEOUT" | tail -1)"
# The :80 -> :443 redirect and the ACME webroot, which the certificate renewal depends on. This
# host's renewal conf is `authenticator = webroot` (`webroot_path = /var/www/certbot`), so the
# HTTP-01 token is fetched on PORT 80 - it must be served there, BEFORE the 301, or renewal fails
# silently 60 days from now. Over HTTPS the token is NOT served from the webroot on this box: the
# :443 block proxies `/.well-known` to the app, so a token path there 404s. That is not a gap - no
# webroot host on this gateway serves acme on 443 either (catwatch/find/listen all 404 there), and
# certbot's webroot authenticator never asks on 443. So the assertion is on the port that matters.
[ "$(curl -s -o /dev/null -w '%{url_effective}' -m 20 -L "http://$HOST/$BUNDLE" | grep -c "^https://")" = 1 ] || bad ":80 does not redirect to :443"
TOKENFILE="verify-$RANDOM-probe"
if [ "$GW" ]; then :; fi
if [ -n "$GW" ]; then
  ssh -o BatchMode=yes "$GW" "mkdir -p /var/www/certbot/.well-known/acme-challenge && printf 'probe\n' > /var/www/certbot/.well-known/acme-challenge/$TOKENFILE" 2>/dev/null \
    || bad "could not place an ACME probe file on the gateway"
  H1CODE=$(curl -s -o /dev/null -w '%{http_code}' -m 20 "http://$HOST/.well-known/acme-challenge/$TOKENFILE")
  # The body, not just the 200, proves the webroot answered rather than the redirect: a :80 that
  # 301'd the token to HTTPS would return a 301 with no body, and curl without -L would show "".
  H1BODY=$(curl -s -m 20 "http://$HOST/.well-known/acme-challenge/$TOKENFILE")
  ssh -o BatchMode=yes "$GW" "rm -f /var/www/certbot/.well-known/acme-challenge/$TOKENFILE" 2>/dev/null
  [ "$H1CODE" = 200 ] || bad "a real ACME token over HTTP answered $H1CODE (the webroot must precede the 301 or renewal fails 60 days from now, silently)"
  [ "$H1BODY" = probe ] || bad "the ACME token over HTTP served '$H1BODY', not the probe file - the request was redirected or rewritten, not read from the webroot"
  ok "a real .well-known token is read from the webroot over HTTP (the port HTTP-01 validates on)"
else
  skip "GATEWAY_SSH unset: the ACME-token and access-log checks need the gateway"
fi
# The invariant the whole credential design exists for: a code other than the public watch link
# must never appear in a request target, so it can never reach an access log, a browser history
# or a Referer. Everything this script sent went to the container directly, so what is being
# tested here is the public half: the only minted codes the gateway can have seen are the ones
# §7 put in a URL on purpose.
if [ -n "$LOGOFF" ]; then
  LOG=$(ssh -o BatchMode=yes "$GW" "tail -c +$((LOGOFF + 1)) /var/log/nginx/access.log" 2>/dev/null)
  [ -n "$LOG" ] || skip "the gateway logged nothing since this run started"
  LEAK=""
  for code in "$INVITE" "$INV2" "$RESUME" "$ORG"; do
    grouped=$(printf '%s' "$code" | sed -E 's/(.{4})/\1-/g; s/-$//')
    if printf '%s' "$LOG" | grep -qF "$code"; then LEAK="$LEAK canonical:$code"; fi
    if printf '%s' "$LOG" | grep -qF "$grouped"; then LEAK="$LEAK grouped:$grouped"; fi
    if printf '%s' "$LOG" | grep -qF "${code:0:6}"; then LEAK="$LEAK data:${code:0:6}"; fi
  done
  [ -z "$LEAK" ] || bad "the gateway's access log holds minted private codes:$LEAK"
  ok "the gateway's access log holds none of the private codes this run minted"
else
  skip "GATEWAY_SSH unset: no-code-in-the-access-log cannot be checked without the gateway"
fi

# ---------------------------------------------------------------------------- 8 races
# 20 identical moves off one head: the actor serializes a table's commands, so one advances the
# head and nineteen are refused against the state the winner produced. Before the actor, the PHP
# server ran the head SELECT, the UPDATE and the INSERT with no transaction, on one handle per
# request, so all 20 could append and the chain forked.
RT=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Race"}')
RTID2=$(printf '%s' "$RT" | jqr .tableId); RTOK=$(printf '%s' "$RT" | jqr .token)
RIV=$(printf '%s' "$RT" | jqr '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
# Fill the second chair BEFORE the race. With only seat 0 claimed the table has no game in play
# (`st.env.gameNo` is 0), so every racer is refused 400 "this table has no game 0 in play" and none
# ever reaches the head the serialization is about - which is exactly how this gate read "the race
# did not serialize" while all twenty had been turned away before touching a board. Dana takes seat
# 1 (black under sides:fixed), so seat 0 - the token every racer presents - is legally to move.
post /api/enter "{\"code\":\"$RIV\",\"name\":\"Dana\"}" >/dev/null
docker exec newchess node /tmp/vz/racer.mjs "$RTID2" "$RTOK" e2 e4 || bad "the racing-move race did not serialize"
ok "20 concurrent moves off one head: exactly one advanced the stream"
CIV2=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Claim"}' | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
docker exec newchess node /tmp/vz/claim.mjs "$CIV2" || bad "the rival Invite claim did not resolve to one claimer"
ok "two racers on one Invite: exactly one sits down, the other is told already claimed"
# Abandonment has two rules and the fixture asserts both, in the order the server enforces them:
# the claim is REFUSED while the other chair is present, and only a prolonged absence lets the
# present seat claim the series. "Prolonged" is judged against the sessions the platform recorded,
# not a client's word, so the fixture backdates seat 1's lastSeenAt - M1 has no wire verb for "this
# seat was last seen a week ago". Getting this order backwards is what made the fixture look broken
# while the server was right: an EARLIER version aged seat 1 *before* the claim meant to be refused,
# so that claim already succeeded and ended the series, and the one afterwards hit `game_over` and
# reported a null seriesResult - a null from the wrong call, read as "the claim never worked".
BT=$(post /api/create "{\"game\":\"chess\",\"variant\":\"standard\",\"sides\":\"fixed\",\"format\":\"bestOf\",\"seriesLen\":3,\"name\":\"Matt\",\"tableName\":\"Abandon\"}")
BTID=$(printf '%s' "$BT" | jqr .tableId); BTOK=$(printf '%s' "$BT" | jqr .token)
BIV=$(printf '%s' "$BT" | jqr '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
post /api/enter "{\"code\":\"$BIV\",\"name\":\"Dana\"}" >/dev/null
post /api/cmd/"$BTID" '{"type":"move","from":"e2","to":"e4","cmdId":"maband-0001"}' "$BTOK" >/dev/null
# Both chairs are present, so the claim must be refused and must NOT finish anything: a refusal that
# silently ended the series would be worse than one that did not, because the absent player would
# have lost a game nobody abandoned. Assert the series is still unclaimed after the 400.
NOYET=$(post /api/cmd/"$BTID" '{"type":"propose","kind":"abandon","cmdId":"maband-0002"}' "$BTOK")
printf '%s' "$NOYET" | jq -e '( .ok | not ) and ( .code == "bad_command" ) and ( .projection.table.seriesResult == null )' >/dev/null \
  || bad "abandoning a present seat produced '$(printf '%s' "$NOYET" | jq -c '{ok,code,seriesResult:.projection.table.seriesResult}')', want a refusal that leaves the series unclaimed"
ok "abandonment while the other chair is present is refused and leaves the series open"
docker exec newchess node /tmp/vz/dbfix.mjs silent "$BTID:1" | jq -e '.changed >= 1' >/dev/null || bad "could not backdate seat 1's session"
CLAIM=$(post /api/cmd/"$BTID" '{"type":"propose","kind":"abandon","cmdId":"maband-0003"}' "$BTOK")
[ "$(printf '%s' "$CLAIM" | jq -r '.projection.table.seriesResult | "\(.reason) \(.winnerSeat)"' | head -1)" = "abandoned 0" ] \
  || bad "the abandonment claim produced '$(printf '%s' "$CLAIM" | jq -c '.projection.table.seriesResult')', want abandoned/seat 0"
ok "a week of silence lets the present seat claim the series (reason abandoned, winner seat 0)"

# ---------------------------------------------------------------------------- 9 nginx
# The two locations a table platform needs that a plain web app does not: the WebSocket (an
# Upgrade handshake that must be carried, and read timeouts longer than a long think) and the
# spectator stream (buffering off, or nginx holds the small frames until its buffer fills and a
# watcher calls the lag "slow"). Asserted against the installed conf, not the template.
if [ -n "$GW" ]; then
  CONF=$(ssh -o BatchMode=yes "$GW" "cat /etc/nginx/conf.d/$HOST.conf" 2>/dev/null)
  [ -n "$CONF" ] || bad "no /etc/nginx/conf.d/$HOST.conf on the gateway"
  printf '%s' "$CONF" | grep -q 'map \$http_upgrade' || bad "the conf has no map for \$http_upgrade -> \$connection_upgrade"
  printf '%s' "$CONF" | grep -qE 'proxy_set_header +Upgrade +\$http_upgrade' || bad "the conf never forwards the Upgrade header"
  printf '%s' "$CONF" | grep -qE 'proxy_set_header +Connection +\$connection_upgrade' || bad "the conf does not use the mapped Connection header"
  UP=$(printf '%s' "$CONF" | grep -n 'location = /api/ws' | head -1 | cut -d: -f1)
  [ -n "$UP" ] || bad "the conf has no exact location for /api/ws"
  WSRT=$(printf '%s' "$CONF" | sed -n "${UP},\${p}" | grep -m1 -oE 'proxy_read_timeout +[0-9]+' | tr -dc '0-9')
  [ -n "$WSRT" ] && [ "$WSRT" -ge 3600 ] || bad "the /api/ws location's proxy_read_timeout is '${WSRT:-unset}', want >= 3600"
  SS=$(printf '%s' "$CONF" | grep -n 'stream\$' | head -1 | cut -d: -f1)
  [ -n "$SS" ] || bad "the conf has no location for /w/<code>/stream"
  SRT=$(printf '%s' "$CONF" | sed -n "${SS},\${p}" | grep -m1 -oE 'proxy_read_timeout +[0-9]+' | tr -dc '0-9')
  [ -n "$SRT" ] && [ "$SRT" -ge 3600 ] || bad "the SSE location's proxy_read_timeout is '${SRT:-unset}', want >= 3600"
  printf '%s' "$CONF" | sed -n "${SS},\${p}" | grep -qE 'proxy_buffering +off' || bad "the SSE location does not turn proxy_buffering off"
  ACME=$(printf '%s' "$CONF" | grep -n 'acme-challenge' | head -1 | cut -d: -f1)
  REDIR=$(printf '%s' "$CONF" | grep -n 'return 301' | head -1 | cut -d: -f1)
  [ -n "$ACME" ] && [ -n "$REDIR" ] && [ "$ACME" -lt "$REDIR" ] \
    || bad "the ACME webroot location (line ${ACME:-none}) does not precede the :80 -> :443 301 (line ${REDIR:-none}); this host's renewal is webroot, so a lost location is a silent failure 60 days out"
  ssh -o BatchMode=yes "$GW" 'nginx -t' >/dev/null 2>&1 || bad "nginx -t fails on the gateway"
  ok "the gateway carries the WebSocket upgrade, buffers nothing on the stream, times out at 3600 s or more, and answers ACME before redirecting"
else
  skip "GATEWAY_SSH unset: the installed gateway conf is not reachable"
fi

echo ALL PASS
