# newchess protocol

The normative reference for what goes over the wire and what a credential is.
Every line here was checked against the code (`src/codes.ts`, `src/api.ts`,
`src/actors.ts`, `src/store.ts`, `src/chess/module.ts`) or measured against a
scratch server run for this document; the tables in plan sections 3 and 4 are
the design source. Where the code and the design differ, the code is described
and the gap is listed at the end rather than smoothed over.

No host name, IP or secret value appears here. `CODE_LOOKUPS_KEY`,
`CODE_SEAL_KEY` and friends are named as `.env` keys, never as values.

## 1. Code format

Alphabet: Crockford base32, `0123456789ABCDEFGHJKMNPQRSTVWXYZ` - no `I`, `L`,
`O` or `U`, so a code read aloud or copied from a screenshot cannot silently
become a different code.

Input rules (`normCode`): case-insensitive; `-`, space, tab and newline are
separators and are dropped; `O` folds to `0`, `I` and `L` fold to `1`. Any
other character is *left in*, because the front door runs `normCode` before it
asks the server anything and "which character is wrong" is a different answer
from "how long is it". `@`, `#` and `!` therefore survive into the verdict as
an `alphabet` failure, not a `length` one.

A code is data characters plus one check character. Length is fixed per kind:

|kind|data chars|total|grouping|entropy|
|---|---|---|---|---|
|`watch`|6|7|4+3|30 bits|
|`join` / `invite`|8|9|4+4+1|40 bits|
|`resume` / `entrant` / `organizer`|12|13|4+4+4+1|60 bits|

Every kind's entropy is `5 * data chars` exactly, so the characters carry the
entropy with no packing slack. Generation (`encodeCode`) draws
`ceil(bits/8)` CSPRNG bytes, masks to `bits`, emits the data symbols
most-significant-first and appends the check character. Extra input bytes are
ignored; too few is a `RangeError`, not a shorter code.

Display grouping (`groupCode`) is naive 4-character chunks from the left with
the remainder last, which is the format the specs' examples use and puts the
check character last either way.

### The check character

```
v(c)      = the index of c in ALPHABET
acc(data) = (SUM over i of v(data[i]) * (2*i + 1)) mod 32
check     = ALPHABET[acc(data)]
```

Accumulation runs left to right over the data characters only; the check
character is compared, never folded into the sum.

### What the check character buys

Both properties are proven by exhaustive enumeration of the deciding
`32 x 32` pair spaces, not sampled, and both are asserted as exact fractions in
`test/codes.test.js`. The fractions below were re-derived in this session by
enumerating them again against the compiled module; they are the ones in
`src/codes.ts`'s header comment.

- **A single-symbol substitution is never accepted.** Any change to a data
  symbol moves `acc` by a nonzero amount, and changing the check character
  alone can never match because the data (hence the required check) is
  untouched. Enumerated over all six kinds: 0 accepted of 1984 edits, which is
  the same property at the plan's scale of 5000 codes per kind (6 510 000
  edits, 0 misses).
- **An adjacent transposition is caught except in a describable residue
  class.** Swapping positions `i-1` and `i` wholly inside the data changes
  `acc` by `-2*dv`, where `dv` is the two symbols' index difference, so it is
  missed exactly when `2*dv = 0 (mod 32)`, i.e. `dv` in `{0, 16}`: **32 of the
  992 non-identical pairs at every interior site, for every kind** (5 sites in
  a `watch` code, 7 in `join`/`invite`, 11 in the 60-bit kinds). Swapping the
  **last data character with the check character** is missed exactly when
  `dv = 0 (mod 32 / gcd(2n, 32))`, `n` being the data length: multiples of 8
  for `watch`, any even difference for `join`/`invite`, multiples of 4 for
  `resume`/`entrant`/`organizer` - **96/992 (`watch`), 480/992
  (`join`/`invite`), 224/992 (the 60-bit kinds)**. Over all swap sites of a
  whole code, excluding the identical-symbol no-op the sweeps skip too:
  **256/5952 = 4.30 % (`watch`), 704/7936 = 8.87 % (`join`/`invite`), 576/11904
  = 4.84 % (`resume` family)**.

The odd multipliers are the whole point of weighting: a position-free sum
catches every substitution just as well but catches *no* interior transposition
(its accumulator is unchanged by any swap), so the weights buy the transposition
class while keeping the substitution property.

Consequence for a user, spelled out because it is the front door's job: a code
whose check character does not match is reported as `typo` ("one character in
that code is wrong, so it is a typo rather than a missing table") and *no
request about that table is made*. A wrong length is `length`, and an
out-of-alphabet character is `alphabet`.

### Vectors

These are plan section 3's vectors, re-computed against the compiled module in
this session and identical to it. `test/codes.test.js` pins all three sets
(canonical strings, HMACs, seals) and `client/scripts/check-codes.mjs` pins the
canonical vectors plus the detection properties, by enumeration, with no build
step and no test framework.

```
norm("k7m2-q9x") = K7M2Q9X        A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
fixture (kind, value) -> canonical
  watch 0                  -> 0000-000              canon 0000000
  watch 1                  -> 0000-01B              canon 000001B
  watch 2^30-1 = 1073741823-> ZZZZ-ZZW              canon ZZZZZZW
  invite 0                 -> 0000-0000-0           canon 000000000
  invite 1                 -> 0000-0001-F           canon 00000001F
  invite 2^40-1            -> ZZZZ-ZZZZ-0           canon ZZZZZZZZ0
  resume 0                 -> 0000-0000-0000-0      canon 0000000000000
  resume 1                 -> 0000-0000-0001-Q      canon 000000000001Q
  resume 2^60-1            -> ZZZZ-ZZZZ-ZZZZ-G      canon ZZZZZZZZZZZZG
  organizer 2^60-1         -> ZZZZ-ZZZZ-ZZZZ-G      (same as resume)
lookups, HMAC-SHA256, key = hex 000102...1f (32 bytes), message = canonical, no hyphens:
  0000000      be6c2aa581170feb9cee94723f0cf43625d0d773c68ffd0a6d029c9f13334507
  000001B      00f9eef0c8f4cdc1d0452341590327fc7a136d1741f4bd791d5b3cb8a89dfa07
  ZZZZZZW      0480f19e5bbfd234117f3cc730757c45440a5db4e0c913656970b561fa2258fa
  000000000    127cb51337da882832d6cc19a9f5a304ce558175a864558ff81bb82dc2765a85
  ZZZZZZZZ0    1527d26c3f4283422c7f23374abde7aeebc2f38f988bea7ffb047c4b8b80925a
  0000000000000 bdc36016ac0f6c12cc719b92413bb86416771385e91bd90b735df358cd675727
  000000000001Q 66ea1fa006b2e9423e71c12c2582ece5352e532d5c0b838e3e3b5b2950e5ce65
  ZZZZZZZZZZZZG 14eb8879edfa66053d29a5c8b61f2b4c96d657865f853053588b0508f54d0726
seal: AES-256-GCM, key as above, IV = 00*11 01 (12 bytes), AAD none, plaintext = canonical,
      stored as base64url( iv(12) | tag(16) | ciphertext ):
  0000000      AAAAAAAAAAAAAAABCF2EklSn_erw1rBi_2KOuCXmj8x0xAA
  ZZZZZZZZ0    AAAAAAAAAAAAAAAB9fPWDlQ6-Bwm4BM-qDV0tU-M5aYermpEPg
  ZZZZZZZZZZZZG AAAAAAAAAAAAAAAB2O29_5Yew99xs0REAEJ-h0-M5aYermpEVHQLY6s
```

`join:0` canonicalizes identically to `invite:0` and shares its HMAC: the lookup
key is the canonical string alone and `kind` lives in the row, so
`codes.lookupHmac` stays one primary key. `resume`, `entrant` and `organizer`
are one 13-character family for the same reason.

The specs' illustrative examples (`K7M2-Q9X`, `H4TP-D7R2-W`,
`M9XQ-3TKF-72ZD-A`, `R5WD-8NHC-X2VG-4`) have the right alphabet and a length
some code family uses, but they **fail the check** - both specs say so - so a
door, `resolve` or `enter` against any of them answers `typo`
(`why: "check"`), never `length` and never `unknown`. The same bodies with the
correct check character do verify: `K7M2-Q9C`, `H4TP-D7R2-H`,
`M9XQ-3TKF-72ZD-5`, `R5WD-8NHC-X2VG-8`. Measured with `decodeCode`,
`decodeAnyCode` and `checkChar` against the compiled module.

