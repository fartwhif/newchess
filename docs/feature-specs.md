# newchess: seven features, specified

**This is the spec this build implements.** All seven features below are shipped and each
has its own `scripts/verify.sh` section; the decisions that came out of building them, and
every place the landed code differs from what is written here, are recorded as #12–#21 of
`docs/spec-gap.md`. The `file:line` anchors below were read off the tree before the work
started and name extension points, so they describe the shape the code had then rather than
the line a change landed on; `docs/spec-gap.md` names functions instead, for that reason.

Scope, as chosen: **design spec** — the wire shape (commands, events, projection
fields, routes), the copy, and every design decision. *How* each is built
(function names, file edits, migration mechanics) is deliberately left open. Each
feature is independently deployable and gets its own `scripts/verify.sh` section.

Flavour, as chosen: **a mix** — three close refusals and gaps the repo itself
declares (`docs/spec-gap.md`, `docs/protocol.md` §9, `docs/tournament-spec.md`),
three net-new ideas that lean on the existing invariants, and one hidden-information
variant (the only way the `view(state, role)` redaction promise stops being
"declared, unproven" — `docs/spec-gap.md`'s projection-redaction question).

## The set

| # | feature | kind | new commands | new events | schema |
|---|---|---|---|---|---|
| F1 | `chess:dark` — hidden-information chess | closes the declared-unproven redaction gap | — | — | none |
| F2 | `listed` + `GET /api/live` + watcher count | roadmap M3 slice | `setListed` | `table.listed` | 2 columns + 1 index |
| F3 | start a table from a position (FEN in) | net-new | — | — (payload field) | none |
| F4 | PGN-flavoured export of a game | net-new | — | — | none |
| F5 | takeback: the log grows, it never shrinks | closes a measured refusal | (`propose {kind:"takeback"}` becomes real) | `game.undone` | none |
| F6 | a per-move deadline, and real `extend`/`shorten` | roadmap M3 slice (async pace) | (`extend`/`shorten` become real) | — | none |
| F7 | the nudge: ask the away seat to come back | net-new | `nudge` | `presence.nudged` | none |

Order of the sections below is the suggested shipping order: F3 → F7 → F5 → F6 →
F1 → F4 → F2. Dependencies: F4 needs F3 (`[FEN]` headers) and F5 (what a move list
renders after an undo). F1 after F5/F6 so its coupling rules land on settled
behaviour. F2 last because it is the only schema migration and the only new public
anonymous surface (the one feature with a guessing-cost argument to make).

Everything quoted below as a literal was read this session from the tree;
`file:line` anchors name the extension points, not a prescribed edit.

---

## F1 — `chess:dark`: hidden-information chess

The mechanism is already shipped and idle: `view(state, role, seat)` (`src/games/index.ts:107`)
and its comment in `src/chess/module.ts:776-781` say redaction exists but is
vacuous for chess. `variants` is a map the door reads straight off `/api/version`
(`src/chess/module.ts:838`, `client/src/door.ts:470-490`), so **a new variant is a
registry key plus a vision function** — no new platform mechanism, no markup change
(`fillVariants` clears and rebuilds `#inpVariant`, so `index.html:44-46`'s static
option is only the no-`/api/version` fallback).

### The rule, and the decisions inside it

**Vision, not memory.** A square is *lit* for a colour if it is occupied by that
colour's piece, or lies on one of that colour's pieces' movement rays, stopping at
the first occupied square — which is included (you see the piece that is sitting
there). Rays are the same geometry `src/chess/rules.ts` already uses for legality,
so no second move generator is needed; only the "does this ray stop here" read.

- No cumulative memory: what you see is what your pieces can see *now*. This is the
  load-bearing decision, and the reason for it is the fold. Vision is a pure
  function of the board, so a redacting variant needs **no new state field, no new
  fold case, and no change to replay determinism** (`docs/spec-gap.md`'s fold
  invariants stay untouched, and a rewind of a dark game is exactly as exact as a
  rewind of a standard one). The stated cost: you do not remember the bishop that
  was on f6 three moves ago; you know where it went (the move list names squares,
  never pieces — see below) and you do not know what is on d6 now.
- The watcher sees **the side to move's eyes** — one "table viewpoint", which is
  the reading of "watchers never see hidden info" that makes the promise
  *provable* rather than merely safe (`docs/tournament-spec.md:24`,
  `docs/table-spec.md:25`). Decision, with its reason: a watcher who saw the union
  of both players' vision would know more than either player, and the promise's
  whole point is that watching buys you nothing a player did not have.
- `check` is told only about the side to move, and only to the mover and to
  watchers. A non-mover who learns the opponent "is in check" has learned where an
  attacker stands. Projection field becomes `null` for that seat — the repo's
  vocabulary for "the server is not telling you", never a quiet `false`
  (`src/actors.ts:213-222` is the same lesson in the other direction: `hints` is a
  paint decision, because a cleared `legalTargets` would refuse a click).
- A piece that walks into a square the viewer cannot see **leaves the viewer's
  board map** (`null`, not `blank`): the viewer has no evidence it is anywhere.
  `client/src/display.ts:217` already paints `board[name] ?? "blank"`, so an absent
  key paints the same tile an empty square does — which is what dark chess looks
  like, and it needs no new client rule.

### Wire shape

- Registry: `variants: { standard: "Standard", dark: "Dark" }`; the door's option
  becomes `chess - Dark` by itself.
- New `GameModule` field: `hidesInformation?: boolean` (absent = `false`). Declared
  by the module, read by the platform in exactly one place (the log-read rule
  below) — the same shape of opt-in `snapshotEvery` already uses
  (`src/games/index.ts:113-115`, `src/actors.ts:2073-2078`). It is what makes the
  redaction *rule* one rule that any future card game inherits, instead of a
  variant-name switch in `src/api.ts`.
- `view()` for `dark` returns a smaller `board` map (only lit squares carry a key,
  `null` for the rest — use `null`, not omission, so the client cannot read "absent"
  as "empty" by accident), plus one new field: `lit`, an array of square names that
  are currently visible to this viewer. `lit` is **absent** (`undefined`) for a
  non-redacting variant, so chess:standard ships unchanged bytes.
  - `lit` exists so the board can *show* fog instead of showing blank: one new CSS
    rule (`.sq-unlit` or the house's equivalent) dims an unseen square without
    claiming it is empty. `verify.sh` §1's pairing gate (every markup class needs
    its css rule, `scripts/verify.sh:426-467`) applies, and it is the gate that
    catches a dim class nobody styled.
- `legalTargets` for the mover stay whole (that player's own geometry leaks nothing
  about enemy placement), except per-target `captures` becomes `null` when the
  target square is unlit: a capture implies an occupant. `promotes` and `castle`
  stay (they name the mover's own pieces). The bot's target ranker
  (`client/src/bot.ts`, `client/src/personality.ts:63`) treats a null capture as
  unknown — no bonus, no penalty — which is the honest handicap, and worth a test.
- `myColor`, `mySeat`, `status`, `proposals`, `result`, `clocks`, `seatColor`
  unchanged. The watcher's `status` is the sentence the mover sees;
  `client/src/board.ts:129`'s "you are watching" copy stays.

### The log rule (this is the decision that matters most)

The log stays the truth and stays readable — that is the repo's transparency claim
(README: "every board a browser shows is a projection the server folded out of an
append-only event log"). But `game.move` rows carry `piece`, `check`, `posKey`,
`castling`, `epTarget` and a `captures` flag, so a spectator who reads
`/w/<watch>/events` during a running dark game learns the whole position at once.

Decision: **for a variant that declares `hidesInformation`, a read of a game stream
that has no `game.ended` row yet answers its `game.move` rows with the
information-bearing fields nulled, and says so in the body.** The instant the game
ends, the same read serves whole rows: hidden information is only worth hiding while
it is an advantage, and the post-mortem audit is what keeps the log honest.

| kept | nulled while the game runs | why |
|---|---|---|
| `ply, at, halfmove, fullmove, clocks, from, to, from2, to2` | `piece, san, captures, ep, castle, promotes, double, check, mate, stalemate, posKey, castling, epTarget` | the kept set is the move's skeleton, the ply counter and the clock; everything nulled either names a piece, states whether something was taken, or lets a spectator compute repetition and check from the truth |
| body gains `"redacted": true` and `"note": "…"` | | the reader is never silently handed a false statement |

- `san` is nulled *because the repo's SAN spelling is already a partial redaction*:
  `src/chess/rules.ts:310` spells it `from + to` plus a promotion letter — no piece
  letter, no disambiguation, no `+`/`#`. Keeping `san` would leak the promoted piece
  and (once someone "fixes" SAN) the moving piece. The deviation is worth recording
  either way (see Deviations below).
- Applies to `GET /w/<code>/events`, its `?download`, `?format=pgn` (below) and the
  `?from`/`?to` ranges; `Vary`/`Cache-Control` rules from `docs/protocol.md:583-617`
  keep working because the redaction depends on the stream's head, not on the
  bearer: a seated player reading the log gets whole rows only once the game is
  over, same as a spectator. (A *player* reading their own game's log mid-play is
  not entitled to more than their board said, and this is the cheapest rule that is
  true for both. Say it plainly in protocol §5, because it surprises people.)
- `watchDelay` is unaffected and stays exactly what `docs/spec-gap.md` entry 4 calls it: a
  client-side render hold. Row-level redaction, not a delay, is what protects a dark game.

### Copy

- Door: `chess - Dark` in the game box; the create card gains nothing (a variant is
  a variant). The preview line for a dark table: `hidden information - you see only
  what your pieces can see`.
- In-play note when a dark table seats you (one-shot, same channel as
  `client/src/board.ts:129`): `dark chess: you see your pieces and what they can
  reach; a piece that walks into the dark is gone from your board until it shows
  itself`.
- Spectator line: `you are seeing this game from the side to move's eyes`.
- Refusal (from the log-read/PGN rule): `that game is still hidden - the file would
  say more than the board is telling you` (409, `bad_command`, no new code).

### Tests / proof

- `test/module.test.js`: the vision function (each piece class, ray blocked by own
  piece and by enemy piece, king ray, pawn rays), the two seats' `board` maps
  differing on the same state, a watcher's map equal to the mover's, and `check`
  null for the seat not to move.
- `test/api.test.js`: `/w/<watch>/view` on a running dark table carries `lit` and
  nulls; the same read after `game.ended` does not; `/w/<watch>/events` during play
  answers `redacted: true` and the null fields; after the end it does not.
- `verify.sh` new section (numbered after 9, i.e. **10 dark variant**, renumbering
  the rest if the repo prefers — record the choice in README's prove list): drives
  a two-seat dark table over HTTP, asserts the two seats' boards differ, asserts
  the spectator's differs from both, asserts the log's redaction flips at the end,
  and asserts standard chess's bytes are unchanged (`lit` absent).
- This is also the first test that proves the redaction the platform already ships, so
  `docs/spec-gap.md`'s "Is the projection redaction actually proven against a game that hides
  information?" question got an *answered* entry.

---

## F2 — `listed`, and the live-now list

Roadmap M3 promised "the `listed` flag and a 'live now' list" (and `docs/tournament-spec.md`
wants it with viewer counts); this slice delivered it early, so the milestone plan carries it
on its own F1–F7 row. Who may list, without accounts: M1 already mints an `organizer` code
per table (`docs/spec-gap.md` entry 1) with seat 0's resume powers and no authority of its
own, and listing is that authority's first exercise (#18 in the same file).

### Wire shape

- Command `setListed {on, cmdId}` — table stream, actor `seat N` (the seat the
  organizer row names, 0). Refusals: the finished-table gate answers first for free
  (`src/actors.ts:1029-1030`); a session admitted by anything other than an
  `organizer` code is refused `not_your_seat`, `only the organizer code can list a
  table`. The client knows the kind already: the session frame carries `code`/
  `groupedCode` (`docs/protocol.md:510`), and `codesFor` is the credential rule in
  one place (`src/actors.ts:1950-1972`).
- Event `table.listed {on, bySeat}` on the table stream. `table.unlisted` is *not*
  a second type: `on:false` is the same row, same affordance, half the vocabulary.
- Projection: `table.listed` (boolean). `Preview.listed`, so the door can say
  whether the table it is previewing is on the list.
- Schema: `listed Boolean @default(true)`, `listedAt BigInt?`,
  `@@index([listed, status, expiresAt])`. Decision and its reason: the directory
  must answer from **one indexed query with zero actors resident** (loading 20
  actors to build a list is a DoS anyone holding a URL can cause, and idle actors
  are evicted by design, `src/actors.ts:41`). A column is an index on the log, not a
  second truth — the row is reproducible from `table.listed` rows, and the sweep
  clears it (`src/store.ts:546-560` already rewrites the table row; it drops
  `listed` in the same update).
- **Listed from creation, not by a press.** `store.createTable` stamps the pair in
  the same transaction as the row, the seats and the codes, so a table is on the
  directory the instant it exists and the organizer's checkbox is how a table comes
  OFF. The directory is the only way onto a table somebody has not handed you a
  code for, so an opt-in list is a list of the tables whose organizers remembered
  the checkbox — which on this box was four fixtures from a week ago while every
  table made since was invisible. The `@default(true)` is for rows written without
  the pair (a fixture, a hand insert); `createTable` names both columns itself.
- Staleness rule, stated because it is the bug class: `listed` goes false in the
  same commit that writes `table.finished` (`src/actors.ts:1437-1440`), and the
  sweep clears it on tombstone. So the directory cannot hold a finished table, and
  "a listed table nobody is playing" is a lobby, not a lie.

### `GET /api/live`

`200 {"ok":true,"limit":N,"tables":[{…}]}`, ordered `listedAt` newest first,
clamped silently (`limit` default 20, max 50 — the repo clamps a cursor rather than
refusing it, `src/actors.ts:1878-1888`, `docs/protocol.md:600-602`).
`Cache-Control: no-cache` (a changing list), no `Vary` (no per-reader difference).

Row fields, each one justified:

| field | why it is safe to show |
|---|---|
| `watch` | the raw watch code: a watch code is public by definition (`src/actors.ts:1968-1970`), and without it the row is not clickable. Read the live row only: `kind:"watch"`, `revokedAt IS NULL` |
| `name`, `status`, `game`, `variant`, `format`, `seriesLen`, `seatNames` | columns + the seats table; a name is what a watch door already shows |
| `line` | the door's one-line headline, spelled below |
| `watchers` | live subscriber count of the one actor that holds this table; `0` when nobody holds it. Ephemeral like `seatPresent`, never a log row |
| `listedAt`, `expiresInDays` | columns; `expiresInDays` is what the preview already says (`src/actors.ts:686`) |

**No new error code, no new rate bucket reason to dodge:** a new bucket class
`list` at 30/min, burst 10, added to `src/api.ts:124-134` and to `docs/protocol.md`
§7's table. Decision, with the argument the repo would otherwise demand: the
directory gets **no token guard**, because a read is not the guessing attack (codes
are the guess target and they are POSTed, §7), because it leaks only facts a watch
link already leaks, and because the row cap bounds the work; the bucket exists so a
script cannot make a scanner out of a door page. Guess-odds prose in §7 gets the new
row.

`line` composition is deliberately weaker than `headlineFor`
(`src/actors.ts:2272-2286`, which needs the actor's envelope): the directory builds
it from the row plus `pending`'s envelope JSON —
`"<name0> vs <name1 or (waiting)> - <status words> (<w>-<l>)"`, `status words` =
`one game` / `best of 3` / `game N` / `series decided` — so no actor is loaded.
This is also the moment to state, in `docs/spec-gap.md`, what `pending` really
holds (below, Finding 1).

### Door UI, and the destination it points at

A strip on the door pane (`#doorPane`, `public/index.html:22-36`), fetched when the
door opens and by an explicit `refresh` button — **no timer**, because this client
does no ambient polling for anything it can ask once.

- heading `live now`
- row `Men vs bots - game 2 (1-0) · 3 watching` → click goes to `/w/<watch>`
- empty `nobody is listing a table. make one`
- one line under the strip, the honest bit: `a listed table shows its watch link,
  its name and its players to anybody`
- the organizer's affordance lives in the share panel (`#sharePanel`,
  `public/index.html:222-225`): `list this table` checkbox, and its status line
  `on the live list - anybody can find it`.

`watchers` count on the *table's own* screen is not in scope; the strip is the
consumer. (Decision: the count is worth showing where a reader is choosing what to
watch, not where they already chose.)

**Shipped shape (spec-gap #24): the strip is a headline and `/tables` is the
destination.** The strip shows the five most-watched tables and a *see all* link;
`GET /tables` serves the app's own page (the same `index.html`, one pane up),
which reads the same route at the cap (`?limit=50`) and presents it the way a
browse needs it: sort (newest listed / most watching / last player action /
name), filter (every table / in play / between games / waiting for players /
somebody is watching / a clock is running), a search box over name/line/players/
variant/format, and every fact the row carries — `gameNo`, `hides` (the module's
answer), the pace, `listedAt`, `createdAt`, `lastPlayerAt`. One read per face:
the controls re-present the rows the read answered, so a keystroke spends no
rate-bucket token. The row's own fields are stated rather than parsed because a
TTL of 30 days means an abandoned listing is still a row, and without the two
instants nothing distinguishes a lobby from a table everybody forgot about.

The `status` column is written by the commit that knows the phase
(`CommitOptions.status`): `intermission` lands in the same guarded commit as
`intermission.started`, `live` with `game.started`, `finished` with
`table.finished`. Before that, `afterGameEnd` left the column alone and
`maybeStartGame` promoted it only from `lobby`, so a table could keep a phase its
own log had moved past — and the directory, which reads the column and never the
log (#18's zero-actor read), published the stale one. `lineFor` likewise says
`between games` rather than the next game's number, because "game 2" beside a
0-0 scorecard reads as a game in progress when what is in progress is the pause.

### Tests / proof

- `test/api.test.js`: unlisted table absent from `/api/live`; `setListed` by a
  watch session is 403 and by an organizer-admitted session is 200; a rotated watch
  code does not appear; a finished table leaves the list within its own finish
  commit; `?limit=999` is clamped, not refused; the bucket answers 429 in the
  shared shape. The row's key set is pinned (the five new fields included), and a
  real best-of-3 is driven to its intermission and back: the column's phase words
  and the headline's move together at every step, and `GET /tables` answers the
  app's own page with the pane, the controls and the bundle it names.
- `verify.sh` **11 live now**: create → `setListed` over HTTP → `GET /api/live`
  (container) lists it with its watch code → the public host lists it (proves no
  gateway change is needed: `/api/live` falls under the existing `location /`,
  `deploy/nginx-game.conf.template:30,63` — assert it, because a future conf that
  special-cases `/api/` would break it silently) → finish the series → the row is
  gone.
- §2 sqlite gains the column + index assertion (it already asserts every M1 table
  exists, `scripts/verify.sh:570-590`).

---

## F3 — start a table from a position

Net-new, and the cheapest thing here: the chess module **already** accepts a
non-standard start and validates it (`src/chess/games/index.ts` contract table at
`src/chess/module.ts:126-134`; the validation and its per-field `bad_config`
messages at `src/chess/module.ts:164-186`; `stateFromParts` at
`src/chess/rules.ts:155-174`). Nothing platform-side ever supplies it. This feature
plumbs it and puts it in the log.

### Wire shape

- `POST /api/create` body gains `start`: a **FEN string** (the format a human can
  paste and another site can hand you), max 512 bytes, and the create envelope
  keeps its 256 KB ceiling untouched (`src/api.ts:45`). `CreateInput`/
  `CreateFields` gain `start?: string` (`src/actors.ts:2344-2354`,
  `client/src/cmd.ts:176-185`).
- The server normalizes FEN → the module's structured `position` override (one pure
  function, pinned vectors, in the chess side of the tree: the platform stays
  ignorant of FEN exactly as it is ignorant of piece names,
  `src/constants.ts:1-9`). The module contract does not change.
- **The log carries it**: `table.created` payload gains `start` — the normalized
  FEN string, or `null` for the standard start (`src/actors.ts:614-627` is the row).
  Storing the *string* (short, normalized, human) rather than the parsed object is
  the decision, and the reason is fold-from-rows: the row is what a replay and an
  export must reproduce, and a normalized string is stable while an object invites a
  future field to drift.
- Why it must be in the row at all (not just in the `config` column):
  `client/src/history.ts:46-100` folds a *recording* from `STANDARD_START`, and its
  comment says the one variant this build plays starts there. An imported recording
  of a FEN game therefore renders wrong unless the file carries the start — and the
  file is the log (`?download` at `src/api.ts:516-526`), so a `table.created` row
  without `start` is an unopenable recording. `boardFromLog` gains its start from
  the row.

### Refusals

Reuse `bad_config` (400, `src/api.ts:58-84`) with `start`-specific sentences; no new
code. The rule list is the substance of the feature — the server owns the rules, so
it must refuse the positions a FEN can *spell* but chess cannot *be*:

- not 8 rows / a row that does not total 8 → `rank 3 names 61 squares`
- zero or two-or-more kings of a colour → `white has 2 kings`
- a pawn on rank 1 or rank 8 → `a pawn on a1 cannot exist`
- side to move missing / not `w` or `b` → `start.turn must be w or b`
- no king of the side to move → `white is to move and has no king`
- the side to move already in check → `white is to move but is in check - the move
  that got it there has to be in the game, not in the position`
- castling rights with no rook on that home square, or a king not on its home square
  → `black has queenside castling rights and no rook on a8`
- `epTarget` that no black/white pawn could have just made → `epTarget c3 cannot
  follow any last move`
- `halfmove` above 99 (already a drawn game) or `fullmove` 0 → `halfmove 140 is a
  drawn game already`
- a side with no pieces at all → `black has no pieces`

A position may be *unreachable from the start position* and still be legal; the
server refuses none of those, and says so in the door hint (decision: play the
position you pasted, do not audit its history).

### Series rules

- The start applies to **every game of that table's series**, including a rematch
  (`src/actors.ts:1407-1424` restarts in place; the start is a table fact, not a
  game fact). Decision and reason: a best-of-3 whose game 2 silently returns to the
  standard start would make the series about two different games.
- Colours still follow the table's `sides` policy (`src/actors.ts:192-205`); a
  position does not choose colours. `startColor` in the `config` column
  (`prisma/schema.prisma:25-27`) stays what it is.

### Copy

- create card, under the clock row (`public/index.html:98-102` is the pattern):
  field label `start position`, `placeholder="standard"`, hint `paste a FEN - the
  server checks it before anybody sits down`.
- refusal lines land in `#doorStatus` (`client/src/door.ts:461-465`).
- preview, when `start` is not the standard start: `starts from a position you
  pasted, not the standard one`; the door's `og:description`
  (`src/api.ts:875-886`) gains ` - starts from a position` for such a table, because
  a chat preview that hides it surprises the clicker.

### Tests / proof

- `test/rules.test.js` / `test/module.test.js`: the FEN parser vectors (pinned, the
  way `docs/protocol.md:95-145` pins code vectors), each refusal above asserted by
  name, and a game played from a pasted mate-in-one reaching `mate` on ply 1.
- `verify.sh` **12 start position**: create with a pasted FEN over HTTP, play it to
  its recorded end, `GET /w/<watch>/events?download` and assert the file's
  `table.created.start` is the normalized string and that folding the file from that
  start reproduces the final `posKey`; then create the same with a bad FEN and
  assert the named refusal.

---

## F4 — a PGN-flavoured export

Net-new, and the mirror of the log's promise: the file is **a rendering of the log**,
never a second source of truth. Everything needed is already in rows
(`docs/protocol.md:411-415`: `san`, `ply`, `fullmove`, `clocks`, `game.ended` with
its reason fields; `seat.claimed` carries the names; `table.created` carries names,
format and `expiresAt`).

### Route shape

`GET /w/<code>/events?format=pgn[&g=N]`, and `?download` composes with it:
`Content-Disposition: attachment; filename="newchess-<tableId>-game<N>.pgn"`
(`src/api.ts:516-526` holds the JSON shape today).

- `format` absent → today's JSON, byte-for-byte unchanged (the import path
  `client/src/history.ts:209-260` keeps working; **import stays JSON-only** — see
  the decision below).
- `format` neither `json` nor `pgn` → 400 `bad_command`, `format is pgn or json`.
- `Cache-Control`: `public, max-age=31536000, immutable` when the game's
  `game.ended` row exists, else `no-cache`. The immutability test is "this game can
  never change again", which is stronger and simpler than the existing
  "your `to` was below the head" test, and both statements belong in
  `docs/protocol.md:583-617`.

### The file, and the honest caveat

Headers, every one derived from rows only:

```
[Event "<table.name>"]
[Site "<CHESS_HOST or /w/<watch> - a watch code is public>"]
[Date "<YYYY.MM.DD from table.created.ts>"]
[UTCDate "<ISO from the same>"]
[Round "<g, i.e. the game number>"]
[White "<seat.claimed.displayName for the seat holding white, or ?>"]
[Black "<…black…>"]
[Result "<1-0 | 0-1 | 1/2-1/2 | *>"]
[TimeControl "<bMs for a clock, '-' for none>"]
[SetUp "1"]
[FEN "<table.created.start>"]        (only when start is not the standard start)
```

- `Result` mapping, spelled because it is where a lazy export lies: `mate`/
  `resign`/`timeout` → `1-0` or `0-1` from `winnerSeat`; `stalemate`/`threefold`/
  `fiftyMove`/`agreement` → `1/2-1/2`; a game with no `game.ended` row → `*`. A
  series is *not* exported as one file: `Round` is the game number and each game is
  one file, because a multi-game series has no single legal `[Result]`.
  (`[Termination]` is deliberately absent: the reason sentence would be a second,
  differently-worded copy of `game.ended.reason`, and the file already names the
  result.)
- Move text = the log's own spellings, decorated with `+`/`#` from each row's own
  `check`/`mate` flags (the row keeps the flag for the board; the export decorates
  the text — one derivation, so they cannot disagree), then numbered
  `1.e2e4 e7e5 2.g1f3 O-O`-ish — with castling named from `castle`/`from2`/`to2`
  (`O-O`, `O-O-O`, `0-0`-free) because the flags are there.
- **The caveat goes in the file itself**, as a PGN comment right after the headers:
  `{move text is this server's own coordinate spellings; the JSON export carries the
  authoritative fields}`. Decision: the repo does **not** upgrade SAN to full
  disambiguated SAN as a side effect of an export feature. That is a rules-engine
  change (piece letters, file/rank disambiguation, `+`/`#` at generation time) with
  its own log-format argument, it would change every `game.move` row's `san`, and it
  collides with F1's redaction (the piece letter is precisely what dark chess is
  hiding). Say that in `docs/spec-gap.md`, then decide SAN separately.

### Redaction coupling

For a variant declaring `hidesInformation` (F1), `?format=pgn` on a game with no
`game.ended` row is refused 409 `bad_command`: `that game is still hidden - the file
would say more than the board is telling you`. After the end, the export is whole.
No new code, one sentence in protocol §5 next to the redaction rule.

### Import: deliberately out

Decision: **the file format for opening a game stays the JSON log**; a PGN in, at
this point, would mean importing text the server must re-parse, re-disambiguate
(given a deliberately-ambiguous move text!) and then re-judge, and the append-only
log is the one place the rules were already judged. The FEN paste (F3) is the text
input this build needs; "import a PGN" is blocked behind "spell SAN properly", and
`docs/spec-gap.md`'s Not-implemented list is where that reason belongs.

### Copy

The replay row (`public/index.html:207-213`) gains one sibling link beside
`export`: `pgn`, and one line under it: `pgn is a rendering of the log - the log is
the truth`. `verify.sh` §1's gate that every `#id` in the markup is named by the
shipped bundle (`scripts/verify.sh:426-467`) now also names the new id.

### Tests / proof

- `test/api.test.js`: the exact byte sequence for a pinned short game (a mate in 3),
  each `Result` mapping, `TimeControl` with and without a clock, `[FEN]` present only
  for a FEN table, `?download` filename, the cache headers both ways.
- `verify.sh` **13 export**: finish a game, fetch `?format=pgn&download` over HTTP,
  assert `Result` names the winner the `table.finished` row named, and assert the
  JSON export of the same game is unchanged (the byte-compat claim F4 makes about
  itself).

---

## F5 — takeback: the log grows, it never shrinks

Closes a measured refusal (`docs/protocol.md:731-742`: `takeback` is routed to the
module at `src/actors.ts:1300-1302` and refused there with `"the chess module accepts
only the \"draw\" proposal in this build"`, `src/chess/module.ts:322-327`). The
proposal machinery — 60 s lapse, superseded by a move, `proposal.opened`/
`proposal.resolved` on the offer's own stream, no minimum age on the answer —
already exists and is already proven (`verify.sh` §6), so this feature is one event
type and one fold case.

### Shape

- Offer: `propose {kind:"takeback", arg:{plies}}`, `plies` optional, default 2,
  1..8. `arg` already rides a Proposal (`src/chess/module.ts:329`), and the
  projection already echoes proposals verbatim (`src/chess/module.ts:811-820`).
- Accepted → one new row on the **game** stream:

  `game.undone` — actor `seat N` (the answerer, like every accepted offer) —
  `{ply, taken, restored, pos, clocks, clockAtMs, bySeat}`

  where `restored` is the position in exactly the shape `init`'s position override
  takes (`board`, `turn`, `castling`, `epTarget`, `halfmove`, `fullmove` —
  `src/chess/module.ts:164-186`), and `pos` is the repetition map, and `clocks`/
  `clockAtMs` are stated below. The payload name is `game.undone` for the same
  reason the repo says a seat *left* rather than was deleted: it names the row, not
  an edit.
- Fold: `fold()` (`src/chess/module.ts:572-610`) gains one case that **assigns**
  the restored state — the same self-correcting property `clock.tick` has
  ("a committed clock accrual is absolute", `src/chess/module.ts:598-607`).
  Decision and its reason: an un-apply (undo stack) design would have to re-derive
  the repetition counts and the en-passant/castling rights from the plies it
  removed, i.e. re-run legality that the log already judged. A takeback row is a
  checkpoint, and the platform already has checkpoints (`snapshotEvery`,
  `src/actors.ts:2073-2078`); a fold that assigns from a row cannot drift.
  The honest consequence, recorded in `docs/spec-gap.md`: **a takeback row is a
  checkpoint row**, and `verify.sh` asserts the append-only property below so a
  reader cannot mistake it for a rewrite.
- Refusals (module, `bad_command`; `game_over` when the game has ended, which the
  module vocabulary already carries, `src/games/index.ts:34-45`):
  - `the game has not started, so there is nothing to take back` (`ply === 0`)
  - `that would undo 5 plies and only 3 have been played`
  - `the game is over - a takeback is for a game still in play`
  - a takeback is never proposable across an intermission (the game is over; the
    gate above answers) and never crosses a series boundary.
- An open offer is superseded by a move exactly as a draw offer is
  (`src/chess/module.ts:326-327`, `clearProposals` at 322-330) — no new rule.
- An accepted takeback does **not** clear the intermission/`result` machinery
  otherwise, and does not restore a resigned player's right to play: the answer
  happens before any end, because an end is a row and an offer that outlived one
  would be a time machine.

### The clock decision

`clocks` and `clockAtMs` in the row are **the values the state already had**: no
time is refunded, and `clockAtMs` is the instant of the takeback so accrual
continues from now. Reason, stated because it is a fairness rule and a player will
argue about it: undoing a blunder and getting the thinking time back is buying a
second try with somebody else's patience. A player may then `propose {kind:"extend"}`
(F6) and ask for the time back *consensually* — which is the whole reason F5 and F6
ship together and F6 is not simply "more clock".

### Repetition coupling

`pos` is carried for this: after undoing two plies, the restored position's count
must be the count it had *before* those plies, or the undone position would read as
"seen twice" and re-award threefold on the next move into it (`src/chess/module.ts:444-453`).
Decrement-only-from-the-map is the rule; a fold that assigned a bare board would
lose the counts and could only guess.

### Copy

- `takeback` button beside `offer draw` (`public/index.html:190` is the sibling).
- The offer row already spells non-draw kinds generically —
  `you offer ${kind} - waiting for your opponent` / `your opponent offers ${kind}`
  (`client/src/view.ts:217-235`), so **no new offer copy**: `you offer takeback`.
  The one addition worth having is the ply count in the offer text:
  `you offer takeback (2 plies) - waiting for your opponent`, taken from the row's
  `arg`, so the answerer is not guessing what they are consenting to.
- The move list gains an `undo` marker cell for the row (`client/src/history.ts:466`
  is where a cell is made); a takeback must be visible in the record, because the
  record is the transparency.

### Tests / proof

- `test/module.test.js`: a takeback restores board/turn/castling/ep/halfmove and
  `pos`; a takeback of 2 then a different move reaches a `posKey` the pre-takeback
  game never had; no refund (clocks equal the pre-takeback values, `clockAtMs` is
  the takeback's instant); threefold does not re-fire after an undo; each refusal.
- `test/api.test.js`: the offer/lapse/answer path for `takeback`, replay of the same
  `cmdId` returning the stored ack (`docs/protocol.md:325-333`), the row appears on
  the game stream and in `/events`.
- `verify.sh` **14 takeback**, and it is the section that proves the append-only
  claim: digest rows `1..k` of the game stream, press the takeback, assert the
  digest of `1..k` is **unchanged**, the head grew, and the board the next
  `/w/<watch>/view` names is the restored one.

---

## F6 — a per-move deadline, and real `extend` / `shorten`

Roadmap M3's async pace (`docs/tournament-spec.md:103-113` — Async: "per-match
deadline of 48 h … every completed game resets it") cut to the two-seat table, and
it closes two more measured refusals (`src/actors.ts:1347-1349` refuses `extend`,
`shorten`; `swapSides` stays refused, below). The flag vocabulary it needs already
exists: `game.ended reason:"timeout"` adds `flagged` (`docs/protocol.md:444-450`),
and the server's own 1 s tick drives clock work
(`src/actors.ts:2419-2437`, `src/chess/module.ts:662-700`).

### Shape

`clock` gains one field: `{wMs, bMs, perMoveMs}` — `perMoveMs` optional. Three
modes fall out of it, and each one is a real game people play:

| given | meaning |
|---|---|
| `wMs`/`bMs` only | today's behaviour, unchanged (this is the compatibility requirement, not a mode someone chooses) |
| `perMoveMs` only | correspondence: no bank, a move is due within the budget and nothing else |
| both | a bank *and* a per-move deadline; you must move within the deadline and your total is the bank |

- State: `s.perMove` (from config, at `init`) and `s.dueAtMs` (set at `init` to
  `nowMs + perMove`, and rewritten to `at + perMove` by each move). Enforcement in
  `tick`: flag when `nowMs >= dueAtMs`, or when the bank runs out — whichever the
  table configured — and end the game `timeout` with `flagged` naming the colour.
  **No new reason, no new event, no new error code.**
- The unused part of a move's budget does **not** roll over into the next move's
  deadline. Decision and reason: rollover is an increment (`30+20`), and an
  increment is a different game with a different unfairness profile; if a pair wants
  increments, that is a `incrementMs` field to add later with its own argument, not
  a side effect here. State it, because "per move" is read both ways.
- Log: the *rule* must live in the log (fold-from-rows), so `table.created.clocks`
  gains `perMove` (`src/actors.ts:623` is that field). The *state* side needs no row
  change at all: `clocks` in `game.move`/`clock.tick` payloads stays `{w, b}` (the
  bank after the event), and `dueAtMs` is state, surfaced only in the projection.
  That is the decision that keeps this feature from touching every row in the
  history: **the bank is the log, the deadline is the state, the rule is the
  config row.**
- Projection gains `moveMs` (the budget) and `dueAtMs` (the server's instant the
  side to move is due) beside the existing `clocks`/`clockAtMs`
  (`src/chess/module.ts:806-807`). The UI gets the deadline from the server rather
  than adding numbers, because a client-side sum of `at + perMove` is a second
  answer.
- `tick`'s existing no-clock early return (`src/chess/module.ts:662-700` and its
  comment about lapsing offers first) must keep lapsing offers when there is a
  deadline but no bank — that path was a bug once already, and the comment says so.

### `extend` / `shorten` move to the module

Decision, with its reason: what they change is *this game's* clocks, which are game
state the module owns; the table actor refused them only because it had nothing to
change (`src/actors.ts:1347-1349`). Route them where `draw` and `takeback` already
go (`src/actors.ts:1300-1302`), so the offer lives on the game stream and the
table actor's refusal list shrinks to `swapSides` alone.

- `propose {kind:"extend", arg:{ms}}` — adds `ms` to **both** seats' bank and pushes
  both deadlines by `ms`. Equal grant: an offer that advantages its own offerer is
  not an offer, it is a rule change one player made. `shorten` subtracts from both,
  and is refused when it would flag someone on the spot: `that would leave black
  with -40 s`.
- Both apply to **the current game only** — a new game is built from the table's
  configured clock (`src/actors.ts:1570-1575` passes `st.cfg.clock` to `init`), and
  copy says so: `the deadline changes for this game only`.
- Refusals: `that table has no clock to extend`, `ms must be between 1000 and
  86400000`, and (with `perMoveMs` set) an extension that moves the deadline past
  the bank is an extension of the bank only — one sentence, no special case.
- `swapSides` stays refused, and the honest reason is a good one to write down:
  colours are *derived* (`src/actors.ts:192-205`: seed + game number, pinned so a
  replay reproduces them), so a mid-series swap is a change to the derivation, and a
  log whose replay no longer reproduces the colours is a log that has started lying.
  If `swapSides` ever ships it is a `sidesSwapped` row that the derivation reads, not
  a config edit.

### Copy

- create card, beside `use a clock` / `minutes each` (`public/index.html:98-102`):
  `move deadline` (minutes, 1..43200, blank = none) and the plain-language line
  `a move left longer than the deadline loses the game - nothing else expires`.
- clock line on the board: `black - 2:31 left, move due in 0:47`, and
  `black to move - 41 s left of their deadline`.
- offer text via the generic pattern (`client/src/view.ts:217-235`) with the same
  arg-in-the-sentence rule as takeback: `you offer extend (30 min) - waiting for
  your opponent`.
- end copy (the result row, `client/src/view.ts:391-404` is the existing wording
  path): `black ran out of time` — the deadline and the bank share the `timeout`
  reason, and the sentence names the colour, not the mechanism.

### Tests / proof

- `test/module.test.js`: deadline accrual from `init`, a move resetting
  `dueAtMs`, no rollover (`at + perMove` twice in a row leaves the second deadline
  untouched by the first's spare), flag on deadline with no bank, flag on bank with
  no deadline, both when both are configured, offers still lapse on a deadline-only
  table (the class of bug the module comment already records).
- `test/api.test.js`: `extend` and `shorten` reach a verdict over HTTP, the equal
  grant shows in both seats' projection clocks, the refusal shapes.
- `verify.sh` **15 pace**: create a deadline-only table (small `perMoveMs`), one
  seat plays, the other never moves, poll until `game.ended` arrives with
  `reason:"timeout"` and `flagged` naming the silent colour, assert the acked
  `table.finished` names the mover as series winner, and assert a bank-only table
  created in the same run still behaves as it did before this feature.

---

## F7 — the nudge

Net-new, and the smallest thing here. `about.html`'s Not planned list rules out
"push notifications" because a subscription outlives the tab; a nudge is the
in-tab, log-recorded answer to the same need — the repo's own `Claim the win`
button already tells you the other seat has been away for 4 hours
(`client/src/view.ts:360-377`) and the only reply available today is to wait
7 days (`ABANDON_MS` in `src/actors.ts`, and `docs/spec-gap.md`'s abandonment question).

### Shape

- Command `nudge {cmdId}` — player-only (the watcher refusal already exists,
  `src/actors.ts:1004-1006`), table stream, actor `seat N`.
- Event `presence.nudged {seat, bySeat}` — table stream, beside
  `presence.joined`/`presence.left` (`docs/protocol.md:405-409`). It is a **log
  row**, not a transport-only frame, and that is the whole feature: a row is why a
  seat that returns in an hour still sees that they were asked, and it is why
  "transparency replaces trust" is not bent — the nudge is public.
- Refusals, in the repo's voice, each mirroring an existing one:
  - the finished-table gate answers first, free (`src/actors.ts:1029-1030`)
  - `nobody is seated in the other chair to nudge` — abandon's exact sentence
    (`src/actors.ts:1305`)
  - cooldown: `you nudged them 40 s ago - a new nudge waits 120 s`
- Cooldown knob: `NUDGE_COOLDOWN_SECONDS` default 120, in the actor's knob block
  beside `ABANDON_DAYS` (`src/actors.ts:47-58`), and documented in `.env.example`'s
  "Lifetime knobs" paragraph, which spells defaults out on purpose.
- Rate: rides the `cmd` bucket (`src/api.ts:124-134`) **plus** its own cooldown.
  The reason to say out loud: a per-IP bucket cannot guard a person, and a
  per-table lockout is exactly what `docs/protocol.md:618-623` refuses — a holder of
  the public watch link must not be able to freeze a player out of their own game,
  and the cooldown is per seat, judged from the row the seat already wrote.
- Projection: `table.lastNudge: {to, from, at} | null`. **No read/unread flag**, and
  the reason is a constraint rather than a preference: client storage is the session
  token in `sessionStorage` plus a per-tab watcher delay (README invariant), so
  there is nowhere honest to put an "I saw it" bit — the row's *age* is the message
  (`4 min ago`), and a nudge older than the cooldown is history, not a notification.

### Copy

- Sender's button, in the tools row beside `claim the win` (`public/index.html:194`):
  `nudge`, shown only when the other seat is away — the projection already names the
  fact (`seatPresent`/`steppedAway`/`absentSince`, `client/src/view.ts:111,133,160`)
  and `btnClaimWin`'s `title` already formats the away duration
  (`client/src/view.ts:371-376`), so the affordance appears off a server fact, which
  is this file's stated rule (`client/src/view.ts:344-348`).
- Its `title`: `they have been away for 3 h 12 min - ask them to come back`.
- Recipient's line, on `#connectionLine` / the note channel
  (`public/index.html:198`, `client/src/board.ts:79-129` is the note pattern):
  `dana nudged you (4 min ago)`.
- Refusal on cooldown lands in `#doorStatus`' sibling for in-play notes.
- The honesty line, in `docs/protocol.md` next to the event row (not in the UI,
  where it would be an apology): *a nudge lands in an open tab and in the log. There
  is no push, and that is the same decision `public/about.html` states; the row is
  what makes it survive a closed tab.*

### Tests / proof

- `test/api.test.js`: `nudge` reaches the other seat as a frame on the table stream;
  refused for a watcher (`not_your_seat`); refused while the other seat is claimed
  by nobody; refused twice inside the cooldown with the sentence naming the remaining
  seconds; **a reconnect's `tails`/`replay` carries the row** (the feature's whole
  claim, asserted as a transport fact); a nudge never appears in a `watch`-only
  session's `codes`.
- `verify.sh` **16 nudge**: two WS sessions, one drops (so `presence.left` lands and
  `absentSince` is real), the other nudges, asserts the row, asserts the cooldown
  400, re-enters with the resume code and asserts the nudged seat's replay contains
  the nudge.

---

## Cross-feature rules (decisions, not details)

These are the interactions that each need a ruling; all are cheap once stated.

1. **dark × start position (F1×F3).** Vision is seeded from *the position*, so a
   dark game from a pasted position starts with nobody having seen anything but what
   the pieces on that board can see. No special case: F1 chose no memory, so there is
   no "initial seen set" to reason about.
2. **dark × takeback (F1×F5).** The takeback row carries the *whole truth* board, and
   every viewer's `board`/`lit` are re-derived by `view()` from it. An undo therefore
   cannot leak a hidden piece to the wrong viewer, and cannot un-see anything (nothing
   is remembered). Worth a test, because it is the kind of coupling a reviewer
   worries about and it costs one assertion.
3. **dark × pace (F1×F6).** A deadline flag is server-awarded (`timeout`/`flagged`),
   so "I could not see the board" is not a defence against a missed deadline; and
   `game.ended`'s own payload names the flag, so a hidden-information game's end is
   public the moment it happens. One line in protocol §5's redaction rule: **the end
   of a game is never redacted.**
4. **dark × live now (F1×F2).** The directory row names the variant, so a spectator
   clicking a `chess:dark` row knows they are getting the table viewpoint. No new
   field is needed for that (the row already carries `variant`) — state it so nobody
   adds a `hidden` boolean to a listing.
5. **takeback × PGN (F5×F4).** The PGN renders the *resulting* move list: an undone
   ply simply is not in it, and the takeback itself is not a move. The log-JSON
   export is the rendering of the history; the PGN is the rendering of the outcome.
   Record the split in `docs/spec-gap.md` — it is the sort of "why is this missing
   from the file?" question that otherwise becomes a bug report.
6. **start position × PGN (F3×F4).** `[SetUp] 1` + `[FEN]` for a non-standard start,
   from the row, never from a re-derivation.
7. **nudge × pace (F7×F6).** A nudge's copy is where a deadline is most worth saying:
   when a seat is away *and* a deadline is running, the nudge's `title` names both
   (`they have been away 3 h 12 min - their move is due in 41 s`). One composed
   sentence, taken from two projection fields.
8. **listed × every feature (F2).** `listed` is dropped by the same commit that
   finishes a series, so no feature has to think about the directory; and the
   directory composes `line` from rows only, so a dark table's listing leaks nothing
   (`line` names players and a status, never a piece).
9. **`cmdId` and idempotency (F5, F6, F7, F2).** Every command here is an ordinary
   command: its ack is stored and replayable (`docs/protocol.md:325-340`), and
   `setListed`/`nudge` write rows like everything else, so a retry writes nothing.
   No feature needs a new idempotency story.
10. **`seq` (F1, F5, F7).** `game.undone` is a game-stream row; a nudge is a
    table-stream row. `docs/protocol.md` §4's measured warning ("a command that
    writes on both streams reports the table-stream row in its ack `seq`") already
    covers the clients, and each new event type gets its row in §5's catalog with
    its stream named, which is where clients learn it.

---

## Docs to change, and where the house rules bite

`docs/protocol.md` (normative): §3 command table gains `setListed`, `nudge` and the
new `clock.perMoveMs`/`start` create fields; §3's offer-kind paragraph gets rewritten
because "the kinds a client can drive to a verdict are `draw`, `endSeries` and
`abandon`" becomes `draw`, `takeback`, `extend`, `shorten`, `endSeries`, `abandon`,
and `swapSides`/`rematch` are what remains refused; §5 gains `table.listed`,
`presence.nudged`, `game.undone`, `table.created.start`,
`table.created.clocks.perMove`, the redaction rule and its "kept/nulled" table; §6
gains the `?format=pgn` rendering and its cache rule; §7 gains the `list` bucket and
the no-guard argument for `/api/live`; §9's gap list **shrinks** — `takeback`,
`extend`, `shorten` leave it (each moves to the body with a test), `rematch` and
`swapSides` stay, and the section gains the dark-log-redaction note if the repo wants
it stated as a gap rather than a rule.

`docs/spec-gap.md` (decisions, numbered from 12): (12) a game that hides information
redacts its *log read* while it runs and is whole afterwards — the deviation from
"the log is public to anybody with a watch code"; (13) a `game.undone` row is a
checkpoint row; (14) a per-move deadline does not roll over; (15) `extend`/`shorten`
are game-scope and live in the module, `swapSides` remains refused because colours are
derived; (16) the PGN export renders the log's own coordinate move text and a
caveat comment, and imports are not PGN; (17) `start` is stored as a normalized FEN
string in the `table.created` row; (18) `listed` is a column pair plus an index, i.e.
an index on the log, cleared by finish and by sweep; (19) `watchers` in a listing is
ephemeral live state, not a log row; (20) no client-side memory of seen squares in a
dark game. A twenty-first came out of the build rather than out of this list: the
engine's coordinate move text, recorded as a deviation because F4 put it in front of
strangers. And the "Open questions" section gained answers for *is redaction proven*
(yes, as of F1: `verify.sh` §10 and `test/module.test.js`), and *may seat 0 publish a
table* (the organizer code, not the seat).

`NEWCHESS_MILESTONE_PLAN.md` + `public/about.html`'s three tiers moved lines: the async pace
arrived in its two-seat form and the manual pace is still open, `webhooks` and tournaments
stay open, `watch link, invite link, resume code` gained `list a table` under Complete, and
the Todo list names `swapSides` and `increments` as openings rather than pretending either
is a side effect of another feature. README's feature list and its prove list carry the new
sections (0–16), and its "Where the design lives" gained this file's bullet.

This file landed at `docs/feature-specs.md`, its natural home, because `Dockerfile:42`
already COPYs all of `docs/` and `.dockerignore:36-37` un-ignores it, so a file there is
served for free. **`verify.sh` §1's gate only fires on links** (`scripts/verify.sh:561-564`:
every `href="./docs/…"` in a *shipped* page must exist in the tree the container serves), so
adding the file was safe, and `public/about.html`'s "Read more" names it — do both or
neither, and that gate is what proves it.

`.env.example` carries `NUDGE_COOLDOWN_SECONDS=120` in the knobs paragraph, spelled as
a default with its policy sentence, matching the file's existing comment style.

`scripts/bundle-sha256.txt` + §1's pairing gate: every new control (`pgn` export link,
`start position` field, `move deadline` field, `nudge` button, the live-now strip) must be
named by the rebuilt bundle, and the fog-dim class must have its css rule. That gate is the
repo's defence against a client change that never got rebuilt (`scripts/verify.sh:426-467`
says so) and it had to be updated in the same commit as the markup, not after.

---

## Verification summary, feature by feature

New `verify.sh` sections **10–16** (10 dark, 11 live now, 12 start position, 13
export, 14 takeback, 15 pace, 16 nudge), each a single gate that prints `SKIP` with
its reason when the box cannot run it — the file's own rule (line 7-8). Each feature
also names its unit file (`test/module.test.js`, `test/rules.test.js`,
`test/store.test.js` for the F2 columns, `test/api.test.js` for every wire claim),
run on the container's Node as §0 does, because a suite on a different Node is worth
what it proves about the runtime that ships.

Two of them are load-bearing beyond their own feature and are the reason to ship
this set rather than a set of UI garnish: §10 asserts the redaction the platform
shipped and never proved, and §14 asserts that rows `1..k` digest the same before and
after a feature that "undoes" something — the append-only claim, tested instead of
asserted.

---

## Findings noticed while reading (fix these when you touch the files)

1. **`prisma/schema.prisma:33-36` documents `pending` as "Open proposals as JSON
   array"; it actually holds the actor's envelope.** `src/actors.ts:610` and `:2163`
   write `st.env` there, and `src/actors.ts:434-448` reads `colorSeed`, `gameNo`,
   `games`, `seriesOffset`, `intermission`, `seriesResult`, `offer`, `absentSince`
   back out of it; `src/store.ts:820-821` is a blind JSON write, and the sweep's
   `pending: "[]"` (`store.ts:546`) clears the envelope, not a proposal list. This
   matters directly to F2 (the directory reads wins out of it) and it is the kind of
   stale comment that outlives its code. Fix the comment, or rename the column —
   renaming costs a migration for a doc win, so the comment is the cheap correct fix.
   *Fixed: the comment now names the envelope.*
2. **The engine's `san` is coordinate-with-promotion only**: `from + to` plus the
   promotion letter — no piece letter, no file/rank disambiguation, no `+`/`#`. It is
   not wrong — it is consistent, it is what the log stores and what the move list
   displays — but the docs never said so, and F4 makes it visible in a file a stranger
   will open. Either record the spelling as a deviation or schedule real SAN as its own
   change; do not decide it inside an export feature, and note F1's coupling: the piece
   letter is exactly the thing a dark game is withholding.
   *Recorded: #21 of `docs/spec-gap.md`, with the coupling stated there and the caveat
   comment in the exported file itself (#16).*

## What is deliberately not in the set

- **`rematch` reachability** (`docs/protocol.md:733-739`, spec-gap §9.1's twin). It is
  a one-line exemption of the finished-table gate for one verb+kind, and the repo has
  measured it to death already; it belongs in the next bug-shaped commit, not as a
  feature with a section of its own. If it is bundled with anything, it bundles with
  F6's gate work, since both touch `src/actors.ts:1029`.
- **`swapSides`** — refused for a real reason (F6 §swapping), and the reason is the
  deliverable.
- **Webhooks** — the outbox is provisioned (`prisma/schema.prisma:193-201`) and M2's
  drain is the natural owner; a webhook target is a *URL a player supplies*, which
  makes the server fetch an address somebody typed, and that deserves its own
  security decision (target allow-listing, what a redirect may do) rather than riding
  in as feature 7 of a design sketch.
- **Watcher chat, accounts, ratings, push** — `public/about.html`'s "Not planned" tier rules
  them out on identity/storage grounds that no feature here weakens. F7 is the in-tab
  answer to the same need.
- **Real SAN**, **increments**, **manual pace**, **brackets**: each has an opening
  named above and none of them is a side effect of another.
