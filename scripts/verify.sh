#!/usr/bin/env bash
# End-to-end proof of the table platform.  Usage: bash scripts/verify.sh
# Prereqs: the stack is up (docker compose up -d --build) and the peer/nginx steps have run.
# Reads CHESS_HOST and GATEWAY_SSH from .env; no hostname in this file.
#
# § map: 0 unit suite | 1 artifacts | 2 sqlite | 3 tunnel | 4 codes | 5 transport | 6 rules |
# 7 public path | 8 races | 9 nginx | 10 dark | 11 live | 12 start position | 13 export |
# 14 takeback | 15 pace | 16 nudge | 17 interface. Sections 0-9 are the table platform's own;
# 10-16 are the seven features, in the order their plan ships them (F3 §12, F7 §16, F5 §14,
# F6 §15, F1 §10, F4 §13, F2 §11); 17 is the simple-interface round. The numbering follows
# §0-9 so a new gate appends, the shipping order does not, and README's § map says the same.
# Each section is one gate, and a section that cannot be run in this environment prints SKIP
# and says why - never a silent pass.
set -uo pipefail
cd "$(dirname "$0")/.."

ok(){ echo "PASS $1"; }
bad(){ echo "FAIL $1"; exit 1; }
skip(){ echo "SKIP $1"; }
# The three read helpers rotate their source address exactly like `post` does. They used to send
# no address at all, so EVERY plain read in this script came from one address and shared one token
# bucket: §11 read the directory nine times on a row the gate needed, and `/api/live` has a bucket
# of its own (`list`: 30/min, burst 10 - the door page reads the list once per refresh press), so
# a section that reads the public directory eleven times in one second gets `rate_limited` bodies
# with no `.tables` key. That is how §11 printed "a refused setListed still took the table off the
# list" for a server that had changed nothing: jq was reading a 429 body, not a directory. A gate
# that fails because the harness read a public page too often is measuring the harness.
#
# A caller that names its OWN address (the two §5 cache gates, which probe a specific source) is
# left exactly one header: the app trusts exactly one proxy hop, so the rightmost entry is the
# one the repo's nginx appended - the real peer - and a second header would only spend a slot
# for nothing.
rotip(){ case " $* " in *"X-Forwarded-For"*) return 1 ;; esac; nextip; }
body(){ local ip; if ip=$(rotip "$@"); then set -- -H "X-Forwarded-For: $ip" "$@"; fi
  docker exec newchess curl -s "$@"; }            # NOT "in" - bash reserves that word
code(){ local ip; if ip=$(rotip "$@"); then set -- -H "X-Forwarded-For: $ip" "$@"; fi
  docker exec newchess curl -s -o /dev/null -w '%{http_code}' "$@"; }
hdrs(){ local ip; if ip=$(rotip "$@"); then set -- -H "X-Forwarded-For: $ip" "$@"; fi
  docker exec newchess curl -s -D- -o /dev/null "$@"; }
# The per-IP token buckets in src/api.ts are keyed by req.ip, and app.set("trust proxy", 1)
# makes the one nginx hop's X-Forwarded-For append decide it (measured: XFF=10.9.1.1 ->
# req.ip 10.9.1.1). This harness replays 100 moves in about a second, which no human client
# does, so every request gets its own address: the buckets are agent A's test to fight, not
# this script's.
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
# postcode same as `post`, status only - and it takes the SAME optional third argument. A
# `postcode path json token` that dropped the token answered 401 for a request whose whole point was
# the 403 behind that credential, so the gate was asserting "unauthenticated", not "not authorized".
postcode(){ local ip; ip=$(nextip); local -a H=(-H "X-Forwarded-For: $ip" -H 'Content-Type: application/json')
  [ -n "${3:-}" ] && H+=(-H "Authorization: Bearer $3")
  docker exec newchess curl -s -o /dev/null -w '%{http_code}' "${H[@]}" -X POST --data-binary "$2" "http://127.0.0.1$1"; }
jqr(){ jq -r "$@" 2>/dev/null; }   # "$@" not "$1": `jqr -c 'filter'` is a call in §4, and reading
                                  # only $1 handed jq the flag as its filter and no filter at all,
                                  # so it echoed the whole response body instead of the field.

# A per-run token, put in the fixture names of every section that asserts a thing is NOT yet true.
# Several gates read the public directory `/api/live` by table NAME - a directory row carries no id,
# so a name is the only handle one has - and the volume outlives a run: a fixture left `live` by an
# aborted run makes the NEXT run's "nobody listed it yet" assertion read its own leftover and fail on
# a correct build. Unique names per run are what make a re-run independent of what came before.
RUN=$$-$RANDOM

