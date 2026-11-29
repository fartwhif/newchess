#!/usr/bin/env bash
# End-to-end proof of the newchess port.  Usage: bash scripts/verify.sh
# Prereqs: the stack is up (docker compose up -d --build) and the peer/nginx steps have run.
# Reads CHESS_HOST from .env; no hostname in this file.
set -uo pipefail
cd "$(dirname "$0")/.."
ok(){ echo "PASS $1"; }
bad(){ echo "FAIL $1"; exit 1; }
body(){ docker exec newchess curl -s "$@"; }   # NOT "in" - bash reserves that word
code(){ docker exec newchess curl -s -o /dev/null -w '%{http_code}' "$@"; }

# 1. source integrity: the client bundle is the shipped 2023 build, and a rebuild stayed
#    faithful to it (both hashes are the ones the plan's Step 5 reproduced three times)
[ "$(sha256sum public/index.js | cut -d' ' -f1)" = \
  "11ee3ec751219cdb8cc1c345ed98942911eef0850ee7cfef222cd49048380ab5" ] \
  && ok "index.js byte-identical to the webchess2 dist build" || bad "index.js hash"
[ "$(sha256sum public/index.js.LICENSE.txt | cut -d' ' -f1)" = \
  "7dce5f52f71da17a0a91eba4a13f19bdc8d1093dfe44cc88db7df140cdf201ea" ] \
  && ok "index.js.LICENSE.txt byte-identical too" || bad "index.js.LICENSE.txt hash"