### Table ids

A `tableId` is 8 base32 characters built by the same machinery with the check
character omitted (`rawBase32(40 bytes masked to 40 bits)`), so it never
contains `-` and never carries a `U`/`I`/`L`/`O` surprise for someone reading
it back. 8 characters is nobody's code family, so an id can never resolve as a
code. A `tableId` is case-**sensitive**: `actorForTable` requires
`^[0-9A-Z]{8}$`, so `/api/cmd/<lowercase>` is `unknown_table`, while a *code*
in a path is case-insensitive like all code input.

## 2. How a credential is stored

```
lookupHmac = HMAC-SHA256(CODE_LOOKUPS_KEY, canonical)   -- primary key of codes
sealedCode = AES-256-GCM(CODE_SEAL_KEY, 12-byte random IV, canonical)
```

Stored as `base64url(iv | tag | ciphertext)`; the ciphertext alone is never
written. A DB leak therefore yields neither the codes nor the seat assignments:
the index is keyed by a keyed HMAC, and the display copy is encrypted under a
second key. `test/codes.test.js` also asserts the lookup key does not appear
inside its own output, so a leaked row cannot be reversed into its code.

`CODE_LOOKUPS_KEY` and `CODE_SEAL_KEY` are 32-byte hex, read once at startup by
`loadCodeKeys`; a missing key stops the process rather than becoming a
per-process random key, because codes minted before a restart would otherwise
stop resolving. `entrypoint.sh` generates each missing key onto the data volume
on first boot and reuses it after. An externally supplied key is also persisted
to its volume file, so a later container can reuse it. Rotating the lookup key
makes old codes unresolvable. Rotating only the seal key leaves lookup
resolvable but makes stored display copies unreadable.

A live session can re-reveal its own code: the server decrypts `sealedCode` on
request, for the principal that holds it, and only in that principal's
projection (`codesFor`) or entry response. A leak of one principal's projection
leaks that principal's codes and nobody else's.

Rotating a code (`rotateCode`, one of the `cmd` verbs) mints a new code of the
same kind, retires the old row, and bumps a `generation`:

