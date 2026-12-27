# newchess

A chess server where **the server owns the rules** and **the code is the
identity**. There are no accounts, no cookies and almost no client storage: a
table is opened by a code, every command is validated by the server's rules
engine, and every board a browser shows is a projection the server folded out of
an append-only event log. A one-off game is a series of length 1, so "game" and
"match" are one object with one code path.

- A **Table** has two seats, a series format (`single`, `bestOf`, `playN`), a
  sides rule (`alternate`, `random`, `fixed`), optional clocks - a bank, a per-move
  deadline, or both - and the codes that open it. A move left longer than its
  deadline loses the game and nothing else expires, and the spare part of a move's
  budget does not carry into the next move: a carry-over is an increment, and an
  increment is a different game (`docs/spec-gap.md` #14).
- A table may **start from a position you paste**: a FEN the server checks before
  anybody sits down, kept in the `table.created` row so a recording of that series
  opens at the position it was played from, not at the standard one.
- **`chess:dark`** hides information: a seat sees its own pieces and what they can
  reach, and nothing else. A new variant is a registry key plus a vision function,
  not a new platform mechanism - and a log read of a dark game is redacted the same
  way its board is, until the game ends and everybody is served the whole truth
  (`docs/spec-gap.md` #12).
- **`listed`** puts a table on `GET /api/live`: its name, its players, its status
  line and its raw watch code, for anybody, answered by one indexed query with no
  actor resident. The organizer code lists a table, not the seat (#18), and finishing
  the series takes the row off the list in the same commit. The door's strip is the
  headline - the most-watched tables, five of them - and `/tables` is the
  destination: the same page, one pane up, with sort, filter, a search box and
  every fact the row carries (`gameNo`, `hides`, the pace, when a player last
  acted). The status column is written in the same commit as the row that
  describes the phase, so the directory never publishes a stale one.
- A game can be **taken back**: the offer is real now, and an answer appends one
  `game.undone` checkpoint row, so the log still never shrinks - it grows past the
  plies it took back (#13). No thinking time is refunded; time back is an `extend`
  both seats agree to.
- The seat that is away can be **nudged**: one command, one `presence.nudged` row,
  and the row is the whole feature - it is why a seat that comes back in an hour
  still reads that it was asked, in a tab that was shut when the nudge landed.
- **The simple interface.** The advanced features stay, but the doors prioritise the
  common use with all defaults: three big verbs on the door (play a friend, join by
  code, watch live), a `more options` disclosure on the new-table card, an in-game
  action row that shows the advanced buttons always (no disclosure to open), and a `?` hint
  on every non-basic concept. Every raw input has a tool that creates it - paste and
  QR scan on the code box, a typed-move bar whose suggestions come from the server's
  own legal-target list - and the whole page is drivable from a keyboard (focus ring,
  arrows, Enter, Esc, letter shortcuts) or a gamepad (standard mapping: A presses, B
  backs out, X flips, Y types a move, d-pad walks the ring), both over ONE dispatch
  table (`client/src/keys.ts`).
- **`?format=pgn`** renders one finished game's rows as a text file a stranger can
  open. It is a rendering of the log, never a second source of truth, and the file
  says so (#16).
- Codes carry capability and nothing else. `watch` (7 characters) is the public
  door; `invite` (9) sits one person down and dies on the claim; `resume` and
  `organizer` (13) are what you keep. Format, storage and guess odds:
  `docs/protocol.md`.
- Client storage is the session token in `sessionStorage`, plus a per-tab
  watcher delay. No cookies, no `localStorage`, no IndexedDB, no service
  worker, no analytics ID.
- A session token proves possession only. It never names a code, so no
  credential travels in a URL again; the one code that does appear in a path is
  the watch code, because that one is meant to be shared.
- A second game is a directory, not a code path. `src/games/index.ts` holds the
  registry and the module contract (`init`, `apply`, `view`, `result`, plus `tick`
  for clocks and `fold` for snapshot hydration, plus `hidesInformation`,
  `normalizeStart` and `exportFile`, each absent until a game needs that notion);
  `src/chess/` is the only module today, and it ships two variants: `standard`,
  where nothing is hidden, and `dark`, where nearly everything is. The platform
  knows seats `0` and `1`, never colours.
- The *New table* card never shows an empty table name: it prefills a generated
  two-word name (one entry from each of two 100-word lists), with a *shuffle*
  control, and hands the box over on the first keystroke (`client/src/names.ts`; the
  decision and its reasoning
  are `docs/spec-gap.md` #8). A name is a label the server clamps and never
  deduplicates, so this is a convenience with no authority behind it.
- Legal move dots are a **per-seat** knob: the *New table* card asks separately
  about you and about the other seat, and a seat set up sighted-blind looks at a bare
  board while still being handed the full `legalTargets` list - the withheld thing is
  the map, never the legs (`hints` in `docs/protocol.md`; `hintsShownFor` in
  `client/src/types.ts` gates the paint, `board.ts` still reads the whole list). The
  handicap is stated on the invite preview, and a blind seat is badged on its own row
  in the panel both chairs read - that seat alone would only notice a bare board if it
  already knew what it was missing.
- The auto player has four personalities - `blind`, `greedy`, `cautious`, `flashy` -
  as a ranking over the targets the server offered it (`client/src/personality.ts`).
  `blind`, the option the box preselects, is the uniform-over-legal-targets pick this
  build shipped with until now, so a game recorded at a seed still replays the same.
  A personality may rank only what a target already states (`captures`, `ep`, `castle`,
  `promotes`, and the piece names the PUBLIC board shows at its two squares): it can
  invent no move, and no option claims to prefer a check, because `legalTargets`
  carries no check field.

## Transports

One Express app and one WebSocket server sharing it. The retired
`listener.php?op=...` contract is gone: an unknown path is a `404`, not a `200`
with an empty body.

|route|credential|200 body|
|---|---|---|
|`POST /api/create`|none|a session: token, seat, projection (four codes)|
|`POST /api/resolve`|code in the body|`{preview}`, no claim, no side effect|
|`POST /api/enter`|code in the body|a session; an invite claim mints a Resume|
|`POST /api/cmd/<tableId>`|token in a header|`{ok, seq, events, projection}`|
|`POST /api/hello`|bearer token or body|a session, then a tail per stream|
|`GET /api/health`|none|`{ok, version, actors}`|
|`GET /api/version`|none|`{ok, version, games}`|
|`GET /api/live`|none|the listed tables, newest first, with their watch codes|
|`GET /tables`|none|the app's own page: the directory's destination|
|`GET /w/<watch>`|code in the path|the HTML door, with an `og:title` unfurl|
|`GET /w/<watch>/events`|code in the path|the log range `?from&to`, as JSON or `?format=pgn`, or a file|
|`GET /w/<watch>/view`|code in the path, token optional|that projection folded to `?seq=`, as the bearer sees it|
|`GET /w/<watch>/stream`|code in the path|SSE: one JSON frame per event|
|`WS /api/ws`|first frame body|a `session` frame, then one frame per event|
|anything else|n/a|`404 {ok:false, code:"unknown_path"}`|

A WebSocket proves itself in the first frame body - `enter {code, name?,
lastSeq?}` or `hello {token, lastSeen}`, the per-stream watermarks being what a
reconnect resumes from - never in the upgrade URL, where a gateway would log
it. A socket that names no principal is answered `unknown_token` and closed; a
frame that is not one JSON object is refused by name and the socket stays open.

**Every credential-carrying request posts it in the body.** A code in a query
string or path lands in the gateway's access log, in browser history and in
`Referer`, which is the exact property this model exists to protect: section 7
of `verify.sh` reads that log after a whole scripted session and must find none
of the codes the run minted. The door refuses every kind but `watch` in a path,
so the rule is the server's, not the client's good intentions.

Failures are `{ok:false, code, message}` and never echo the request: `enter`'s
body *is* a claim-once credential, so an error page that quoted the request
would put that code in the rendered DOM, in history, and in anything that logs
the page. `src/api.ts` holds one map from failure name to status, so a client
branches on the name and a test asserts the status without guessing: `typo`,
`length` and `alphabet` are 400s, a dead token is 401, `claimed` and
`not_your_seat` are 403, `illegal_move` and `not_your_turn` are 409 (the
answer twenty racing commands get), a code that no longer opens anything is
404, and a rate miss is a uniform 429 `rate_limited`. `docs/protocol.md`
prints the whole map. A body past 256 KB is refused in the same shape, before
it is parsed.

Per-IP token buckets (`X-Forwarded-For` decides the address), one per verb
class, never per table - a per-table lockout lets anybody with a watch link lock
the real player out of their own game:

|class|per minute|burst|
|---|---|---|
|`resolve`|10|5|
|`enter` (and `create`)|20|5|
|`cmd` (and `hello`)|60|20|
|`list` (the live-now list)|30|10|

Cache rules: `no-store` on every `/api/` answer a credential or a table actor stands
behind, success or failure; `no-cache` on the credential-free live-now list, which is
a changing answer with no per-reader difference and so carries no `Vary` either;
`no-cache` on the door, on a fold and on a log range that reaches the head;
`public, max-age=31536000, immutable` on a log range strictly below the head
(the log is append-only, so that range can never change), on a pgn rendering of a
game that has ended (that game can never change again, which is a stronger and
simpler test than where the asked-for range sat), and on `main.<hash>.js`. The
hand-written `index.html`, the css and the tilesets keep static's own short cache:
pinning them would keep serving the page that names the old bundle.

Static is mounted ahead of the routes only so an exact file wins; `/nope` still
404s because the router and the fallthrough follow.

### Commands

`POST /api/cmd/<tableId>` and the WebSocket carry the same objects. Fields may
sit beside `type` or under `body`; `cmdId` may sit either place. Every command
needs a `cmdId` (8-64 id characters, client-generated): a repeat of a committed
`cmdId` returns the stored ack, sets `replayed` and writes nothing, so a client
that lost the ack can resend safely.

|verb|fields|effect|
|---|---|---|
|`move`|`from`, `to`, `promoteTo?`, `san?`, `fide?`, `uci?`, `gameNo?`|one ply; exactly one input form; the module owns legality|
|`resign`|none|ends the game; the other seat wins|
|`propose`|`kind`, `arg?`|opens an offer; lapses at 60 s or on the next move|
|`respond`|`proposalId`, `accept`|answers an open offer|
|`ready`|none|records readiness; the next game starts when both seats are ready|
|`leave`|none|vacates the seat, keeps the table and its codes|
|`rotateCode`|`kind`|a new code for that kind; the old link answers `rotated`|
|`setListed`|`on`|put this table on the live-now list, or take it off; only a session the `organizer` code admitted|
|`nudge`|none|ask the away chair to come back: one row on the table stream, one cooldown per seat|
|`ping`|none|heartbeat: no event, and no slide of the table's expiry|

`propose` kinds are `draw`, `takeback`, `extend`, `shorten`, `swapSides`,
`endSeries`, `rematch` and `abandon`. Seven reach a verdict. `draw` and `takeback` are
judged by the chess module because they change the position it owns; `extend` and
`shorten` are judged there too, because what they change is *this game's* clocks and
the clocks are game state, so the actor's refusal list shrank to `swapSides` alone.
`endSeries` (needs a game in play) and `abandon` (needs no answer but is refused
while the other seat is connected or has been away less than `ABANDON_DAYS`) are the
actor's. `swapSides` is refused for a reason that is not a missing feature: a table's
colours are *derived* - seed plus game number, pinned so a replay reproduces them -
so a mid-series swap is a change to the derivation (`docs/spec-gap.md` #15).
`rematch` has an actor-side answer and IS reachable: the finished-table gate exempts
a rematch offer and its answer on a decided series, so the client's *Rematch* button
has its way in (`docs/protocol.md` §9.1). A player command carries a seat, so a
watcher pressing a piece is refused `not_your_seat` and nothing is written.

## Run it

```bash
cp .env.example .env      # fill in the WG keys, CHESS_HOST, GATEWAY_SSH
npm run build:client      # only after a change under client/
docker compose up -d --build
```

There are **no published host ports**: the container's `:80` is reached only
over its WireGuard tunnel, by the VPS reverse proxy. Debug with
`docker exec newchess curl -s http://127.0.0.1/api/health` - `curl` is installed
in the image precisely because there is no host port to probe, and `ps` is not.
The container runs Node 22 and the host may run something newer: for anything
the suite measures, the container is the truth.

`.env` keys:

|key|meaning|
|---|---|
|`WG_PRIVATE_KEY`|this peer's WireGuard key|
|`WG_ADDRESS`|the address the hub accepts this peer at|
|`WG_PEER_PUBLIC_KEY`|the hub's WireGuard public key|
|`WG_PEER_ALLOWEDIPS`|must name only the hub, as a `/32`|
|`WG_PEER_ENDPOINT`|the hub's tunnel endpoint, `host:port`|
|`WG_PEER_PERSISTENT_KEEPALIVE`|keepalive seconds; 25 holds a NAT pin open|
|`DATABASE_URL`|`file:/data/game.db`, no query string needed|
|`PORT`|the container's HTTP port; 80|
|`CHESS_HOST`|the public host name the gateway checks use|
|`GATEWAY_SSH`|the ssh alias `verify.sh` reads the access log over|
|`CODE_LOOKUPS_KEY`|the HMAC key behind the code lookup index|
|`CODE_SEAL_KEY`|the AES-256-GCM key that seals stored codes|
|`SESSION_IDLE_HOURS`|24: how long a token sits unused before it dies|
|`TABLE_TTL_DAYS`|30: a table's expiry, sliding|
|`ABANDON_DAYS`|7: silence a present seat may claim a series against|
|`TOMBSTONE_DAYS`|90: how long an expired table keeps answering|
|`WATCH_BUFFER_BYTES`|131072: how far behind a watcher may fall|
|`NUDGE_COOLDOWN_SECONDS`|120: how long one seat waits before it may nudge again|

`WG_PEER_ALLOWEDIPS` naming only the hub is not fussiness: the tunnel runs on a
pinned routing table, and a route for a whole mesh or LAN placed there is looked
up there first, so anything the tunnel does not know about - the compose bridge
above all - is dropped instead of sent. Unset `WG_PRIVATE_KEY`,
`WG_PEER_PUBLIC_KEY` and `WG_PEER_ENDPOINT` and the container runs plain on
`:80` with no tunnel, which is what a local run wants.

`CODE_LOOKUPS_KEY` and `CODE_SEAL_KEY` may be left unset: `entrypoint.sh`
generates each one **onto the data volume** (`/data/code-lookups.env`,
`/data/code-seal.env`, mode 600) on first boot and reuses it after, because a
key that changed between boots would retire every code in the database and the
container would come up healthy answering `unknown` for links that worked
yesterday. Rotating either value is therefore a link-destroying event, not a
config tweak: every code minted before it stops resolving. Set them only when
the keys are managed outside the container. `src/codes.ts` treats a missing key
as a startup failure rather than inventing a per-process one.

The values in `.env.example` ARE the defaults, spelled out so an operator sees what
a bare deploy gets: five lifetimes, and `NUDGE_COOLDOWN_SECONDS` default 120 - how
long one seat waits before it may ask the other chair to come back again, which is
not a lifetime but the same kind of decision, judged per seat from the nudge row that
seat already wrote. Changing one is a policy decision, not tuning. A table's expiry
slides only when a **player** acts: a watcher - or an
attacker holding the watch link - cannot keep a table alive, and cannot lock one
out either. Once `expiresAt` passes, the 60 s sweep deletes the table's events,
snapshots, commands, sessions, seats and series rows, leaves the row with
`status: expired`, and **keeps the codes**, so an old link answers `expired`
rather than `unknown`. After `TOMBSTONE_DAYS` the codes go too and the answer
becomes `unknown`.

## The database

SQLite, one file at `/data/game.db` on the named volume `newchess-data` - no DB
service, no credentials, no dependency to wait for. It is never a host bind, so
the `-wal` and `-shm` side files sit on a filesystem SQLite is happy with.

`prisma/schema.prisma` is the schema and `prisma db push` is the migration:
`entrypoint.sh` runs `prisma db push --skip-generate --accept-data-loss` on
every start, in a retry loop, before the tunnel comes up. There is no migration
directory. `--accept-data-loss` means a wrong schema is applied rather than
refused, so `src/db.ts` asserts the shape every query assumes before the first
request is served: WAL on, `busy_timeout >= 5000`, each table's column count,
the indexes the sweep and the per-table code and session lookups rely on, and
the primary keys the credential model depends on (`codes.lookupHmac`,
`sessions.tokenHash`, and `events (streamId, seq)`, which is what makes a seq
collision impossible rather than unlikely). Without those guards a silent push
failure would show up as a move answering "no such table"; with them the
container refuses to start. WAL is something the app applies, not something
`db push` does: a freshly pushed file reports `journal_mode=delete` and stays
there.

|table|what it is|
|---|---|
|`tables`|name, game, variant, format, sides, clocks and the per-move deadline, status, seq, expiry, and the `listed` pair|
|`seats`|two rows per table; a null name is a seat anyone may claim|
|`series`|one row per game: the module state, its stream seq, the result|
|`events`|the append-only log; PK `(streamId, seq)`|
|`snapshots`|a fold checkpoint every 50 events, so a rewind stays cheap|
|`commands`|one row per accepted `cmdId`, holding the exact ack to replay|
|`codes`|every credential, keyed by HMAC, sealed for re-display to its holder|
|`sessions`|token hash, role, seat, code generation, idle window|
|`outbox`|deferred work; M1 writes nothing here|

A stream id is `t:<tableId>` for a table or `g:<tableId>-<gameNo>` for one game
of it; a tableId is 8 canonical base32 characters, so no id ever contains a `-`
and ids stay outside the code space (codes are 7, 9 and 13 characters).

Concurrency, and why it changed. Each table gets an in-memory **actor**
(`src/actors.ts`) whose command queue is a promise chain, so `seq` assignment
and the idempotency lookup are atomic without holding a transaction open across
an ack; idle actors are evicted after 5 minutes. The write is one
`BEGIN IMMEDIATE` transaction, which is what serializes commits (SQLite has no
`SELECT ... FOR UPDATE` to reach for), and it bumps the stream's counter only
`WHERE seq =` the value the actor believed: a writer whose belief is stale
changes 0 rows and is refused instead of appending on top of somebody else's
event. `src/db.ts` builds the connection string itself and always appends
`connection_limit=1`, so this process owns one connection and no request can
pick up a second writer mid-transaction. Measured, and recorded in that file's
comment: a rival INSERT against an open transaction waited 4 136 ms and was
released only by rollback, and under WAL a read issued while a 700 ms
transaction was open waited 551 ms on the capped pool against 0 ms uncapped.
The old PHP server ran its head read and its two writes with no transaction at
all, one handle per request, which is how two racing moves could both append
and fork the version chain; section 8 of `verify.sh` points 20 concurrent
moves at the actor and counts the rows.

Nothing here relies on a schema constraint: every read names its parent, a
table's actor is the only writer for its rows, and `foreign_keys` is left off
deliberately - turning it on later would silently change what sweeping an
expired table deletes.

## Proving it

Two gates, one fast and one end to end.

```bash
npm run build && npm test
docker compose exec -T newchess node --test "test/*.test.js"
bash scripts/verify.sh                          # or: npm run verify
```

`test/*.test.js` is CommonJS on `node:test`, requiring `dist/*` - so `npm run
build` first. It needs no test framework and no dev dependency, which is why the
image copies `test/` and the same suite runs on the Node the app runs on. The
rules file prints `perft 1-4: 20 400 8902 197281`, the counts the plan requires;
section 0 of `verify.sh` greps for that line, because a suite that silently ran
no engine fixture would otherwise still report success.

`bash scripts/verify.sh` is the end-to-end proof against the running stack. It
reads `CHESS_HOST` and `GATEWAY_SSH` from `.env`, names no host itself, reaches
the container with `docker exec newchess curl` (there is no host port), and ends
with `ALL PASS`. A section it cannot run in this environment prints `SKIP` and
says why - never a silent pass.

- **0 unit suite.** The suite on the container's own Node, and the perft line
  printed in its output.
- **1 artifacts.** Every artifact listed in `scripts/bundle-sha256.txt` is
  shipped and hashes as recorded, `index.html` names exactly one hashed
  bundle, the css, tilesets and favicon are present, the copy the image serves
  is byte-identical to the worktree's, and the shipped bundle holds the
  table-name generator the page's *shuffle* button calls - so a client change
  that was never rebuilt cannot ship as a stale bundle that still matches its
  own digest. The same pairing is demanded of every control added since: each
  `#id` in the markup (the two dots boxes, the bot's style dropdown, and everything
  this build added - the takeback and nudge buttons, the start-position and
  move-deadline fields, the pgn link, the list-this-table box, the live-now strip)
  must be named by the bundle that wires it, the css must carry the rule the markup's
  class needs - including the rule that dims a square a dark game has not seen - and
  the build-free client checks (`check:codes`, `check:names`, `check:bot`,
  `check:watch`, `check:focus` - `check:bot` and `check:structure` read the
  shipped bundle) must pass on this tree.
- **2 sqlite.** All the M1 tables exist, WAL is on, and the row counts say the
  app is using them: four codes and two seats per table.
- **3 tunnel.** `wg0` has received traffic, read from machine-format byte
  counters; grepping the human-readable "received" form always fails on a
  healthy tunnel.
- **4 codes.** A new table mints watch, invite, resume and organizer at
  7/9/13/13 check-valid characters; each kind previews as itself; `typo`,
  `length`, `alphabet` and `unknown` are four different answers; a spent
  invite is `claimed`, a replaced one `rotated`, an aged-out table `expired`;
  and a create with no player name is `bad_name` naming *that* field, in the
  server's own words and the shipped bundle's alike (the door answers a blank
  name box locally, so both halves must say the same thing about the same box).
  The dots knob is round-tripped through the BAKED server - `[false,true]`,
  a missing field, `null` and `[false]` each answering the documented pair, the
  handicap reaching the preview, the second chair's projection and the next
  move's ack - and the preview's field list is enumerated name by name, because
  a preview that stopped naming a knob is a surprise spent on a code.
- **5 transport.** The bearer header is the only proof of a session; the 256 KB
  ceiling is refused without echoing the body; an `enter` failure never puts
  the code it was given back on the wire; everything under `/api/` is
  `no-store`; unknown paths 404 and `listener.php` is dead; and the whole
  WebSocket contract, `cmdId` replay included.
- **6 rules.** mate, stalemate, threefold, fiftyMove, resign, agreement and
  timeout each reach their own `game.ended{reason}` over HTTP from a scripted
  move line, each one re-asked with its own `cmdId`.
- **7 public path.** The public host serves the app; the bundle is immutable
  and the css is not; the door unfurls the players with no code in the body;
  only a watch code may appear in a URL; a sealed events range is immutable, a
  head-reaching one is `no-cache` and `?download` is a file; the SSE stream
  replays everything after `Last-Event-ID` and ends with a snapshot naming the
  head; ACME answers before the redirect; the gateway's access log holds none
  of the private codes the run minted; and a replay read over the gateway folds
  as its bearer (seat colour, status sentence) or as the public view without
  one, with `Vary: Authorization` on the answer naming the header it depended on.
- **8 races.** 20 concurrent moves off one head: one `200`, nineteen `409`, one
  `game.move` row, one command row. Two racers on one invite: one claimer and
  one `already claimed`. A week of silence lets the present seat claim the
  series.
- **9 nginx.** The installed gateway conf carries the `$http_upgrade` to
  `$connection_upgrade` map, 3600 s read timeouts on the WebSocket and stream
  locations, buffering off on the stream, the ACME webroot before the 301, and
  passes `nginx -t`.
- **10 dark.** Two seats and a spectator at a `chess:dark` table driven over HTTP:
  the two seats' `board` maps differ on the same position and carry `lit`, the
  spectator's equals the side to move's, the log read answers `redacted: true` with the
  information-bearing fields nulled and flips to whole rows at `game.ended`, the `cmdId`
  record a retry is answered from holds the log's WHOLE rows plus the game they belong to
  on both days - so a replay fogs while that game is secret and answers whole after it,
  byte-for-byte the row the log route serves at the same seq, and writes nothing - and a
  standard table's bytes are unchanged (`lit` absent): the redaction the platform shipped
  and never proved is now proven, and a game that hides information is on the list of
  variants the door offers.
- **11 live now.** `setListed` over HTTP, then `GET /api/live`: the table appears
  with its raw watch code, its players and its line, `?limit=999` comes back clamped
  rather than refused, and finishing the series takes the row out of the list. The
  same list is fetched over the public host, which is the assertion that no gateway
  change was needed: `/api/live` falls under the conf's existing `location /`.
  The row's own facts are gated too - `gameNo`, `hides`, `clocks`, `createdAt` and
  `lastPlayerAt` on a lobby row - and a real best-of-3 is driven to its
  intermission and back, so the column's phase words (`live` -> `intermission` ->
  `live`) and the headline's (`game 1` -> `between games (0-1)` -> `game 2 (0-1)`)
  are proven to move together. `GET /tables` is gated as the app's own page: the
  pane, the controls and the bundle the page names all ship.
- **12 start position.** Create with a pasted FEN, play it to its recorded end,
  download the log and assert the file's `table.created` carries the normalized
  string, then fold the file from that start and assert it reproduces the final
  `posKey`; create the same table with a bad FEN and assert the named refusal.
- **13 export.** Finish a game, fetch `?format=pgn&download`, and assert the file's
  `[Result]` names the winner the `table.finished` row named, its `[TimeControl]`
  is what the game actually ran under, and the JSON export of the same range is
  byte-unchanged - the byte-compatibility claim the feature makes about itself.
- **14 takeback.** A proposed takeback and its answer leave rows `1..k` of the game
  stream byte-identical: the digest of those rows before and after match, the head
  grew by exactly the `game.undone` row, and the board the next fold names is the
  restored one. This is the append-only claim measured instead of asserted.
- **15 pace.** A deadline-only table where one seat plays and the other never moves
  reaches `game.ended{reason:"timeout"}` naming the silent colour, and the
  `table.finished` the mover was acked names that mover as series winner; a
  bank-only table created in the same run still behaves as it did before the
  deadline existed.
- **16 nudge.** Two sockets, one drops so the absence is a log row: the other's
  `nudge` lands as `presence.nudged`, the same seat nudging again inside
  `NUDGE_COOLDOWN_SECONDS` is refused by a sentence naming when that seat last
  nudged and how long a new one waits, and re-entering on the resume code replays
  the nudge - the seat that was asked reads that it was asked, out of the log, in a
  tab that was shut when the nudge landed.
- **17 interface.** The simple-interface round's two-sided gates: every new pane and
  control (`createMore`, `scanPane`, `moveBar`, `helpPane`, the door's
  three verbs, the flip/type-move/history/share/util buttons, the deadline input)
  ships in the page AND in the bundle; the keyboard layer's dispatch names, the
  gamepad's `getGamepads`/`standard` and the `[data-focus]` ring are in the shipped
  bytes; and the container itself is asked - `GET /` 200, the served page names
  exactly the shipped bundle, and the image's own `/app/public` copy carries the
  gamepad code.

## Rebuilding the client bundle

`public/main.<content-hash>.js` is the shipped artifact and is tracked.

```bash
npm run build:client    # or: cd client && npm ci && npm run build
```

It compiles `client/src` with strict modern TypeScript (`target ES2022`,
`module es2020`, LF, no ambient Node types) and minifies it into one file whose
name is a hash of its bytes. `public/index.html` names exactly that file and
`scripts/bundle-sha256.txt` records its sha256, so after changing the client:
rebuild, update the `<script>` reference and the digest line, then rebuild the
image - the image copies `public/` and never compiles `client/`, so a client
change is always a host build first.

The client tree also carries framework-free checks that need no build step and no
test framework. Most of them run against `client/src` straight from source (Node
strips the types on the way in), so they must pass on a tree webpack has never
built: `npm run check:codes` (the code format and the QR encoder, against the
vectors the server suite pins), `npm run check:names` (the table-name generator: the
two 100-word lists, the two-byte index mapping over all 65 536 values
per index, the pair-and-nothing-else shape of a composed name (no digit, no uppercase,
no trailing token, bytes past the four nothing reads), the 10 000 pairings all spelling
distinct names, and the 48-character limit read out of `src/actors.ts` rather than
restated), `npm run check:watch` (the watcher's delay control: an event held by the
delay is not applied early, the release timer applies it exactly once in seq order,
turning the delay off releases everything held, the choice clamps into 0..300 and is
stored per tab, and `main.ts` passes the paint hook `WatchDelay` fires on every queue
change), `npm run check:focus` (the focus cursor's geometry: the board walk reads
the `.sq-row` row structure - not a flat `row * 8 + col` index, which answers the
wrong square after a flip re-lays the elements - and steps visually with a wrap
inside the same plane), and `npm run check:bot` (the auto player's four
personalities: each style's ranking and promotion read against this server's own
SAN/FIDE/UCI spellings, the seeded pick being uniform and consuming exactly one
number per turn so a recorded seed still replays, and every dropdown label in
`index.html` compared with the blurb in `personality.ts` it is built from - the
last comparison reading the SHIPPED bundle, which is what ties these checks to the
bytes a browser gets). Loading the
sources that way means the modules those checks load (`codes.ts`, `qr.ts`, `names.ts`,
`personality.ts`, `watch.ts`) must not import a sibling by a `.js` specifier Node cannot resolve -
`codes.ts`, `qr.ts`, `names.ts` and `personality.ts` are import-free today, and
`names.ts` stayed that way even when it needed the
codes' alphabet for its tag, spelling the alphabet itself with `check-names.mjs`
asserting the two spellings agreed; `watch.ts` imports nothing either. The last of
the four, `npm run check:session`, needs a live server
URL instead of a build, because what it proves is server behaviour the client
assumes.

This replaces the old rule that `public/index.js` had to stay byte-for-byte
identical to the 2023 `webchess2` bundle. That rule was incompatible with the
thing this repository was for: the shipped client owned every rule, and
castling, en passant, verdicts, clocks, repetition, history and replay all had
to be implemented *in it*, which a frozen output cannot contain. What a future
editor gets instead is a digest and a suite: section 1 fails if the shipped
bundle disagrees with the recorded digest or if `index.html` names anything
else, and section 0 fails if the rules stop producing the published perft
counts. A faithful rebuild hashes the same because its input is pinned: the
client tree's own `package-lock.json`, `typescript` pinned 5.0.4, and LF
sources (`client/**` is marked `-text` in `.gitattributes`, so git does no EOL
conversion on checkout and the digest of a given source tree does not depend on
the platform it was cloned on).

Two dependency trees, because there are two builds. The root tree is the
server, installed twice - once to compile `src/` and once, with `--omit=dev`,
in the image's runtime stage: Express, `ws`, `dotenv`, `prisma` and
`@prisma/client` both pinned 6.19.3, and `typescript` `^5.7.3` (the lockfile
resolves 5.9.3) for `tsc -p tsconfig.json`. The client tree is webpack 5 and
its CLI, `typescript` pinned 5.0.4, and `qrcode` as a devDependency used only
to capture reference matrices for the hand-rolled encoder in
`client/src/qr.ts`. Nothing installs that tree inside the image, which only
copies the finished bundle.
Neither tree holds jQuery, RxJS or axios any more: the transports are `fetch`,
`WebSocket` and `EventSource`, and `display.ts` paints squares with
`getElementById` and `classList`, so webpack's `ProvidePlugin` is gone and the
bundle is the tree and nothing else. `npm install` in the client tree drifts
webpack and changes the digest; `npm ci` does not.

## Deployment shape

One container (`newchess-app:latest`: Node 22, Express, the built client,
Prisma, wireguard tools, listening on `:80`), `restart: unless-stopped`, no
published ports, `NET_ADMIN` and `net.ipv4.conf.all.src_valid_mark=1` for the
tunnel's fwmark policy routing, its SQLite file on the named volume, and
json-file logs capped at three files of 10 MB. `entrypoint.sh` does its work in
a deliberate order: read or generate the two code keys, push the schema (retry
loop, 10 attempts), and only then bring up `wg0` - a DB failure must not leave
a dead tunnel behind, and nothing can answer a code before the keys exist. The
container is the WireGuard peer the hub accepts at `.env`'s `WG_ADDRESS`, and
`wireguard/` plus `deploy/` hold the templates it and the gateway fill in.

`deploy/nginx-game.conf.template` is the reverse proxy for the host named in
`.env`, with `__CHESS_HOST__` and `__WG_APP_ADDRESS__` filled at deploy time. It
carries `map $http_upgrade $connection_upgrade`, an exact `location = /api/ws`
with 3600 s read and send timeouts (a quiet table is quiet on the wire; keeping
it warm is the client's job, and 60 s would cut a long think mid-game), a stream
location with `proxy_buffering off` (SSE is a stream of small frames, and with
buffering on a watcher sees lag and calls it slow), a 256k body ceiling matching
the app's, HSTS / `X-Frame-Options` / `nosniff`, and the ACME webroot location
**before** the `:80 -> :443` 301. That order is what the certificate renewal
depends on: this host renews with a plain webroot authenticator rather than the
nginx plugin, so nothing injects a location for it and a lost line is a silent
failure 60 days out. Section 7 of `verify.sh` places a real token under
`.well-known/` and fetches it over both HTTP and HTTPS rather than trusting
the conf.

Tracked files carry no hostname, IP or secret value; those live only in `.env`,
and the templates carry `__TOKENS__`. On the VPS: install the conf as
`/etc/nginx/conf.d/<host>.conf`, `nginx -t`, reload, and check the renewal
authenticator before and after.

Deploy = build the tree, commit, `docker compose up -d --build`, then
`bash scripts/verify.sh`. Roll back with `git revert` and the same rebuild: the
event log is append-only, so the previous image reads the same tables except any
it never knew about. The poll-era chain was archived out of the volume by
`bash scripts/archive-chain.sh`, which checkpoints `game.db`, copies it to
`archive/game-<utc>.db` outside the volume, prints the digest and the two lines
that would put it back, and empties the volume - run it before the first
new-schema container starts, because `--accept-data-loss` means the cutover
otherwise drops the old tables at boot with nothing left to prove what it
dropped.

## Where the design lives

- `docs/protocol.md` - the normative reference: the code format and its
  check-symbol properties, the pinned encoder/HMAC/seal vectors, the route and
  command tables, the event catalog, the three meanings of `seq`, rate limits
  and the lifetime knobs.
- `docs/table-spec.md` - the Table model: two seats, series formats, the three
  quick-match codes, and the front door.
- `docs/tournament-spec.md` - the bracket layer M2 builds on: Entrant, Match,
  Organizer, formats, paces, the organizer console and webhooks.
- `docs/feature-specs.md` - the spec this build implements: the seven features
  (dark chess, `listed` and the live-now list, a pasted start position, the pgn
  export, takeback, a per-move deadline with real `extend`/`shorten`, the nudge),
  each with its wire shape, its copy and the decisions inside it.
- `docs/spec-gap.md` - where the implementation deviates from those specs,
  and each open question with the default it took.
- `public/about.html` - the feature tiers, and the page that links the docs above.