# 2. containers, tunnel, static surface
[ "$(docker inspect -f '{{.State.Status}}' newchess)" = running ] || bad "newchess not running"
[ "$(docker exec newchess node --disable-warning=ExperimentalWarning -e '
  const {DatabaseSync}=require("node:sqlite");
  const d=new DatabaseSync("/data/game.db",{readOnly:true});
  const m=d.prepare("PRAGMA journal_mode").get().journal_mode;
  const c=d.prepare("select count(*) c from board").get().c;
  if (m!=="wal" || c<1) throw new Error("journal="+m+" board rows="+c);
  console.log("journal="+m+" board_rows="+c);')" ] \
  || bad "game.db not WAL-seeded (db.ts must apply journal_mode=WAL; db push alone leaves 'delete')"
# "wg show wg0 transfer" is machine-readable: one line per peer as "<key>\t<received>\t<sent>"
# in BYTES (the human "66.45 KiB received" form only comes from plain "wg show"). A received
# counter of 0 with keepalives egressing is the public-key-mismatch signature.
docker exec newchess sh -c 'wg show wg0 transfer' | awk -F'\t' '$2+0 > 0 { found = 1 } END { exit !found }' \
  || bad "wg0 received 0 bytes (public-key mismatch?)"
[ "$(code http://127.0.0.1/index.js)" = 200 ] || bad "GET /index.js"
[ "$(body http://127.0.0.1/index.html | grep -c '<script src=\"./index.js\">')" = 1 ] || bad "index.html script tag"
[ "$(body http://127.0.0.1/health)" = ok ] || bad "health body"
for p in /nope /listener.php.bak; do
  [ "$(code "http://127.0.0.1$p")" != 200 ] || bad "$p must not be served"
done

# 3. the five ops, inside the container
SID1=$(body 'http://127.0.0.1/listener.php?op=current')
[[ "$SID1" =~ ^[A-Za-z0-9]{6}$ ]] && ok "op=current = bare 6-char id ($SID1)" || bad "op=current body '$SID1'"
[ "$(code http://127.0.0.1/listener.php?op=reset)" = 204 ] || bad "reset status"
[ -z "$(body http://127.0.0.1/listener.php?op=reset)" ] || bad "reset body not empty"
SID2=$(body 'http://127.0.0.1/listener.php?op=current')
[ "$SID2" != "$SID1" ] || bad "reset did not append a new version"

NEW=$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 6)
[ "$(code "http://127.0.0.1/listener.php?op=move&fromStageId=$SID2&toStageId=$NEW&to=e4&type=pawn-white&from=e2&from2=&ranks=2")" = 204 ] \
  || bad "chained move should be 204"
[ "$(body 'http://127.0.0.1/listener.php?op=current')" = "$NEW" ] || bad "op=current did not follow the move"
[ "$(code "http://127.0.0.1/listener.php?op=move&fromStageId=$SID2&toStageId=$NEW&to=e5&type=pawn-white&from=e7&from2=&ranks=")" = 409 ] \
  || bad "a stale-chain move must be 409"
[ "$(code "http://127.0.0.1/listener.php?op=move&fromStageId=zzzzz&toStageId=$NEW&to=e4&type=pawn-white&from=e2&from2=&ranks=")" = 400 ] \
  || bad "5-char fromStageId must be 400"
[ "$(code "http://127.0.0.1/listener.php?op=move&fromStageId=$NEW&toStageId=abcdef&to=q9&type=pawn-white&from=e4&from2=&ranks=")" = 400 ] \
  || bad "bad square must be 400"
[ "$(code "http://127.0.0.1/listener.php?op=move&fromStageId=$NEW&toStageId=abcdef&to=&type=&from=&from2=&ranks=3")" = 400 ] \
  || bad "ranks=3 must be 400"
[ "$(code 'http://127.0.0.1/listener.php?op=nonesuch')" = 200 ] || bad "unknown op must fall through as 200 (PHP behavior)"
[ "$(body http://127.0.0.1/about.php | grep -c 'Matt Miller')" = 1 ] || bad "GET /about.php"

# 4. the board payload the browser actually reads
body 'http://127.0.0.1/listener.php?op=board' -o /tmp/b.json
docker exec newchess node -e '
const b = JSON.parse(require("fs").readFileSync("/tmp/b.json","utf8"));
const sq = []; for (const f of "abcdefgh") for (let r=1;r<9;r++) sq.push(f+r);
const keys = Object.keys(b.board);
if (keys.length !== 64) throw new Error("board must hold 64 squares, got "+keys.length);
if (keys.join(",") !== sq.join(",")) throw new Error("square order must be a1..h8 file-major");
if (b.board.e4 !== "pawn-white") throw new Error("e4 should be the moved pawn, got "+b.board.e4);
if (b.board.e2 !== "blank") throw new Error("e2 should be blank, got "+b.board.e2);
if (typeof b.stageId !== "string" || b.stageId.length !== 6) throw new Error("stageId");
const e4 = b.detail.filter(d => d.coords === "e4");
if (e4.length !== 1) throw new Error("detail must carry exactly one e4 entry, got "+e4.length);
if (e4[0].detail.moved !== true || e4[0].detail.ranks !== 2) throw new Error("detail wrong: "+JSON.stringify(e4[0].detail));
if (b.detail.some(d => b.board[d.coords] === "blank")) throw new Error("a captured square kept detail");
if (b.detail.some(d => !sq.includes(d.coords))) throw new Error("detail keyed by a non-square");' \
  && ok "op=board payload shape + moved/ranks detail" || bad "op=board payload"

# 5. reset reproduces the shipped fixture position exactly
body 'http://127.0.0.1/listener.php?op=reset' -o /dev/null
body 'http://127.0.0.1/listener.php?op=board' -o /tmp/r.json
docker exec newchess node -e '
const p = JSON.parse(require("fs").readFileSync("/tmp/r.json","utf8"));
const b = p.board;
const want = {a1:"rook-white",h1:"rook-white",b1:"knight-white",c1:"bishop-white",d1:"queen-white",
  e1:"king-white",f1:"bishop-white",g1:"knight-white",a2:"pawn-white",h2:"pawn-white",e2:"pawn-white",
  a8:"rook-black",h8:"rook-black",e8:"king-black",d8:"queen-black",f8:"bishop-black",a7:"pawn-black",
  h7:"pawn-black",e4:"blank",d5:"blank"};
for (const k of Object.keys(want)) if (b[k] !== want[k]) throw new Error(k+" expected "+want[k]+" got "+b[k]);
if (p.detail.length !== 0) throw new Error("a fresh reset board should carry no detail rows, got "+p.detail.length);' \
  && ok "op=reset reproduces DEFAULT_BOARD" || bad "reset fixture"

# 6. upload, the validation-only op. Every expected answer below was measured against the
#    SHIPPED listener.php/util.php/constants.php in php:7.4 / 8.0 / 8.1 / 8.3 containers,
#    one PHP process per body (a PHP 8.0+ fatal on one body is not allowed to hide the rest).
#    The Node port answers the 7.4-era verdict for every case here: PHP 8.0+'s 500s were a
#    count()-on-null side effect of the old script, never a decision the app made.
C='{"type":"rook-white","coords":"a1","id":"ABCDE"}'
R8="[$C,$C,$C,$C,$C,$C,$C,$C]"
S8="[$R8,$R8,$R8,$R8,$R8,$R8,$R8,$R8]"
up() { docker exec newchess curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data-binary "$2" 'http://127.0.0.1/listener.php?op=upload'; }
assert_up() { [ "$(up x "$2")" = "$1" ] || bad "upload: $3 (want $1)"; }   # $1 verdict, $2 body, $3 label
assert_up 200 "{\"state\":{\"state\":$S8},\"history\":[\"AAAAAA\"]}" 'valid 8x8 board'
# leg 1: empty history, a non-array history, and no keys at all (PHP 8 fatals here; Node 400)
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[]}"   'empty history'
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":5}"    'history is a scalar'
assert_up 400 '{}'                                          'no history, no state'
assert_up 400 '{"history":[]}'                              'no state at all'
# leg 2: PHP compared strlen() of the CONVERTED value, in BYTES - these two verdicts are the
# proof the port did not "simplify" the leg into typeof+length
assert_up 200 "{\"state\":{\"state\":$S8},\"history\":[500000]}"  'numeric last entry converts to 6 bytes'
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[12345]}"   'numeric last entry converts to 5 bytes'
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[\"AAAAA\"]}"    '5-char id'
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[\"AAAAAAA\"]}"  '7-char id'
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[\"AAAAAAAA\"]}" '8-char id'
# leg 3: the shipped validateStageId rejected NOTHING (strpos(...) < 0 is never true), so a
# dashed id passed end to end on the old server: "AA-AA-" is 6 BYTES, so leg 2 let it through
# (measured: phpStrLen("AA-AA-") = 6) and only the never-firing content test could stop it.
# The port implements the author's INTENT (see A11), so this body is the one place the port is
# stricter than what actually ran: 200 on PHP 7.4.33 / 8.3.37, 400 here.
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[\"AA-AA-\"]}" 'dashed id: PHP accepted it, A11 rejects it'
# leg 4: the 8-row bound lives HERE, not in validateState (measured: validateState(7 rows) is
# true); zero / seven / nine rows and a scalar state.state are all 400 on every PHP major
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8]},\"history\":[\"AAAAAA\"]}" 'seven rows'
# The bracketing below is load-bearing: $S8 already carries the outer [ ], so the
# one-clone-per-row form {"state":{"state":$S8,$R8}} is UNPARSABLE JSON (measured: 400 on 7.4,
# and a count() TypeError 500 on 8.0+ - i.e. it tests leg 1, not leg 4). A real nine-row board
# is [$S8,$R8]: leg 4 rejects it, measured 400 on 7.4.33 / 8.0.30 / 8.1.34 / 8.3.37.
assert_up 400 "{\"state\":{\"state\":[$S8,$R8]},\"history\":[\"AAAAAA\"]}"                       'nine rows'
assert_up 400 "{\"state\":{\"state\":[]},\"history\":[\"AAAAAA\"]}"                             'zero rows'
assert_up 400 "{\"state\":{\"state\":5},\"history\":[\"AAAAAA\"]}"                              'scalar state.state'
# leg 5: validateState's own tests, in its own order (cells per row, the CUMULATIVE 64-cell cap,
# then type / coords / id). A row that is a scalar or null iterates zero cells in PHP's inner
# foreach, so that body is a 200 and must not be "fixed"; a null or property-less cell is a 400.
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[$C,$C,$C,$C,$C,$C,$C,$C,$C]]},\"history\":[\"AAAAAA\"]}" 'nine cells in one row'
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[$C,$C,$C,$C,$C,$C,$C,{\"type\":\"rook-white\",\"coords\":\"a1\",\"id\":\"ABCD\"}]]},\"history\":[\"AAAAAA\"]}" 'cell id of 4 chars'
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[$C,$C,$C,$C,$C,$C,$C,{\"type\":\"nope\",\"coords\":\"a1\",\"id\":\"ABCDE\"}]]},\"history\":[\"AAAAAA\"]}" 'cell type outside TYPES'
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[$C,$C,$C,$C,$C,$C,$C,{\"type\":\"rook-white\",\"coords\":\"z9\",\"id\":\"ABCDE\"}]]},\"history\":[\"AAAAAA\"]}" 'cell coords outside SQUARES'
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[null]]},\"history\":[\"AAAAAA\"]}" 'null cell'
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[{}]]},\"history\":[\"AAAAAA\"]}"   'property-less cell'
assert_up 200 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,\"abc\"]},\"history\":[\"AAAAAA\"]}" 'scalar row (PHP iterated zero cells)'
# The client's own empty square, with all seven Piece fields as piece.ts:5-24 makes them and the
# real 5-char makeId(5) id: rejected by the TYPE test ("" is not in $TYPES, which util.php:21 runs
# BEFORE the id test), so a board straight off `new Matrix()` (matrix.ts:27) is not a valid upload.
# Measured 400 on 7.4.33 and 8.3.37, attributed to the type test by running the shipped
# validateState.
E='{"type":"","coords":"","selected":false,"targeted":false,"color":"","id":"ABCDE","unMoved":true}'
E8="[$E,$E,$E,$E,$E,$E,$E,$E]"
assert_up 400 "{\"state\":{\"state\":[$E8,$E8,$E8,$E8,$E8,$E8,$E8,$E8]},\"history\":[\"AAAAAA\"]}" 'the client empty square (new Matrix): type "" is not in TYPES'
assert_up 400 "{\"state\":{\"state\":[$R8,$R8,$R8,$R8,$R8,$R8,$R8,[$C,$C,$C,$C,$C,$C,$C,{\"type\":\"rook-white\",\"coords\":\"a1\",\"id\":\"\"}]]},\"history\":[\"AAAAAA\"]}" 'a valid piece carrying an empty id: strlen("") != 5'
# an unparsable body and a bodyless POST: req.body stays "" for the latter, JSON.parse("")
# throws, and PHP answered 400 for both shapes (json_decode gave null, count() gave 0).
[ "$(docker exec newchess curl -s -o /dev/null -w '%{http_code}' -X POST -d 'not json' 'http://127.0.0.1/listener.php?op=upload')" = 400 ] || bad "unparsable upload must be 400"
[ "$(docker exec newchess curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data-binary @/dev/null 'http://127.0.0.1/listener.php?op=upload')" = 400 ] \
  || bad "bodyless POST must be 400 (JSON.parse of an empty string throws)"
# The 2 MB ceiling, measured AT THE BYTE. limit:"2mb" is 2 097 152 B; a body past it raises
# err.type === "entity.too.large" (err.status 413), which Express's default handler answers as
# 413 - a status this contract does not know. Four VALID 8x8 bodies are written to exact byte
# lengths by absorbing the remaining bytes in one inert extra key on one cell (neither validator
# looks at it, so the board stays valid and history stays one entry), each to its own file inside
# the container so the request carries real bytes, not argv: 2 094 742 and 2 097 152 must be 200,
# 2 097 153 and 2 163 043 must be 400 through the router's error-mapping middleware (measured 413
# without such middleware).
docker exec newchess node -e '
const rows = () => Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => ({ type: "rook-white", coords: "a1", id: "ABCDE" })));
// an inert extra key on one cell absorbs the remaining bytes: neither validator looks at it, so
// the board stays a valid 8x8 and history stays one 6-char entry. The key costs 9 bytes of its
// own (,"pad":" plus the closing quote), which the pad length must NOT count - measured base
// 3 194 B.
const PAD_OVERHEAD = ",\"pad\":\"".length + 1;
const body = (pad) => { const r = rows(); if (pad > 0) r[7][7].pad = "P".repeat(pad); return JSON.stringify({ state: { state: r }, history: ["AAAAAA"] }); };
const base = Buffer.byteLength(body(0));
for (const T of [2094742, 2097152, 2097153, 2163043]) {
  const s = body(T - base - PAD_OVERHEAD);
  const back = JSON.parse(s);
  if (Buffer.byteLength(s) !== T || back.state.state.length !== 8 || back.state.state[0].length !== 8 ||
      back.history[0] !== "AAAAAA" || Buffer.byteLength(back.history[0]) !== 6) { console.error(`bad fixture at ${T}: got ${Buffer.byteLength(s)}`); process.exit(1); }
  require("node:fs").writeFileSync(`/tmp/sz-${T}.json`, s);
}
console.log("four exact-size valid fixtures written");' \
  || bad "exact-size boundary fixtures must be built and stay valid"
for T in 2094742 2097152; do
  [ "$(docker exec newchess sh -c 'curl -s -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" --data-binary @/tmp/sz-'"$T"'.json "http://127.0.0.1/listener.php?op=upload"')" = 200 ] \
    || bad "upload of $T B (at or under the 2 097 152 B limit) must be 200"
done
for T in 2097153 2163043; do
  [ "$(docker exec newchess sh -c 'curl -s -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" --data-binary @/tmp/sz-'"$T"'.json "http://127.0.0.1/listener.php?op=upload"')" = 400 ] \
    || bad "upload of $T B (past the limit) must be 400 via the router's error mapping, not 413"
done
# The matcher OPTION is load-bearing, and these POSTs are what tell `type: () => true` from
# `type: "*/*"`. A VALID 8x8 board with a 6-char last entry, posted with its Content-Type
# SUPPRESSED (`-H 'Content-Type:'` makes curl DELETE the header) or present-but-EMPTY
# (`-H 'Content-Type;'` sends `Content-Type: ""`), answers 200 only under the predicate; under
# "*/*" body-parser skips the body, req.body stays {}, JSON.parse of "[object Object]" throws
# and the answer is 400. Measured on express 4.22.1 / body-parser 1.20.4 and 4.22.3 / 1.20.9,
# both arms behind the same five-leg validation. The client's own application/json upload is the
# case the two options AGREE on, which is why the running game never exposed the difference.
# `-H` and its value are passed as separate words all the way down (the helper hands them to
# `sh -c` inside the container, which passes them to `curl` through "$@"): squashing
# `-H Content-Type: application/json` into one word and letting the outer shell split it leaves
# `application/json` as a stray positional argument and silently measures something else.
docker exec newchess node -e '
const rows = Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => ({ type: "rook-white", coords: "a1", id: "ABCDE" })));
require("node:fs").writeFileSync("/tmp/valid8x8.json", JSON.stringify({ state: { state: rows }, history: ["AAAAAA"] }));' \
  || bad "content-type fixture must be written"
ctpost() { docker exec newchess sh -c 'curl -s -o /dev/null -w "%{http_code}" -X POST "$@" --data-binary @/tmp/valid8x8.json "http://127.0.0.1/listener.php?op=upload"' sh "$@"; }
for HDR in '' 'Content-Type:' 'Content-Type;' 'Content-Type: application/json' \
           'Content-Type: application/x-www-form-urlencoded' 'Content-Type: text/plain' \
           'Content-Type: application/octet-stream'; do
  if [ -z "$HDR" ]; then CODE="$(ctpost)"; else CODE="$(ctpost -H "$HDR")"; fi
  [ "$CODE" = 200 ] \
    || bad "valid upload must be 200 for [${HDR:-no Content-Type header}] (the matcher must be type: () => true, not the wildcard)"
done
# and the op writes NOTHING, whatever it accepted - counted through the container's own sqlite:
rows_before=$(docker exec newchess node --disable-warning=ExperimentalWarning -e '
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync("/data/game.db", { readOnly: true });
console.log(`${d.prepare("select count(*) c from board").get().c}|${d.prepare("select count(*) c from boarddetail").get().c}`);')
assert_up 200 "{\"state\":{\"state\":$S8},\"history\":[\"ZZZZZZ\"]}" 'valid upload (the counted one)'
assert_up 400 "{\"state\":{\"state\":$S8},\"history\":[\"ZZZZZZ\",\"ZZZZZZ\",\"xx\"]}" 'and a rejected one'
rows_after=$(docker exec newchess node --disable-warning=ExperimentalWarning -e '
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync("/data/game.db", { readOnly: true });
console.log(`${d.prepare("select count(*) c from board").get().c}|${d.prepare("select count(*) c from boarddetail").get().c}`);')
[ "$rows_after" = "$rows_before" ] || bad "op=upload must write nothing to the DB ($rows_before -> $rows_after)"

# 7. the public path: reverse proxy -> wg0 -> container
HOST=$(sed -n 's/^CHESS_HOST=//p' .env)
PUB="https://${HOST}"
for u in / /index.html /index.js /about.php /css/style.css /img/tileset_1024.png /favicon.ico /health; do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$PUB$u")" = 200 ] || bad "public $u"
done
[[ "$(curl -s "$PUB/listener.php?op=current")" =~ ^[A-Za-z0-9]{6}$ ]] || bad "public op=current body"
[ "$(curl -s -D- -o /dev/null "$PUB/listener.php?op=current" | grep -ci 'cache-control: no-cache')" = 1 ] || bad "no-cache header over the proxy"
[ "$(curl -s "$PUB/" | grep -c '<title>Play Chess</title>')" = 1 ] || bad "index.html served at / (the string is on two lines of the shipped page: meta description and title)"
[ "$(curl -s -o /dev/null -w '%{url_effective}' -L "$PUB/" | grep -c '^https://')" = 1 ] || bad ":80 -> :443 redirect"

# 8. the invariant the transaction exists for. The chain has no parent column: each new board
#    row is simply the row with the highest id, and a move is accepted only if its fromStageId
#    is that row's stageId. PHP ran the head SELECT, the UPDATE and the INSERT with no
#    transaction on one mysqli handle per request, so N racing moves could all read the SAME
#    head and all append - N rows claiming to be the next version, only one of them the chain.
#    20 concurrent moves off one head must answer 204 exactly once, 409 nineteen times, and
#    leave exactly ONE row of the 20 proposed children in the DB.
RHEAD=$(body 'http://127.0.0.1/listener.php?op=current')
docker exec newchess node -e '
const [head] = process.argv.slice(1);
const kids = Array.from({ length: 20 }, (_, i) => "Q" + String(i).padStart(5, "0"));
const codes = [];
Promise.all(kids.map((to) =>
  fetch(`http://127.0.0.1/listener.php?op=move&fromStageId=${head}&toStageId=${to}&to=e5&type=pawn-white&from=e7&from2=&ranks=`)
    .then((r) => codes.push(r.status)))).then(async () => {
  const wins = codes.filter((c) => c === 204).length;
  const clashes = codes.filter((c) => c === 409).length;
  if (wins !== 1) throw new Error(`${wins} moves answered 204, want exactly 1 (${codes.join(",")})`);
  if (clashes !== 19) throw new Error(`${clashes} answered 409, want 19 (${codes.join(",")})`);
  const board = await (await fetch("http://127.0.0.1/listener.php?op=board")).json();
  if (!kids.includes(board.stageId)) throw new Error("the head is not one of the proposed children");
  const { DatabaseSync } = require("node:sqlite");
  const d = new DatabaseSync("/data/game.db", { readOnly: true });
  const marks = kids.map(() => "?").join(",");
  const rows = d.prepare("select count(*) c from board where stageId in (" + marks + ")").get(...kids).c;
  const detail = d.prepare("select count(*) c from boarddetail where stageId in (" + marks + ")").get(...kids).c;
  d.close();
  if (rows !== 1) throw new Error(`${rows} of the 20 proposed children are in board: the chain forked`);
  if (detail !== 1) throw new Error(`${detail} boarddetail rows for the contested move, want 1`);
  console.log("one 204, 19 x 409, one child row, one detail row");
});' "$RHEAD" \
  && ok "20 concurrent moves off one head: one winner, no fork" || bad "concurrent moves forked the version chain"
echo ALL PASS