- `resume` / `organizer` - the holder's own rotation, the only one that is a
  theft response: the seat's generation goes up and every session admitted
  under the old generation answers `expired_token` ("that seat's code has been
  rotated"), which is why a dead tab is not answered `unknown_token`. Its
  sockets are sent `session.taken` with `payload.rotated`.
- `invite` - reissue by the *sharer* only (the row's `seat` names the seat up
  for claim, so the holder is the other seat); the claimer, who has already
  spent it, is refused `not_your_seat`.
- `watch` - either seated player may reprint it; watcher sessions survive on
  purpose, because the credential at risk was the link and a token never
  travels in a URL. The old door, its log, its view and its stream all answer
  `rotated` (404) from then on, so a bookmarked old link stops being read.

Resume and organizer rotations are reusable (`maxUses: 0`), as is watch rotation;
invite and join replacements remain single-use (`maxUses: 1`). A rotation's
replacement is returned in `.projection.rotated` and stored in the settled ack for
idempotent replay. Only watch rotation includes `grouped` in the public
`code.rotated` event; private replacements do not leak into that payload.

A retired row admits nobody: a spend-once row that used up its claim answers
`claimed`, a rotated `join`/`invite` answers `revoked`, a rotated
`watch`/`resume`/`organizer` answers `rotated`. Those three are deliberately
distinct - "somebody else got there first", "the sharer pulled the link", and
"a new link was issued for the one you are holding" are different advice.

## 3. Entry and commands

### Routes

`express.static` is mounted **before** the router, so an exact file in `public/`
wins and `/nope` still 404s (`unknown_path`); the retired `GET
/listener.php?op=...` is a 404 by design, not a compatibility shim.

A `create` response is a session-shaped response (`token`, `role`, `seat`,
`tableId`, `generation`, `seq`, `projection`, `tails`, `replay`, `code`,
`groupedCode`) plus `tableId`. It is the one body that may carry no code, and
it is rate-limited in the `enter` class.

|route|body|
|---|---|
|`POST /api/create`|`{game,variant,format,seriesLen?,sides?,`|
||`clock?,name,tableName?,hints?,start?}` -|
||makes a table and seats the creator at|
||seat 0|
|`POST /api/resolve`|`{code}` - side-effect-free preview|
|`POST /api/enter`|`{code,name?,lastSeq?}` - the only route|
||body carrying a code|
|`POST /api/hello`|`{token,tableId,streams?,lastSeen?}`|
|`POST /api/cmd/<tableId>`|see "Commands" below|

`POST /api/cmd/<tableId>` needs `Authorization: Bearer <sessionToken>`, and
`POST /api/enter` is the only place any code is ever spent.

`GET /api/health` -> `{ok,version,actors}`; `GET /api/version` ->
`{ok,version,games:[{id,variants}]}` (`version` is `dev` unless the container
bakes `APP_VERSION`).

`GET /api/live[?limit]` -> `{ok,limit,tables:[{…}]}`: the live-now directory,
the one read on this server that asks for **no credential** and names tables the
reader has never met (§7 states why that is safe, and `setListed` below states
who puts a table on it). `limit` is clamped rather than refused - default 20,
max 50, no error for `?limit=999` - and the answer carries `no-cache` with **no**
`Vary`, because every reader of one URL gets the same bytes.

Each row is the table's own facts, stated so a reader can choose rather than
parse: `watch` (the click), `name`, `status` (`lobby`/`live`/`intermission` -
the column's own phase words, written in the same commit as the row that
describes the phase), `gameNo` (which game of the series is in play; 0 for a
lobby's first game), `game`, `variant`, `hides` (the module's answer about the
variant, never a name match), `format`, `seriesLen`, `seatNames`, `line` (the
composed headline), `watchers` (live subscriber count, 0 when no process holds
the table), `listedAt` (the ordering key), `createdAt` and `lastPlayerAt` (the
two instants that make an old listing honest: when the table was made and when
a player last acted on it), `clocks` (`{wMs,bMs,perMoveMs}`; null bank is "no
bank") and `expiresInDays`. No field is a credential and none is a table id.

`GET /tables` serves the app's own page - the same `index.html` the door is,
`no-cache`, no unfurl tags - which is the directory's destination: the page
boots on that path and shows the tables pane, which reads this same route at
the cap. One bundle, one stylesheet, one router; the directory is a face of the
app rather than a second file.

`POST /api/resolve` answers `{ok,preview:{kind,tableId,name,status,game,variant,`
`format,seriesLen,sides,clocks,hints,start,hides,listed,seat,seatNames,myRole,`
`expiresInDays,headline}}` and changes nothing on the table - it is the read a door
runs before it spends anything. Three of those fields exist only because a door
cannot infer them: `start` (does this table open from a pasted position, and what
is it), `hides` (does this variant hide information, i.e. should the door promise
fog at all) and `listed` (is this table on the directory anybody can browse).
`hides` is the MODULE's answer about the variant, never a name match - the
platform keeping its own list of which games mean fog is what the module contract
exists to prevent. `myRole` is what the presented code buys (`player` for an
Invite/Resume/Organizer, `watcher` for a Watch) and `seat` which chair, so a
second tab on an Invite code learns it will be refused before it spends the code.
`start` is the one field in this answer that the hiding rule may null: on a table
whose variant hides information and that has not yet played one game to its last
word, the opening position IS what the board is withholding, and this is the read
a stranger gets before they are seated and before they have earned the fog. The
`null` here is the same null the same reader gets from `table.created` and from
`projection.table.start` (§5). A null `start` is also the ordinary answer for a
table that opens from the standard start, which has no opening to withhold.

Reads, all keyed by a **watch** code in the path - the one credential allowed
in a URL, because it is public and shareable, and what makes chat unfurling
work:

|route|answers|
|---|---|
|`GET /w/<code>`|the HTML door plus `og:` unfurl tags|
|`GET /w/<code>/events?g&from&to[&download]`|a stored range of one stream|
||[&format=json|pgn]: the same rows, or one|
||game rendered as a text file (§6)|
|`GET /w/<code>/view?seq&g`|a projection folded to a past seq,|
||in the perspective of whoever bears a token|
|`GET /w/<code>/stream`|SSE for the table stream, or `?g=N` for one game's|

Every other kind in a `/w/` path is refused 400 `bad_command` ("only a watch
code belongs in a link; type the other kind into the door"), so the URL rule is
enforced by the server and not merely by client discipline. The door's
`og:title` names the players and never the code, and the served HTML contains
no copy of the code at all (measured).

`POST /api/create` seats the creator at seat 0 with the name in `name`; a
`mySeat` in the body is not read. `format` falls back to `single` and `sides`
to `alternate` when a value is outside the known set (`single` / `bestOf` /
`playN`, `alternate` / `random` / `fixed`); `seriesLen` is forced to 1 for a
`single` and to at least 1 otherwise. An unknown game or variant is 409
`unknown_variant`. `start` is validated by the module before the table exists (see
below), so a create that pastes an impossible position has made nothing. `name` is the
**player's own** name and is the required one: a create with no `name`, or one the
48-character clamp empties (a name of only spaces), is 400 `bad_name` whose message
names that field - `tableName` is optional and its absence is never an error, so the
refusal must not read as a complaint about the table-name box.

`clock` is `{wMs,bMs,perMoveMs}`: the bank is both-or-neither, at least one of the
three must be present, and each number is bounded (`perMoveMs` 1000..86400000). The
pace is refused 400 at `create` because it decides when a game ends: three modes
fall out of it and each is a real game - banks alone (today's behaviour),
`perMoveMs` alone (correspondence: no bank, a move is due within the budget and
nothing else), or both. The unused part of a move's budget does **not** roll over
into the next move's deadline; an increment is a different game with a different
unfairness profile, and would be its own field with its own argument.

`start` is a FEN string (max 512 bytes) that the **game module** validates: the
platform hands it to `normalizeStart`, stores the canonical string the module
returned in `table.created.start`, and never parses it, exactly as it never parses
a piece name. A bad one is 400 `bad_config` carrying the module's own sentence
(`rank 3 names 61 squares`, `white has 2 kings`, `a pawn on a1 cannot exist`,
`epTarget c3 cannot follow any last move`) - the server refuses the positions a
FEN can spell but chess cannot be, and refuses none of the positions that are
legal but unreachable from the start. The start applies to every game of that
table's series, including a rematch: a best-of-3 whose game 2 silently returned
to the standard start would be about two different games.

Because the position is a fact of the whole SERIES, it is stored on one row: the
normalized string goes into `table.created` (the table stream's seq 1) and the
module's `init` opens from the config key the actor passes down, which is the same
string. A reader's copy of that row may be nulled (§5); the STORED row is never
nulled, so a replay, a takeback-fold and a text export all open on the board the
game actually opened on. The export can afford to print it - `[FEN "..."]` in the
file - precisely because a hidden-information game exports nothing until nothing
is hidden any more.

`hints` is the per-seat legal-move-dots handicap, `[seat 0, seat 1]`: whose board
paints the target dots. `hintsOf` (`src/actors.ts`) is the one reader, and it is
lenient in one direction only - an absent field, `null`, a short array or a value
that is not an array all mean `[true, true]`, while an entry counts as sighted-blind
only when it is an explicit `false`. So `{"hints":[false]}` means seat 0 blind and
seat 1 sighted, and omitting the key means nobody is handicapped, which is what every
table created before the knob existed means too. It is a DISPLAY fact, never a
legality fact: the projection still carries that seat's full `legalTargets`, and a
move is accepted on the pair clicked being in the list, so an emptied list would
remove the seat's ability to move rather than its map (measured both ways in
`test/api.test.js`; `scripts/verify.sh` §4 re-asks the shapes through the baked
server). The value reaches BOTH chairs identically - seat 1 reads the same two
booleans the creator set - and it rides on `table.created`, every ack and every
preview, so an invitee sees a handicap before spending the code.

The board's view controls also carry a per-tab `green dots` checkbox. It is a
second paint preference, not another table setting: it starts shown, is stored in
`sessionStorage`, and survives switching between the 2D and 3D renderers. It is
available only while the viewer's `hints` entry allows dots; it never removes
`legalTargets` or changes whether a move can be played.

### Commands

`POST /api/cmd/<tableId>` and the same objects as WebSocket frame bodies.
Fields may sit under `body` **or** flat beside `type`, and `cmdId` may sit
either place: one merge (`commandBody`) serves both transports, so the
transport a client happened to pick cannot change which spellings work.
Measured both ways over HTTP and over the socket. Flat `cmdId` over HTTP
requires `type` to sit flat too (it does, in the flat spelling).

|`type`|body|notes|
|---|---|---|
|`move`|`{gameNo?,from,to,promoteTo?,san?,fide?,uci?,cmdId}`|the module enforces the seat; exactly one input form; SAN accepts FIDE/UCI aliases, FIDE accepts long-algebraic/UCI aliases, UCI accepts coordinates|
|`ready`|`{cmdId}`|leave the intermission; both seats must press it|
|`resign`|`{cmdId}`|unilateral; the game ends `resign`|
|`propose`|`{kind,arg?,cmdId}`|see the offer kinds below|
|`respond`|`{proposalId,accept,cmdId}`|the other seat answers; no minimum age|
|`rotateCode`|`{kind,cmdId}`|new code, new generation, old sessions dead|
|`leave`|`{cmdId}`|vacates the seat, keeps the table|
|`nudge`|`{cmdId}`|player-only; asks the other seat to come back|
|`setListed`|`{on,cmdId}`|only a session admitted by an organizer code|
|`ping`|socket `{}`, HTTP `{}`|presence heartbeat; writes nothing; no `cmdId` required|

`gameNo` on `move` defaults to the game in play. `ready` is pressed in an
intermission, and both seats must press it, so neither side starts a game the
other is not in. `resign` is unilateral. `ping` refreshes the session's idle
window, writes nothing, and never slides the table's TTL - and it needs no
`cmdId` on either transport (it is answered before the command path). Other
commands still require a valid `cmdId`; a missing one is 400 `bad_command`.

`propose` kinds, by who answers them: `draw`, `takeback`, `extend` and `shorten`
are answered by the **game module**, because what they change is this game's state
- its result, its board, its clocks. `endSeries` and `abandon` are answered by the
table actor, because what they change is the series. `rematch` has an actor-side
answer and IS reachable: the finished-table gate exempts a rematch offer and its
answer on a decided series, so the client's *Rematch* button has its way in
(§9.1); `swapSides` is refused by the actor. So the kinds a client can drive to a
verdict are `draw`, `takeback`, `extend`, `shorten`, `endSeries`, `abandon` and
`rematch`. `respond` is answered by the other seat, with no minimum age on the offer.

`takeback` is `arg:{plies}`, optional, default 2, 1..8; the count is in the offer
text so the answerer knows what they are consenting to. It writes one game-stream
row (`game.undone`, §5), refuses `ply === 0`
("the game has not started, so there is nothing to take back"), refuses to undo
more than was played ("that would undo 5 plies and only 3 have been played"), and
is refused `game_over` once the game has ended - an end is a row, and an offer
that outlived one would be a time machine. A move supersedes an open takeback
exactly as it supersedes a draw offer. **No clock is refunded**: the row's
`clocks` are the values the state already had and `clockAtMs` is the takeback's
instant. Undoing a blunder and getting the thinking time back is buying a second
try with somebody else's patience; asking for it back is what `extend` is for.

`extend` and `shorten` are `arg:{ms}` (1000..86400000) and move **both** seats'
banks by the same amount - an offer that advantages its own offerer is not an
offer, it is a rule change one player made. They apply to the current game only:
a new game is built from the table's configured pace, and the refusal for a table
with no clock is `that table has no clock to extend`. `shorten` is refused when it
would flag somebody on the spot ("that would leave black with -40 s"). With
`perMoveMs` set, both deadlines move with the bank; an extension that pushes the
deadline past the bank is an extension of the bank only.

`swapSides` stays refused, and the reason is the deliverable: colours are *derived*
(seed plus game number, pinned so a replay reproduces them), so a mid-series swap
is a change to the derivation, and a log whose replay no longer reproduces the
colours is a log that has started lying. If it ever ships it is a `sidesSwapped`
row the derivation reads, not a config edit.

`nudge` needs no seat in the body, writes one table-stream row
(`presence.nudged`, §5) and is answered by the seat the bearer holds. A watcher is
refused `not_your_seat` like any other verb. It refuses when nobody is seated in
the other chair (`nobody is seated in the other chair to nudge`) and inside its
cooldown: `you nudged them 40 s ago - a new nudge waits 120 s`. The cooldown is
`NUDGE_COOLDOWN_SECONDS` (default 120) and is judged independently for each seat,
not from a per-IP counter or from the most recent nudge by the other seat. The
latest timestamp per seat is stored in the table envelope as `nudgesBySeat`; when
loading an older envelope, missing values fall back to `lastNudge` and then to the
timestamp of each seat's `presence.nudged` log rows. A per-table or per-IP lockout
would let anybody holding the public watch link freeze a player out of their own
game (§7 refuses that shape). The request also rides the `cmd` bucket: the bucket
bounds the request rate, and the cooldown bounds the ask.

`setListed` is `{on:true|false}`. The finished-table gate answers first for free;
past it, only a session admitted by an **organizer** code may use it - a session
holding a resume or an invite is refused `not_your_seat` with "only the organizer
code can list a table". Listing is that code's first exercise: M1 mints an
organizer code per table with seat 0's resume powers and no admin authority, and
publishing a table is an act on the table, not on the seat. The command writes the
row AND the `listed`/`listedAt` columns in the same commit, so the directory and
the log cannot disagree, and `on:false` is the same row type with the flag flipped
- there is no `table.unlisted`.

`cmdId` is 8-64 characters of `[0-9A-Za-z_-]`. Every committed command records
its `cmdId` with its ack: **a repeat of a committed `cmdId` returns the stored
ack with `replayed: true` and writes nothing**, so a client that lost an ack
can resend safely with the same id. A replay's `projection` is computed now,
not stored.

### Acks and failures

Success: `200 {ok:true, seq, events, projection}`. Over the socket the ack
carries `type:"ack"`, an entry's session frame carries `type:"session"`, and a
heartbeat answer carries `type:"pong"`.

In a live ack, each entry of `events` is a full stored row - `seq`, `ts`,
`actor`, `type`, `payload`, `cmdId`. A **replayed** ack returns those same rows:
measured, a retry of a committed `move` and of a committed `resign` each answer
`replayed:true` with the *same* `seq` and the same `seq`/`ts`/`actor`/`payload`/
`cmdId` on every row the first answer carried. This is `settle()`: the idempotency
record is rewritten to the full answer a command actually delivered, so a client
that lost the ack can resend and rebuild exactly the rows it missed. Treat
`projection` as the complete word for a command, not `events` - a command that
ends the series acks only its final commit (see §9).

What the record KEEPS is the log's whole rows plus the number of the game they
were answered against (`{ok,seq,gameNo,events}`), and the rendering §5 describes is
chosen when the answer leaves, not when the row was committed. On a table that hides
nothing that is the same bytes either way, and every replay measurement in this
repository is such a table. On one that hides information the two are different
statements, and the difference is the promise: a retry of a dark game's ply answers
those rows fog while that game is still secret - the same answer a range read of the
same seqs gives - and whole once the game has had its last word, which is also when
that read goes whole. `gameNo` is why the second half works: the record says which
game's hiding its rows are subject to, so a reply for a later game of the series
cannot be fogged by an earlier game's answer, and a reply of a finished game cannot
be fogged by a table that is still playing. A stored rendering would have frozen one
moment into a row that outlives it; #23 in `docs/spec-gap.md` is the decision and its
reasoning.

Failure: JSON with **no body echo**, `{ok:false, code, message}`. The no-echo
rule is load-bearing for `enter`, whose body *is* a claim-once credential: an
error page that quoted the request would put that code in the rendered DOM, in
browser history, and in anything that logs the page. Measured: an oversize body
(> 256 KB, `MAX_BODY_BYTES`) answers 400 `bad_command` "that body is too
large", malformed JSON 400 "that body is not JSON", and a mistyped code in an
`enter` body prints no trace of the code it was given.

CommandError codes use `src/api.ts`'s `STATUS` map. Direct route handlers also
return `rate_limited` (429), `unknown_path` (404), and unexpected 500 `bad_state`:

|status|codes|
|---|---|
|400|`bad_command`, `unknown_command`, `bad_name`, `bad_config`,|
||`length`, `alphabet`, `typo`|
|401|`unknown_token`, `expired_token`|
|403|`claimed`, `not_your_seat`, `game_over`|
|409|`illegal_move`, `bad_promotion`, `not_your_turn`, `bad_state`,|
||`unknown_variant`|
|404|`unknown`, `unknown_table`, `expired`, `rotated`, `revoked`,|
||`unknown_path` (the no-route handler)|
|429|`rate_limited` (the per-IP bucket handler)|
|500|`bad_state` (unexpected uncaught server errors)|

`not_your_turn` is 409 rather than 400 on purpose: it is what the nineteen
losing commands of a race get, so a client that retries on 409 is right about
the race too. A WebSocket reply to a command error echoes the frame's `cmdId`
and closes the socket when the code is `unknown_token`, `expired_token` or
`expired` - a credential that no longer works is not worth a socket.

`game_over` (403) is the answer to every verb except `rotateCode` on a
`finished` table, `setListed` with `on` false (taking a finished table OFF the
list is the one directory act it still needs - its finish commit takes it off
in its own transaction, and a row that outlived it must still be removable),
and a rematch offer or its answer on a decided series (the client's *Rematch*
button is shown exactly then). Putting a finished table BACK on the list stays
`game_over`.

## 4. The three meanings of `seq`

A client that blurs these mis-renders. They are three different numbers.

|name|where|what it is|
|---|---|---|
|last written|a `cmd` ack's `seq`|the last row that command wrote|
|stream head|the `head` on `/events`|the last stored seq of that stream|
|tail start|a session's `seq`|`head + 1`: where your next event lands|

Both of these were measured on a scratch table and are worth the trouble:

- A **fresh** table's table stream has head 1 (the `table.created` row), and
  its `create` ack says `seq: 2`. The ack is a session-shaped response, so its
  `seq` is the tail start, not a row: the creator's tail starts at 1 and the
  response's `replay` carries the row they just caused. The same rule applies
  to `enter`.
- A command that writes on **both** streams reports the table-stream row in
  its ack `seq`, while the `cmdId` row stores the seq of its first commit. A
  mating move in a `bestOf` 3 table acked `seq: 5` (the table stream's
  `intermission.started`) with an `events` list containing the game-stream rows
  at 5 and 6; replaying the same `cmdId` returned `seq: 6`. Do not treat an
  ack's `seq` as a universal "last event written" across streams: keep a per
  stream high-water mark from the frames you actually received.

`Last-Event-ID` and `hello`'s `lastSeq`/`lastSeen` name a **stored** seq: the
server resumes at that value + 1.

## 5. Event catalog

Streams: `t:<tableId>` (the table) and `g:<tableId>-<gameNo>` (one game). Rows
are `(streamId, seq, ts, actor, type, payload)`; `actor` is `server` or
`seat<N>`.

### Stored rows
|type|stream|actor|payload|
|---|---|---|---|
|`table.created`|table|server|`tableId, name, game, variant,`|
||||`format, seriesLen, sides, clocks, hints,`|
||||`seatNames, expiresAt, start`|
|`seat.claimed`|table|server|`seat, displayName`|
|`seat.ready`|table|seat N|`seat`|
|`seat.left`|table|seat N|`seat`|
|`presence.left`|table|seat N|`seat, absentSince`|
|`presence.joined`|table|seat N|`seat`|
|`presence.nudged`|table|seat N|`seat, bySeat`|
|`table.listed`|table|seat N|`on, bySeat`|
|`game.started`|game then table|server|`gameNo, seatColor`|
|`game.move`|game|seat N|`ply, seat, san, fide, uci, from, to, from2,`|
||||`to2, piece, captures, ep, castle,`|
||||`promotes, double, check, mate,`|
||||`stalemate, at, halfmove, fullmove,`|
||||`clocks, castling, epTarget, posKey`|
|`game.undone`|game|seat N|`ply, taken, restored, pos,`|
||||`clocks, clockAtMs, bySeat`|
|`clock.tick`|game|server|`clocks, at`, plus `dueAtMs` only when|
||||the pace changed (an accepted|
||||`extend`/`shorten`)|
|`game.ended`|game|seat N|`reason, winnerSeat, ply` plus the|
||||reason's fields, listed below; a flag|
||||is written by `server`, not a seat|
|`intermission.started`|table|server|`gameNo`|
|`proposal.opened`|game|seat N|`proposalId, kind, bySeat, openedAt`|
|`proposal.opened`|table|seat N|`proposalId, kind, bySeat,`|
||||`openedAt, scope:"series", lapsesAt`|
|`proposal.resolved`|game|seat N|`proposalId, accept, bySeat`|
|`proposal.resolved`|game|server|`proposalId, accept:false,`|
||||`reason:"expired", bySeat`|
|`proposal.resolved`|table|seat N|`proposalId, accept,`|
||||`scope:"series", kind`|
|`proposal.resolved`|table|server|`proposalId, accept:false,`|
||||`reason:"expired", scope, kind`|
|`series.restarted`|table|server|`fromGameNo, wins`|
|`table.finished`|table|server|`reason, winnerSeat, wins, games`|
|`code.rotated`|table|seat N|`kind, seat, bySeat, generation`|
||||plus `grouped` only for watch rotation|

`table.created`'s `clocks` is `{w,b,perMove}` (`perMove` null when the table set
no deadline) and its `start` is the normalized FEN string, or null for the
standard start. Both are in the row rather than only in the table's `config`
column because the row is what a replay and an export must reproduce: a recording
whose `table.created` did not name its start opens to the wrong board, and a pace
rule that is not in the log cannot be folded from the log. The start is stored as
a **string** - short, normalized, human - because a normalized string is stable
where a parsed object invites a future field to drift.

`presence.nudged` is a log row and not a transport-only frame, and that is the
whole feature: a row is why a seat that returns in an hour still sees that they
were asked, and it is why "transparency replaces trust" is not bent - the nudge is
public. A nudge lands in an open tab and in the log; there is no push, and the row
is what makes it survive a closed tab. There is no read/unread flag beside it
because there is nowhere honest to put one (client storage is the session token in
`sessionStorage`): the row's AGE is the message, and a nudge older than the
cooldown is history rather than a notification. `table.lastNudge`
(`{to, from, at}` or null) is the projection's copy.

`table.listed` is the directory's own row; the `listed`/`listedAt` columns are an
index on it, not a second truth - the pair is reproducible from these rows.
`on:false` is the same type with the flag flipped rather than a second event type,
because "not on the list" is the same affordance in the other position. `on` goes
false in the same commit that writes `table.finished`, and the sweep clears it on
tombstone, so the directory cannot hold a decided or dead table, and "a listed
table nobody is playing" is a lobby rather than a lie.

The pair is ON at creation rather than by a press: `store.createTable` stamps both
columns in the transaction that writes the row, so a table is on the directory the
instant it exists and `setListed {on:false}` is the only act that takes it off. No
`table.listed` row accompanies that - the creation is the row's own state, not a
decision a seat made - which is why a log folded to seq 1 shows a listed table with
no listing row in it.

The `status` column is the same kind of index, and it is written the same way:
`intermission` lands in the same guarded commit as the `intermission.started`
row, `live` in the same one as a `game.started` row, `finished` with
`table.finished`. A writer that moved the column only when it happened to be
`lobby` - or a directory that read the column after the fact - could leave a
table whose log had moved on and whose column had not, and the directory would
publish the stale phase. The commit that knows the phase says so
(`CommitOptions.status`), exactly as `pending` and `listed` ride along.

`game.undone` is a **checkpoint row**, not an edit: `restored` carries the whole
position in exactly the shape `init`'s position override takes (`board, turn,
castling, epTarget, halfmove, fullmove`), `pos` carries the repetition map with
the undone plies' occurrences decremented (a key deleted at 0), and the fold
ASSIGNS from it - the same self-correcting property `clock.tick` has. An un-apply
stack would have to re-derive the counts and the ep/castling rights from the plies
it removed, i.e. re-run legality the log already judged. `ply` is the plies left
after the undo. The log grows; it never shrinks - rows `1..k` digest the same
before and after an undo, which `scripts/verify.sh` §14 asserts rather than
asserts in prose.

`game.ended` by reason: `mate` and `stalemate` add `winner` (a colour or
`draw`); `threefold` adds `posKey, count`; `fiftyMove` adds `halfmove`;
`resign` adds `by` (the colour that resigned); `agreement` adds `acceptedBy,
proposedBy`; `timeout` adds `flagged`. `table.finished`'s `reason` is
`seriesComplete`, `drawnSeries` or `abandoned`. A move, or a game end,
supersedes an open offer with a `proposal.resolved` on that offer's own stream
carrying `accept:false` and a `reason` sentence.

A `game.move` payload carries every field a viewer needs, so rendering a ply
needs no client-side fold; `at` is what makes a fold's clock accrual exact, and
`clock.tick`'s `at` is the instant its `clocks` were true. `posKey` is the
repetition key (8 rank strings joined `/`, rank 8 first, plus turn, castling
rights and the ep square or `-`), and it is what lets the server - not a client
- award threefold repetition. `san` is canonical SAN (`e4`, `Nf3`, `Qh4#`,
`e8=Q`); `fide` is FIDE long algebraic (`e2e4`, `Ng1f3`, `Qd8h4#`, `e7e8Q`);
`uci` is coordinate notation (`e2e4`, `g1f3`, `d8h4`, `e7e8q`). New rows carry
all three. Older coordinate rows are rendered with derived notation when the
position can be replayed, and otherwise retain their stored text. `code.rotated`'s
`seat` names the row that was replaced (null for a watch link, the other seat for
an invite) and `bySeat` the player who pressed it. Only watch rotation publishes
`grouped` in the log row. A replacement's canonical code and grouped form remain
in the rotating principal's acknowledgement and its settled replay; private
replacements are not copied into the public log.

A game-ending command writes the game's rows on the game stream and the
table's tail (`game.ended` with `gameNo`, then `intermission.started` or
`table.finished`) on the table stream, in one queue turn per stream.

### What a read may not show

A variant that hides information says which fields it hides: `hidesInformation`
names the variant and `hiddenLogFields` names the keys. The platform switches on
neither name, and never on a variant - the module answers, and the read nulls the
keys it was told to null on **every row of that game's stream** and adds one
body-level `redacted:true` plus one `note`. Three things must hold for a row to
be redacted: the variant hides something, **this** game has not had its last
word, and the table is still `lobby` or `live`. A series awarded by an accepted
`abandon`, or a table whose TTL ran out mid-game, leaves a game stream with no
end row of its own, and its rows are answered whole: nobody is left with an
advantage to protect. **The end of a game is never redacted**: once that game's
stream holds its `game.ended` row the same read answers whole rows to every
reader, including a seated player, because the result and the final position are
already public. A finished game is a record; the promise was about the game while
it runs, and that is the only window in which a move carried information nobody
had yet been given.

|what the read does|the keys|
|---|---|
|**kept**, for every reader, in both states|`ply`, `seat`, `at`, `from`, `to`, `uci`,|
||`from2`, `to2`, `clocks`, `clockAtMs`,|
||`gameNo`, `proposalId`, `accept`, `taken`,|
||`bySeat`, `reason`, `winnerSeat`, `flagged`,|
||`acceptedBy`, `proposedBy`, `by`|
|**nulled** while the game runs, **kept** once|`piece`, `san`, `fide`, `captures`, `promotes`,|
|its game has had its last word - for every|`ep`, `castle`, `double`, `check`, `mate`,|
|reader, a seated player included in both|`stalemate`, `posKey`, `castling`,|
|directions|`epTarget`, `restored`, `pos`|

Why that line. A hidden-information game's hiding place is the board a player is
shown, not that game's own log: a log that could not say which square a piece left
cannot be replayed at all, so `from` and `to` stay. The nulled keys name the
piece, the destination's contents, or the position itself - `piece`, `san`, `fide`,
`captures` and `promotes` say what moved and what was taken; `ep`, `castle` and
`double` prove where the mover's pieces had been, which names them; `check`,
`mate` and `stalemate` announce a threat a watcher should not own yet; and
`posKey`, `castling` and `epTarget` **are** the position - `posKey` is a full
board spelled out, and a watcher who can read it has been handed the engine's
view. `restored` and `pos` are on the list together because a takeback's payload
is the same position written twice: `restored` as a board map, `pos` as the
repetition map whose **keys are themselves full position strings**. Nulling one
and keeping the other would hand a reader every position the game has passed
through, each one named. A key is **nulled, never deleted** - a reader that asked
for a field must be able to tell "the server is not telling you" from "this move
had no such field", which is the contract the projection already keeps.

The one key the **platform** withholds is `start`, the table's opening position,
and it lives on the table stream's `table.created` row. It is not in
`hiddenLogFields` (that list is the module's answer about its own rows) and a
module that named it there is rejected at startup. While it is secret it is nulled
on the table stream too - the projection's `table.start`, the door's preview and
the row read alike - and it goes public the moment the table has played one game
to its last word, which is also the moment that game's rows go whole. The reason
it is a key at all: `game.move` rows keep `from` and `to`, so a reader who knows
the opening position can put every piece back where it ever stood, i.e. replay the
whole game out of the log. A table that opens from the standard start has nothing
to withhold and its `start` is `null` in every copy - the public answer, not a
redaction. So the accurate rule is: a dark table's **game** stream carries the
module's keys nulled while its game is secret, and its **table** stream carries
exactly one key, `start`, nulled while the opening is secret. Nothing else on
either stream is ever touched.

This is applied to **every copy of a row on its way to a reader**, not to the log
route alone, because there are more copies of a row than there are routes: the
HTTP log read; the live frame a commit fans out; a reconnect's catch-up tail
(`hello`'s `lastSeen`, `Last-Event-ID`); the command ack that hands the mover the
rows its own command wrote; and the projection. `src/hiding.ts` is the single
implementation and `src/hiding.ts:redactRows` the single application, so the flag,
the sentence and the bytes are one rule's output. The log itself is never edited on
the way out - a redaction that nulled in place would null it on the way in as well,
and a game would end with a log that no longer says what was played.

The ack's copy deserves its own sentence, because it is the one copy that is stored
twice. `commands.ack` holds the log's **whole** rows plus the `gameNo` they belong
to, and the rendering a `cmdId` replay answers with is computed from the rule's
answer at the moment of the replay (§3) - so the copy a retry reads out of the
commands table agrees with a range read of the same seqs in both directions, fog
while the game is secret and whole after, instead of keeping whichever rendering was
current when the command first landed. That record is also what the ack a client saw
was built from, so a retry and its original differ at most by the flip of the rule
between the two moments, never by which rows were chosen or by their seqs.

The same coupling is why a text export of a hidden-information game is refused
until its game ends: the file is one render of the log that every reader gets the
same copy of, so the redaction cannot be per-reader, and a file that said `1. e4`
would leak in the one form nobody can un-read.

### Transport-only frames

These go to sockets (and to an SSE stream as a `data:` payload) and are **not**
log rows. Over SSE each is written with `id: 0`, so a reconnect never resumes
from one.


- `session.taken` - another entry took the seat; `left:true` after `leave`;
  `rotated:true` when a Resume/Organizer rotation killed the generation
- `stream.dropped` - a subscriber whose unflushed backlog passed
  `WATCH_BUFFER_BYTES`, and `seq` is the seq to resume from
- `table.expired` - the sweep tombstoned a table this process was holding

`session.taken` means "your seat moved", not "your table closed": the client's
affordance is to re-enter with its Resume code (take-back), not to reload blind.

## 6. Transports and freshness

### WebSocket (players, and any client that wants pushes)

`/api/ws`. The upgrade listener is attached to the HTTP server (Node never
emits `upgrade` on an Express app) and accepts only the path `/api/ws` or
`/api/ws/<anything>`: the query string is stripped before the check, a trailing
table id is tolerated because a table id is not a credential, and every other
path gets `HTTP/1.1 404 Not Found` and a destroyed socket. Identity is proved
in the first frame body, never in the handshake URL, so no code can reach the
gateway's access log.

Client frames:

- first: `{type:"enter", code, name?, lastSeq?, streams?}` or
  `{type:"hello", token, tableId, streams?, lastSeen?}`
- then commands, spelled as in section 3, `cmdId` at frame level or under
  `body`
- `{type:"ping"}` - no id needed

`streams` is a list of game numbers; the table stream is always followed
whether asked for or not. `lastSeen` is a per-stream map of the last stored seq
this connection has seen.

Server frames:

- `type:"session"` - `{ok:true, token, role, seat, tableId, generation, seq,`
  `projection, tails, replay, code, groupedCode}`
- an event frame - `{seq, ts, actor, type, payload}`, plus `stream` (`"table"`
  or `"game:N"`) on live fan-out only; the catch-up frames copied from `tails`
  carry no `stream` key
- `type:"ack"` - `{ok:true, seq, events, projection}`
- `type:"pong"` - `{ok:true, seq, projection}`
- failure - `{ok:false, code, message, cmdId?}`

`tails` is `{streamId: {seq, events}}`: the head of each stream followed and
the rows from `lastSeen + 1` (or, for a fresh `enter`, from 1) to that head. A
second `enter` or `hello` on a socket that already identified itself is
dispatched as a command and answers `unknown_command` ("no command named
"hello""), so reconnect means a new connection. A frame that is not a JSON
object gets `bad_command` and the socket stays open - a malformed heartbeat is
not a dead credential.

`ping` before identity over the socket answers `unknown_token` ("send enter or
hello first") and closes: no verb other than `enter`/`hello` is accepted before
identity.

### SSE (watchers)

`GET /w/<watch>/stream[?g=N]`. `Last-Event-ID` (default 0) names a stored seq;
the response is the rows from `Last-Event-ID + 1` to the head, then a
`snapshot` frame, then `: open` as a keep-alive comment. Each frame is
`id: <seq>` plus `data: <json>`; the snapshot is published with `id: <head>`
**twice on purpose** - the `id:` line is what a disconnected client resumes
from, and without it every reconnect replayed the whole log.

```
id: 3
data: {"type":"snapshot","seq":3,"payload":{"projection":{...},"seq":3}}
```

Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache,
no-transform`, `X-Accel-Buffering: no`, `Connection: keep-alive`. An SSE
subscriber is a **watcher**: its projection carries no code it does not hold.

`watchDelay` is not part of this wire contract. The server pushes what it
commits, immediately; the 0/30/60 selector is client-side only
(`client/src/watch.ts` holds a queue and releases by wall clock) and the plan
puts its polish in M4.

### Fan-out

One `JSON.stringify` per event per stream write, then the same bytes to every
subscriber of that stream: eight watchers of one board pay for one stringify per
ply. A subscriber is measured by its own unflushed backlog
(`res.writableLength` for SSE, `ws.bufferedAmount` for a socket); once that
passes `WATCH_BUFFER_BYTES` it is sent `stream.dropped {seq}` at the seq it
stopped at and unregistered, and a subscriber whose write fails is dropped
without a notice. A dropped client resumes by seq (`Last-Event-ID` or
`hello {lastSeen}`), so a slow laptop costs memory for one frame, not for the
rest of the game.

### The token rule a client MUST obey

Every entry mints a **new** token: `enter`, `hello` (a fresh `hello` on a new
connection or a fresh HTTP `POST /api/hello`, even when the presented token is
the one that works) and `create` each call `issueSession`, and for a player
seat the prior session rows for that seat are deleted first (`sessionKillSeat`)
before the new row is written. A watcher's rows are not deleted, so two watcher
sessions on one watch code stay live at once.

Therefore:

1. Replace the stored token with the newest `token` from **any** session frame,
   including a `hello` answer. An old token from an earlier session is dead
   even though it looked valid a moment ago.
2. A 401 (`unknown_token` or `expired_token`) means **re-enter** - with the
   Resume code if the client holds one, through the door if it does not. Never
   retry the same command on the same token.
3. The token is possession proof only. It never names a code, so it never
   travels in a URL, and it is stored in exactly one place client-side:
   `sessionStorage`.

`sessionFor` refreshes the session's idle window on every authenticated call,
which is also the server's evidence that a seat is present (see section 8).

### Caching

|path|`Cache-Control`|
|---|---|
|`/api/`|`no-store`, set before the handler|
||runs, so successes and failures carry it too|
|`GET /api/live` successful response|`no-cache`, and **no** `Vary`: one|
||url, one byte sequence, for every reader; errors keep `no-store`|
|the door and `/events` at or above the head|`no-cache`|
|`/events` with `to` below the head|`public, max-age=31536000,`|
||`immutable` - **except** on a range whose|
||read withheld anything, which is `no-cache`. A sealed response|
||reports the requested `to` as its stable `head`.|
|`/events?format=pgn` when the table is `expired` or `cancelled`|`public, max-age=31536000, immutable`; otherwise `no-cache`|
|`/w/<watch>/view?seq=` (a replay read)|`no-cache` plus `Vary: Authorization`|
|`/main.<content-hash>.js`|`public, max-age=31536000, immutable`|
|other static|`public, max-age=0` (express's default, measured)|

Measured on a scratch table with head 3: `?from=1&to=1` is `immutable`,
`?from=1&to=99` and `?from=1` are `no-cache`. The immutability test is on the
`to` the client asked for, not on the clamped range it got back - asking for a
range that reaches the head is asking for something that can still change - and a
below-head range of a game that is still hiding information is `no-cache` for the
same reason: what flips is the RENDERING, not the stored bytes. A
replay scrub is a sequence of immutable below-head reads plus
`GET /w/<watch>/view?seq=N`, which is why "rewind" needs no client-side undo
stack. `?download` returns the same JSON as an attachment
(`Content-Disposition: attachment; filename="newchess-<tableId>.json"`), pretty
printed with a 1-space indent, and is `no-cache`.

`?format=pgn` asks for one game rendered as a text file rather than for a range
of rows: `Content-Type: text/plain; charset=utf-8`, `?download` composing on top
of it with `filename="newchess-<tableId>-game<N>.pgn"`, `?g=N` picking the game
exactly as it picks one for the JSON read (an absent `g` means the game being
played now, and a lobby table has no such game and says so). The bytes come from
the module that wrote the rows (`exportFile`), because a text format is a game
fact: a platform that rendered them would have to know what a ply is. A game of a
variant that hides information exports nothing (`409 bad_command`) until its game
has had its last word. `format=json` is
today's JSON, and an absent `format` is byte-for-byte what it is today. A format
the game does not answer is 400 `bad_command`.

The render's cache rule follows the stored table status. PGN is immutable only
when the table is `expired` or `cancelled`; otherwise it is `no-cache`. A finished
table can accept a rematch and return to `live`, and seat names can change during
intermission, so neither a finished game nor a finished table makes its file immutable.
A below-head
JSON range whose game is still hiding information is also `no-cache`, because the
day that game ends the same URL answers whole rows and an immutable copy taken
that morning would otherwise serve a finished game as still hidden. For a sealed
JSON range, `head` is the requested range end rather than the stream's current
head; for an open or head-reaching read it remains the current head.

`Vary` on the replay read is not decoration: ONE url now has two answers. Seat 0
sees white below and seat 1 sees black below, because `myColor` (and the status
sentence, and whose dots get painted) follows whoever bears a token - and in a
series with `sides: alternate` the colour a seat held in the scrubbed game is a
fact about THAT game, which only the server's fold of it can name. A cache that
keyed on the url alone would hand one player the other's board. A read with no
bearer is answered as a watcher, and `viewerFor` answers a bearer that no longer
resolves at this table as a watcher too, so passing a token is never riskier than
not passing one and a dead session never turns a replay into a refusal. Measured
over the gateway both ways in `scripts/verify.sh` §7: with the bearer the fold names
the seat's own colour, without it it names none.

## 7. Rate limits and guess odds

Token buckets keyed by IP (with `trust proxy` set to exactly one hop, so the
rightmost `X-Forwarded-For` entry - the one the repo's nginx appends - decides,
and a client-written left entry cannot mint a fresh bucket per request) and by
verb class. Never per table: a per-table lockout lets anybody holding a watch
link lock the real player out of their own game.

|class|routes|refill|burst|
|---|---|---|---|
|`resolve`|`POST /api/resolve`|10/min|5|
|`enter`|`POST /api/enter`, `POST /api/create`|20/min|5|
|`cmd`|`POST /api/cmd/<tableId>`, `POST /api/hello`, quick-match ready/leave/wait|60/min|20|
|`list`|`GET /api/live`, `GET /api/lobby/status`|30/min|10|
|`lobby`|`POST /api/lobby/join`|20/min|5|

Measured from a fresh IP on a scratch server: 5 `resolve` calls, then 429; 5
`enter` calls, then 429; 20 `cmd` calls, then 429. Every miss is the same
shape, size and timing regardless of verb - `{"ok":false,"code":"rate_limited",
"message":"too many attempts from here, slow down"}` - so a `resolve` probe and
an `enter` attempt are not distinguishable to the attacker doing the guessing.

The buckets are a `Map`, not a table: an IP lives only as long as its bucket
does, and entries idle for more than an hour are pruned once the map passes 50
000. A body over 256 KB is refused 400 before it is parsed.

`GET /api/live` is the one read on this server that asks for **no credential at
all** - no token, no code, not even `?token=` in the query, which the client
deliberately never sends even though `apiPost` would tack it on. It is guarded by
a token bucket and by nothing else, and it may be because a live directory is not
a lookup - the reader does not already hold a secret, and the answer is a list of
things the organizer chose to publish. That is also why the route does not reuse
the one-token-guard `preview`/`enter` share for links: a directory has no token to
guard, and a guard for a thing that has no credential would only make the read
look like a lookup it is not. Nothing may be added to that read that a guesser
could not otherwise learn by asking twice: `expiresInDays` is a coarse number
derived from `Date.now()`, which the response's own `Date:` header gives anybody
anyway; a raw `expiresAt` or an `id` would be the kind of exact fact a listing is
not supposed to hand out.

`list` is the loosest class on purpose - 30/min with a burst of 10 - because the
cost of a hit is one indexed query over a table with a `LIMIT` and no actor load,
and because the client's honest usage is a refresh: a person watching the lobby
reload every 30 s is 2/min, and a burst of 10 covers a page that reloads itself
twice plus a person who clicks reload impatiently. It is still a bucket, because
an unauthenticated route with no guard is the one route a script can hammer
forever, and every miss is the same shape, size and timing as every other miss:
`{"ok":false,"code":"rate_limited","message":"too many attempts from here, slow down"}`.

Guess odds, from the entropy table and the bucket above them, and not from any
count of live tables (which nobody has measured): a `resume` or `organizer` code
is a 60-bit space, so a random guess is about 1 in 10^18 per attempt, and the
specs' "roughly 1 in 10^12" is the same space once a million live tables make a
hit 10^6 times likelier. A 40-bit `invite` behind 20/min is about 1 in 10^12 per
guess for a single target, and the Tournament Spec's own figure for that class
- about 1 in 10^7 per guess against 100 000 open codes - is the same arithmetic
seen through many targets. `src/api.ts` states the single-target pair:
60-bit resume against 20/min, about 1 in 10^18; 40-bit invite against 20/min,
about 1 in 10^12. A `watch` code is the 30-bit public one, and no odds are quoted
for it because it guards nothing secret: guessing one buys a read of a table whose
link was already meant to be shared.

## 8. Lifetime and expiry

All knobs are `.env` key names; the defaults live in `src/actors.ts` and
`.env.example` spells them out.

|key|default|what it governs|
|---|---|---|
|`SESSION_IDLE_HOURS`|24|idle window before a token is dead|
|`TABLE_TTL_DAYS`|30|sliding table expiry, advanced by players|
|`ABANDON_DAYS`|7|absence before the present seat may claim|
|`TOMBSTONE_DAYS`|90|how long an expired table says "expired"|
|`WATCH_BUFFER_BYTES`|131072|backlog before a subscriber is dropped|

### The sliding TTL

`markPlayerActive` sets `lastPlayerAt` and `expiresAt = now + TABLE_TTL_DAYS`.
It is called from a player command (after the `cmdId` replay check and before
the verb runs) and from a player's entry. `ping` is answered *before* that
refresh, on purpose: a spectator - or a player's own heartbeat - must not keep
a table alive the way moving a piece does. A watcher never extends a table.
`preview.expiresInDays` and `projection.table.expiresInDays` are
`ceil((expiresAt - now) / 86400000)` computed server-side, which is the "expires
in 26 days" line the door shows.

### The sweep

Every 60 s, in the server process: idle sessions are deleted, then expired
tables are tombstoned (50 tables per pass), then aged-out tombstones are
deleted.

A table is tombstoned when it is neither `expired` nor `cancelled` and
`expiresAt < now`. **A `finished` table is swept too** - a series that ended
three weeks ago does not stay in the database forever. A tombstone pass:

- deletes the events of **both stream shapes** - `t:<id>` *and* `g:<id>-<n>` -
  and the snapshots of both. A filter that only matched `t:<id>` left every
  swept table's game events and game snapshots behind while deleting the series
  rows that were the log's whole point.
- deletes the table's commands, sessions, seats and series rows, and clears its
  envelope (`pending: "[]"`).
- **keeps the code rows** and rewrites the table row to `status: "expired"`
  with `expiresAt = now + TOMBSTONE_DAYS`. The codes are the only thing that
  still answers a question, so an old link reads `expired` ("that table has
  expired") rather than `unknown`. Sockets on a table being expired are sent
  `table.expired` and the actor stops being resident.
- when the tombstone itself passes its own `expiresAt`, the codes go with the
  table row: nothing else looks for them and the schema has no relation to
  cascade the delete. Only then does a paste of that code answer `unknown`
  ("no table has ever issued that code").

So the answer to a dead credential is a two-stage story: `expired` for 90 days,
then `unknown`. `cancelled` is a status the schema knows and nothing in this
build writes.

### Sessions and absence

A token nobody refreshed inside `SESSION_IDLE_HOURS` answers `expired_token`
("that session has gone idle"), and the sweep deletes the row as well as the
verdict, which is what keeps `sessionFor` honest about a tab that closed
without saying goodbye.

`ABANDON_DAYS` is an affordance, never a timer: there are no automatic forfeits
in this build. `propose {kind:"abandon"}` requires the other seat to have been
away that long, requires that something has been played, refuses if the claimer
already leads the series ("you already lead this series, so there is nothing to
claim"), and refuses if nobody is seated in the other chair. "Away" is the
later of the two honest sources - the last time that seat's last socket dropped
and the last time one of its session rows was used - with the seat's
`claimedAt` as the floor; a seat with neither has no recorded presence. When it
is granted, a running game is recorded `abandoned` for the present seat and the
series ends `reason: "abandoned"` with the award named, so a level scorecard is
never reported as drawn. `projection.table.steppedAway`, `absentSince` and
`abandonAfterMs` are what the "Claim the win" button is judged by, so a seat
shown as away for 3 hours can never be refused for being away 0 hours.

## 9. Gaps measured in this build

Reported rather than papered over. Three deviations this section first listed have
since been fixed in `src/` and covered by tests, so they now belong to the body and
are gone from this list: `presence.joined` reaches the log when a seat's first
socket arrives (it used to be counted *after* `attach` registered that socket, so
the arriving socket was itself the presence the check was looking for and the emit
was skipped), a game-scope `draw` offer lapses on the server's own `tick` even
when the table has no clocks (the module now drops due offers before its early
`clock` return, so a no-clock table no longer keeps a dead offer answerable), and
`takeback`, `extend` and `shorten` are answered by the module instead of refused -
`"the chess module accepts only the \"draw\" proposal in this build"` is no longer
what this build says. What follows are the deviations that still hold in this
build.

1. **`rematch` is reachable; `swapSides` is refused on purpose with the explicit
   message** `swapSides would change the colour derivation used by replay; seat
   colours are derived from the table's sides policy, seed, and game number`.
   `propose {kind:"rematch"}` is only meaningful once a series is decided, and
   the finished-table gate used to refuse it before the rematch logic was
   reached - measured `403 game_over`, "this table is finished
   (seriesComplete)", which made the client's *Rematch* button (shown exactly
   when `seriesResult !== null`) a dead end. The gate now exempts a rematch
   offer AND its answer on a decided series, so the `respond`-side rematch
   branch (restart in place, `series.restarted`) has its way in; every other
   verb on a finished table is still refused, re-listing included.
   `swapSides` is refused by the actor, and §3 gives the reason that outlives the
   refusal: colours are derived, and a mid-series swap is a change to a derivation
   a replay must reproduce. `draw`, `takeback`, `extend`, `shorten`, `endSeries`
   and `abandon` are the kinds a client can actually drive to a verdict.

2. **A command that commits twice acks only its last commit.** Accepting
   `endSeries` commits `proposal.resolved` and then `table.finished`; the ack's
   `seq` and `events` describe the second commit only. Measured on a best-of
   series: both the live answer and its cmdId replay carry the `table.finished`
   row (same `seq`), while the `proposal.resolved` row sits one seq earlier in the
   log and is absent from both. Clients must apply `projection`, not `events`,
   after any command that can end the series.