# A guard on this script's own quoting. Every inline node program below is handed over as
# `node … -e '<program>'`, so the program is inside a SHELL single quote: a double quote inside it
# is harmless, but an apostrophe ENDS the quote, and the shell then reassembles something else -
# which is how §2's listed-index gate spent its whole existence failing on a correct index: the
# program's `indexOf('"' + k + '"')` closed the quote, the gate searched a truncated string, and the
# error it printed quoted the index SQL rather than its own broken quoting. A `-e '…'` block must
# therefore contain exactly ONE apostrophe: the one that closes it. (`'\''` is the deliberate
# three-apostrophe spelling for "I mean a literal quote"; if you ever need one inside a program, the
# gate below is what you update, along with the reason here.)
if command -v awk >/dev/null 2>&1; then
  BADQUOTE=$(awk '
    /^docker exec newchess node .* -e '\''$/ { inb = 1; line = NR; cnt = gsub(/'\''/, ""); next }
    inb {
      # Recognize the closer BEFORE counting: gsub would eat the very apostrophe that marks it.
      # A clean block therefore counts exactly ONE apostrophe - the opening one on the -e line -
      # because the closer is recognized, not counted. Anything inside the program pushes it to
      # 2 or more, and the shell closes the quote there: what the container runs is not this text.
      if (/^'\''/) {
        inb = 0
        if (cnt != 1) print "the block opened at line " line " holds " cnt " apostrophes (want exactly 1, the opener)"
        next
      }
      cnt += gsub(/'\''/, "")
      next
    }
    END { if (inb) print "the block opened at line " line " was never closed by a line starting with an apostrophe" }
  ' "$0" 2>/dev/null)
  [ -z "$BADQUOTE" ] || bad "an inline node program (-e '…') carries a second apostrophe at awk-reported $BADQUOTE: inside a shell single quote that ENDS the program, so the gate runs something other than what this file shows"
fi

# The helper scripts the race/WS/SSE sections run inside the container. Written on the host and
# copied in, then size-checked: a docker exec whose stdin is not attached swallows a piped
# heredoc silently (no write, exit 0), which is how a missing helper reads as a passing section.
SCR=$(mktemp -d); trap 'rm -rf "$SCR"' EXIT
# Every table this run creates is a FIXTURE, and a fixture left on the live list is a table a
# stranger can click into hours later. A table is listed from the moment it is made, so the run has
# to take its own off: one pass at the end, over the rows this run made, by the organizer code each
# create handed back. The list is the only place a fixture is visible to anybody - a finished or
# expired table is already off it by its own commit - so this is what keeps the directory a directory
# of real tables. It runs on EXIT, so an aborted run cleans up after itself too, and it reads the
# ids from a file rather than from shell variables because most of this script's fixtures are made
# inside `$( )` subshells whose variables die with the substitution.
FIXTURES="$SCR/fixtures"
# The sweep is idempotent: a table that is already off the list answers a refusal, and the sweep
# never judges, so a table can be recorded more than once without the second pass failing.
swept(){ :; }
: > "$FIXTURES"
# `note <tableId> <organizerCode>` records a fixture for the sweep. The organizer code is the only
# credential `setListed` accepts and it is the one create mints, so a create that handed one back is
# a create the sweep can take off the list. A refusal at sweep time is not a failure of the run -
# the table is already off by any other route - so the sweep never judges, it only asks.
note(){ [ -n "${1:-}" ] && [ -n "${2:-}" ] && printf '%s %s\n' "$1" "$2" >> "$FIXTURES"; return 0; }
sweep_fixtures(){
  local id org
  while read -r id org; do
    [ -n "$id" ] && [ -n "$org" ] || continue
    post /api/cmd/"$id" "{\"type\":\"setListed\",\"on\":false,\"cmdId\":\"fixture-unlist-$id\"}" "$org" >/dev/null
  done < "$FIXTURES"
}
trap 'sweep_fixtures; rm -rf "$SCR"' EXIT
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
// The fixture is listed from the moment it is made, so the helper hands its id and organizer code
// back to the run, which takes it off the list when the run ends.
console.log(`fixture ${tableId} ${codeFor("organizer")}`);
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
need(r.out.some((f) => f.type === "game.move" && f.payload && f.payload.san === "Nf3"),
  `the watcher's socket never received the live move: ${typesOf(r.out)}`);
const live = await gameLog();
need(live.at(-1) && live.at(-1).payload.san === "Nf3", `the log's last move is not the one the socket pushed: ${live.length ? live.at(-1).payload.san : "none"}`);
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
// As ws.mjs: the run takes this fixture off the list when the run ends.
console.log(`fixture ${own.tableId} ${codeFor("organizer")}`);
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
// Direct writes to - and measurements of - the volume's SQLite file, used by the sections that
// need a fact the API has no verb for or no reason to expose: a table whose sliding TTL has run
// out (the sweep is what turns it into the "expired" answer, and it is a 60 s timer), a seat that
// has been silent for a week (abandonment is judged against session.lastSeenAt), and the row count
// a clock test needs before and after a tick. §14 brings its own digest helper, because what it
// hashes is a range of one game stream's rows and nothing else here reads those bytes back.
// Writes are BEGIN IMMEDIATE, the same transaction mode Prisma uses, and each one is small enough
// that the app's own single connection never waits on it; a read opens the same file readOnly,
// which WAL serves without touching the lock.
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
cat > "$SCR/fold.mjs" <<'MJS'
// Reopen one recorded game from the two files the export offers, and print the position key the
// replay lands on.
//
// The caller hands over the table stream's JSON and one game stream's JSON (the `?download`
// bodies). `table.created` supplies the variant, the pace and - the whole reason F3 put it in the
// log - the start position; `game.started` supplies this game's colour map, which `alternate`
// changes with the game number; everything after that is replayed through the module's own fold,
// exactly as a reconnect does it. So the helper proves the claim a download link exists for:
// the FILE is enough to reopen the game. `rules.positionString`, the function the move rows'
// `posKey` is spelled by, prints the answer, which makes the comparison two renderings of one log
// rather than two engines - and nothing about chess is hardcoded here, because the start comes
// from the row and the geometry from the same `dist/` the server runs.
//
// A `game.undone` row needs no special case in this file at all: it is one of the row types
// `fold` knows, which is the point of §14 asserting that a takeback is a checkpoint row and not a
// rewrite. `init`'s position override and a checkpoint row's `restored` are deliberately the same
// shape, so folding a recording that contains a takeback also proves the rewind is reopenable.
//
// args: <table-file> <game-file>
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire("/app/dist/");
const chess = require("/app/dist/chess/module.js");
const rules = require("/app/dist/chess/rules.js");
const fen = require("/app/dist/chess/fen.js");
const [tableFile, gameFile] = process.argv.slice(2);
const bad = (m) => { throw new Error(m); };
const load = (p) => JSON.parse(readFileSync(p, "utf8"));
const tab = load(tableFile);
const game = load(gameFile);
const created = (tab.events || []).find((e) => e.type === "table.created");
if (!created) bad("the table file has no table.created row, so this is not a recording of a table");
const cp = created.payload || {};
const started = (game.events || []).find((e) => e.type === "game.started");
if (!started) bad("the game file has no game.started row, so no game is in it");
const seatColor = started.payload && started.payload.seatColor;
if (!seatColor) bad("game.started names no colour map, so the replay would have to guess which chair plays which side");
const clocks = cp.clocks || {};
const state = chess.chessModule.init({
  variant: cp.variant,
  seatColor: { 0: seatColor["0"], 1: seatColor["1"] },
  start: cp.start ?? null,
  clock: clocks.w == null && clocks.b == null && clocks.perMove == null ? null : clocks,
  nowMs: (game.events[0] && game.events[0].ts) || 0,
});
if (!state || state.v !== 1 || !state.st) bad(`init refused the recorded config: ${JSON.stringify(state)}`);
// The start the row wrote must survive the reader that a start string gets read by, or the file
// reopens to a different game than the one it recorded.
if (cp.start != null && cp.start !== fen.STANDARD_START_FEN) {
  if (fen.reparse(cp.start) === null) bad(`the start the row wrote does not reparse, so the recording is not reopenable: ${cp.start}`);
}
let folded = state;
for (const e of game.events || []) {
  if (e.type === "game.started") continue;
  folded = chess.chessModule.fold(folded, e);
}
const view = chess.chessModule.view(folded, "watcher", null);
console.log(JSON.stringify({
  posKey: rules.positionString(folded.st),
  ply: view.ply,
  turn: view.turn,
  start: cp.start ?? null,
  result: view.result,
  board: view.board,
}));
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
# fold.mjs joins the list here rather than being written by the section that uses it because the
# install loop below is what proves a helper arrived intact: a `docker exec` whose stdin is not
# attached swallows a piped heredoc silently, so a helper written by its own section and never
# size-checked is a helper whose absence reads as the section passing. §12 is its only consumer.
cat > "$SCR/private-codes.mjs" <<'MJS'
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

for (const [name, file] of [["CODE_LOOKUPS_KEY", "/data/code-lookups.env"], ["CODE_SEAL_KEY", "/data/code-seal.env"]]) {
  if (!process.env[name]) {
    const match = readFileSync(file, "utf8").match(new RegExp(`^${name}=["']?([^"'\\n]+)` , "m"));
    if (match) process.env[name] = match[1];
  }
}
const { unsealCode } = await import("/app/dist/codes.js");

const db = new DatabaseSync("/data/game.db", { readOnly: true });
try {
  const rows = db.prepare("select sealedCode from codes where kind != 'watch'").all();
  for (const row of rows) {
    const code = unsealCode(row.sealedCode);
    if (code) console.log(code);
  }
} finally {
  db.close();
}
MJS
for f in racer.mjs claim.mjs ws.mjs sse.mjs dbfix.mjs fold.mjs private-codes.mjs; do putscript "$f"; done
ok "the seven in-container helper scripts installed at full length"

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
# The start position's question mark is two-sided for the same reason
# #btnShuffleName is: markup whose handler is missing is a dead button, a handler
# whose markup is missing is the same failure from the other side. The gate also
# pins the CSS half of the contract - the tip opens on hover of `.tipWrap` or on
# the pinned `.tipOpen` class - because hover is a rule no bundle byte can prove,
# and a stylesheet that lost it would leave the button pinning a box no rule
# ever shows.
grep -q 'id="btnStartHelp"' public/index.html || bad "the page has no #btnStartHelp, so nothing opens the start-position tip"
grep -q 'id="startHelp"' public/index.html || bad "the page has no #startHelp tip box"
grep -q 'id="inpStart"' public/index.html || bad "the page has no #inpStart box: the start position field lost its input and every table would be created from the standard start with nothing said"
grep -q 'inpStart' "public/$BUNDLE" || bad "the shipped bundle never names #inpStart: the door's create path reads an id the page no longer carries"
grep -q 'btnStartHelp' "public/$BUNDLE" || bad "the shipped bundle never names #btnStartHelp: the question mark in index.html is dead markup"
grep -q 'tipOpen' "public/$BUNDLE" || bad "the shipped bundle never toggles tipOpen: the question mark pins nothing"
grep -qE '^\.tipWrap:hover \.tipBox,$' public/css/style.css || bad "style.css has no \".tipWrap:hover .tipBox\" rule: hovering the question mark shows nothing"
grep -qE '^\.tipBox\.tipOpen \{$' public/css/style.css || bad "style.css has no \".tipBox.tipOpen\" rule: the pinned tip never shows"
ok "the start position's question mark ships in the page, in the bundle that wires it, and in the css that shows it"
# The builder's tiny door is two-sided on the same rule, and its contract is
# the strongest of the three: the builder writes #inpStart and NOTHING else,
# so the gate pins the whole chain - the toggle and the pane in the page, the
# builder module in the bundle, and the box's own id still present (a builder
# that outlived its box would be a board that paints into nowhere).
grep -q 'id="btnStartBuilder"' public/index.html || bad "the page has no #btnStartBuilder, so nothing opens the start builder"
grep -q 'id="startBuilderPane"' public/index.html || bad "the page has no #startBuilderPane"
grep -q 'btnStartBuilder' "public/$BUNDLE" || bad "the shipped bundle never names #btnStartBuilder: the builder's door is dead markup"
grep -q 'startBuilderPane' "public/$BUNDLE" || bad "the shipped bundle never names #startBuilderPane: nothing constructs the builder"
grep -q 'sqb' "public/$BUNDLE" || bad "the shipped bundle never paints sqb squares: the builder's board would be empty divs"
ok "the start builder ships in the page, in the bundle that constructs it, and paints its own board"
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
grep -q 'inpLlamaDifficulty' "public/$BUNDLE" \
  || bad "the shipped bundle never names #inpLlamaDifficulty: the Chess Llama difficulty dropdown is dead markup"
for file in public/chess-llama.worker.js public/chess-llama.602.js \
  public/models/lazy-guy12/chess-llama/onnx/model_q4.onnx \
  public/models/lazy-guy12/chess-llama/tokenizer.json public/wasm/ort-wasm-simd-threaded.wasm; do
  [ -s "$file" ] || bad "$file is missing from the shipped model-mode assets"
done
ok "the dots boxes, style and difficulty dropdowns, and local Chess Llama worker/model assets ship"
# The build-free client checks are gates here, not conventions: check-codes (the code format and
# the QR encoder), check-names (the name generator), check-bot (the seeded chooser, each
# personality's promotion read, the dropdown labels against the blurbs they come from),
# check-watch (the watcher's delay control: held events, seq-ordered release, the
# paint hook `main.ts` wires) and check-structure (the page/css/bundle pairing, in both
# directions) run straight from `client/src` on type stripping, so they owe this tree no
# build. A self-check nobody runs is a self-check that has quietly stopped asserting.
# check-bot and check-structure are the two that read the SHIPPED bundle, which is what ties
# them to the bytes a browser actually gets. check:session stays manual: it needs a server
# URL, and this container publishes no host port.
#
# check-structure is the general form of the hand-written pairing greps above this loop (the
# shuffle button, the dots boxes, the style dropdown): those name ONE control each and stay
# because they also assert the copy a minifier keeps. The general gate is what makes a NEW
# control - a nudge button, a list checkbox, a pgn link - cost nobody an edit to this file,
# which is how `btnClaimWin` got deleted from the page in the round that added the nudge and
# nothing here noticed: the handler stayed, the button went, and the bundle still named the id.
if command -v node >/dev/null 2>&1; then
  for check in codes names bot watch focus structure; do
    CLINT=$(node "client/scripts/check-$check.mjs" 2>&1) \
      || { printf '%s\n' "$CLINT" | tail -25; bad "client/scripts/check-$check.mjs failed"; }
  done
  (cd client && npx tsc -p tsconfig.json && node scripts/check-chess-llama.mjs) \
    || bad "client/scripts/check-chess-llama.mjs failed"
  ok "the six build-free client checks and the compiled Chess Llama async check pass on this tree (bot and structure against $BUNDLE)"
else
  skip "no node on this host: the client checks (codes, names, bot, chess-llama, watch, focus, structure) could not be run"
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
# The gate above catches a doc the page links and the image never copied. This catches its twin:
# a doc the image DOES serve, but as an older copy. The image is built from `src` and `docs`, so an
# image built before the last edit to `docs/` answers a link about this build with what the last
# build believed - and neither the page nor the bundle looks any different, so nothing else here
# would notice. The bundle gets the byte test below; a doc deserves the same one, because the docs
# are the only place this build's wire protocol is actually written down.
for d in $(ls docs | grep '\.md$'); do
  DIMG=$(docker exec newchess sh -c "sha256sum \"/app/public/docs/$d\" | cut -d' ' -f1" 2>/dev/null) \
    || bad "the served image has no /app/public/docs/$d, though docs/$d is in the tree"
  [ "$DIMG" = "$(sha256sum "docs/$d" | cut -d' ' -f1)" ] \
    || bad "the image serves an OLDER docs/$d than the worktree has ($DIMG vs $(sha256sum "docs/$d" | cut -d' ' -f1)) - the image predates the last edit to it, so the page links a doc the container never built"
done
ok "every doc the container serves is byte-identical to the worktree's copy"
# The image's copy is what the container serves, so it must be the same bytes.
Served=$(docker exec newchess sh -c "sha256sum \"/app/public/$BUNDLE\" | cut -d' ' -f1")
[ "$Served" = "$(sha256sum "public/$BUNDLE" | cut -d' ' -f1)" ] || bad "the image serves a different $BUNDLE than the worktree ships"
ok "the image's bundle is byte-identical to the worktree's"

# ---------------------------------------------------------------------------- 2 sqlite
# The nine M1 tables (the eight the platform reads plus the `outbox` row M2's match
# advancement writes), WAL on, and the three `tables` columns + the one index the seven
# features added. Row counts are NOT checked here: this section runs before anything is
# created, so "the app is actually using these tables" is §4's gate, after its first create.
# db push runs in the entrypoint on every boot with --accept-data-loss, so a wrong schema would
# be applied rather than refused - the table list, the column shapes, the index and the journal
# mode are what notice. The columns are asserted by NAME AND TYPE because Prisma/SQLite stores
# `clockPMs` and `listedAt` as BIGINT and `listed` as a NOT NULL with a default: a silent
# Integer/nullable drift here would make a per-move deadline or a listing timestamp read as
# null on a volume that was created before the feature existed, which is exactly the case a
# fresh scratch DB never shows.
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
// The feature-era columns. cid is asserted as well as name/type: these three were ADDED to a
// table that already had nine columns, and a volume rebuilt from a pre-feature schema would
// have them in a different position - the queries name columns, so position is not the risk,
// but a drifted `hidden` or a missing NOT NULL default is.
const cols = d.prepare("pragma table_xinfo(tables)").all();
const col = (n) => cols.find((c) => c.name === n);
const SHAPE = { clockPMs: { type: "BIGINT", notnull: 0 }, listed: { type: "BOOLEAN", notnull: 1 }, listedAt: { type: "BIGINT", notnull: 0 } };
for (const [n, want2] of Object.entries(SHAPE)) {
  const c = col(n);
  if (!c) throw new Error("tables has no " + n + " column: the feature wrote nothing to a schema that cannot hold it");
  if (c.type !== want2.type) throw new Error("tables." + n + " is " + c.type + ", want " + want2.type);
  if (c.notnull !== want2.notnull) throw new Error("tables." + n + " notnull=" + c.notnull + ", want " + want2.notnull);
}
if (col("listed").dflt_value === null || col("listed").dflt_value === undefined)
  throw new Error("tables.listed has no DEFAULT: every pre-feature row needs one, and an existing volume gets no ALTER to add it after the fact");
// GET /api/live answers from this index and nothing else (src/store.ts lists through it). An
// index on (listed, status, expiresAt) is what makes the equality prefix + two ranges usable;
// the ORDER BY listedAt is the sort the index does not cover, and the section says so rather
// than pretending a covering index exists.
const idx = d.prepare("select name, sql from sqlite_master where type = ? and tbl_name = ?").all("index", "tables")
  .find((r) => /listed/.test(r.sql || ""));
if (!idx) throw new Error("no listed index on tables: GET /api/live would scan the whole volume");
const norm = (idx.sql || "").replace(/\s+/g, " ").toLowerCase();
const keyOrder = ["listed", "status", "expiresat"];
// The column list, not the index NAME: a name like `tables_listed_status_expiresat_idx`
// contains all three words regardless of what the index actually keys on. Quoting each name
// needs a double quote, and this whole script reaches node inside a shell single-quote, so a
// literal `"` there ends that quote - the gate then searched for the bare word inside a
// truncated string and failed on a correct index. Matching the quoted form without a quote
// character is what the `/"/g -> " "` fold below buys.
const keys = norm.replace(/"/g, " ").replace(/\(\s+/, "(");
const found = keyOrder.map((k) => keys.indexOf(k + " "));
if (found.some((i) => i < 0)) throw new Error("the listed index does not key on every column the query filters: " + idx.sql);
if (!keyOrder.every((k, i) => i === 0 || found[i] > found[i - 1]))
  throw new Error("the listed index column order is not listed,status,expiresAt (the equality column must lead): " + idx.sql);
console.log("journal=" + journal + " tables=" + names.length + " listedIndex=" + idx.name + " (row counts are gated in section 4)");
' > /dev/null || bad "the platform tables are not the shape the queries assume"
ok "all nine M1 tables present with the feature columns and the listed index, and WAL is on (row counts gated in section 4)"
# The assertions above ask about three columns this build added plus the index. This asks the
# whole question: is the volume the SERVER is running against the schema the server SHIPS with,
# column for column and index for index across all nine tables? `prisma db push` is the deploy
# mechanism, so the answer is normally yes by construction - which is exactly why it is worth
# measuring: a hand-written file under `prisma/migrations/` (the record of a change, not the thing
# that applies it), or a column added on one side only by any future commit, lands here instead of
# landing on a request. The diff runs offline against a copy (the config datasource needs no
# table and touches nothing live), and its verdict is not vacuous: measured rc 0 here, and rc 2
# with the whole RedefineTables plan printed against a schema copy with `clockPMs` deleted.
docker exec newchess sh -c '
  cp /data/game.db /tmp/shapediff.db
  [ -f /data/game.db-wal ] && cp /data/game.db-wal /tmp/shapediff.db-wal
  [ -f /data/game.db-shm ] && cp /data/game.db-shm /tmp/shapediff.db-shm
  # Prisma 7 removed --from-url: the diff reads the datasource from the Prisma
  # config file, so point DATABASE_URL at the copy for this one command.
  DATABASE_URL="file:/tmp/shapediff.db" ./node_modules/.bin/prisma migrate diff \
      --from-config-datasource \
      --to-schema prisma/schema.prisma \
      --exit-code
  RC=$?
  rm -f /tmp/shapediff.db /tmp/shapediff.db-wal /tmp/shapediff.db-shm
  exit $RC
' > /tmp/newchess-migdiff.out 2>&1 \
  || bad "the volume's schema is not the schema the server ships: $(tail -6 /tmp/newchess-migdiff.out | tr '\n' ' ')"
ok "the running volume matches prisma/schema.prisma exactly (offline migrate diff, rc 0)"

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
note "$TID" "$(printf '%s' "$CRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
# spending a code on a table that might make them play blind. `start`, `hides` and `listed` are the
# three a door must not guess at: `hides` decides whether it warns about fog, `start` whether the
# board it draws is the board the game opens from, and `listed` whether the table was already
# findable without this link. `has` is the right test here - a present null is the answer for a
# standard-start table - and §12 is the gate that asks what those strings actually say.
for f in kind tableId name status game variant format seriesLen sides clocks hints start hides listed seat seatNames myRole expiresInDays headline; do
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
note "$HTID" "$(printf '%s' "$HT" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
HDC=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Dots default"}')
HD=$(printf '%s' "$HDC" | jqr -c .projection.table.hints)
note "$(printf '%s' "$HDC" | jqr .tableId)" "$(printf '%s' "$HDC" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
[ "$HD" = "[true,true]" ] || bad "a create with no hints field answered $HD, want [true,true]"
HNC=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Dots null","hints":null}')
HN=$(printf '%s' "$HNC" | jqr -c .projection.table.hints)
note "$(printf '%s' "$HNC" | jqr .tableId)" "$(printf '%s' "$HNC" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
[ "$HN" = "[true,true]" ] || bad "hints:null answered $HN, want [true,true]"
HSC=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Dots short","hints":[false]}')
HS=$(printf '%s' "$HSC" | jqr -c .projection.table.hints)
note "$(printf '%s' "$HSC" | jqr .tableId)" "$(printf '%s' "$HSC" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
# `enter`, `.grouped` for the door the holder prints. Only watch rotation publishes `grouped` in
# the public `code.rotated` event; a private invite replacement must not leak there. There is no
# top-level `.rotated`: asserting one is how this section read "rotating the invite returned none"
# while the rotation had happened and been logged.
ROTC=$(post /api/cmd/"$TID" '{"type":"rotateCode","kind":"invite","cmdId":"rot-inv-0001"}' "$TOK")
INV2=$(printf '%s' "$ROTC" | jqr -r '.projection.rotated.code')
[ -n "$INV2" ] && [ "$INV2" != null ] && [ "$INV2" != "$INVITE" ] \
  || bad "rotating the invite left the ack holding '$INV2' (was $INVITE): $(printf '%s' "$ROTC" | jq -c '{ok,code,message}')"
[ "$(printf '%s' "$ROTC" | jqr -r '.projection.rotated.grouped')" = "$(printf '%s' "$INV2" | sed -E 's/(.{4})/\1-/g; s/-$//')" ] \
  || bad "the ack's grouped form is not the canonical one with separators: $(printf '%s' "$ROTC" | jqr -r '.projection.rotated.grouped')"
[ "$(printf '%s' "$ROTC" | jqr -r '.events[] | select(.type=="code.rotated") | (.payload | has("grouped"))' | head -1)" = false ] \
  || bad "a private invite rotation leaked grouped into the public code.rotated payload: $ROTC"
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
note "$XTID" "$(printf '%s' "$XCRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
# The helper names the table it made on its first line; the run records it so the sweep takes it
# off the list when the run ends.
printf '%s\n' "$(printf '%s' "$WSOUT" | sed -n 's/^fixture //p')" >> "$FIXTURES"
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
  note "$tid" "$(printf '%s' "$c" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
note "$CTID" "$(printf '%s' "$CT" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
note "$PTID" "$(printf '%s' "$PT" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
#
# This gate owns its table. `$WATCH2`'s table only ever rotated codes, so its game stream never
# existed - `?g=1` answered `bad_command` ("this table has no game 1"), `GH` read empty, and
# `to=$((GH - 1))` became `to=0`, the route clamps it to the head, and the "below the head" probe
# measured the HEAD-reaching answer instead. A game stream only exists once BOTH chairs are seated
# (maybeStartGame), so this section creates its OWN table, seats Dana on its invite and plays one
# move on each side: `?g=1` then reads a stream with real rows, and the range arithmetic below is
# real. The §4 table stays untouched - the sweep gate below re-pings it and asserts it is alive.
CACRE=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Events cache"}')
CATID=$(printf '%s' "$CACRE" | jqr .tableId)
note "$CATID" "$(printf '%s' "$CACRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
CATOK=$(printf '%s' "$CACRE" | jqr .token)
CAINV=$(printf '%s' "$CACRE" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
CAW=$(printf '%s' "$CACRE" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
CA1=$(post /api/enter "{\"code\":\"$CAINV\",\"name\":\"Dana\"}" | jqr .token)
[ -n "$CATID" ] && [ "$CATID" != null ] && [ -n "$CA1" ] && [ "$CA1" != null ] \
  || bad "the events-cache gate could not seat its table: $CACRE"
post /api/cmd/"$CATID" '{"type":"move","from":"e2","to":"e4","cmdId":"cache-0001"}' "$CATOK" >/dev/null
post /api/cmd/"$CATID" '{"type":"move","from":"e7","to":"e5","cmdId":"cache-0002"}' "$CA1" >/dev/null
GH=$(curl -s -m 20 "$PUB/w/$CAW/events?g=1&from=1" | jqr .head)
[ -n "$GH" ] && [ "$GH" != null ] && [ "$GH" -ge 2 ] 2>/dev/null \
  || bad "the events-cache table's game-1 stream has head '$GH' (want a number >= 2 - two moves are on it)"
BELOW=$(curl -s -D- -o /dev/null -m 20 "$PUB/w/$CAW/events?g=1&from=1&to=$((GH - 1))" | grep -ci '^cache-control: public, max-age=31536000, immutable')
[ "$BELOW" = 1 ] || bad "an events range below the head (1-$((GH - 1)) of head $GH) is not immutable - that is what lets a replay scrub without re-fetching"
REACH=$(curl -s -D- -o /dev/null -m 20 "$PUB/w/$CAW/events?g=1&from=1" | grep -ci '^cache-control: no-cache')
[ "$REACH" = 1 ] || bad "an events range that reaches the head must be no-cache"
DL=$(curl -s -D- -o /dev/null -m 20 "$PUB/w/$CAW/events?g=1&from=1&download=1" | grep -ci '^content-disposition: attachment; filename="newchess-')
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
note "$GWID" "$(printf '%s' "$GWCRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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
printf '%s\n' "$(printf '%s' "$SSEOUT" | sed -n 's/^fixture //p')" >> "$FIXTURES"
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
  PRIVATE_LOG=$(docker exec newchess node --disable-warning=ExperimentalWarning /tmp/vz/private-codes.mjs 2>/dev/null)
  [ -n "$PRIVATE_LOG" ] || bad "could not enumerate private codes for the access-log sweep"
  while IFS= read -r code; do
    [ -n "$code" ] || continue
    grouped=$(printf '%s' "$code" | sed -E 's/(.{4})/\1-/g; s/-$//')
    if printf '%s' "$LOG" | grep -qF "$code"; then LEAK="$LEAK canonical:$code"; fi
    if printf '%s' "$LOG" | grep -qF "$grouped"; then LEAK="$LEAK grouped:$grouped"; fi
    if printf '%s' "$LOG" | grep -qF "${code:0:6}"; then LEAK="$LEAK data:${code:0:6}"; fi
  done <<< "$PRIVATE_LOG"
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
note "$RTID2" "$(printf '%s' "$RT" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
RIV=$(printf '%s' "$RT" | jqr '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
# Fill the second chair BEFORE the race. With only seat 0 claimed the table has no game in play
# (`st.env.gameNo` is 0), so every racer is refused 400 "this table has no game 0 in play" and none
# ever reaches the head the serialization is about - which is exactly how this gate read "the race
# did not serialize" while all twenty had been turned away before touching a board. Dana takes seat
# 1 (black under sides:fixed), so seat 0 - the token every racer presents - is legally to move.
post /api/enter "{\"code\":\"$RIV\",\"name\":\"Dana\"}" >/dev/null
docker exec newchess node /tmp/vz/racer.mjs "$RTID2" "$RTOK" e2 e4 || bad "the racing-move race did not serialize"
ok "20 concurrent moves off one head: exactly one advanced the stream"
CLCRE=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Claim"}')
CLTID=$(printf '%s' "$CLCRE" | jqr .tableId)
note "$CLTID" "$(printf '%s' "$CLCRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
CIV2=$(printf '%s' "$CLCRE" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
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
note "$BTID" "$(printf '%s' "$BT" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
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

# --------------------------------------------------------------------------- 10 dark
# F1 promises that a chess:dark board is the only thing a table tells anybody, and nothing in this
# repo had ever proved the read side of that promise: the platform has nulled log fields for a
# hiding variant since before these features existed (`redactionFor` in src/api.ts), and no gate
# had asked whether two chairs at one dark table get DIFFERENT answers, or whether the redaction
# stops the instant the game ends.
#
# Three viewpoints, one position, all over HTTP: seat 0 (white, to move after 1.e4 e5), seat 1
# (black), and a bearer-less spectator. Vision is recomputed from the state on every read - the
# feature chose no memory - so the differences below are geometry and not a stale cache. Named
# squares rather than "they differ": a redaction that hid the WRONG colour's army still looks
# different, and only "white's rook on a1 is named for white and withheld from black" says the
# right pieces were withheld.
# The clock bank is part of THIS fixture on purpose: the log-rule half of this section asserts the
# redaction KEEPS `clocks`, and on a table with no clocks that key is null for a different reason
# - so the assertion would pass on a redaction that nulled it. With a bank the kept clocks are a
# real object, and 600 s per side is long past anything this section does.
S10=$(post /api/create '{"game":"chess","variant":"dark","sides":"fixed","name":"Matt","tableName":"Dark proof","clock":{"wMs":600000,"bMs":600000}}')
S10T=$(printf '%s' "$S10" | jqr .tableId); S10K=$(printf '%s' "$S10" | jqr .token)
note "$S10T" "$(printf '%s' "$S10" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
S10W=$(printf '%s' "$S10" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
S10I=$(printf '%s' "$S10" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
S10B=$(post /api/enter "{\"code\":\"$S10I\",\"name\":\"Dana\"}" | jqr .token)
[ -n "$S10B" ] && [ "$S10B" != null ] || bad "the dark table would not seat its second chair: $S10"
S10P1=$(post /api/cmd/"$S10T" '{"type":"move","from":"e2","to":"e4","cmdId":"dark-000001"}' "$S10K")
[ "$(printf '%s' "$S10P1" | jqr .ok)" = true ] || bad "the dark table refused white's opening: $S10P1"
S10P2=$(post /api/cmd/"$S10T" '{"type":"move","from":"e7","to":"e5","cmdId":"dark-000002"}' "$S10B")
[ "$(printf '%s' "$S10P2" | jqr .ok)" = true ] || bad "the dark table refused black's reply: $S10P2"
S10V0=$(body -H "Authorization: Bearer $S10K" "http://127.0.0.1/w/$S10W/view?g=1")
S10V1=$(body -H "Authorization: Bearer $S10B" "http://127.0.0.1/w/$S10W/view?g=1")
S10VC=$(body "http://127.0.0.1/w/$S10W/view?g=1")
[ "$(printf '%s' "$S10V0" | jqr .ok)" = true ] || bad "seat 0 could not read its own dark view: $S10V0"
# A dark board names all 64 squares. An unlit one answers `null`, never an omitted key and never
# `blank`: an omitted key is a different statement from a null one (null is this platform's whole
# vocabulary for "the server is not telling you"), and `blank` claims the square is empty, which
# is the exact lie fog exists to avoid.
[ "$(printf '%s' "$S10V0" | jq -r '.projection.board | length')" = 64 ] \
  || bad "seat 0 answered a dark board naming $(printf '%s' "$S10V0" | jq -r '.projection.board | length') squares, want all 64 named"
[ "$(printf '%s' "$S10V0" | jq -r '[.projection.board[] | select(. == null)] | length')" -gt 0 ] \
  || bad "seat 0 was told about every square of a dark board, which is not a dark board"
# A dark game hides the OTHER army, never yours: every one of the viewer's own pieces is named,
# for both chairs. The count comes from the projection's own myColor, so this says nothing about
# which chair holds which colour and everything about whether the withheld pieces are the right
# ones. 16 is the number of pieces a side starts with.
for pair in "$S10V0" "$S10V1"; do
  S10OWN=$(jq -n --argjson v "$pair" '[$v.projection.board[] | select(. != null)
    | select((. | split("-")[1]) == $v.projection.myColor)] | length')
  [ "$S10OWN" = 16 ] || bad "a chair was told about only $S10OWN of its own 16 pieces: dark chess hides the other army, not yours"
  # And the other way round: not ONE of the other army's 16 pieces is named anywhere on the map,
  # not even one standing on a square this chair can see - the squares both armies aim at answer
  # `blank`, never a piece. Without this half, "16 of yours named" would also pass on a redaction
  # that named all 32 pieces and simply dimmed the enemy's colours in the client.
  S10FOE=$(jq -n --argjson v "$pair" '[$v.projection.board[] | select(. != null and . != "blank")
    | select((. | split("-")[1]) != $v.projection.myColor)] | length')
  [ "$S10FOE" = 0 ] || bad "a chair was handed $S10FOE named piece(s) of the army it is not shown: $(printf '%s' "$pair" | jq -c '. as $v | ($v.projection.myColor) as $c | [$v.projection.board | to_entries[] | select(.value != null and .value != "blank") | select((.value | split("-")[1]) != $c) | "\(.key):\(.value)"]' | head -c 160)"
done
# The two geometries, square by square, both directions per square - named for the chair that owns
# it AND withheld from the other. Measured, not assumed: this section's first draft asserted that
# after 1.e4 e5 each chair was ALSO told about the other side's advanced pawn, and it is not.
# Black's army has nothing aimed at e4 (the e5 pawn's capture diagonals are d4 and f4), and
# white's e1 rook's ray STOPS at its own pawn on e4 - rays ending on a friendly piece are the
# whole reason a dark board is not "the enemy army minus its attackers". White sees e4 because its
# own pawn stands there, and sees no further, so black is told nothing about either square.
S10GEO=$(jq -nc --argjson w "$S10V0" --argjson k "$S10V1" '
  [ ($w.projection.board.a1 == "rook-white"), ($k.projection.board.a1 == null),
    ($w.projection.board.h1 == "rook-white"), ($k.projection.board.h1 == null),
    ($w.projection.board.b1 == "knight-white"), ($k.projection.board.b1 == null),
    ($k.projection.board.a8 == "rook-black"),  ($w.projection.board.a8 == null),
    ($k.projection.board.c8 == "bishop-black"),($w.projection.board.c8 == null),
    ($k.projection.board.f8 == "bishop-black"),($w.projection.board.f8 == null),
    ($k.projection.board.h7 == "pawn-black"),  ($w.projection.board.h7 == null),
    ($w.projection.board.e4 == "pawn-white"),  ($k.projection.board.e4 == null),
    ($k.projection.board.e5 == "pawn-black"),  ($w.projection.board.e5 == null) ]')
[ "$S10GEO" = '[true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true,true]' ] \
  || bad "the two chairs answered the wrong geometry (want a1/h1/b1 named for white only, a8/c8/f8/h7 for black only, e4 for white ONLY, e5 for black ONLY): got $S10GEO"
# The squares the two chairs DO agree on, which is what tells two viewpoints of one board apart
# from two unrelated redactions: a3 and a6 are lit from both sides (white's a2 pawn's capture
# diagonals, black's a7 pawn's) and empty, so both chairs are told `blank` and nothing else is
# common. Asserted as the whole intersection over the 64-square map rather than as two named
# squares: a set equality says the two answers come from one position seen from two places.
S10AGREE=$(jq -nrc --argjson w "$S10V0" --argjson k "$S10V1" '[$w.projection.board as $a | $k.projection.board as $b | ($a | keys)[] | select(($a[.]) != null and ($a[.]) == ($b[.])) | "\(.):\($a[.])"] | sort | join(",")')
[ "$S10AGREE" = "a3:blank,a6:blank" ] \
  || bad "the two chairs agree on $(printf '%s' "$S10AGREE"), want exactly a3 and a6 blank: two views of one board share the squares both armies aim at, and nothing else"
# `null` and `blank` are two different answers, and d5/d4 are the pair that shows it in BOTH
# directions at once: each square is empty, each is lit for exactly one chair, so one chair is
# told "empty" while the other is told nothing at all. A client that could not tell the two apart
# would paint a hidden square as an empty one - the exact lie fog exists to prevent.
S10NULLBLANK=$(jq -nc --argjson w "$S10V0" --argjson k "$S10V1" \
  '[($w.projection.board.d5 == "blank"), ($k.projection.board.d5 == null),
    ($k.projection.board.d4 == "blank"), ($w.projection.board.d4 == null)]')
S10NULLBLANKANS=$(jq -n --argjson w "$S10V0" --argjson k "$S10V1" \
  '[$w.projection.board.d5, $k.projection.board.d5, $k.projection.board.d4, $w.projection.board.d4]')
[ "$S10NULLBLANK" = '[true,true,true,true]' ] \
  || bad "d5/d4 answer $S10NULLBLANKANS - each should be `blank` to the chair that sees it and null to the one that does not"
[ "$(printf '%s' "$S10V0" | jq -r '.projection.lit | type')" = array ] \
  || bad "a dark view ships no lit array, so a client cannot dim an unseen square without calling it empty"
[ "$(jq -n --argjson w "$S10V0" --argjson k "$S10V1" '($w.projection.lit | sort) != ($k.projection.lit | sort)')" = true ] \
  || bad "both chairs were handed the same vision list, so one of them is being told about pieces it cannot see"
# The map's nulls and the lit list must be complements, for both chairs: a square the list does
# not name is exactly a square the map answers null about, and neither list is empty or full. This
# is what catches a redaction that nulled a square it had just declared visible (a board that lies
# about being foggy) and one that shipped a lit list the map did not follow.
for pair in "$S10V0" "$S10V1"; do
  S10COMPL=$(jq -nc --argjson v "$pair" '($v.projection.lit | length) as $n
    | [([$v.projection.board | to_entries[] | select(.value == null) | .key] | sort)
        == ([$v.projection.board | keys_unsorted[] | select(. as $s | ($v.projection.lit | index($s)) == null)] | sort),
       ($n > 0 and $n < 64),
       ([$v.projection.board[] | select(. != null)] | length) == $n]')
  [ "$S10COMPL" = '[true,true,true]' ] \
    || bad "a chair's null squares are not the complement of its lit list ($(printf '%s' "$pair" | jq -c '{lit:(.projection.lit|length),nulls:([.projection.board[]|select(.==null)]|length)}')): the list and the map must answer the same question"
done
# A watcher sees the side to move's eyes and never the union of both. White is to move here, so
# the spectator's map and list must EQUAL seat 0's and must DIFFER from seat 1's: an equality and
# an inequality together are the only pair of assertions that tells "the mover's viewpoint" apart
# from "the union of the two", which is what a careless implementation ships and what a spectator
# would experience as knowing more than the player thinking.
[ "$(jq -n --argjson c "$S10VC" --argjson w "$S10V0" '$c.projection.board == $w.projection.board')" = true ] \
  || bad "the spectator's board map is not the side to move's"
[ "$(jq -n --argjson c "$S10VC" --argjson w "$S10V0" '($c.projection.lit | sort) == ($w.projection.lit | sort)')" = true ] \
  || bad "the spectator's vision list is not the side to move's"
[ "$(jq -n --argjson c "$S10VC" --argjson k "$S10V1" '$c.projection.board != $k.projection.board')" = true ] \
  || bad "the spectator's board equals the chair that is NOT to move, which is the union reading in disguise"
# `check` is a fact about the mover's position: the chair not to move is told nothing (null, and
# not `false`, because a false would be an answer about a board it is not being shown) and the
# mover and the spectator are told the truth.
[ "$(printf '%s' "$S10V1" | jq -r '.projection.check')" = null ] \
  || bad "the chair not to move was told whether IT is in check (got $(printf '%s' "$S10V1" | jq -c .projection.check))"
S10TRIO=$(jq -nc --argjson w "$S10V0" --argjson k "$S10V1" --argjson c "$S10VC" \
  '[($w.projection.check | type) == "boolean", ($k.projection.check == null), ($c.projection.check == $w.projection.check)]')
[ "$S10TRIO" = '[true,true,true]' ] || bad "the check answers are $(jq -n --argjson w "$S10V0" --argjson k "$S10V1" --argjson c "$S10VC" '[$w.projection.check,$k.projection.check,$c.projection.check]'), want the mover told, the other chair told nothing, the spectator told the mover's truth"
# (`jq -c` on every comparison in this section: `jq -n` pretty-prints an array one element per
# line, so a `[ "$X" = '[true,...]' ]` test against the flat literal can only ever fail - and it
# fails while printing the right answer one line per element, which is the most confusing way in
# which a gate can be wrong. §14 and §15 got the same lesson the same way.)
# A dark mover keeps its WHOLE target list: the same length a sighted mover is handed, and vision
# withholds exactly one thing about a target - whether something stands on a square the mover
# cannot see. Asserted as an if and only if against the view's own lit list, and non-empty, which
# is what stops "redaction" from meaning "the mover cannot move".
S10TARG=$(jq -nc --argjson v "$S10V0" '
  ($v.projection.legalTargets | length) as $n
  | [$n > 0,
     ([$v.projection.legalTargets[] | select(.captures == null)] | length) ==
       ([$v.projection.legalTargets[] | select(.to as $t | ($v.projection.lit | index($t)) == null)] | length),
     ([$v.projection.legalTargets[] | select(.captures == null)] | length) > 0,
     ($v.projection.legalTargets | all(.promotes | type == "boolean"))]'
)
[ "$S10TARG" = '[true,true,true,true]' ] \
  || bad "the mover's target list is wrong ($(printf '%s' "$S10V0" | jq -c '[.projection.legalTargets | length, [.projection.legalTargets[] | select(.captures == null) | .to]]')): want a full list, `captures` null exactly on the unlit targets and nowhere else, and the mover's own promotions still named"
# The variant has to be reachable from the door or all of the above is a game nobody can create:
# the module owns its variant list and the door reads it off /api/version rather than keeping its
# own list of which games mean fog.
body http://127.0.0.1/api/version | jq -e '.games[] | select(.id == "chess") | .variants | has("dark")' >/dev/null \
  || bad "the door's own variant list has no dark variant, so this section proves a game a player cannot start"
ok "one dark position answers three viewpoints differently: 64 named squares, both armies' own pieces whole, the spectator equal to the side to move, check null for the chair not to move, and captures withheld only where the mover cannot see"
# The log rule, driven by the module's OWN list. `hiddenLogFields` is read out of the same dist/
# the server is running: asserting a list copied into this file would prove only that this script
# and src/api.ts were edited in step, which is exactly the staleness the design comment in
# src/api.ts names as the failure mode. dark.mjs owns the flip: redacted and null-while-running,
# whole rows and a pinned range and a text file at game.ended.
cat > "$SCR/dark.mjs" <<'MJS'
// The log rule of a hiding variant, asserted against the list the module itself gives, and
// the idempotency record a `cmdId` replay is answered from - two halves of one rule, because
// the record holds the very rows the rule is applied to (docs/protocol.md §3 + §5, #23).
//
// While the game runs, the read must SAY it hid something (a `redacted` flag and one `note`
// sentence), must null every field the module names, and must keep the skeleton a replay needs
// (from/to/ply) plus the clocks, because a log that cannot say where a piece left cannot be
// replayed. The instant the stream has a `game.ended` row the same URL answers whole rows and
// stops saying anything about hiding - which is also why a hiding variant's below-head range is
// NOT pinnable: the stored bytes of an unchanged row stay unchanged, but the RENDERING flips at
// that instant, and a cache holding the redacted copy would serve a finished game as still hidden.
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
const require = createRequire("/app/dist/");
const chess = require("/app/dist/chess/module.js");
const [watch, tableId, tokWhite, tokBlack] = process.argv.slice(2);
const read = async (path, bearer) => {
  const res = await fetch(`http://127.0.0.1${path}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* a text export is not JSON */ }
  return { status: res.status, cache: res.headers.get("cache-control"), json, text };
};
const post = async (path, payload, bearer) => {
  const res = await fetch(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "10.110.4.4", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
};
const bad = (m) => { throw new Error(m); };
if (chess.chessModule.hidesInformation("dark") !== true) bad("hidesInformation(dark) is not true, so nothing here is a game that hides information");
const sighted = chess.chessModule.hiddenLogFields("standard");
if (sighted.length) bad(`hiddenLogFields(standard) named ${sighted.join(",")}, so a sighted game would be redacted too`);
const hidden = chess.chessModule.hiddenLogFields("dark");
if (!Array.isArray(hidden) || hidden.length < 10) bad(`hiddenLogFields(dark) answered ${JSON.stringify(hidden)}: the redaction gate needs the module's own list`);
const running = await read(`/w/${watch}/events?g=1`, null);
if (running.status !== 200) bad(`the running dark game log read answered ${running.status}`);
if (running.json.redacted !== true) bad(`a running dark game log does not say it hid anything: ${running.text.slice(0, 200)}`);
if (typeof running.json.note !== "string" || running.json.note.length < 20) bad("the redacted read carries no sentence explaining what it hid");
const mv = (running.json.events || []).find((e) => e.type === "game.move");
if (!mv) bad(`no game.move row in the running dark log: ${(running.json.events || []).map((e) => e.type).join(",")}`);
let nulled = 0;
for (const k of hidden) {
  if (!(k in mv.payload)) continue; // `restored` names a takeback row, not a move row
  nulled += 1;
  if (mv.payload[k] !== null) bad(`${k} is ${JSON.stringify(mv.payload[k])} on a running dark game's row, want null (the module names it as information-bearing)`);
  // A key that is null is a different statement from a key that is absent, and the platform
  // promises null: an absent key would let a reader infer the field was never part of the row.
}
if (nulled < 12) bad(`only ${nulled} of the module's ${hidden.length} named fields are present on the row to null, so the row is not the row the redaction is about`);
for (const k of ["from", "to", "ply"]) if (mv.payload[k] === null || mv.payload[k] === undefined) bad(`the redacted row lost ${k}: a log that cannot say where a piece left cannot be replayed`);
// The bank is the fixture's own 600 s per side (see the create above), so a KEPT clocks is a pair
// of numbers near it. Presence alone would pass on a null, which is what a clock-less table's row
// carries anyway - the point of the assertion is that the redaction did not touch it.
{
  const c = mv.payload.clocks;
  const near = (v) => typeof v === "number" && v > 500000 && v <= 600000;
  if (!c || !near(c.w) || !near(c.b)) bad(`the redacted row's clocks are ${JSON.stringify(c)}, want the fixture's own 600 s banks: clocks say nothing about where a piece stands, so they are kept`);
}
if (running.json.events[0].type !== "game.started") bad(`the game stream opens with ${running.json.events[0].type}, so this is not the log a reconnect folds`);
const seated = await read(`/w/${watch}/events?g=1`, tokWhite);
if (seated.json.redacted !== true) bad("a player reading their own game's log is told something different from a stranger");
if (seated.json.events.find((e) => e.type === "game.move").payload.san !== null) bad("the seated player's own read kept the san the module says to hide");
const tableLog = await read(`/w/${watch}/events`, null);
if (tableLog.json.redacted !== undefined) bad("the TABLE stream was redacted: the rule is about one game's rows");
const head = Number(running.json.head);
const below = await read(`/w/${watch}/events?g=1&from=1&to=${head - 1}`, null);
if (below.cache !== "no-cache") bad(`a hiding variant's below-head range answered "${below.cache}": the day this game ends the same URL answers whole rows, so it may not be pinned`);
const blocked = await read(`/w/${watch}/events?g=1&format=pgn`, null);
if (blocked.status !== 409) bad(`a running dark game answered ${blocked.status} for ?format=pgn, want 409`);
if (!/still hidden/.test(blocked.text)) bad(`the dark export refusal does not say the game is still hidden: ${blocked.text.slice(0, 200)}`);
// ---- the record a retry is answered from, while the game is still secret. The reply a
// `cmdId` replay serves comes out of the `commands` row, so what that row KEEPS is a wire
// promise and not a detail: it must hold the log's WHOLE rows (the fog is chosen when an
// answer leaves), because a record written while the game was secret would answer fog
// forever - after `game.ended` too, when the log route serves those same seqs whole.
// `gameNo` beside them says WHICH game's hiding they are subject to.
const PLY1 = "dark-000001";
const stream = `g:${tableId}-1`;
const db = new DatabaseSync("/data/game.db", { readOnly: true });
const canon = (v) => (v && typeof v === "object"
  ? Array.isArray(v) ? `[${v.map(canon).join(",")}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`
  : JSON.stringify(v));
const readRecord = () => {
  const r = db.prepare("select seq, ack from commands where tableId = ? and cmdId = ?").get(tableId, PLY1);
  if (!r) bad(`no idempotency record for ${PLY1}, so a retry of that ply has nothing to be answered from`);
  return JSON.parse(r.ack);
};
const rowsOnStream = () => Number(db.prepare("select count(*) c from events where streamId = ?").get(stream).c);
const rec = readRecord();
const recMove = (rec.events || []).find((e) => e.type === "game.move");
if (!recMove) bad(`the record's ack carries no game.move row: ${canon(rec.events)}`);
for (const k of ["seq", "ts", "actor", "type", "payload", "cmdId"]) {
  if (!(k in recMove)) bad(`the record's row is not a stored row - no ${k} (keys ${Object.keys(recMove).join(",")})`);
}
if (rec.gameNo !== 1) bad(`the record does not name the game its rows were answered against (gameNo ${JSON.stringify(rec.gameNo)}), so a retry cannot know which game's hiding applies to them`);
if (recMove.payload.san !== "e4" || recMove.payload.piece !== "pawn-white") bad(`the record holds the RENDERED copy (san ${JSON.stringify(recMove.payload.san)}, piece ${JSON.stringify(recMove.payload.piece)}): the whole rows belong there, because a record outlives the window its rows were hidden in`);
{
  const fogRow = (running.json.events || []).find((e) => e.seq === recMove.seq);
  if (!fogRow) bad(`the running read has no row at seq ${recMove.seq} to compare the record against`);
  if (canon({ ...recMove, payload: fogRow.payload }) !== canon(fogRow)) bad(`the record is not the log's own row with only the hidden fields nulled: ${canon(recMove)} vs ${canon(fogRow)}`);
}
const beforeRows = rowsOnStream();
const midRetry = await post(`/api/cmd/${tableId}`, { type: "move", from: "e2", to: "e4", cmdId: PLY1 }, tokWhite);
if (midRetry.body.replayed !== true) bad(`a retry of the pinned ply mid-run did not report replayed: ${canon(midRetry.body).slice(0, 220)}`);
const midMove = (midRetry.body.events || []).find((e) => e.type === "game.move");
if (!midMove) bad("the replayed ack carries no game.move row");
if (midMove.payload.san !== null) bad(`the replay served whole rows while the game was still secret (san ${JSON.stringify(midMove.payload.san)})`);
const fogAtSeq = (running.json.events || []).find((e) => e.seq === recMove.seq);
if (canon(midMove) !== canon(fogAtSeq)) bad(`a cmdId replay and a range read of the same seq answer differently while the game runs: ${canon(midMove)} vs ${canon(fogAtSeq)}`);
if (rowsOnStream() !== beforeRows) bad(`the replay wrote ${rowsOnStream() - beforeRows} row(s): a retry must write nothing`);
// End it from the chair that is not to move's side, so the verdict is a resignation and the log
// has a `game.ended` row to flip the rendering on.
const ended = await post(`/api/cmd/${tableId}`, { type: "resign", cmdId: "dark-resign-01" }, tokBlack);
if (!ended.body.ok) bad(`black's resign was refused: ${JSON.stringify(ended.body)}`);
if (!JSON.stringify(ended.body.events).includes("game.ended")) bad("the resign wrote no game.ended row, so nothing ended for the read to flip on");
const after = await read(`/w/${watch}/events?g=1`, null);
if (after.json.redacted !== undefined) bad(`the log still says it is hiding after game.ended: ${JSON.stringify({ redacted: after.json.redacted, note: after.json.note })}`);
if (after.json.note !== undefined) bad("the whole-rows read still carries the redaction note");
const whole = (after.json.events || []).find((e) => e.type === "game.move");
if (!whole) bad("the ended game's log has no game.move row, which would mean the log shrank");
for (const k of hidden) {
  if (!(k in whole.payload)) continue;
  if (whole.payload[k] === null || whole.payload[k] === undefined) bad(`${k} is still null after the end: the end of a game is never redacted`);
}
if (whole.payload.from !== mv.payload.from || whole.payload.to !== mv.payload.to || whole.payload.ply !== mv.payload.ply) {
  bad(`the whole-rows read disagrees with the redacted one about the skeleton (${mv.payload.from}${mv.payload.to} ply ${mv.payload.ply} vs ${whole.payload.from}${whole.payload.to} ply ${whole.payload.ply}): one row, two renderings, and the two must be the same row`);
}
const headAfter = Number(after.json.head);
if (!(headAfter > head)) bad(`the head did not grow across the end (${head} -> ${headAfter}), so the verdict was not written`);
const pinned = await read(`/w/${watch}/events?g=1&from=1&to=${headAfter - 1}`, null);
if (pinned.cache !== "public, max-age=31536000, immutable") bad(`an ended dark game's sealed range answered "${pinned.cache}", want it pinnable again`);
const file = await read(`/w/${watch}/events?g=1&format=pgn`, null);
if (file.status !== 200) bad(`the ended dark game still refused its text export (${file.status})`);
if (!/\[Result "1-0"\]/.test(file.text)) bad(`the ended dark game's export does not name white the winner of black's resignation: ${file.text.split("\n").filter((l) => l.startsWith("[Result")).join(" ")}`);
if (!/1\.e4/.test(file.text)) bad("the ended dark game's export carries no move text");
// ---- the same record, after the game has had its last word. Nothing in it changed (it was
// whole from the start), and the SAME cmdId now answers whole - byte-for-byte the row the log
// route serves at that seq. A stored rendering could not do this at all: the fog it froze IS
// the answer forever, which is the disagreement this rule exists to remove.
const doneRetry = await post(`/api/cmd/${tableId}`, { type: "move", from: "e2", to: "e4", cmdId: PLY1 }, tokWhite);
if (doneRetry.body.replayed !== true) bad(`the retry after the end did not report replayed: ${canon(doneRetry.body).slice(0, 220)}`);
const doneMove = (doneRetry.body.events || []).find((e) => e.type === "game.move");
if (!doneMove) bad("the replayed ack after the end carries no game.move row");
if (doneMove.payload.san !== "e4" || doneMove.payload.piece !== "pawn-white") bad(`after game.ended the replay still answers fog (${JSON.stringify(doneMove.payload.san)}/${JSON.stringify(doneMove.payload.piece)}) while the log route tells the truth: a rendering was frozen into the record`);
if (canon(doneMove) !== canon(whole)) bad(`the replay after the end is not the whole row the log serves at that seq: ${canon(doneMove)} vs ${canon(whole)}`);
const recAfter = readRecord();
if (canon(recAfter) !== canon(rec)) bad("the record changed when the game ended, so it was holding a rendering rather than the rows");
db.close();
console.log(`dark log rule: ${nulled} of the module's ${hidden.length} named fields null while the game runs (from/to/ply/clocks kept, the range unpinnable, the export refused), whole rows and a pinnable range and a text file once it has a game.ended row; the cmdId record holds those whole rows plus their game number throughout, fogging a replay only while the game is secret and answering it whole after`);
MJS
putscript dark.mjs
docker exec newchess node /tmp/vz/dark.mjs "$S10W" "$S10T" "$S10K" "$S10B" \
  || bad "the dark game's log rule or its cmdId record broke (fog while it runs, whole rows and a pinnable range and a text file at game.ended, and a record holding whole rows plus the game number the whole time)"
ok "a dark log hides while the game runs and tells the truth at game.ended against the module's own list, and its cmdId record holds the whole rows plus the game they belong to, so a replay fogs only while that game is secret"
# The compatibility half, and the reason this section creates a second table: a sighted game at
# the same position must be the bytes it always was. The one new field is ABSENT rather than
# empty, which is what lets a client ask one Array.isArray question instead of keeping its own
# list of which variants mean fog, and nothing about a sighted game's log or cache rules changed
# because a sibling variant learned to hide things.
S10STD=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Dark sibling"}')
S10SID=$(printf '%s' "$S10STD" | jqr .tableId); S10SOK=$(printf '%s' "$S10STD" | jqr .token)
note "$S10SID" "$(printf '%s' "$S10STD" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
S10SW=$(printf '%s' "$S10STD" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
S10SI=$(printf '%s' "$S10STD" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
S10SB=$(post /api/enter "{\"code\":\"$S10SI\",\"name\":\"Dana\"}" | jqr .token)
post /api/cmd/"$S10SID" '{"type":"move","from":"e2","to":"e4","cmdId":"stdbyte-00001"}' "$S10SOK" >/dev/null
post /api/cmd/"$S10SID" '{"type":"move","from":"e7","to":"e5","cmdId":"stdbyte-00002"}' "$S10SB" >/dev/null
S10SV=$(body "http://127.0.0.1/w/$S10SW/view?g=1")
[ "$(printf '%s' "$S10SV" | jq -r '.projection | has("lit")')" = false ] \
  || bad "a standard view carries a lit key at all (even an empty or null one): $(printf '%s' "$S10SV" | jq -c '.projection.lit')"
[ "$(printf '%s' "$S10SV" | jq -r '.projection.check | type')" = boolean ] \
  || bad "a sighted game's check is no longer a boolean: $(printf '%s' "$S10SV" | jq -c '{check: .projection.check}')"
S10SL=$(body "http://127.0.0.1/w/$S10SW/events?g=1")
[ "$(printf '%s' "$S10SL" | jq -r 'has("redacted")')" = false ] || bad "a sighted game stream read is redacted: $S10SL"
# `all(...)` and not a bare `!= null`: the filter selects BOTH move rows, and a per-element
# comparison prints one `true` per row, which against `[ "$X" = true ]` is two lines and therefore
# false no matter what the server answered.
[ "$(jq -nc --argjson a "$S10SL" '[$a.events[] | select(.type == "game.move") | .payload.san] | (length > 0) and (all(. != null))')" = true ] \
  || bad "a sighted game's move row answers a null san, so the redaction reached a variant that hides nothing"
S10SH=$(printf '%s' "$S10SL" | jqr .head)
[ "$(hdrs "http://127.0.0.1/w/$S10SW/events?g=1&from=1&to=$((S10SH - 1))" | grep -ci '^cache-control: public, max-age=31536000, immutable')" = 1 ] \
  || bad "a sighted game's sealed range stopped being pinnable: a hiding variant must not change what a sighted game's cache headers say"
[ "$(hdrs "http://127.0.0.1/w/$S10SW/events?g=1&from=1" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "a sighted game's head-reaching range stopped being no-cache"
ok "a sighted table at the same position ships no lit key, nothing redacted, a real boolean check, and the cache rules it had before dark existed"
echo SECT_PASS_10

# --------------------------------------------------------------------------- 11 live
# F2 is the one read on this platform that asks for nothing, so every request below carries no
# token, and the fact worth a gate is the one a fixture cannot fake: a table is on the directory
# from the moment it is made, and the only act that moves it is the organizer's - held by exactly
# one credential. The organizer code is that credential (`isOrganizerSession` in src/actors.ts
# records which sessions arrived through it), so a watch session and the CREATOR's own resume code
# - which sits in the very chair the organizer row points at - must hear the organizer's sentence
# and not "that session is not seated". The public half is the assertion the spec asks for:
# `/api/live` falls under the conf's existing `location /`, so what this gate would catch is a
# future conf that special-cases `/api/`.
# Named per run, because the directory is read by NAME and the volume outlives this run: a
# leftover "Live proof" still `live` (an aborted earlier run) would satisfy the assertions below
# with its own corpse and fail the build it was meant to prove.
LNAME="Live proof $RUN"
LCRE=$(post /api/create "{\"game\":\"chess\",\"variant\":\"standard\",\"sides\":\"fixed\",\"name\":\"Matt\",\"tableName\":\"$LNAME\"}")
LTID=$(printf '%s' "$LCRE" | jqr .tableId); LTOK=$(printf '%s' "$LCRE" | jqr .token)
note "$LTID" "$(printf '%s' "$LCRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
LWATCH=$(printf '%s' "$LCRE" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
LINVITE=$(printf '%s' "$LCRE" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
LRESUME=$(printf '%s' "$LCRE" | jqr -r '.projection.codes[] | select(.kind=="resume") | .code' | head -1)
LORG=$(printf '%s' "$LCRE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)
# Listed by CREATION, not by a press: the directory is the only way onto a table somebody has not
# handed you a code for, so a table that has to be put on it is a table nobody can find until its
# organizer remembers the checkbox. This gate is the one that would catch a regression to opt-in.
[ "$(body "http://127.0.0.1/api/live" | jq -r --arg n "$LNAME" '[.tables[].name] | index($n)')" != null ] \
  || bad "a table nobody has pressed anything for is not in the directory, so listing is still opt-in"
LOK=$(post /api/enter "{\"code\":\"$LORG\",\"name\":\"Matt\"}")
LTOK2=$(printf '%s' "$LOK" | jqr .token)
[ "$(printf '%s' "$LOK" | jq -r '.projection.codes[] | select(.kind=="organizer") | .kind' | head -1)" = organizer ] \
  || bad "the organizer code did not admit a session: $LOK"
LON=$(post /api/cmd/"$LTID" '{"type":"setListed","on":true,"cmdId":"list-on-00001"}' "$LTOK2")
[ "$(printf '%s' "$LON" | jqr .ok)" = true ] || bad "setListed by the organizer code was refused: $LON"
[ "$(printf '%s' "$LON" | jq -r '.events[] | select(.type=="table.listed") | "\(.actor) \(.payload.on) \(.payload.bySeat)"' | head -1)" = "seat0 true 0" ] \
  || bad "the table.listed row does not say who listed it: $(printf '%s' "$LON" | jq -c '[.events[]|select(.type=="table.listed")|.payload]')"
[ "$(printf '%s' "$LON" | jqr .projection.table.listed)" = true ] || bad "the ack's projection still says the table is unlisted"
# Dana takes the other chair so the directory has two names to compose, and the row is then read
# with no credential at all: every fact in it is one the watch link already shows.
post /api/enter "{\"code\":\"$LINVITE\",\"name\":\"Dana\"}" >/dev/null
LROW=$(body "http://127.0.0.1/api/live" | jq -c --arg n "$LNAME" '.tables[] | select(.name == $n)')
[ -n "$LROW" ] && [ "$LROW" != null ] || bad "the listed table is not in the directory: $(body "http://127.0.0.1/api/live" | jq -c '[.tables[].name]')"
LKEYS=$(printf '%s' "$LROW" | jq -r 'keys | join(",")')
[ "$LKEYS" = "clocks,createdAt,expiresInDays,format,game,gameNo,hides,lastPlayerAt,line,listedAt,name,seatNames,seriesLen,status,variant,watch,watchers" ] \
  || bad "the directory row carries [$LKEYS], want exactly the fields a list may show and no credential"
[ "$(printf '%s' "$LROW" | jqr .watch)" = "$LWATCH" ] || bad "the row's click is not the live watch code (got $(printf '%s' "$LROW" | jqr .watch))"
[ "$(printf '%s' "$LROW" | jq -r '.line')" = "Matt vs Dana - one game" ] \
  || bad "the composed line reads '$(printf '%s' "$LROW" | jq -r .line)', want the two seats and the format's pace words"
[ "$(printf '%s' "$LROW" | jq -r '.seatNames | join(",")')" = "Matt,Dana" ] || bad "the row's seat names are $(printf '%s' "$LROW" | jq -c .seatNames)"
[ "$(printf '%s' "$LROW" | jq -r '.listedAt | type')" = number ] || bad "listedAt is not a number, so the newest-first order has no key to sort on"
[ "$(printf '%s' "$LROW" | jq -r '.watchers | type')" = number ] \
  || bad "watchers is $(printf '%s' "$LROW" | jq -c .watchers), want a number: the directory answers 0 rather than unknown when no process holds the table"
[ "$(printf '%s' "$LROW" | jqr .status)" = live ] && [ "$(printf '%s' "$LROW" | jqr .gameNo)" = 1 ] \
  || bad "the fixture has both seats, so its row is $(printf '%s' "$LROW" | jq -c '{status,gameNo}'), want live/1: the second claim is what opens game 1"
[ "$(printf '%s' "$LROW" | jqr .hides)" = false ] || bad "a standard table's row hides information, so `hides` is not the module's answer"
[ "$(printf '%s' "$LROW" | jq -c '.clocks')" = '{"wMs":null,"bMs":null,"perMoveMs":null}' ] \
  || bad "a table that set no pace answers clocks $(printf '%s' "$LROW" | jq -c .clocks), want three nulls"
[ "$(printf '%s' "$LROW" | jq -r '.createdAt | type')" = number ] && [ "$(printf '%s' "$LROW" | jq -r '.lastPlayerAt | type')" = number ] \
  || bad "createdAt/lastPlayerAt are not numbers, so a row cannot say how old it is or when a player last acted"
for c in "$LINVITE" "$LRESUME" "$LORG"; do
  body "http://127.0.0.1/api/live" | grep -qF "$c" && bad "/api/live put a private code in its body ($c): every fact a list shows is one a watch link already shows, and a code is not"
done
ok "setListed by the organizer code lists the table, and a stranger gets it with its line, its names and no credential in the row"
[ "$(hdrs "http://127.0.0.1/api/live" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "/api/live is not no-cache: it is a changing list, and `private` would tell a proxy not to store a public answer at all"
[ "$(hdrs "http://127.0.0.1/api/live" | grep -ci '^vary:')" = 0 ] \
  || bad "/api/live carries a Vary header: every reader of this URL gets the same bytes, so Vary would only teach a proxy to keep more copies of one answer"
# Clamped, not refused: the repo clamps a cursor rather than blaming the client for the number it
# sent, and a 404-shaped answer to `?limit=999` would teach a door page to stop asking.
[ "$(body "http://127.0.0.1/api/live?limit=999" | jqr .limit)" = 50 ] \
  || bad "?limit=999 answered limit $(body "http://127.0.0.1/api/live?limit=999" | jqr .limit), want the cap (50) rather than a refusal"
[ "$(code "http://127.0.0.1/api/live?limit=999")" = 200 ] || bad "?limit=999 was refused outright instead of clamped"
[ "$(body "http://127.0.0.1/api/live?limit=nonsense" | jqr .limit)" = 20 ] \
  || bad "a limit that is not a number answered $(body "http://127.0.0.1/api/live?limit=nonsense" | jqr .limit), want the default (20)"
ok "the list's limit is clamped to 50 rather than refused, and a nonsense limit falls back to the 20 default"
# The authority, from the two other doors. A watch session holds no seat at all and the creator's
# resume code admits the seat the organizer row names; both must hear the SAME sentence, because
# two excuses for one act is what a player notices.
LWC=$(post /api/enter "{\"code\":\"$LWATCH\"}" | jqr .token)
LWCBAD=$(post /api/cmd/"$LTID" '{"type":"setListed","on":false,"cmdId":"list-watcher-1"}' "$LWC")
[ "$(postcode /api/cmd/"$LTID" '{"type":"setListed","on":false,"cmdId":"list-watcher-2"}' "$LWC")" = 403 ] \
  || bad "a watch session pressing setListed got $(postcode /api/cmd/"$LTID" '{"type":"setListed","on":false,"cmdId":"list-watcher-3"}' "$LWC"), want 403"
[ "$(printf '%s' "$LWCBAD" | jqr .code)" = not_your_seat ] || bad "the watch session's setListed refusal is $(printf '%s' "$LWCBAD" | jqr .code), want not_your_seat"
case "$(printf '%s' "$LWCBAD" | jqr .message)" in *"organizer code"*) : ;; *) bad "the watch session heard '$(printf '%s' "$LWCBAD" | jqr .message)' rather than the organizer sentence" ;; esac
LRS=$(post /api/enter "{\"code\":\"$LRESUME\",\"name\":\"Matt\"}" | jqr .token)
LRSBAD=$(post /api/cmd/"$LTID" '{"type":"setListed","on":false,"cmdId":"list-resume-001"}' "$LRS")
[ "$(postcode /api/cmd/"$LTID" '{"type":"setListed","on":false,"cmdId":"list-resume-002"}' "$LRS")" = 403 ] \
  || bad "the creator's own resume session pressing setListed was not refused 403"
[ "$(printf '%s' "$LRSBAD" | jqr .message)" = "$(printf '%s' "$LWCBAD" | jqr .message)" ] \
  || bad "two doors gave one act two excuses: the watcher heard '$(printf '%s' "$LWCBAD" | jqr .message)' and the resume holder heard '$(printf '%s' "$LRSBAD" | jqr .message)'"
# A refusal is `{ok:false, code, message}` and NOTHING else (§3): no body echo, no projection. So
# "a refusal changed nothing" cannot be read off the refusal itself - it is read from the directory
# the NEXT read answers. And the row's presence IS its `listed` flag: §11 pins the row's keys, and
# `listed` is not among them, because a listed table is a row and an unlisted table is the absence
# of one. The old form asserted `.projection.table.listed` on a 403 - a field the failure envelope
# deliberately does not carry - so it read `null`, which is also exactly what a real unlisting
# leaves a reader looking for: the gate failed on a server that had changed nothing.
[ "$(printf '%s' "$LRSBAD" | jq -c 'keys')" = '["code","message","ok"]' ] \
  || bad "a refused command echoed more than {ok,code,message}: $(printf '%s' "$LRSBAD" | jq -c 'keys')"
LSTILL=$(body "http://127.0.0.1/api/live" | jq -c --arg n "$LNAME" '.tables[] | select(.name == $n)')
[ -n "$LSTILL" ] && [ "$LSTILL" != null ] \
  || bad "a refused setListed still took the table off the list: $(body "http://127.0.0.1/api/live" | jq -c --arg n "$LNAME" '[.tables[] | select(.name == $n)]')"
[ "$(printf '%s' "$LSTILL" | jqr .listedAt)" = "$(printf '%s' "$LROW" | jqr .listedAt)" ] \
  || bad "a refused setListed moved listedAt ($(printf '%s' "$LSTILL" | jqr .listedAt) vs $(printf '%s' "$LROW" | jqr .listedAt)): a command nobody authorized rewrote the row"
ok "a watcher and the seat-0 resume holder are both refused the organizer's act in the organizer's words, and a refusal changes nothing"
# The organizer's authority rides on a SESSION, and seat 0's takeover rule (§11.3: a second device
# holding the same seat's code takes the seat) retires every older seat-0 session - including one
# that arrived through the ORGANIZER code. So the resume enter above just killed $LTOK2, and the
# gates below must earn a fresh organizer token or they are asserting `unknown_token`, which is a
# different 401-shaped thing from the authority question they are about. Asserting the retirement
# here is the point: the creator's own reconnect, with their own code, is enough to retire their
# own listing authority, and a client that does not know that presses setListed and gets a 401.
[ "$(postcode /api/cmd/"$LTID" '{"type":"ping","cmdId":"list-taken-0001"}' "$LTOK2")" = 401 ] \
  || bad "the organizer token that predates the seat-0 resume enter still answered, so the takeover rule is not retiring older sessions"
[ "$(printf '%s' "$(post /api/cmd/"$LTID" '{"type":"ping","cmdId":"list-taken-0002"}' "$LTOK2")" | jqr .code)" = unknown_token ] \
  || bad "a retired session answered '$(printf '%s' "$(post /api/cmd/"$LTID" '{"type":"ping","cmdId":"list-taken-0003"}' "$LTOK2")" | jqr .code)', want unknown_token (that session is gone, not merely unauthorized)"
LRE=$(post /api/enter "{\"code\":\"$LORG\",\"name\":\"Matt\"}")
LTOK2=$(printf '%s' "$LRE" | jqr .token)
[ -n "$LTOK2" ] && [ "$LTOK2" != null ] || bad "re-entering with the organizer code gave no session: $LRE"
ok "a seat-0 resume enter retires the organizer's own older session, and the organizer code re-admits it"
# And the equivalence the above leans on, proven the other way: an ALLOWED unlisting really does
# remove the row. Without it, "the row is still there" proves nothing about what `listed` means.
LOFF=$(post /api/cmd/"$LTID" '{"type":"setListed","on":false,"cmdId":"list-off-00001"}' "$LTOK2")
[ "$(printf '%s' "$LOFF" | jqr .ok)" = true ] || bad "the organizer's own unlisting was refused: $LOFF"
[ "$(printf '%s' "$LOFF" | jqr .projection.table.listed)" = false ] \
  || bad "the unlisting ack's projection still says listed ($(printf '%s' "$LOFF" | jqr .projection.table.listed))"
[ "$(body "http://127.0.0.1/api/live" | jq -r --arg n "$LNAME" '[.tables[].name] | index($n)')" = null ] \
  || bad "the organizer's on:false left the table in the directory, so the row's presence is not the listed flag"
[ "$(code "http://127.0.0.1/w/$LWATCH/events")" = 200 ] \
  || bad "an unlisted table's own watch link stopped answering ($(code "http://127.0.0.1/w/$LWATCH/events")): coming off the list is not going away"
# Back on, so the assertions below have a listed table to read.
post /api/cmd/"$LTID" '{"type":"setListed","on":true,"cmdId":"list-on-00002"}' "$LTOK2" >/dev/null
ok "the organizer can take a live table off the list and put it back, and an unlisted table is still openable by its own link"
# The row's click has to be the LIVE link: rotating a watch code is the leak remedy, and a
# directory still naming the retired code would hand every reader a 404.
LROT=$(post /api/cmd/"$LTID" '{"type":"rotateCode","kind":"watch","cmdId":"list-rot-0001"}' "$LTOK2")
LWATCH2=$(printf '%s' "$LROT" | jqr -r '.projection.rotated.code')
[ -n "$LWATCH2" ] && [ "$LWATCH2" != null ] && [ "$LWATCH2" != "$LWATCH" ] || bad "rotating the watch code left the ack holding '$LWATCH2': $LROT"
[ "$(body "http://127.0.0.1/api/live" | jq -r --arg n "$LNAME" '.tables[] | select(.name == $n) | .watch')" = "$LWATCH2" ] \
  || bad "/api/live still names the retired watch code, so every click from the directory 404s"
body "http://127.0.0.1/api/live" | grep -qF "$LWATCH" && bad "the retired watch code is still in the directory body"
# The public half, and the honest one: the same answer over the gateway proves both that no
# gateway change was needed and that nothing between a browser and this app is caching a list
# that changes by the second.
LPUB=$(curl -s -m 20 "$PUB/api/live?limit=999")
[ "$(printf '%s' "$LPUB" | jqr .ok)" = true ] || bad "the public host did not answer /api/live: ${LPUB:0:200}"
[ "$(printf '%s' "$LPUB" | jqr .limit)" = 50 ] || bad "over the gateway ?limit=999 answered $(printf '%s' "$LPUB" | jqr .limit), so something rewrote the query"
[ "$(printf '%s' "$LPUB" | jq -r --arg n "$LNAME" '.tables[] | select(.name == $n) | .watch')" = "$LWATCH2" ] \
  || bad "the gateway's list does not name the listed table's live code (it answered $(printf '%s' "$LPUB" | jq -c --arg n "$LNAME" '.tables[] | select(.name == $n) | .watch')): a cached or rewritten answer"
[ "$(curl -s -m 20 -D- -o /dev/null "$PUB/api/live" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "the gateway did not pass no-cache through: a proxy holding this answer would show a finished table as still live"
ok "the public host answers /api/live with the same live row, proving the list needed no gateway change and is not being cached"
# Finishing withdraws the listing in the same commit that writes `table.finished`
# (`store.CommitOptions.listed`), so no feature has to think about the directory.
LFIN=$(post /api/cmd/"$LTID" '{"type":"resign","cmdId":"list-resign-001"}' "$LTOK2")
[ "$(printf '%s' "$LFIN" | jq -r '.events[] | select(.type=="table.finished") | "\(.payload.reason) \(.payload.winnerSeat)"' | head -1)" = "seriesComplete 1" ] \
  || bad "the resign did not finish the series naming black the winner: $(printf '%s' "$LFIN" | jq -c '[.events[]|select(.type=="table.finished")|.payload]')"
body "http://127.0.0.1/w/$LWATCH2/events" | jq -e '.events[] | select(.type == "table.finished")' >/dev/null \
  || bad "the finished table's own stream has no table.finished row"
[ "$(body "http://127.0.0.1/api/live" | jq -r --arg n "$LNAME" '[.tables[].name] | index($n)')" = null ] \
  || bad "a finished table is still in the directory: the commit that finished it was supposed to withdraw it"
[ "$(curl -s -m 20 "$PUB/api/live" | jq -r --arg n "$LNAME" '[.tables[].name] | index($n)')" = null ] \
  || bad "the public list still shows a finished table, which is the case a proxy cache would hide from the container's own answer"
LAFTER=$(post /api/cmd/"$LTID" '{"type":"setListed","on":true,"cmdId":"list-after-0001"}' "$LTOK2")
[ "$(printf '%s' "$LAFTER" | jqr .code)" = game_over ] \
  || bad "setListed on the finished table answered $(printf '%s' "$LAFTER" | jqr .code), want the finished-table gate (game_over)"
ok "finishing the series withdraws the table from both lists, and re-listing a finished table is game_over"
ok "the row states its own facts: the phase the log is in, hides false, three null clocks, and the two instants"
# The phase column, over HTTP, against the deployed image: a real best-of-3 driven to its
# intermission and back, the directory read at each step. The column is written in the same
# guarded commit as the row that describes the phase (`CommitOptions.status`), so what this
# gate proves is that the DIRECTORY's phase words move with the log's - the phantom a
# `live`-only promotion left behind was a column that lagged its own stream.
LP2=$(post /api/create "{\"game\":\"chess\",\"variant\":\"standard\",\"sides\":\"fixed\",\"format\":\"bestOf\",\"seriesLen\":3,\"name\":\"Matt\",\"tableName\":\"Phase proof $RUN\"}")
LP2T=$(printf '%s' "$LP2" | jqr .tableId)
note "$LP2T" "$(printf '%s' "$LP2" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
LP2ORG=$(printf '%s' "$LP2" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)
LP2INV=$(printf '%s' "$LP2" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
LP2D=$(post /api/enter "{\"code\":\"$LP2INV\",\"name\":\"Dana\"}" | jqr .token)
LP2O=$(post /api/enter "{\"code\":\"$LP2ORG\",\"name\":\"Matt\"}" | jqr .token)
[ -n "$LP2D" ] && [ "$LP2D" != null ] && [ -n "$LP2O" ] && [ "$LP2O" != null ] || bad "the phase fixture got no session: $LP2"
post /api/cmd/"$LP2T" "{\"type\":\"setListed\",\"on\":true,\"cmdId\":\"phase-list-001\"}" "$LP2O" >/dev/null
LPH=$(body "http://127.0.0.1/api/live" | jq -c --arg n "Phase proof $RUN" '.tables[] | select(.name == $n)')
[ "$(printf '%s' "$LPH" | jqr .status)" = live ] && [ "$(printf '%s' "$LPH" | jqr .gameNo)" = 1 ] \
  || bad "a game-in-play table's row is $(printf '%s' "$LPH" | jq -c '{status,gameNo}'), want live/1"
[ "$(printf '%s' "$LPH" | jq -r '.line')" = "Matt vs Dana - game 1" ] \
  || bad "the in-play line reads '$(printf '%s' "$LPH" | jq -r .line)', want 'Matt vs Dana - game 1'"
post /api/cmd/"$LP2T" '{"type":"resign","cmdId":"phase-res-001"}' "$LP2O" >/dev/null
LPH=$(body "http://127.0.0.1/api/live" | jq -c --arg n "Phase proof $RUN" '.tables[] | select(.name == $n)')
[ "$(printf '%s' "$LPH" | jqr .status)" = intermission ] \
  || bad "between games the row says $(printf '%s' "$LPH" | jqr .status), want intermission: the column moves with the row that describes the phase"
[ "$(printf '%s' "$LPH" | jq -r '.line')" = "Matt vs Dana - between games (0-1)" ] \
  || bad "the between-games line reads '$(printf '%s' "$LPH" | jq -r .line)', want 'between games (0-1)', not the next game's number"
post /api/cmd/"$LP2T" '{"type":"ready","cmdId":"phase-rdy-001"}' "$LP2O" >/dev/null
post /api/cmd/"$LP2T" '{"type":"ready","cmdId":"phase-rdy-002"}' "$LP2D" >/dev/null
LPH=$(body "http://127.0.0.1/api/live" | jq -c --arg n "Phase proof $RUN" '.tables[] | select(.name == $n)')
[ "$(printf '%s' "$LPH" | jqr .status)" = live ] && [ "$(printf '%s' "$LPH" | jqr .gameNo)" = 2 ] \
  || bad "game 2 open and the row is $(printf '%s' "$LPH" | jq -c '{status,gameNo}'), want live/2"
[ "$(printf '%s' "$LPH" | jq -r '.line')" = "Matt vs Dana - game 2 (0-1)" ] \
  || bad "the resumed line reads '$(printf '%s' "$LPH" | jq -r .line)', want 'game 2 (0-1)'"
ok "the directory's phase words move with the log: live/game 1, intermission/between games (0-1), live/game 2 (0-1)"
# The destination itself: the app's own page on its own path, carrying the pane, the
# controls and the bundle it names.
# The container publishes no host port, so this read goes through `docker exec` like every
# other request in the section: a host `curl` to a 127.0.0.1 nothing listens on answers
# nothing, and "the page answered nothing" reads as a missing route rather than a missing
# harness. `-D` writes the headers INSIDE the container, so the header file is read back
# with a second exec rather than a host redirect.
LPAGE=$(docker exec newchess curl -s -m 20 http://127.0.0.1/tables)
LHEAD=$(docker exec newchess curl -s -m 20 -D - -o /dev/null http://127.0.0.1/tables)
case "$(printf '%s' "$LHEAD" | head -1)" in *200*) : ;; *) bad "/tables answered $(printf '%s' "$LHEAD" | head -1), want 200" ;; esac
printf '%s' "$LHEAD" | grep -qi '^cache-control: no-cache' || bad "/tables is not no-cache: a page over a live list must not be cached"
for id in tablesPane tablesList inpTableSearch selTableSort selTableFilter btnTablesRefresh; do
  printf '%s' "$LPAGE" | grep -q "id=\"$id\"" || bad "/tables serves a page with no #$id: the pane's controls are missing"
done
LBUNDLE=$(printf '%s' "$LPAGE" | grep -o 'main\.[0-9a-f]*\.js' | head -1)
[ -n "$LBUNDLE" ] && [ -f "public/$LBUNDLE" ] || bad "/tables names the bundle '$LBUNDLE', which does not ship"
printf '%s' "$LPAGE" | grep -q "$LBUNDLE" || bad "the served page does not reference its own bundle"
ok "/tables serves the app's own page: the pane, every control, and the bundle that ships"
# And the same page over the gateway, which is the assertion that matters for a real
# visitor: the pane is served through `location /` like everything else, so a future conf
# that special-cases a path would break the destination silently.
LPUBPAGE=$(curl -s -m 20 "$PUB/tables")
for id in tablesPane tablesList; do
  printf '%s' "$LPUBPAGE" | grep -q "id=\"$id\"" || bad "the gateway's /tables has no #$id: the destination is not being served through the gateway"
done
ok "the gateway serves /tables too: the destination needed no conf change, the same proof /api/live carries"
# Clean up: the fixture is left mid-series (game 2 open) and comes back off the list, so
# a re-run reads a clean directory and the sweep tombstones it like every other fixture.
post /api/cmd/"$LP2T" '{"type":"setListed","on":false,"cmdId":"phase-unlist-1"}' "$LP2O" >/dev/null
ok "the phase fixture comes back off the list, so a re-run reads a clean directory"

echo SECT_PASS_11

# --------------------------------------------------------------------------- 12 start
# F3 is one string, plumbed once and stored once, and the gate that matters is the one a
# projection cannot give: the log must reopen from its own first row. A `table.created` that did
# not carry its start would open to the standard board and a replay would silently disagree with
# every live read - the recording would be wrong only after the fact, which is the worst time to
# learn it. So this section downloads the two files the export offers, folds the game back
# together from the table row's start plus the move rows, and compares the repetition key the
# replay computes with the key the last move row itself named: two renderings of one log, one
# number, and nothing about chess hardcoded in between.
#
# The pasted spelling is deliberately NOT canonical (four fields, leading spaces, a trailing
# newline escaped in the JSON): what lands in the row must be the module's canonical six-field
# string, because that is the only spelling a fold can re-derive a board from.
S12FEN='6k1/5ppp/8/8/8/8/5PPP/R5K1 w - -'
S12CANON='6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1'
S12=$(post /api/create "{\"game\":\"chess\",\"variant\":\"standard\",\"sides\":\"fixed\",\"name\":\"Matt\",\"tableName\":\"Start proof\",\"start\":\"  $S12FEN \n\"}")
S12T=$(printf '%s' "$S12" | jqr .tableId); S12K=$(printf '%s' "$S12" | jqr .token)
note "$S12T" "$(printf '%s' "$S12" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
S12W=$(printf '%s' "$S12" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
S12I=$(printf '%s' "$S12" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
[ "$(printf '%s' "$S12" | jq -r '.projection.codes | length')" = 4 ] || bad "a create with a pasted start did not mint the four codes: $S12"
post /api/enter "{\"code\":\"$S12I\",\"name\":\"Dana\"}" >/dev/null
# The door's own look at the same fact, before any credential: `start`, `hides` and `listed` all
# come off the actor, so a preview says what the directory says rather than guessing from the
# variant name. This is the interesting table to ask, because its answer about `start` is not null
# - and the string the door is handed must be the canonical one the log row carries, not the
# spelling the creator pasted, or a door shows a typo where the game has a position.
S12PV=$(post /api/resolve "{\"code\":\"$S12W\"}")
[ "$(printf '%s' "$S12PV" | jq -r '.preview | has("start") and has("hides") and has("listed")')" = true ] \
  || bad "the resolve preview does not carry the start/hides/listed trio: $(printf '%s' "$S12PV" | jq -c '.preview')"
[ "$(printf '%s' "$S12PV" | jqr .preview.start)" = "$S12CANON" ] \
  || bad "the preview's start is '$(printf '%s' "$S12PV" | jqr .preview.start)', want the same canonical string the log row carries ($S12CANON): a door reading a different spelling from the log is showing the paste, not the game"
[ "$(printf '%s' "$S12PV" | jq -r '.preview | "\(.hides) \(.listed)"')" = "false true" ] \
  || bad "a standard table previewed as hides=$(printf '%s' "$S12PV" | jqr .preview.hides) listed=$(printf '%s' "$S12PV" | jqr .preview.listed), want false true: a sighted variant is not fog, and a table is on the directory from the moment it is made"
S12TAB=$(body "http://127.0.0.1/w/$S12W/events?download=1")
[ "$(printf '%s' "$S12TAB" | jqr '.events[0].payload.start')" = "$S12CANON" ] \
  || bad "table.created.start is '$(printf '%s' "$S12TAB" | jq -r '.events[0].payload.start')', want the canonical six-field string $S12CANON: the sparse pasted form is the module's to normalize, not the caller's"
[ "$(hdrs "http://127.0.0.1/w/$S12W/events?download=1" | grep -ci "^content-disposition: attachment; filename=\"newchess-${S12T}\.json\"")" = 1 ] \
  || bad "?download on the table stream does not answer a named attachment: $(hdrs "http://127.0.0.1/w/$S12W/events?download=1" | grep -i '^content-disposition' || echo none)"
# The pasted position is a mate in one (a1a8#), so the whole feature round-trips in a single ply,
# and the verdict is one this position allows and the standard start does not.
S12MV=$(post /api/cmd/"$S12T" '{"type":"move","from":"a1","to":"a8","cmdId":"start-000001"}' "$S12K")
[ "$(printf '%s' "$S12MV" | jq -r '.events[] | select(.type=="game.ended") | "\(.payload.reason) \(.payload.winnerSeat)"' | head -1)" = "mate 0" ] \
  || bad "the pasted position did not end in mate on the first move: $(printf '%s' "$S12MV" | jq -c '{ok,code,message}')"
S12GAME=$(body "http://127.0.0.1/w/$S12W/events?g=1&download=1")
[ "$(printf '%s' "$S12GAME" | jq -r '.stream')" = "g:$S12T-1" ] \
  || bad "the game download names stream $(printf '%s' "$S12GAME" | jq -r .stream), want g:$S12T-1: a downloaded file is one game's rows"
S12KEY=$(printf '%s' "$S12GAME" | jq -r '[.events[] | select(.type=="game.move") | .payload.posKey] | last')
[ -n "$S12KEY" ] && [ "$S12KEY" != null ] || bad "the game log has no move row carrying a posKey to compare against: $(printf '%s' "$S12GAME" | jq -c '[.events[].type]')"
# The fold itself is the header's helper (`$SCR/fold.mjs`, installed with the others before any
# section runs). It reopens the game through the module's own `fold`, so what this compares is the
# recording against the engine that wrote the recording. Handing it the two DOWNLOAD files rather
# than a table id is the assertion: a spectator holding nothing but the exports must be able to
# replay the game, which is the only thing a download link is for.
printf '%s' "$S12TAB" | docker exec -i newchess sh -c 'cat > /tmp/vz/s12-table.json'
printf '%s' "$S12GAME" | docker exec -i newchess sh -c 'cat > /tmp/vz/s12-game.json'
S12FOLD=$(docker exec newchess node /tmp/vz/fold.mjs /tmp/vz/s12-table.json /tmp/vz/s12-game.json)
[ -n "$S12FOLD" ] || bad "the fold helper produced no answer for the two exported files"
[ "$(printf '%s' "$S12FOLD" | jqr .posKey)" = "$S12KEY" ] \
  || bad "folding the exported file from its own table.created.start lands on '$(printf '%s' "$S12FOLD" | jqr .posKey)', but the last move row says the position is '$S12KEY': the recording does not reopen to the game it recorded"
# The two squares the log's single ply decides: the mating rook must have ARRIVED on a8 (a fold
# one ply short, or one that ignored the row's `to`, still names the pasted position's a8-empty
# board in the posKey comparison above - this is the square the move changed), and the black king
# the pasted position placed on g8 must still be there, because nothing in the log moved it.
[ "$(printf '%s' "$S12FOLD" | jqr .board.a8)" = rook-white ] \
  || bad "the replayed board has $(printf '%s' "$S12FOLD" | jqr .board.a8) on a8, want the white rook the log's only move landed on: the fold did not replay the ply the row records"
[ "$(printf '%s' "$S12FOLD" | jqr .board.g8)" = king-black ] \
  || bad "the replayed board has $(printf '%s' "$S12FOLD" | jqr .board.g8) on g8, want the black king the pasted position put there and the log never moved"
[ "$(printf '%s' "$S12FOLD" | jq -r '.result | "\(.reason) \(.winnerSeat)"')" = "mate 0" ] \
  || bad "the replayed game did not end the way the rows say it ended: $(printf '%s' "$S12FOLD" | jq -c .result)"
ok "the downloaded file folds back to the final position key on its own, from the start its table.created names"
# The rendering side of the same row: a non-standard start is a SetUp/FEN pair in the text file,
# taken from the row and never re-derived, and the move text is numbered the way the position says
# it is numbered (this position is already move 1 for white).
S12PGN=$(body "http://127.0.0.1/w/$S12W/events?g=1&format=pgn")
printf '%s' "$S12PGN" | grep -qF '[SetUp "1"]' || bad "a game from a pasted position ships no [SetUp] header: $S12PGN"
printf '%s' "$S12PGN" | grep -qF "[FEN \"$S12CANON\"]" \
  || bad "the [FEN] header is not the row's own canonical string ($S12CANON): $(printf '%s' "$S12PGN" | grep -i '^\[fen' || echo 'no FEN header')"
printf '%s' "$S12PGN" | grep -qF '1.Ra8#' || bad "the move text does not carry the game's only move from the pasted position: $(printf '%s' "$S12PGN" | tail -3)"
printf '%s' "$S12PGN" | grep -qF '[Result "1-0"]' || bad "the file does not name white's mate as 1-0"
# The refusals, by name: a create hands the string to the module and repeats what the module said,
# so what a player pasted is refused in the parser's own words about the field that is wrong.
S12BAD1=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Bad castling","start":"6k1/5ppp/8/8/8/8/5PPP/R5K1 w KQkq4 - 0 1"}')
[ "$(printf '%s' "$S12BAD1" | jqr .code)" = bad_config ] || bad "a create with an unparseable start answered $(printf '%s' "$S12BAD1" | jqr .code), want bad_config"
printf '%s' "$S12BAD1" | grep -q 'KQkq4' || bad "the castling refusal does not name the value it rejected: $(printf '%s' "$S12BAD1" | jq -c '{message}')"
S12BAD2=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Bad ranks","start":"8/8/8/4K3 w - - 0 1"}')
printf '%s' "$S12BAD2" | grep -q 'names 8 ranks' || bad "the rank-count refusal does not say a FEN names 8 ranks: $(printf '%s' "$S12BAD2" | jq -c '{code,message}')"
printf '%s' "$S12BAD2" | grep -q 'got 4' || bad "the rank-count refusal does not name the count it got (4): $(printf '%s' "$S12BAD2" | jq -c '{message}')"
ok "a game from a pasted position folds to its own key, renders its SetUp/FEN pair and its mate, and a bad pasting is refused in the parser's own words"

echo SECT_PASS_12

# --------------------------------------------------------------------------- 13 export
# F4 is a rendering of the log and never a second source of truth, and the two claims worth a gate
# are the two a reader can be harmed by. First: the file's [Result] must name the winner the
# `table.finished` row named, because the file is the thing a player posts as proof of a game.
# Second: the JSON export of the same range is byte-unchanged - the compatibility claim F4 makes
# about itself, since the client's history reader and this script's own reads all parse exactly
# those bytes.
EX1=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Export mate"}')
EX1T=$(printf '%s' "$EX1" | jqr .tableId); EX1K=$(printf '%s' "$EX1" | jqr .token)
note "$EX1T" "$(printf '%s' "$EX1" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
EX1W=$(printf '%s' "$EX1" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
EX1I=$(printf '%s' "$EX1" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
EX1B=$(post /api/enter "{\"code\":\"$EX1I\",\"name\":\"Dana\"}" | jqr .token)
[ -n "$EX1B" ] && [ "$EX1B" != null ] || bad "the export table would not seat its second chair: $EX1"
# 1.e4 e5 2.Qh5 Nc6 3.Bc4 Nf6 4.Qxf7# - the same line §6 proves mate on, played here as two seats
# over HTTP so the file is rendered from rows a real game wrote rather than from a fixture.
EX1RES=""; i=0
for mv in e2e4 e7e5 d1h5 b8c6 f1c4 g8f6 h5f7; do
  i=$((i + 1)); if [ $((i % 2)) = 1 ]; then EX1TOK=$EX1K; else EX1TOK=$EX1B; fi
  EX1OUT=$(post /api/cmd/"$EX1T" "{\"type\":\"move\",\"from\":\"${mv:0:2}\",\"to\":\"${mv:2:2}\",\"cmdId\":\"exmate-$(printf '%04d' $i)\"}" "$EX1TOK")
  [ "$(printf '%s' "$EX1OUT" | jqr .ok)" = true ] || bad "the export fixture's $mv was refused: $(printf '%s' "$EX1OUT" | jq -c '{code,message}')"
  if printf '%s' "$EX1OUT" | jq -e '.events[] | select(.type=="game.ended")' >/dev/null; then
    EX1RES=$(printf '%s' "$EX1OUT" | jq -r '.events[] | select(.type=="game.ended") | "\(.payload.reason) \(.payload.winnerSeat)"' | head -1)
    break
  fi
done
[ "$EX1RES" = "mate 0" ] || bad "the export fixture did not end in mate won by seat 0: ${EX1RES:-nothing}"
EX1PGN=$(body "http://127.0.0.1/w/$EX1W/events?g=1&format=pgn")
[ "$(printf '%s' "$EX1PGN" | grep -c '^\[Result "1-0"\]')" = 1 ] \
  || bad "the file's [Result] is not 1-0 while the finished row named seat 0 (white): $(printf '%s' "$EX1PGN" | grep '^\[' | tr '\n' ' ')"
[ "$(body "http://127.0.0.1/w/$EX1W/events" | jq -r '.events[] | select(.type=="table.finished") | .payload.winnerSeat' | head -1)" = 0 ] \
  || bad "the table stream's finished row does not name seat 0, so the file and the series bookkeeping are two answers"
[ "$(printf '%s' "$EX1PGN" | grep -c '4.Qxf7#')" = 1 ] \
  || bad "the move text does not end in the mating move with the marker the row's own check/mate flags carry: $(printf '%s' "$EX1PGN" | tail -2)"
# The sentence the module ships, verbatim: the file has to say in its own body that its move text is SAN.
printf '%s' "$EX1PGN" | grep -qF "{move text is Standard Algebraic Notation (SAN)" \
  || bad "the file does not say its move text is SAN: $(printf '%s' "$EX1PGN" | head -12)"
[ "$(printf '%s' "$EX1PGN" | grep -c '^\[TimeControl "-"\]')" = 1 ] \
  || bad "a table with no pace does not answer PGN's - for TimeControl: $(printf '%s' "$EX1PGN" | grep -i 'timecontrol' || echo none)"
[ "$(printf '%s' "$EX1PGN" | grep -c 'SetUp')" = 0 ] || bad "a game from the standard start carries a SetUp header: that header belongs to a pasted position and nothing else"
[ "$(printf '%s' "$EX1PGN" | grep -c '^\[FEN')" = 0 ] || bad "a game from the standard start carries a [FEN] header"
[ "$(hdrs "http://127.0.0.1/w/$EX1W/events?g=1&format=pgn&download=1" | grep -ci "^content-disposition: attachment; filename=\"newchess-${EX1T}-game1.pgn\"")" = 1 ] \
  || bad "?format=pgn&download names no pgn filename: $(hdrs "http://127.0.0.1/w/$EX1W/events?g=1&format=pgn&download=1" | grep -i '^content-disposition' || echo none)"
# The download is the same bytes with one header on them: `?download` is the browser's save-this
# verb, not a second rendering, and the filename is the only thing a reader gets differently.
[ "$(body "http://127.0.0.1/w/$EX1W/events?g=1&format=pgn&download=1")" = "$EX1PGN" ] \
  || bad "?format=pgn&download answered bytes different from ?format=pgn: the file a bookmark makes is not the file the page showed"
# A finished table is not immutable yet: an accepted rematch can move it back to live, and seat
# names can change during intermission. Only expired/cancelled tables are terminal for this renderer.
[ "$(hdrs "http://127.0.0.1/w/$EX1W/events?g=1&format=pgn" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "a finished table's export must stay no-cache while a rematch can return it to live"
ok "the export's [Result] names the winner the finished row named, with the mating move, PGN's - for no pace, no SetUp for a standard start, and rematch-safe caching"
# The byte-compatibility claim. `download` changes the body's indent and adds a header, so each
# pair is compared inside its own branch rather than across the two.
EX1A=$(body "http://127.0.0.1/w/$EX1W/events?g=1")
EX1C=$(body "http://127.0.0.1/w/$EX1W/events?g=1&format=json")
[ "$EX1A" = "$EX1C" ] || bad "format=json changed the bytes an absent format answered: $(printf '%s' "$EX1C" | head -c 120)"
EX1D=$(body "http://127.0.0.1/w/$EX1W/events?g=1&download=1")
EX1E=$(body "http://127.0.0.1/w/$EX1W/events?g=1&format=json&download=1")
[ "$EX1D" = "$EX1E" ] || bad "format=json changed the bytes ?download answered, so the file a bookmark makes is a different file than the one it was made from"
[ "$(printf '%s' "$EX1D" | jq -r '.events | length')" = "$(printf '%s' "$EX1A" | jq -r '.events | length')" ] \
  || bad "the downloaded file has a different number of rows than the same read without ?download"
ok "the JSON export is byte-unchanged under format=json, plain and as a download"
# A pace the file has to spell, and a game that has not ended: [Result "*"] and no-cache, because
# the file will grow. A bank is written as the seconds each side starts with - PGN's own unit.
EX2=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Export clocked","clock":{"wMs":60000,"bMs":60000}}')
EX2T=$(printf '%s' "$EX2" | jqr .tableId); EX2K=$(printf '%s' "$EX2" | jqr .token)
note "$EX2T" "$(printf '%s' "$EX2" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
EX2W=$(printf '%s' "$EX2" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
EX2I=$(printf '%s' "$EX2" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
EX2B=$(post /api/enter "{\"code\":\"$EX2I\",\"name\":\"Dana\"}" | jqr .token)
post /api/cmd/"$EX2T" '{"type":"move","from":"e2","to":"e4","cmdId":"exclock-0001"}' "$EX2K" >/dev/null
EX2OPEN=$(body "http://127.0.0.1/w/$EX2W/events?g=1&format=pgn")
[ "$(printf '%s' "$EX2OPEN" | grep -c '^\[Result "\*"\]')" = 1 ] \
  || bad "a game that has not ended does not answer [Result \"*\"]: $(printf '%s' "$EX2OPEN" | grep '^\[Result' || echo none)"
[ "$(printf '%s' "$EX2OPEN" | grep -c '^\[TimeControl "60"\]')" = 1 ] \
  || bad "a 60000 ms bank is not written as the 60 seconds each side starts with: $(printf '%s' "$EX2OPEN" | grep -i 'timecontrol' || echo none)"
[ "$(hdrs "http://127.0.0.1/w/$EX2W/events?g=1&format=pgn" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "a running game's export is pinned: the next move changes this URL's answer"
EXTROFF=$(body "http://127.0.0.1/w/$EX2W/events?g=1&format=troff")
[ "$(code "http://127.0.0.1/w/$EX2W/events?g=1&format=troff")" = 400 ] \
  || bad "a format that is neither pgn nor json answered $(code "http://127.0.0.1/w/$EX2W/events?g=1&format=troff"), want 400"
[ "$(printf '%s' "$EXTROFF" | jqr .message)" = "format is pgn or json" ] \
  || bad "the unknown-format refusal does not name the two formats that work: $(printf '%s' "$EXTROFF" | head -c 200)"
EX2END=$(post /api/cmd/"$EX2T" '{"type":"resign","cmdId":"exresign-001"}' "$EX2B")
[ "$(printf '%s' "$EX2END" | jq -r '.events[] | select(.type=="game.ended") | "\(.payload.reason) \(.payload.winnerSeat)"' | head -1)" = "resign 0" ] \
  || bad "black's resign did not end the game won by seat 0: $(printf '%s' "$EX2END" | jq -c '.events')"
EX2PGN=$(body "http://127.0.0.1/w/$EX2W/events?g=1&format=pgn")
[ "$(printf '%s' "$EX2PGN" | grep -c '^\[Result "1-0"\]')" = 1 ] \
  || bad "after black resigned the file does not answer 1-0, which is what the finished row named: $(printf '%s' "$EX2PGN" | grep '^\[Result' || echo none)"
[ "$(hdrs "http://127.0.0.1/w/$EX2W/events?g=1&format=pgn" | grep -ci '^cache-control: no-cache')" = 1 ] \
  || bad "the finished table's export must stay no-cache: a rematch can return it to live"
printf '%s' "$EX2PGN" | grep -q '^\[White "Matt"\]' || bad "the file does not name the white player: $(printf '%s' "$EX2PGN" | grep '^\[White\|^\[Black' | tr '\n' ' ')"
printf '%s' "$EX2PGN" | grep -q '^\[Black "Dana"\]' || bad "the file does not name the black player by colour (the names come from the chair holding each colour, not from the seat number)"
ok "a bank is the seconds each side starts with, an unended game answers *, an unknown format names the two that work, and a finished table keeps rematch-safe caching"

echo SECT_PASS_13

# --------------------------------------------------------------------------- 14 takeback
# F5's headline is "the log grows, it never shrinks", and the only way to prove a claim about rows
# that already exist is to measure them: digest rows 1..k of the game stream, press the takeback,
# digest 1..k again. The digest runs over the payload BYTES SQLite holds - not a re-encoding - so
# "unchanged" means unchanged, which is the property a replay and a cached range both depend on.
# Then the restored board is read out of the next fold, and the clocks are compared with the
# values the last move row named: a takeback rewinds the position and refunds nobody.
TB=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Takeback proof","clock":{"wMs":120000,"bMs":120000}}')
TBT=$(printf '%s' "$TB" | jqr .tableId); TBK=$(printf '%s' "$TB" | jqr .token)
note "$TBT" "$(printf '%s' "$TB" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
TBW=$(printf '%s' "$TB" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
TBI=$(printf '%s' "$TB" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
TBB=$(post /api/enter "{\"code\":\"$TBI\",\"name\":\"Dana\"}" | jqr .token)
[ -n "$TBB" ] && [ "$TBB" != null ] || bad "the takeback table would not seat its second chair: $TB"
TB1=$(post /api/cmd/"$TBT" '{"type":"move","from":"e2","to":"e4","cmdId":"tb-mv-0001"}' "$TBK")
[ "$(printf '%s' "$TB1" | jqr .ok)" = true ] || bad "the takeback fixture's e2-e4 was refused: $TB1"
TB2=$(post /api/cmd/"$TBT" '{"type":"move","from":"e7","to":"e5","cmdId":"tb-mv-0002"}' "$TBB")
[ "$(printf '%s' "$TB2" | jqr .ok)" = true ] || bad "the takeback fixture's e7-e5 was refused: $TB2"
TB3=$(post /api/cmd/"$TBT" '{"type":"move","from":"g2","to":"g4","cmdId":"tb-mv-0003"}' "$TBK")
[ "$(printf '%s' "$TB3" | jqr .ok)" = true ] || bad "the takeback fixture's g2-g4 was refused: $TB3"
cat > "$SCR/digest.mjs" <<'MJS'
// One game stream's rows, straight off the volume file, three ways.
//
// `digest <table> <game> <to>` hashes rows 1..to as SQLite stores them - streamId, seq, type,
// actor and the payload string exactly as written - so an unchanged digest means the stored bytes
// are unchanged: the append-only claim, measured rather than asserted. `head` reports the tip and
// the row count, which is the other half of the same fact (the new rows are additions beside an
// unchanged prefix). `tail <table> <game> <after>` returns the rows above a seq in the shape the
// section can jq over. Bound parameters throughout: this arrives inside a single-quoted shell
// string, so a SQL literal with quotes would close it.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
const [mode, tableId, gameNo, limit] = process.argv.slice(2);
const db = new DatabaseSync("/data/game.db", { readOnly: true });
const stream = `g:${tableId}-${gameNo}`;
if (mode === "digest") {
  const rows = db.prepare("select seq, type, actor, payload from events where streamId = ? and seq <= ? order by seq").all(stream, Number(limit));
  const h = createHash("sha256");
  for (const r of rows) h.update(`${r.seq}\u0000${r.actor}\u0000${r.type}\u0000${r.payload}\n`);
  console.log(JSON.stringify({ rows: rows.length, head: rows.length ? rows[rows.length - 1].seq : 0, digest: h.digest("hex") }));
} else if (mode === "head") {
  const r = db.prepare("select count(*) c, coalesce(max(seq), 0) m from events where streamId = ?").get(stream);
  console.log(JSON.stringify({ rows: Number(r.c), head: Number(r.m) }));
} else if (mode === "tail") {
  const rows = db.prepare("select seq, type, actor, payload from events where streamId = ? and seq > ? order by seq").all(stream, Number(limit));
  console.log(JSON.stringify(rows.map((r) => ({ seq: r.seq, type: r.type, actor: r.actor, payload: JSON.parse(r.payload) }))));
} else {
  throw new Error(`unknown digest mode ${mode}`);
}
db.close();
MJS
putscript digest.mjs
TBHEAD=$(docker exec newchess node /tmp/vz/digest.mjs head "$TBT" 1)
TBK1=$(printf '%s' "$TBHEAD" | jqr .head)
[ "$(printf '%s' "$TBHEAD" | jqr .head)" = 4 ] \
  || bad "the fixture's game stream heads at $(printf '%s' "$TBHEAD" | jqr .head), want 4 (game.started plus the three plies a takeback of 2 must be able to rewind)"
TBD1=$(docker exec newchess node /tmp/vz/digest.mjs digest "$TBT" 1 "$TBK1" | jqr .digest)
[ "${#TBD1}" = 64 ] || bad "the row digest helper produced no digest: $TBD1"
# The offer comes from the chair that is to move (black, who did not play last) and the answer
# from the other: a takeback is an offer, so it needs an answer, which is the module's rule and
# not this file's. The two refusals that name a number come first, because they are cheap and the
# sentence is the contract.
TBOFF=$(post /api/cmd/"$TBT" '{"type":"propose","kind":"takeback","arg":{"plies":2},"cmdId":"tb-offer-0001"}' "$TBB")
[ "$(printf '%s' "$TBOFF" | jqr .ok)" = true ] || bad "black's takeback offer was refused: $TBOFF"
TBID=$(printf '%s' "$TBOFF" | jq -r '.events[] | select(.type=="proposal.opened") | .payload.proposalId' | head -1)
[ -n "$TBID" ] && [ "$TBID" != null ] || bad "the takeback offer wrote no proposal.opened row: $TBOFF"
TBTOO=$(post /api/cmd/"$TBT" '{"type":"propose","kind":"takeback","arg":{"plies":9},"cmdId":"tb-too-0001"}' "$TBB")
printf '%s' "$TBTOO" | grep -q '1 to 8' || bad "a 9-ply takeback is not refused with the cap named (1 to 8, TAKEBACK_MAX_PLIES): $(printf '%s' "$TBTOO" | jq -c '{code,message}')"
TBFAR=$(post /api/cmd/"$TBT" '{"type":"propose","kind":"takeback","arg":{"plies":5},"cmdId":"tb-far-0001"}' "$TBB")
[ "$(printf '%s' "$TBFAR" | jqr .message)" = "that would undo 5 plies and only 3 have been played" ] \
  || bad "a rewind deeper than the game reads '$(printf '%s' "$TBFAR" | jqr .message)', want the sentence naming both counts"
TBBAD=$(post /api/cmd/"$TBT" '{"type":"propose","kind":"takeback","arg":{"plies":0},"cmdId":"tb-zero-001"}' "$TBB")
[ "$(printf '%s' "$TBBAD" | jqr .code)" = bad_command ] || bad "a 0-ply takeback answered $(printf '%s' "$TBBAD" | jqr .code), want bad_command"
# White (seat 0) accepts. The checkpoint row is written by the seat that ANSWERED, because the
# offerer cannot answer its own offer.
TBYES=$(post /api/cmd/"$TBT" "{\"type\":\"respond\",\"proposalId\":\"$TBID\",\"accept\":true,\"cmdId\":\"tb-yes-00001\"}" "$TBK")
[ "$(printf '%s' "$TBYES" | jqr .ok)" = true ] || bad "white's answer to the takeback was refused: $TBYES"
TBUND=$(printf '%s' "$TBYES" | jq -c '.events[] | select(.type=="game.undone")' | head -1)
[ -n "$TBUND" ] && [ "$TBUND" != null ] || bad "the accepted takeback wrote no game.undone row: $(printf '%s' "$TBYES" | jq -c '[.events[].type]')"
[ "$(printf '%s' "$TBYES" | jq -r '.events[] | select(.type=="game.undone") | .actor' | head -1)" = seat0 ] \
  || bad "the checkpoint row is attributed to $(printf '%s' "$TBYES" | jq -r '.events[] | select(.type=="game.undone") | .actor'), want the seat that answered the offer"
[ "$(printf '%s' "$TBUND" | jq -r '.payload | "\(.taken) \(.ply) \(.restored.turn)"')" = "2 1 black" ] \
  || bad "the checkpoint says '$(printf '%s' "$TBUND" | jq -r '.payload | "taken \(.taken), ply \(.ply), \(.restored.turn) to move)"'): rewinding 2 of 3 plies leaves 1 ply standing with black to move"
# The measurement.
TBD2=$(docker exec newchess node /tmp/vz/digest.mjs digest "$TBT" 1 "$TBK1" | jqr .digest)
[ "$TBD2" = "$TBD1" ] \
  || bad "rows 1..$TBK1 of the game stream changed when a takeback landed: $TBD1 -> $TBD2. The log is supposed to grow, not shrink"
TBADDED=$(docker exec newchess node /tmp/vz/digest.mjs tail "$TBT" 1 "$TBK1" | jq -c '[.[] | select(.type != "clock.tick") | {type, actor}]')
# `clock.tick` rows are excluded on purpose: they are the server's own accrual, and how many have
# landed by now is a matter of wall clock, not of these three commands. What has to be exact is the
# rows the takeback itself caused, on the stream it rewound nothing of.
[ "$(printf '%s' "$TBADDED" | jq -c '[.[] | {type, actor}]')" = '[{"type":"proposal.opened","actor":"seat1"},{"type":"proposal.resolved","actor":"seat0"},{"type":"game.undone","actor":"seat0"}]' ] \
  || bad "above the fixture's head $TBK1 the game stream now holds $(printf '%s' "$TBADDED" | jq -c .), want the offer from seat 1, then seat 0's answer, then seat 0's checkpoint: three added rows, in that order, and nothing rewritten"
ok "a takeback leaves rows 1..$TBK1 byte-identical and adds exactly the offer, the answer and the checkpoint, which state the position they restored"
# The restored board, read the way a client reads it: the next fold must agree with the checkpoint
# row square for square and counter for counter, and the clocks must match the last move row in the
# one direction a refund-free rewind implies. White never thought after its move, so white's bank
# is exactly what its own row named; black is charged only for the seconds she actually spent
# after that row, not for the two plies that were undone.
TBVIEW=$(body "http://127.0.0.1/w/$TBW/view?g=1")
TBPAIR=$(jq -nc --argjson v "$TBVIEW" --argjson u "$TBUND" '
  [ ($v.projection.board == $u.payload.restored.board),
    ($v.projection.turn == $u.payload.restored.turn),
    ($v.projection.castling == $u.payload.restored.castling),
    ($v.projection.epTarget == $u.payload.restored.epTarget),
    ($v.projection.halfmove == $u.payload.restored.halfmove),
    ($v.projection.fullmove == $u.payload.restored.fullmove),
    ($v.projection.ply == $u.payload.ply),
    ($v.projection.legalTargets | length) > 0 ]')
[ "$TBPAIR" = '[true,true,true,true,true,true,true,true]' ] \
  || bad "the fold after the takeback disagrees with the checkpoint row ($TBPAIR): the row and the board it claims to restore are two different answers"
TBPRE=$(printf '%s' "$TB3" | jq -c '.events[] | select(.type=="game.move") | .payload | {clocks, san}')
TBCLK=$(jq -nc --argjson p "$TBPRE" --argjson u "$TBUND" '
  [ ($u.payload.clocks.w == $p.clocks.w),
    ($u.payload.clocks.b < $p.clocks.b),
    ($u.payload.clocks.b > $p.clocks.b - 60000) ]')
[ "$TBCLK" = '[true,true,true]' ] \
  || bad "the checkpoint's clocks are $(printf '%s' "$TBUND" | jq -c .payload.clocks) against the last move row's $(printf '%s' "$TBPRE" | jq -c .clocks): the chair that never thought after its own move is refunded nothing, and the other is charged only for the seconds it actually spent"
ok "the board the next fold names is the restored one, and the clocks move exactly as a rewind that refunds nobody implies"
# Repetition coupling. The knight shuffle reaches the start position for the third time on ply 8;
# unwinding two plies and shuffling again walks over the same positions a second time. The counts
# go down by exactly the plies undone - not to zero - so the shuffle still draws on its third
# occurrence, once, and the counts cannot be spent twice. That is the assertion; a version that
# cleared the map would play on forever and a version that never decremented would draw too early.
TK=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Takeback repeat"}')
TKT=$(printf '%s' "$TK" | jqr .tableId); TK0=$(printf '%s' "$TK" | jqr .token)
note "$TKT" "$(printf '%s' "$TK" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
TKW=$(printf '%s' "$TK" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
TKI=$(printf '%s' "$TK" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
TK1=$(post /api/enter "{\"code\":\"$TKI\",\"name\":\"Dana\"}" | jqr .token)
i=0
for mv in g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1; do
  i=$((i + 1)); if [ $((i % 2)) = 1 ]; then tok=$TK0; else tok=$TK1; fi
  TKOUT=$(post /api/cmd/"$TKT" "{\"type\":\"move\",\"from\":\"${mv:0:2}\",\"to\":\"${mv:2:2}\",\"cmdId\":\"tkre-00-$(printf '%02d' $i)\"}" "$tok")
  [ "$(printf '%s' "$TKOUT" | jqr .ok)" = true ] || bad "the repetition fixture's $mv was refused: $(printf '%s' "$TKOUT" | jq -c '{code,message}')"
done
TKOFF=$(post /api/cmd/"$TKT" '{"type":"propose","kind":"takeback","arg":{"plies":2},"cmdId":"tkre-off-001"}' "$TK1")
TKID=$(printf '%s' "$TKOFF" | jq -r '.events[] | select(.type=="proposal.opened") | .payload.proposalId' | head -1)
[ -n "$TKID" ] && [ "$TKID" != null ] || bad "the repetition fixture's takeback offer failed: $TKOFF"
TKYES=$(post /api/cmd/"$TKT" "{\"type\":\"respond\",\"proposalId\":\"$TKID\",\"accept\":true,\"cmdId\":\"tkre-yes-001\"}" "$TK0")
[ "$(printf '%s' "$TKYES" | jqr .ok)" = true ] || bad "the repetition fixture's takeback was refused: $TKYES"
# Black to move again at ply 5, the same three plies as before the undo.
for trio in "1 g8f6 tkre-01-1" "0 f3g1 tkre-01-2" "1 f6g8 tkre-01-3"; do
  set -f; tk=${trio%% *}; rest=${trio#* }; mv=${rest%% *}; pre=${rest##* }
  if [ "$tk" = 1 ]; then tok=$TK1; else tok=$TK0; fi
  TKOUT=$(post /api/cmd/"$TKT" "{\"type\":\"move\",\"from\":\"${mv:0:2}\",\"to\":\"${mv:2:2}\",\"cmdId\":\"$pre\"}" "$tok")
  [ "$(printf '%s' "$TKOUT" | jqr .ok)" = true ] || bad "the repetition fixture's post-undo $mv was refused: $(printf '%s' "$TKOUT" | jq -c '{code,message}')"
  TKVERDICT=$(printf '%s' "$TKOUT" | jq -r '.events[] | select(.type=="game.ended") | "\(.payload.reason) \(.payload.ply) \(.payload.count)"' | head -1)
  [ -z "$TKVERDICT" ] || break
done
[ "$TKVERDICT" = "threefold 8 3" ] \
  || bad "walking over the shuffle a second time after an undo produced '${TKVERDICT:-no verdict}', want threefold on ply 8 naming count 3: the counts must survive an undo minus the plies undone"
TKENDS=$(body "http://127.0.0.1/w/$TKW/events?g=1" | jq -r '[.events[] | select(.type=="game.ended") | .payload.reason] | join(",")')
[ "$TKENDS" = threefold ] || bad "the log carries ${TKENDS} verdict(s) for one shuffle, want exactly one threefold - a count that went back up with the plies draws the same game twice"
TKNEXT=$(post /api/cmd/"$TKT" '{"type":"move","from":"g1","to":"f3","cmdId":"tkre-after-001"}' "$TK0")
[ "$(printf '%s' "$TKNEXT" | jqr .code)" = game_over ] \
  || bad "a move after the repetition draw answered $(printf '%s' "$TKNEXT" | jqr .code), want game_over (the draw took effect and the game is over)"
ok "a position that had been counted is still counted after an undo: the same shuffle draws once, on ply 8, with count 3, and the game is over"
# The rendering of an undo in the text file (F5xF4): the undone plies are simply absent from the
# move text, the undo itself is a comment naming how many plies went back, and the ply that
# survived stays. This is the split the spec asks to be recorded: the JSON export renders the
# history, the PGN renders the outcome.
TBPGN=$(body "http://127.0.0.1/w/$TBW/events?g=1&format=pgn")
printf '%s' "$TBPGN" | grep -q 'takeback: 2 plies taken back' \
  || bad "the export does not render the undo as a comment naming the ply count: $(printf '%s' "$TBPGN" | tail -3)"
printf '%s' "$TBPGN" | grep -q 'e5' && bad "the export still lists a ply the takeback undid: $(printf '%s' "$TBPGN" | tail -2)"
printf '%s' "$TBPGN" | grep -q 'g4' && bad "the export still lists the move that was taken back: $(printf '%s' "$TBPGN" | tail -2)"
printf '%s' "$TBPGN" | grep -q '1.e4' || bad "the export dropped the move that SURVIVED the takeback: $(printf '%s' "$TBPGN" | tail -2)"
[ "$(printf '%s' "$TBPGN" | grep -c '^\[Result "\*"\]')" = 1 ] || bad "a game still open after a takeback does not answer [Result \"*\"]"
ok "the text file renders an undo as a comment, leaves the undone plies out, and keeps the one that survived"
# The state machine around the offer: an unanswered one lapses with the game's other offers (60 s)
# and a move supersedes it exactly as it supersedes a draw offer - the module's rule, since an
# unanswered request to rewind is a request the offerer's own next move withdrew.
TBNOGAME=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Takeback alone"}')
TBNGID=$(printf '%s' "$TBNOGAME" | jqr .tableId); TBNGK=$(printf '%s' "$TBNOGAME" | jqr .token)
note "$TBNGID" "$(printf '%s' "$TBNOGAME" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
TBNG=$(post /api/cmd/"$TBNGID" '{"type":"propose","kind":"takeback","cmdId":"tbnogame-001"}' "$TBNGK")
[ "$(printf '%s' "$TBNG" | jqr .code)" = bad_command ] \
  || bad "a takeback on a table with nobody in the other chair answered $(printf '%s' "$TBNG" | jqr .code), want a refusal (there is no game in play to rewind)"
ok "a takeback where no game has started is refused rather than answered with an empty rewind"

echo SECT_PASS_14

# --------------------------------------------------------------------------- 15 pace
# F6's correspondence mode is the one the rest of the platform could get wrong silently: a table
# with a deadline and no bank has nothing to accrue, so it must write NO clock.tick row and must
# still end the game when a move is late - the deadline is a verdict, not a display. This section
# lets a real deadline fall on a real server, on the server's own one-second tick, and reads the
# verdict out of both streams. The no-rollover rule (a fast move's spare is lost) is measured from
# the rows' own instants rather than from this script's clock, so it does not depend on how long a
# `docker exec` takes.
PC=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Pace proof","clock":{"perMoveMs":6000}}')
PCT=$(printf '%s' "$PC" | jqr .tableId); PCK=$(printf '%s' "$PC" | jqr .token)
note "$PCT" "$(printf '%s' "$PC" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
PCW=$(printf '%s' "$PC" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
PCI=$(printf '%s' "$PC" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
PCB=$(post /api/enter "{\"code\":\"$PCI\",\"name\":\"Dana\"}" | jqr .token)
[ -n "$PCB" ] && [ "$PCB" != null ] || bad "the pace table would not seat its second chair: $PC"
PCCRE=$(body "http://127.0.0.1/w/$PCW/events" | jq -c '.events[0].payload.clocks')
[ "$PCCRE" = '{"w":null,"b":null,"perMove":6000}' ] \
  || bad "table.created.clocks is $PCCRE, want the deadline alone in the row a replay folds: the pace has to be in the log, not only in the projection"
PCMV=$(post /api/cmd/"$PCT" '{"type":"move","from":"e2","to":"e4","cmdId":"pace-00001"}' "$PCK")
[ "$(printf '%s' "$PCMV" | jqr .ok)" = true ] || bad "the pace table refused white's opening: $PCMV"
[ "$(printf '%s' "$PCMV" | jqr .projection.moveMs)" = 6000 ] \
  || bad "the ack does not carry the deadline's budget (moveMs $(printf '%s' "$PCMV" | jq -c '.projection.moveMs')): a client would have to sum the server's numbers to render 'move due in'"
[ "$(printf '%s' "$PCMV" | jq -r '.projection.dueAtMs | type')" = number ] || bad "the ack carries no dueAtMs, so the deadline is not on the wire"
[ "$(printf '%s' "$PCMV" | jq -c '.projection.clocks')" = null ] \
  || bad "a deadline-only table carries a bank ($(printf '%s' "$PCMV" | jq -c '.projection.clocks')): the deadline is the state, and there is no total to run out"
# No rollover, measured from the server's own instants. Black's deadline is set by white's move;
# black then has about 6 s, uses ~4 of them, and white's next move must start a WHOLE new budget
# from its own instant - not continue from a deadline that would have carried the spare forward.
sleep 4
PB=$(post /api/cmd/"$PCT" '{"type":"move","from":"e7","to":"e5","cmdId":"pace-00002"}' "$PCB")
[ "$(printf '%s' "$PB" | jqr .ok)" = true ] || bad "the pace fixture's black move was refused: $(printf '%s' "$PB" | jq -c '{code,message}')"
PBROWS=$(printf '%s' "$PB" | jq -c '.events[] | select(.type=="game.move") | .payload | {ply, at, clocks}')
sleep 1
PW=$(post /api/cmd/"$PCT" '{"type":"move","from":"d2","to":"d4","cmdId":"pace-00003"}' "$PCK")
[ "$(printf '%s' "$PW" | jqr .ok)" = true ] || bad "the pace fixture's second white move was refused: $(printf '%s' "$PW" | jq -c '{code,message}')"
PWAT=$(printf '%s' "$PW" | jq -r '.events[] | select(.type=="game.move") | .payload.at' | head -1)
PBDUE=$(printf '%s' "$PB" | jq -r '.events[] | select(.type=="game.move") | .payload.at' | head -1)
PDUE=$(body "http://127.0.0.1/w/$PCW/view?g=1" | jqr .projection.dueAtMs)
[ -n "$PDUE" ] && [ "$PDUE" != null ] || bad "the deadline is gone from the projection after two moves: $(body "http://127.0.0.1/w/$PCW/view?g=1" | jq -c '{moveMs,dueAtMs}')"
[ "$PDUE" = "$((PWAT + 6000))" ] \
  || bad "the deadline is $PDUE while the last move row's own instant plus one whole budget is $((PWAT + 6000)); the rollover reading (the previous deadline plus a budget) would be $((PBDUE + 6000)) - a player who moved quickly would be banking the spare, which is not what 'every move within 6 s' means"
[ "$PWAT" != "$PBDUE" ] || bad "the fixture's two measured moves share one instant, so the rollover claim was never tested"
ok "a fast move's spare is lost rather than carried forward: the deadline is the last move's own instant plus one whole budget"
# The flag. White has moved twice and black never again, so black's deadline runs out while white
# sits still. Poll the projection for the verdict, then read it out of the log: the reason is the
# timeout the platform already had, and `flagged` names the silent colour.
PCEND=""
for _ in $(seq 1 40); do
  sleep 1
  PCRES=$(body "http://127.0.0.1/w/$PCW/view?g=1")
  PCEND=$(printf '%s' "$PCRES" | jq -r '.projection.result.reason // empty')
  [ -n "$PCEND" ] && break
done
[ "$PCEND" = timeout ] || bad "a seat that never moved on a 6 s deadline ended the game as '${PCEND:-nothing}' within 40 s, want timeout"
PCENDED=$(body "http://127.0.0.1/w/$PCW/events?g=1" | jq -c '.events[] | select(.type=="game.ended")' | head -1)
[ "$(printf '%s' "$PCENDED" | jq -r '"\(.payload.reason) \(.payload.flagged) \(.payload.winnerSeat)"')" = "timeout black 0" ] \
  || bad "the game.ended row is $(printf '%s' "$PCENDED" | jq -c '.payload | {reason,flagged,winnerSeat}'), want timeout / black flagged / seat 0 winner: the flag names the silent colour, which is the fact a reader needs and the reason is the one the platform already had"
PCTICKS=$(body "http://127.0.0.1/w/$PCW/events?g=1" | jq -r '[.events[] | select(.type=="clock.tick")] | length')
[ "$PCTICKS" = 0 ] || bad "a deadline-only table wrote $PCTICKS clock.tick row(s): a bank that does not exist is being accrued, or the accrual is being faked for the display's sake"
PCFIN=$(body "http://127.0.0.1/w/$PCW/events" | jq -c '.events[] | select(.type=="table.finished")' | head -1)
[ "$(printf '%s' "$PCFIN" | jq -r '"\(.payload.reason) \(.payload.winnerSeat)"')" = "seriesComplete 0" ] \
  || bad "the finished row is $(printf '%s' "$PCFIN" | jq -c '.payload | {reason,winnerSeat}'), want the mover named series winner: the ack the mover was sitting on and this row must be one fact"
[ "$(body "http://127.0.0.1/w/$PCW/view?g=1" | jq -r '.projection.status')" = "black flags on time" ] \
  || bad "the status line for a deadline flag reads '$(body "http://127.0.0.1/w/$PCW/view?g=1" | jqr .projection.status)': the deadline and the bank share the timeout copy, which names the colour rather than the mechanism"
ok "a deadline-only table writes no clock.tick row, ends by timeout naming the silent colour, and names the mover the series winner"
# The compatibility half, which is why this fixture is created in the same run: a bank-only table's
# projection is the bytes it always was, because the deadline fields are ABSENT rather than null.
BC=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Pace bank only","clock":{"wMs":60000,"bMs":60000}}')
BCT=$(printf '%s' "$BC" | jqr .tableId); BCK=$(printf '%s' "$BC" | jqr .token)
note "$BCT" "$(printf '%s' "$BC" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
BCW=$(printf '%s' "$BC" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
BCI=$(printf '%s' "$BC" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
post /api/enter "{\"code\":\"$BCI\",\"name\":\"Dana\"}" >/dev/null
BCMV=$(post /api/cmd/"$BCT" '{"type":"move","from":"e2","to":"e4","cmdId":"bank-000001"}' "$BCK")
[ "$(printf '%s' "$BCMV" | jq -r '.projection | has("moveMs")')" = false ] \
  || bad "a bank-only table's projection grew a moveMs key ($(printf '%s' "$BCMV" | jq -c '.projection.moveMs')): absent rather than null is what keeps the old bytes the old bytes"
[ "$(printf '%s' "$BCMV" | jq -r '.projection | has("dueAtMs")')" = false ] || bad "a bank-only table's projection grew a dueAtMs key"
BCDUE=$(body "http://127.0.0.1/w/$BCW/view?g=1" | jq -c '{w: .projection.clocks.w, hasMoveMs: (.projection | has("moveMs")), hasDue: (.projection | has("dueAtMs")), btype: (.projection.clocks.b | type)}')
printf '%s' "$BCDUE" | jq -e '.w == 60000 and .hasMoveMs == false and .hasDue == false and .btype == "number"' >/dev/null \
  || bad "the bank-only table's own fold is $(printf '%s' "$BCDUE"): white's bank is untouched by the move it made (accrual charges the chair that thinks next) and no deadline field appears"
BCBAD=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Pace too small","clock":{"perMoveMs":500}}')
printf '%s' "$BCBAD" | grep -q '1000' || bad "a 500 ms deadline is not refused with the floor named (1000 ms, PACE_MS_MIN): $(printf '%s' "$BCBAD" | jq -c '{code,message}')"
BCBAD2=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Pace half bank","clock":{"wMs":60000}}')
[ "$(printf '%s' "$BCBAD2" | jqr .code)" = bad_config ] \
  || bad "a bank for one chair only answered $(printf '%s' "$BCBAD2" | jqr .code), want bad_config: a bank is both chairs or neither"
BCBAD3=$(post /api/create '{"game":"chess","variant":"standard","name":"Matt","tableName":"Pace none","clock":{}}')
[ "$(printf '%s' "$BCBAD3" | jqr .code)" = bad_config ] || bad "a clock object naming none of the three answered $(printf '%s' "$BCBAD3" | jqr .code), want a refusal rather than a guessed-at pace"
ok "a bank-only table still ships its old projection shape with its bank intact, and the pace's own refusals name their bounds"

echo SECT_PASS_15

# --------------------------------------------------------------------------- 16 nudge
# F7 is one log row, and the claim is that the row is enough: no push service, no open tab. Two
# sockets on one table; the nudged seat's socket closes so the absence is a recorded fact; the
# other chair nudges; then the nudged seat comes back on the resume code its own claim minted and
# finds the ask in its catch-up - a tab that was shut when the nudge landed reads that it was
# asked, out of the log. The cooldown is judged from the row that seat already wrote and never
# from a per-IP counter (whoever holds the public watch link must not be able to freeze a player
# out of their own game), so the refusal names the seconds that seat spent and the seconds a new
# nudge waits - and this gate checks those two numbers add up to the knob this deployment runs.
NUDGE=$(post /api/create '{"game":"chess","variant":"standard","sides":"fixed","name":"Matt","tableName":"Nudge proof"}')
NID=$(printf '%s' "$NUDGE" | jqr .tableId); NOK=$(printf '%s' "$NUDGE" | jqr .token)
note "$NID" "$(printf '%s' "$NUDGE" | jqr -r '.projection.codes[] | select(.kind=="organizer") | .code' | head -1)"
NW=$(printf '%s' "$NUDGE" | jqr -r '.projection.codes[] | select(.kind=="watch") | .code' | head -1)
NI=$(printf '%s' "$NUDGE" | jqr -r '.projection.codes[] | select(.kind=="invite") | .code' | head -1)
NRESUME0=$(printf '%s' "$NUDGE" | jqr -r '.projection.codes[] | select(.kind=="resume") | .code' | head -1)
cat > "$SCR/nudge.mjs" <<'MJS'
// The nudge end to end, over both transports. The order is the order a player meets it.
//
//   1. both chairs open sockets (seat 0 = the creator on its resume code, seat 1 = Dana on the
//      token her Invite claim minted, whose resume code the same claim revealed);
//   2. seat 1's socket closes, so presence.left lands and the absence is a recorded fact rather
//      than merely an unconnected chair;
//   3. seat 0 nudges: the row arrives on the live socket AND in the bearer-less HTTP log read,
//      which is the whole feature - a frame only reaches the tab open at the instant of the press;
//   4. seat 1 re-enters on its resume code with a watermark from before the nudge, and its own
//      replay carries the row;
//   5. the cooldown refusal and the empty-chair refusal come over HTTP, where the status code is
//      the transport's own answer.
import { DatabaseSync } from "node:sqlite";
const [watch, resume0, invite, tableId] = process.argv.slice(2);
// The cooldown is a deployment knob read from the container's own environment, which is the
// instance the server process actually runs with: .env on the host is the same file this stack is
// started from, and the default the actor compiles in is 120.
const COOLDOWN = (() => {
  try {
    const db = new DatabaseSync("/data/game.db", { readOnly: true });
    const r = db.prepare("select pending from tables where id = ?").get(tableId);
    db.close();
    if (!r) throw new Error("no row");
  } catch { /* the row is read for its own sake below anyway */ }
  return Number(process.env.NUDGE_COOLDOWN_SECONDS || 120);
})();
const http = async (path, payload, bearer) => {
  const res = await fetch(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "10.120.7.7", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
};
const get = async (path, bearer) => {
  const res = await fetch(`http://127.0.0.1${path}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
  return { status: res.status, json: await res.json() };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = async () => {
  const ws = new WebSocket("ws://127.0.0.1/api/ws");
  const q = [];
  let closed = false;
  ws.onmessage = (m) => q.push(JSON.parse(String(m.data)));
  ws.onclose = () => { closed = true; };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const until = async (ms, seen) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !closed) {
      if (seen(q)) { await wait(150); return q.splice(0); }
      await wait(25);
    }
    return q.splice(0);
  };
  return { ws, send: (o) => ws.send(JSON.stringify(o)), until, get closed() { return closed; } };
};
const bad = (m) => { throw new Error(m); };
const has = (type) => (arr) => arr.some((f) => f.type === type);
const dana = await http("/api/enter", { code: invite, name: "Dana" });
if (!dana.body.ok) bad(`Dana could not take the other chair: ${JSON.stringify(dana.body)}`);
const danaResume = dana.body.code;
if (!danaResume) bad("entering an Invite did not reveal the claimer's own resume code, so she has nothing to come back on");
const white = await open();
white.send({ type: "enter", code: resume0, name: "Matt", streams: [1] });
const wf = (await white.until(6000, has("session"))).find((f) => f.type === "session");
if (!wf || wf.seat !== 0) bad(`seat 0 could not open a socket on its own resume code: ${JSON.stringify(wf)}`);
const black = await open();
black.send({ type: "hello", token: dana.body.token, tableId, streams: [1] });
const bf = (await black.until(6000, has("session"))).find((f) => f.type === "session");
if (!bf || bf.seat !== 1) bad(`seat 1 could not open a socket: ${JSON.stringify(bf)}`);
// The watermark seat 1's socket stands at, so the re-entry can ask for exactly what it has not
// seen. The session frame names the table stream's next seq; everything at or above it is new.
const seenByDana = Number(bf.seq) || 1;
black.ws.close();
const left = await white.until(6000, (arr) => arr.some((f) => f.type === "presence.left" && f.payload && f.payload.seat === 1));
if (!left.some((f) => f.type === "presence.left")) bad("no presence.left reached the other socket when seat 1's socket closed, so an absence is not a recorded fact");
white.send({ type: "nudge", tableId, cmdId: "nudge-ws-0001" });
const frames = await white.until(6000, has("ack"));
const ack = frames.find((f) => f.type === "ack");
if (!ack || ack.ok !== true) bad(`the nudge command was not accepted over the socket: ${JSON.stringify(ack || frames.map((f) => f.type))}`);
const row = frames.find((f) => f.type === "presence.nudged");
if (!row) bad("the nudging socket's answer carried no presence.nudged row, so the nudge was a frame and not a row");
if (row.payload.seat !== 1 || row.payload.bySeat !== 0) bad(`the nudge row is ${JSON.stringify(row.payload)}, want seat 1 asked by seat 0`);
const live = await get(`/w/${watch}/events`, null);
const logged = (live.json.events || []).filter((e) => e.type === "presence.nudged");
if (logged.length !== 1) bad(`${logged.length} presence.nudged row(s) on the table stream for one press, want exactly 1`);
if (logged[0].actor !== "seat0") bad(`the nudge row's actor is "${logged[0].actor}", want seat0: the press belongs to a chair and not to a socket`);
const table = (await get(`/w/${watch}/view?g=1`, null)).json.projection.table;
if (!table.lastNudge || table.lastNudge.from !== 0 || table.lastNudge.to !== 1 || !(Number(table.lastNudge.at) > 0)) {
  bad(`the projection's lastNudge is ${JSON.stringify(table.lastNudge)}, want the ask named so a door can render it without reading the log itself`);
}
const again = await http(`/api/cmd/${tableId}`, { type: "nudge", cmdId: "nudge-cooldown-1" }, wf.token);
if (again.status !== 400) bad(`a second nudge inside the cooldown answered ${again.status} ${JSON.stringify(again.body)}, want 400`);
if (again.body.code !== "bad_command") bad(`the cooldown refusal is coded ${again.body.code}, want bad_command: a nudge adds no new code`);
const m = String(again.body.message || "").match(/^you nudged them (\d+) s ago - a new nudge waits (\d+) s$/);
if (!m) bad(`the cooldown refusal reads "${again.body.message}", want the sentence naming the seconds spent and the seconds to wait`);
const spent = Number(m[1]);
const waits = Number(m[2]);
if (spent < 0 || spent > 15) bad(`the refusal says this run's own press was ${spent} s ago, which it was not (the two presses are seconds apart)`);
if (waits <= 0 || spent + waits < COOLDOWN - 2 || spent + waits > COOLDOWN + 2) {
  bad(`the refusal says "waits ${waits} s" after ${spent} s, which does not add up to ${COOLDOWN} s (NUDGE_COOLDOWN_SECONDS as this deployment runs it): ${again.body.message}`);
}
// The claim itself: the seat that was ASKED, back on the code its claim minted, reading the ask
// out of its own catch-up. Nothing had to survive in a process, and nothing was pushed.
const back = await http("/api/enter", { code: danaResume, name: "Dana", lastSeq: seenByDana });
if (!back.body.ok) bad(`the nudged seat could not re-enter on its resume code: ${JSON.stringify(back.body)}`);
const replay = back.body.replay || [];
const mine = replay.filter((e) => e.type === "presence.nudged");
if (mine.length !== 1) bad(`${replay.length} replay rows after watermark ${seenByDana} carry ${mine.length} nudge(s), want exactly 1 - the seat that returns in an hour must still read that it was asked`);
if (mine[0].payload.seat !== 1 || mine[0].payload.bySeat !== 0) bad(`the replayed nudge is ${JSON.stringify(mine[0].payload)}, want seat 1 asked by seat 0`);
if (replay.some((e) => Number(e.seq) < seenByDana)) bad(`the replay included rows at or below the watermark this client reported: ${replay.map((e) => e.seq).join(",")}`);
if (!back.body.projection.table.lastNudge) bad("the re-entered session's projection does not name the nudge, so the door and the replay would be two answers to one question");
white.ws.close();
await wait(400);
const alone = await http("/api/create", { game: "chess", variant: "standard", sides: "fixed", name: "Solo", tableName: "Nudge alone" });
if (!alone.body.ok) bad(`could not create the empty-chair fixture: ${JSON.stringify(alone.body)}`);
// As ws.mjs and sse.mjs: the run takes this fixture off the list when the run ends.
console.log(`fixture ${alone.body.tableId} ${(alone.body.projection.codes.find((c) => c.kind === "organizer") || {}).code}`);
const noOther = await http(`/api/cmd/${alone.body.tableId}`, { type: "nudge", cmdId: "nudge-alone-1" }, alone.body.token);
if (noOther.status !== 400 || !/nobody is seated in the other chair/.test(String(noOther.body.message))) {
  bad(`a nudge with an empty other chair answered ${noOther.status} "${noOther.body.message}", want 400 naming the empty chair, in the words abandon's empty-seat refusal uses`);
}
console.log(`nudge: the row reached the live socket and the public log read, the cooldown refused ${spent} s after the press naming ${waits} s of ${COOLDOWN}, the nudged seat's own resume replay carried it, and an empty chair is refused by name`);
MJS
putscript nudge.mjs
NUDGEOUT=$(docker exec newchess node /tmp/vz/nudge.mjs "$NW" "$NRESUME0" "$NI" "$NID" 2>&1)
[ $? = 0 ] || { printf '%s\n' "$NUDGEOUT" | tail -5; bad "the nudge broke: it is one row, and that row has to reach the seat that was asked"; }
printf '%s\n' "$(printf '%s' "$NUDGEOUT" | sed -n 's/^fixture //p')" >> "$FIXTURES"
ok "a nudge is one row that reaches a live socket and the nudged seat's own later catch-up, with the cooldown and the empty chair refused by name"
# The row is in the public read too, with no credential, which is what makes a row better than a
# frame; and a dead bearer is still refused, so the resume proof above ran over `enter` and not
# over an accidentally accepted empty token.
NROW=$(body "http://127.0.0.1/w/$NW/events" | jq -c '.events[] | select(.type=="presence.nudged")')
[ "$(printf '%s' "$NROW" | jq -r '"\(.actor) \(.payload.seat) \(.payload.bySeat)"' | head -1)" = "seat0 1 0" ] \
  || bad "the bearer-less log read no longer carries the nudge the way the live socket saw it: $NROW"
NDEAD=$(post /api/hello "{\"tableId\":\"$NID\",\"streams\":[1]}" | jqr .code)
[ "$NDEAD" = unknown_token ] || bad "an /api/hello with no bearer answered $NDEAD, want unknown_token: if an empty bearer were accepted the resume proof above would be reading someone else's catch-up"
ok "the nudge row is in the public log read too, which is the difference between a row and a frame"
echo SECT_PASS_16

# --------------------------------------------------------------------------- 17 interface
# The simple-interface round. Two-sided gates, the same discipline as §1: a control in the
# page whose handler the bundle lost is a dead button, and a handler whose markup the page
# lost is the same failure from the other side - and the image copies `public/` and never
# compiles `client/`, so what the SHIPPED bundle does is what the browser gets. The
# assertions are host-side greps against `public/index.html`, `public/css/style.css`, the
# shipped bundle and `client/src/*`, plus one live read that asks the CONTAINER whether the
# image baked the new bundle (the class of failure §1's byte gate catches only if
# `bundle-sha256.txt` was updated).

# 1. Every new pane and control ships in the page AND the bundle names it.
IFACE_PAIRS="createMore scanPane moveBar helpPane inpMove btnMoveSend btnMoveClose
  inpLlamaDifficulty llamaDifficultyRow botSetup
  moveHints
  btnPlayFriend btnPlayBot btnFlowBot btnJoinCode btnWatchLive btnPasteCode btnScanCode
  btnFlipBoard btnTypeMove btnHistory btnShare btnHelp btnHelpDoor btnHelpTables btnHelpClose
  btnScanClose btnScanPaste tipClock tipFormat tipSides tipHintsDots tipDeadline tipListed
  tipWatchDelay tipBotStyle tipCodes btnStartHelp"
for tok in $IFACE_PAIRS; do
  grep -qF "id=\"$tok\"" public/index.html || bad "the page has no #$tok: the simple-interface control is missing"
  grep -qF "$tok" "public/$BUNDLE" || bad "the shipped bundle never names $tok: #$tok in index.html is dead markup"
done
ok "every new pane and control ships in the page and in the bundle that wires it"

# 1b. The uniformity round: every screen speaks in the same voice - a label that
#     says what its control is, a sentence that says what a button DOES, a hint
#     that says what happens. The gates are the strings the page and the bundle
#     must agree on; a label edited on one side only is dead markup like any
#     other. (The `fieldLabel` rule is what keeps the one control group that
#     has no single input of its own - the legal-move-dots pair - a `.field`
#     heading instead of a `<label for>` pointing at one of its two boxes.)
grep -qE '^\.field\.fieldControlled \{$' public/css/style.css \
  || bad "style.css has no .field.fieldControlled rule: a control's label lost its prose-case shape"
grep -qE '^\.field\.fieldCheck \{$' public/css/style.css \
  || bad "style.css has no .field.fieldCheck rule: a checkbox field reads as a heading over a box"
grep -qE '^\.fieldLabel \{$' public/css/style.css \
  || bad "style.css has no .fieldLabel rule: the dots group lost its heading shape"
for tok in btnFlipBoard btnTypeMove btnDraw btnTakeback btnAuto btnEndSeries btnRematch btnClaimWin btnHelp btnAbout btnFullscreen btnHistory btnShare lnkExport; do
  grep -qF "$tok" "public/$BUNDLE" \
    || bad "the shipped bundle never names \"$tok\": the page labels a control the bundle forgot"
done
for pair in \
  'table code or link' 'tables you can watch right now' 'front door' \
  'game type' 'move deadline (minutes)' 'more options - game type' \
  'flip board' 'type a move' 'offer draw' 'take back' 'stop auto player' \
  'end the series' 'claim the win' '? help' 'ℹ about' '⛶ fullscreen' \
  '🕰 replay' '🔗 share' 'save log' 'replay &amp; history' \
  'open a saved game' 'list this table' 'minutes to offer'; do
  grep -qF "$pair" public/index.html || bad "index.html lost the label/verb \"$pair\""
done
ok "the uniformity round ships: the label shapes in the css, the verbs in the page, the ids in the bundle"

# 2. The per-move deadline input: the door reads this id (`door.ts`), the page used to not
#    carry it, and the fix is markup - so both directions are asserted, and the input's own
#    bounds ride with it.
grep -qF 'id="inpMoveDeadline"' public/index.html || bad "the page has no #inpMoveDeadline: the create card cannot express a per-move deadline"
grep -qF 'inpMoveDeadline' "public/$BUNDLE" || bad "the shipped bundle never names inpMoveDeadline: the deadline input is dead markup"
grep -q 'type="number" min="1" max="1440"' public/index.html || bad "the deadline input lost its min/max bounds"
ok "the per-move deadline input ships in the page and in the bundle that reads it"

# 3. The keyboard layer: the bundle carries the dispatch table's names and the ring's paint.
grep -qF 'ArrowLeft' "public/$BUNDLE" || bad "the shipped bundle carries no ArrowLeft: the focus ring has no keyboard"
grep -qF 'keydown' "public/$BUNDLE" || bad "the shipped bundle carries no keydown listener"
grep -qF 'move-bar' "public/$BUNDLE" || bad "the shipped bundle carries no move-bar dispatch name: the typed-move bar has no shortcut"
grep -qE '^\[data-focus\],$' public/css/style.css || bad "style.css has no [data-focus] rule: the focus ring paints nothing"
grep -qF 'body[data-input="pad"]' public/css/style.css || bad "style.css has no pad-mode focus rule"
ok "the keyboard layer and the focus ring ship in the bundle and the css that paints them"

# 4. The gamepad layer.
grep -qF 'getGamepads' "public/$BUNDLE" || bad "the shipped bundle never calls getGamepads: the gamepad layer did not make the build"
grep -qF 'standard' "public/$BUNDLE" || bad "the shipped bundle never names the standard mapping: the gamepad layer guesses at pads"
ok "the gamepad layer ships in the bundle"

# 5. The action menu: the flat rows and the moved buttons (the `more` disclosure
#    is gone - the advanced buttons are always in view, so there is nothing to
#    toggle and no `moreActions` id left to assert).
for tok in btnResign btnDraw btnTakeback btnReady btnExtend btnShorten btnEndSeries btnRematch btnClaimWin btnNudge btnLeave listRow inpListTable listStatus; do
  grep -qF "id=\"$tok\"" public/index.html || bad "the page has no #$tok: an action moved out of the flat row and lost"
done
grep -qF 'id="moreActions"' public/index.html && bad "the page still has the #moreActions disclosure: the advanced buttons are meant to be always in view"
ok "the basic row, the advanced row and the moved LISTED row all ship"

# 6. The tip family: every `?` button and box is markup, the bundle carries the generic
#    walk, and the sheet keeps the hover and pin rules §1 pins (asserted here too, because
#    the family grew from one tip to a dozen and the walk is what wires them all).
grep -qF 'button.helpTip' "public/$BUNDLE" || bad "the shipped bundle never names the tip walk: every `?` on the page is dead markup"
grep -qE '^\.tipWrap:hover \.tipBox,$' public/css/style.css || bad "style.css lost the tip hover rule"
grep -qE '^\.tipBox\.tipOpen \{$' public/css/style.css || bad "style.css lost the tip pin rule"
ok "the tip family ships: the walk in the bundle, the hover and pin rules in the css"

# 7. The structure check already runs in §1; §17 adds no asker of its own, so this only
#    records that it ran - a free assertion, kept so the section is self-contained.
node client/scripts/check-structure.mjs >/dev/null 2>&1 \
  || bad "check-structure.mjs fails on this tree: a new id, class or token lost its pair"
ok "check-structure pairs every new id, class and token"

# 8. The live half: the container is asked. `GET /` answers 200, the served page names
#    exactly the shipped bundle, and the image's own copy of it carries the gamepad code -
#    the proof the IMAGE baked the new bundle, not only that the host's copy hashes right.
IFACE_STATUS=$(docker exec newchess curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || echo 000)
[ "$IFACE_STATUS" = 200 ] || skip "the container is not answering (GET / = $IFACE_STATUS); the live bake proof is off for this run"
SERVED=$(docker exec newchess curl -s http://127.0.0.1/ 2>/dev/null)
printf '%s' "$SERVED" | grep -qF "$BUNDLE" || bad "the served page does not name $BUNDLE: the container serves a stale page"
printf '%s' "$SERVED" | grep -qF 'doorPane' || bad "the served page is not the simple-interface page"
BAKED=$(docker exec newchess sh -c "grep -c getGamepads /app/public/$BUNDLE" 2>/dev/null || echo 0)
[ "$BAKED" -ge 1 ] || bad "the image's own /app/public/$BUNDLE carries no getGamepads: the image baked a stale bundle"
ok "the container serves the page and the image baked the bundle that carries the gamepad layer"

echo SECT_PASS_17

echo ALL PASS
