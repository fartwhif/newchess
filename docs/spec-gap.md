# Where this build differs from the specs

`docs/table-spec.md` (the two-seat table, M1), `docs/tournament-spec.md`
(brackets, M2-M4) and `docs/feature-specs.md` (the six features this build
implements) are design sources, not contracts. This file records every
place the shipped code does something other than what those say, and for each
question they left open, the default this build took. The wire format, the
credential model and the code alphabet are normative in `docs/protocol.md`; the
milestone boundaries are in `NEWCHESS_MILESTONE_PLAN.md`. Read this file as the
list of *decisions*, so a future reader does not mistake a deliberate choice for
a bug, or a deliberate choice for a contract.

Measured runtime gaps belong to `docs/protocol.md` section 9, which carries the
status codes, and are not restated here. What that section still measures after
this build: `swapSides` is refused - #15 records why that one is a decision
rather than a missing feature. `takeback`, `extend` and `shorten` were on that
list and left it: each now reaches a verdict, and the two that changed a game's
own state (#13, #15) belong to the body of this file, where the reason is.
`rematch` left it too: the finished-table gate now exempts a rematch offer and
its answer on a decided series, so the run-back reaches its verdict.

## Deviations from `table-spec.md`

**1. Four codes are minted per table, not three.**
table-spec section 2 defines exactly `watch`, `invite`, `resume`.
`src/actors.ts` create (`:555-558`) mints four: `watch` (30 bits, unlimited),
`invite` (40 bits, single-use, seat 1), `resume` (60 bits, seat 0) and
`organizer` (60 bits, seat 0). The extra one is `organizer`, which
tournament-spec section 2 lists as the tournament's "run" code: a quick match is
that spec's own preset ("creator pre-seated as organizer and entrant"), so the
admin credential is provisioned now rather than added later. In this build an
`organizer` code has **exactly the powers seat 0's `resume` has** - it admits
seat 0 on entry (`actors.ts:707`), rotates itself with the same theft semantics
(`:1463` bumps the seat generation), and may reissue the watch and invite links.
It has no admin authority of its own yet, and listing the table (#18) is the first
exercise of the authority it now has; the rest of tournament-spec section 2's
organizer powers lands in M2. `join` and `entrant`, the other two kinds that section
adds, are present in the code **format** only (`src/codes.ts` gives each a data
length, and protocol section 1 shows `join:0` canonicalizes into `invite`'s
lookup space) but are never minted, so M2 can introduce them without a format
change. The entry, claim and reveal paths already treat `join` exactly as
`invite`, so those paths are M2-ready with no M1 caller. Two exceptions M2
must widen when it mints the other kinds: `rotateCode`'s kind gate accepts only
`watch`/`invite`/`resume`/`organizer` (the tournament spec's "Join code leaked
→ rotate the Join code" and "Entrant code stolen → the owner rotates it"
remedies have no M1 caller until then), and the reusable-kind test
(`actors.ts:999`) lists only `watch`/`resume`/`organizer`, so an `entrant` code
is spend-once and reveals nothing on entry rather than behaving like `resume`.

**2. An invite never expires on a clock.**
table-spec section 2 gives the Invite a lifetime of "single-use, dies on claim,
expires after 7 days." `src/store.ts` sets `expiresAt: null` on every minted and
rotated code (`:693,728`), and nothing ever writes a value into it. An invite
therefore dies on its **claim** (`claimCode` flips `uses` and self-revokes at
`maxUses`, `:656-668`) or on a **reissue** by the sharer (`rotateCode` sets
`revokedAt`), but never because a week passed. The claim SQL keeps the
`expiresAt IS NULL OR expiresAt > now` guard (`:660`), so adding a clock later
needs no schema change; the build simply declined to start one. The default:
a table the players never finish expires as a whole (section 4 below, 30 days
from the last player action) and takes its unspent invites with it, which covers
the case the 7-day rule aimed at without a per-code timer to sweep.

**3. The event log has per-game streams, so its primary key is not what the
sketch shows.**
table-spec section 5 sketches `events(table_id, seq, ... PK(table_id, seq))` -
one chain per table. The implementation keys events `(streamId, seq)`
(`src/db.ts`, README's table), where a stream is `t:<tableId>` for the table or
`g:<tableId>-<gameNo>` for one game of a best-of/playN series. This is the
single-writer actor's substrate, not a rename: a table-stream seq and a
game-stream seq advance independently, and a `move` advances only its game
stream. Three tables the sketch omits follow from the same model: `series` (one
row per game: the module state, its stream's next seq, and the result -
`store.ts`), `commands` (the materialized promise of section 5's "idempotent
commands" - one row per accepted `cmdId` holding the exact ack to replay), and
`outbox` (the M2 match-advancement seam; M1 writes nothing here). The one
consequence a reader must know: the number a command ack names is the seq on the
**stream that command wrote to**, and for a move that is the game stream, not the
table stream.

**4. `watchDelay` is a client-side hold, not a server-side fan-out delay.**
table-spec section 6 frames an optional `watchDelay` (0/30/60 s) as part of
fan-out. In this build the server pushes every event as it commits and applies no
delay (protocol section 6 states this plainly: `watchDelay` is not in the wire
contract). The hold is the client's: `client/src/watch.ts` keeps the 0/30/60 s
selector choice in `sessionStorage` and delays only its own render, mainly to keep
a spectator from seeing a move before the players in the room react to it. Regular
chess has no hidden board information to delay, and the server never holds a frame
back.

**5. A session token is 256 bits, not 128.**
table-spec section 6 says session tokens are "random 128-bit." `src/actors.ts`
mints `randomBytes(32)` rendered base64url (`:892`), i.e. 256 bits. The change is
one direction only - strictly more entropy, same storage (stored hashed) - and
was taken so a token brute-force sits comfortably below the table-code guess
floor rather than at it. Not a weakening; recorded so a reader checking spec vs
code does not flag the mismatch as accidental.

**6. A private code in a link is `#code=<code>`, and the client also accepts
`&code=<code>`.**
table-spec section 2 shows invite/resume links as the bare fragment `/#H4TP...`.
`client/src/share.ts` emits `${origin}/#code=${code}` for every non-watch code
(`:35-45`), and `client/src/main.ts` reads it with `/#&]code=([^&]+)/` (`:831`),
so a fragment **or** a query parameter names the code. The prefix is deliberate:
it distinguishes "this link carries a code" from any other fragment the app
might set, and the query form survives a chat app or browser that percent-encodes
or drops fragments. The read-back rule is unchanged - the credential is stripped
with `history.replaceState` (`:877`) and a private code still never reaches the
server, a log, or an unfurl bot. The watch link is unchanged: a real path
`/w/<code>` (`share.ts:40`), because that one is meant to be shared.

**7. Table config is typed columns, not a `config` blob.**
table-spec section 5 sketches `config` as one column. The schema spreads it into
`game`, `variant`, `format`, `seriesLen`, `sides` and `clock` columns (README's
table list). The consequence: the series format and sides rule are indexable and
auditable per table rather than locked inside a serialized value, at the cost of
a column per knob a future game might want. Accepted for a platform whose whole
job is reading those knobs on every command.

One knob has since joined the blob rather than the column list, and it is the right
kind of knob to put there: `hints` (`[seat 0, seat 1]`, who gets the legal move
dots) is read once per projection by `hintsOf` in `src/actors.ts`, is never
filtered on, and means nothing to a game the platform has not met yet - a column
would buy indexability nothing while making the migration that adds it mandatory
for every deployment. The colour-draw seed already sat in this blob for the same
reason. The line to keep: anything a *command* is decided on (`format`,
`seriesLen`, `sides`, the clocks) stays a column.

**8. The New table card prefills a table name; the spec leaves the field blank.**
table-spec section 3 lists "optional table name" among what the form asks for and
says nothing about its starting state. This build never shows it empty: opening the
card writes a generated name - one entry from a 100-word adjective list and one from a
100-word place list, nothing appended (`client/src/names.ts`, `"mossy loading dock"`) -
*shuffle* mints another, and the first keystroke hands the box to the player
(`client/src/door.ts`, `suggestTableName`/`nameTyped`), so a visit back to the card
remints the suggestion but never overwrites a name somebody typed. Why:
`actors.ts` treats the name as a free-text label clamped to 48 characters (`NAME_MAX`,
`:320-325`) and lets tables share one, so nothing is being guessed about the visitor -
their own name is still a field they type - while the default that used to stand there
(`actors.ts:548` `|| "Table"`) is what a group chat sees as four tables with the same
headline. The 100 x 100 = 10 000 pairings come from physical, sensory words only - no
`haunted`, `abandoned`, `secret` or `bloody` - and nothing filters a combination: an
odd pairing (`"foggy elevator"`) stays in because one that does not make literal sense
is what makes a name stick. Each list is numbered 00-99 by its order in the source, so
two digits apiece name a pairing (`6695` is adjective #66 plus place #95).

The name used to end in a 4-character tag drawn from the codes' alphabet (`"mossy
loading dock 6PQH"`), on the theory that a name pasted into a chat should keep pointing
at one table. That theory is wrong for this build, and the tag is gone: a name is not a
key here. `actors.ts` never looks one up and never deduplicates one, `docs/protocol.md`
documents `tableName` as an optional free-text label, and the codes are the only thing
that identifies a table - so the tag bought a property no consumer reads, while putting
four characters of uppercase base32 into a box the player is meant to read aloud and
into every headline, link preview and `og:title` the name reaches. Its removal also
removed the last reason `names.ts` spelled the code alphabet a second time; `codes.ts`
owns that alphabet now, and `scripts/verify.sh` §1 asserts the shipped bundle contains
exactly one copy of it.

Repeats are accepted, not designed away. With nothing appended, two draws can spell the
same string - over 1 500 draws from a 10 000-name space that is the ordinary
birthday-collision result (measured: 1 364-1 422 distinct of 1 500 draws),
and it costs nothing, because no lookup depends on a name being unique. So the draw keeps
no state: no used-name list, no bag, no "not the last one again" memory. This file used
to carry such a memory as a wrapper (`newNameSuggester`, a `Set` of names one card had
shown) precisely because the tag's removal would have made a repeat look like a dead
button; with the tag gone that wrapper was added and then taken out again, and the claim
is now the opposite way round - `check-names.mjs` asserts statelessness by demanding that
1500 live draws *do* repeat. The suggestion remains entropy the client
chooses and the server never trusts: it is sent as an ordinary `tableName`, and no name
is reserved, deduplicated or looked up. `client/scripts/check-names.mjs` asserts the
lists, the two-byte index mapping (all 65 536 values per index: every entry reachable,
each getting 655 or 656 of them, both bytes load-bearing, byte order pinned by hand),
that the composed name is the pair and nothing else (including that bytes past the four
the indices read change nothing), that all 10 000 pairings spell distinct names, and the
length by enumeration; `scripts/verify.sh` §1 asserts the generator is actually inside
the shipped bundle.

The same prefill is why the create refusal names *which* name it wants. `actors.ts`
answers a missing player name with "set your player name - the table name is optional",
and the card's own blank-box check reuses that exact sentence and puts the cursor in
`#inpMyName` (`client/src/door.ts`, `NO_PLAYER_NAME`/`focusField`). It used to read as a
complaint about the wrong box: the card said "a table needs a name to sit down with" while
the server's create refusal said "creating a table needs a name to sit down with" and the
door relabelled every `bad_name` - create and seat-claim alike - as "a player needs a name
to sit down with", so a visitor who had just found the table-name box filled in was told the
table lacked one. `scripts/verify.sh` §4 compares the server's live message with the
sentence in the shipped bundle, which is the only thing that keeps the door's local answer
and the server's answer the same words for the same empty box.

**9. The player-name box ships prefilled with `player`; the spec leaves it blank.**
table-spec section 3 asks the form for "a name to sit down with" and says nothing about a
starting value. The box is the one the create refusal exists to police, so the build puts a
default in it - the word for what the field is - and the player types over it. The default is
the HTML's, never the server's: `actors.ts` still refuses a name that clamps to nothing
(`:544-547`), so a raw API caller or a cleared box meets the honest refusal instead of a name
invented on their behalf, and the protocol's documented 400 `bad_name` for a create with no
name stands. Why a default at all: the card already prefills the *table* name from the
generator, so leaving only the seat's own field empty made the one field the table cannot be
created without look like the one field that did not matter.

**10. Legal move dots are a per-seat handicap; neither spec mentions dots.**
table-spec section 3 lists the fields the *New table* card asks for, and the painted
legal-target list - what this build shows a player about where a picked piece may go
- is a client affordance the specs never describe, so there was no spec sentence to
amend when it became a knob. Two boxes, because the decision is per seat, and both
start checked, because "no handicap" is what every table built before this existed
means. The knob is deliberately a DISPLAY fact only: the projection still carries
that seat's full `legalTargets`, because a move is accepted on the pair clicked being
IN the list, so withholding the list would take away the seat's ability to move
rather than its map. The value is read leniently in one direction (`hintsOf`: only an
explicit `false` blinds a seat) so a log written before the key existed keeps the
behaviour its players chose, and it travels to BOTH chairs and onto the invite
preview, because a handicap one chair cannot see is a setup the other would have to
explain out loud.

**11. The auto player ranks the server's targets; the specs never describe it.**
The `auto` seat is inherited from the 2023 client this repository began in, and
neither spec mentions an auto player (tournament-spec's "seed" is bracket seeding).
Until this build it had one behaviour: uniform over `legalTargets`. It now has four
personalities, which deviates only in the sense that the specs are silent - what is
worth recording is the LIMIT a personality is held to, because that is the limit a
reader must not relax: a style may rank only facts a target already carries
(`captures`, `ep`, `castle`, `promotes`, its UCI coordinates, and the piece
names the PUBLIC board states at its two squares). It may not generate a move, filter
an illegal one, or claim to see a check - `legalTargets` has no `check` field (the
verdict exists only on the `game.move` payload), so no option promises one. Two
consequences a reader would otherwise assume:
the ranking never reaches the wire (the bot sends the same `move` a click sends, so a
style changes no wire shape and no other client can tell one from another), and
`blind` - the option the box preselects - IS the pre-existing uniform pick, drawing
exactly one number per turn, so a game recorded at a seed replays the same after the
change. `scripts/verify.sh` §1 runs `client/scripts/check-bot.mjs`, which asserts each
ranking, the promotion read against SAN/FIDE/UCI spellings (knight promotion is
`e8=N`/`e7e8N`/`e7e8n`), and each dropdown label against the blurb in `personality.ts`
it is generated from.

## Decisions the six-feature slice took

Entries 12-24 are the rulings `docs/feature-specs.md` asked for and the ones its
build had to make. Current entries describe regular chess. #23 records the
idempotency record's current shape and its compatibility with records written
before variant normalization.

**13. A `game.undone` row is a checkpoint row.**
A takeback could have been built the obvious way - keep the plies and un-apply them
- and this build chose instead to append one row that *assigns* the restored state.
The reason is the fold. An un-apply has to re-derive the repetition counts and the
castling and en-passant rights from the plies it removed, i.e. re-run legality that
the log already judged, and every rule the module enforces (threefold, fifty-move,
the move numbering) is a read of state the rows must therefore carry anyway. A
checkpoint needs none of that re-derivation, and the platform already has
checkpoints for exactly this reason: `snapshotEvery` on `chessModule` in
`src/chess/module.ts` and `maybeSnapshot` in `src/actors.ts` write a fold
checkpoint every 50 events, and "the fold reproduces what `apply` produced" is an
asserted invariant, not an aspiration. A fold that assigns from a row cannot drift;
a fold that re-derives can, and would drift exactly at the feature that adds the
case.

Two consequences a reader must not relax. **A takeback does not shrink the log**:
the rows a stranger digests as "the game so far" are the undone plies plus the
checkpoint, and the head grew. That is why `verify.sh` §14 digests rows `1..k`
before and after a takeback instead of trusting this sentence - the append-only
claim is the one a feature named "takeback" is most likely to break quietly. And
the payload carries `restored` in exactly the shape `init`'s position override takes
plus `pos`, the repetition map with the undone plies' occurrences decremented,
because a row that assigned a bare board would lose the counts: the restored
position would read as "seen twice" and re-award a threefold draw on the next move
into it. No time is refunded either - `clocks` and `clockAtMs` are the values the
state already had, at the instant of the takeback - because undoing a blunder and
getting the thinking time back is buying a second try with somebody else's
patience, and time back is an `extend` both seats agree to (#15).

Anchor: `undonePayload` in `src/chess/module.ts` (the row's writer, called from
`apply`'s accepted-offer path) and `case "game.undone"` in that file's `fold`.

**14. A per-move deadline does not roll over.**
"Per move" is read both ways by players, so the ruling is stated rather than
implied: each move rewrites the deadline to `at + perMove`, and the unused part of a
move's budget is gone. The reason is that rollover *is* an increment (`30+20`), and
an increment is a different game with a different unfairness profile - one seat can
bank a reserve out of quick moves and spend it later, which is a thing a pair should
choose knowingly, not get from a field named `perMoveMs`. If increments are wanted
they are an `incrementMs` field with its own argument, and they are named as an
opening in `NEWCHESS_MILESTONE_PLAN.md`'s M3 row and `public/about.html`'s Todo
rather than being quietly delivered here.

What a deadline costs is nothing the platform did not already own: the server's own
1 s `tick` flags when `nowMs >= dueAtMs` **or** when the bank runs out - whichever
the table configured, and both when both - and ends the game under the existing
`timeout` reason with `flagged` naming the colour: the deadline borrows the bank's
whole verdict vocabulary, so flagging needs no new reason, no new event and no new
error code. The bank is the log, the deadline is the state, and the rule is the
config row: `clocks` stays `{w, b}` on every row it appears on, and the deadline
needs no row of its own at all - a move rewrites it from that move's own instant
(`at + perMove`), which is already in the row, and it rides a `clock.tick` payload
**only when an accepted `extend`/`shorten` moved it**, which is what lets the fold
assign it without touching every row in the history. The projection carries `moveMs`
and `dueAtMs`, so the UI reads the server's deadline instead of adding numbers to
timestamps and producing a second answer. One trap this feature had to dodge is
recorded in the module's own comment: `tick`'s early return for a table with no
clock must still lapse open offers, so a deadline-only table has to lapse them too -
that path was a bug once already.

Anchor: `init`, `apply` and `tick` in `src/chess/module.ts` (where `perMove` and
`dueAtMs` are set, rewritten and enforced) and `view` in the same file (where
`moveMs` and `dueAtMs` reach the projection).

**15. `extend` and `shorten` are game-scope and live in the module;
`swapSides` stays refused because colours are derived.**
`extend` and `shorten` were refused by the table actor, and the actor refused them
because it had nothing to change: what they change is *this game's* clocks, which
are game state the module owns. A refusal that means "nobody here owns this" is a
routing bug wearing a policy's clothes, so they are routed where `draw` and
`takeback` already go and the offer lives on the game stream, which leaves the
actor's refusal list holding `swapSides` alone. Both apply to the current game only
- a new game is built from the table's configured clock - and an answer copies that
sentence plainly, because "extend" sounds like it should outlive a game.

An accepted grant is **equal in both seats**, and that is a decision rather than a
detail: an offer that advantages its own offerer is not an offer, it is a rule change
one player made. `shorten` is refused outright when it would flag someone on the
spot (`that would leave black with -40 s`), because an offer cannot take a win away
from a seat that already had it.

`swapSides` is refused with the explicit message `swapSides would change the colour
derivation used by replay; seat colours are derived from the table's sides policy,
seed, and game number`. A table's colours are *derived* - `colorsForGame` in
`src/actors.ts` computes them from the sides rule, the seed and the game number,
and the comment on that function says why it is never `Math.random`: replaying the
log must put the same colour behind the same seat. A mid-series swap is therefore
a change to the derivation, and a log whose replay no longer reproduces the colours
is a log that has started lying. If `swapSides` ever ships it is a `sidesSwapped`
row that the derivation reads, not a config edit.

Anchor: `colorsForGame` in `src/actors.ts`, the accepted-offer path of `apply` in
`src/chess/module.ts`, and `TableActor.propose` in `src/actors.ts` (the gate the
refusal answers from).

**16. The pgn export renders canonical SAN and imports stay JSON.**
The file is a rendering of the rows. New rows carry SAN directly; legacy coordinate
rows are reconstructed from the replay position (including takeback checkpoints).
Castling uses the king's landing square (`g1`/`g8` kingside, `c1`/`c8` queenside),
and `from2`/`to2` name the rook's home and hop rather than the test for castling
side. Check and mate suffixes come from the same move derivation as the board.
If replay context is unavailable, legacy stored text is retained with its
check/mate decoration rather than inventing SAN.
The caveat sits in the file itself: *move text is Standard Algebraic Notation
(SAN); the JSON export carries the authoritative fields*.

Three rulings that otherwise surface as "why is this wrong with the file?": **a
series is not one file** - `Round` is the game number and each game is its own
file, because a multi-game series has no single legal `[Result]`; **`[Termination]`
is absent**, because a reason sentence would be a differently-worded copy of
`game.ended.reason` and the file already names the result; and **the pgn renders the
outcome while the JSON log renders the history**, so a taken-back ply is simply not
in the move text and the takeback itself is not a move: the undo becomes a comment
anchored at the position its checkpoint restored - which is where PGN lets a comment
sit (`1.e4 {takeback: 2 plies taken back} e5 ...`), so a stranger who replays the
move text lands on the board this server has rather than on a board it no longer has -
and the JSON export beside it
is what shows the `game.undone` row (#13). `[SetUp]`/`[FEN]` appear only for a
non-standard start, taken from the row and never re-derived (#17).

Import goes the other way and stays the JSON log. A PGN in would mean re-parsing and
re-disambiguating text that is deliberately ambiguous (see #21) and then
re-judging moves the append-only log already judged, and the log is the one place
the rules were decided. The FEN paste (#17) is the text input this build needs;
"import a PGN" remains out of scope; move text input accepts SAN, FIDE algebraic,
and UCI, but importing a PGN file is a separate feature.

Anchor: `exportFile` in `src/chess/module.ts` (the writer; regular chess has no
hidden-game refusal), the `?format=pgn` leg of `router.get("/w/:code/events"` in
`src/api.ts` (which builds what it is handed via `exportContext` there), and
`toMoveRec` in `src/chess/rules.ts` (the spellings it renders).

**17. `start` is stored as a normalized FEN string in the `table.created` row.**
The server normalizes what was pasted and stores the **string**, not the parsed
override. Reason: the row is what a replay and an export must reproduce, a
normalized string is stable where an object invites a future field to drift, and
the string is short and human - which is also what makes the row auditable by a
person. It is always six fields, even when the input omitted the counters, because
the row must state everything a replay needs and the counters are load-bearing: the
fifty-move rule and the move numbering both read them. That is also why the
normalized start is not the same string as `rules.ts`'s repetition key, which drops
those two fields on purpose because a repetition key does not care about them.

Why it must be in the row at all rather than only in the table's config: the client
folds a *recording* from the standard start unless the file names another one
(`boardFromLog` in `client/src/history.ts`), and the file **is** the log
(`?download` on the events route in `src/api.ts`), so a `table.created` row without
`start` is a recording of a FEN game that opens at the wrong board - a silent wrong,
the kind a player notices only after they have trusted the file.

The start is a table fact, not a game fact: it applies to every game of that
table's series, including a rematch, because a best-of-3 whose game 2 silently
returned to the standard start would be about two different games. Colours still
follow the table's `sides` policy - a position does not choose colours. And a
position may be unreachable from the standard start and still be a legal position:
the server refuses none of those, because auditing a position's history is a
different question with a different cost, and the door says so rather than leaving
the player to find out from a refusal they did not expect. Every position chess
*cannot be*, though, is refused before anybody sits down, with a sentence naming the
field it got wrong - a bad FEN that reached a game would be a board two players then
disagree about.

Anchor: `parseStart`, `reparse` and `STANDARD_START_FEN` in `src/chess/fen.ts` (the
normalizer and the only thing in the tree that knows FEN letters), `TableActor.create`
in `src/actors.ts` (the row), and `stateFromParts` in `src/chess/rules.ts` (what a
validated position becomes).

**18. `listed` is a column pair plus an index: an index on the log, cleared by
finish and by sweep.**
The live-now directory answers **one indexed query with zero actors resident**, and
that requirement is the decision. Loading twenty actors to build a list is a denial
of service anyone holding a URL can cause, and idle actors are evicted from memory
by design, so an actor-per-row directory would answer a public read with a cold
start per row. Hence a column pair (`listed`, `listedAt`) and an index on
`(listed, status, expiresAt)` - those three are the whole set of predicates the one
query has, newest-listing first.

A column looks like a second truth and is not one: the pair is reproducible from the
stream's own `table.listed` rows, which remain the record. What a column *does* buy
is a new bug class - the stale flag - so both ways a listing can go stale are closed
by rule rather than by hope: `listed` goes false in the same commit that writes
`table.finished`, so the list cannot hold a finished table, and the expiry sweep
clears it when it tombstones the table, so the list cannot hold a table nobody can
still open. "A listed table nobody is playing" is therefore a lobby, not a lie.

One vocabulary decision rides along: there is no `table.unlisted` event type. `on:
false` is the same row and the same affordance, and a second type for the off state
would double the catalog to name one boolean.

The other half of the same decision is that the pair is ON at creation:
`store.createTable` stamps `listed`/`listedAt` in the transaction that writes the
row, the seats and the codes, so a table is findable the moment it exists and the
organizer's checkbox takes it OFF rather than putting it on. An opt-in list is a
list of the tables whose organizers remembered the checkbox, and on this box that
was four fixtures from a week ago while every table made since was invisible - the
directory answered "4 listed tables" to a player who had just finished a game.

Anchor: `listListed` in `src/store.ts` (the one query), `finishSeries` in
`src/actors.ts` (the commit that clears the pair), and `sweepExpired` in
`src/store.ts` (the tombstone update that clears it too).

**19. `watchers` in a listing is ephemeral live state, not a log row.**
The directory's watcher count is the live subscriber count of the one actor that
happens to hold that table, and `0` when no actor holds it. It is deliberately not a
row, for the same reason `seatPresent` is a projection field and never a row: a
subscriber is a socket, not a principal, so the log does not know the number and a
row would record something the log cannot reproduce. It would also make the
directory's one query join into history for a figure that was stale the moment it
was written, which is the opposite of what #18's zero-actor read is for. `0` is the
honest answer for an evicted actor rather than a guess, because the actor is the only
thing in the system that has watchers at all.

Where the number is shown is a decision too: the count appears in the listing, where
a reader is choosing what to watch, and not on the table's own screen, where nobody
is choosing anything. A number is worth showing where it changes a choice.

Anchor: `TableActor.fanout` in `src/actors.ts` (its subscriber set is the only place
a watcher exists), `seatPresent` in that file's `projection` (the same kind of fact,
already not a row), and `listListed` in `src/store.ts` (the query that never names
it).

### Removed dark-chess history

The former `chess:dark` variant is not registered or selectable; regular chess is
the only shipped chess variant. These removed entries remain only to explain old
saved logs, event payloads, and references.

**20. Removed history: dark chess's no-memory vision rule.**
The removed `chess:dark` variant used a pure vision function and no client-side
seen-set. It is not selectable and has no current projection or redaction behavior.
Regular chess uses the full board for every role, subject to credential scoping.
The former variant also withheld `piece`, `san`, and `fide` from game rows; those
redactions are not current behavior.

**12. Removed history: the dark variant's log redaction is no longer current.**
The former `chess:dark` variant hid information and redacted running game rows.
Regular chess has no hidden-information variant. Current event reads return stored
rows, and the current cache and PGN rules are in protocol sections 5 and 6.

### Current decisions (continued)

**21. The engine's move text is canonical SAN, with FIDE and UCI conversions.**
New `game.move` rows carry `san` in PGN SAN (`e4`, `Nf3`, `Qh4#`, `e8=Q`),
`fide` in FIDE long algebraic (`e2e4`, `Ng1f3`, `Qd8h4#`, `e7e8Q`), and `uci`
in coordinates (`e2e4`, `g1f3`, `d8h4`, `e7e8q`). The notation layer generates all
three from the same legal move and position; it does not rewrite a coordinate string
into a different move. Legacy coordinate `san` values remain readable in stored rows
and are rendered as SAN when export can replay their position.

`test/notation.test.js` pins generation and parsing for ordinary moves, castling,
mate, promotion, en passant, and SAN disambiguation; `test/module.test.js` and
`test/api.test.js` pin the wire payload and PGN output. `client/scripts/check-bot.mjs`
reads promotion letters from UCI and SAN. Removed-history entry #20 explains the
former variant's SAN/FIDE redaction; it is not current behavior.

Anchor: `src/chess/notation.ts`, `toMoveRec` in `src/chess/rules.ts`, and
`movePayload`/`moveText` in `src/chess/module.ts`.

**22. `start` is stored and exported as the normalized FEN; no opening is withheld.**
`table.created.start` is the normalized FEN string for a pasted position, or `null`
for the standard start. Regular chess has no hidden-information opening to withhold:
the preview, projection and stored row read the same value, and PGN can include
`[SetUp]`/`[FEN]` for a non-standard start.

Anchor: `startOf` and `TableActor.create` in `src/actors.ts`, `preview` and
`projection` in the same file, and `exportContext`/`exportFile` in the chess module.

**23. The idempotency record keeps the log's whole rows and the game they belong
to.**
`commands.ack` is the thing a retry is answered from (`docs/protocol.md` §3). The
record holds the log's **whole** rows plus `gameNo` (`{ok,seq,gameNo,events}`), and
`commitGame`/`commitTable` return unrendered rows so a retry answers those rows.
`gameNo` keeps series replay and compatibility with older records meaningful. For
regular chess, a live ack and its `cmdId` replay carry the same event payloads.
For compatibility, old records with rendered or nulled fields remain readable as
historical data; they do not imply a current fog or redaction promise. See the
removed-dark entries below.

Anchor: `settle`, `eventsFromAck` in `src/actors.ts`, and `settleAck` plus
`CommitOptions.ack` in `src/store.ts`.

**24. The live-now list is a destination, not a strip: `/tables`, and the status
column is written by the commit that knows the phase.**
F2 shipped the directory as a STRIP on the door: every row the read answered,
newest-listed first, one headline each, no sort, no filter, no way to ask for
more than the default twenty. Two problems came out of that shape, and both are
visible in a deployment's own directory.

The first is the phantom: a table whose COLUMN still said `live` after its own
log had moved on. `afterGameEnd` wrote `intermission.started` and left the
column alone, and `maybeStartGame` promoted the column only when it happened to
be `lobby` - so a table that had reached its intermission and then opened its
next game kept whichever phase the column had been given last, and a directory
that reads the column (and never the log, by design - #18's zero-actor read)
published it. The phantoms on this box were two `Live proof` fixtures from an
aborted `verify.sh` run, both `live`, both with a game started and nothing since:
rows nobody could tell from a game in play. The fix is the same shape #18 already
uses for `listed` and `pending`: the commit that KNOWS the phase says so
(`CommitOptions.status`), in the same guarded UPDATE as the rows it describes,
so `intermission` lands with `intermission.started`, `live` with `game.started`,
and a crash between the two writes cannot leave a row claiming a phase the log
never entered.

The second is the browse itself. The row carried the facts a reader needed and
showed none of them: `gameNo` and `pending`'s envelope were in the row, the pace
was in columns, and `createdAt`/`lastPlayerAt` were columns - and a row showed a
headline and a watcher count. A TTL of 30 days means an abandoned listing is still
a row, and without the two instants nothing distinguished a lobby from a table
everybody forgot about. So the row states them (`gameNo`, `variant`, `clocks`,
`createdAt`, `lastPlayerAt`; no credential, no table id - the guessing-cost rule of
#18 holds), `lineFor` says `between games` rather than the next game's number, and
the strip became what a strip should be: the most-watched five, and a *see all*
link. The destination is `/tables` - the app's own page on its own path, one
pane up, reading the same route at the cap, with sort (newest listed / most
watching / last player action / name), filter (every table / in play / between
games / waiting for players / somebody is watching / a clock is running) and a
search box. One read per face, never two: the controls re-present the rows the
read answered, so a keystroke in the search box spends no rate-bucket token.

Anchor: `commitTable`'s status argument and `afterGameEnd`/`maybeStartGame` in
`src/actors.ts`, `CommitOptions.status` plus the guarded UPDATE in `src/store.ts`,
`lineFor`/`envelopeOf`/the row assembly in `src/api.ts` (and the `/tables`
route), `TablesView` in `client/src/live.ts`, `#tablesPane` in
`public/index.html`. Gates: `test/api.test.js`'s phase test drives a real
best-of-3 to its intermission and back and reads the directory at each step, and
`scripts/verify.sh` §11 does the same over HTTP against the deployed image.

## Open questions the specs left, and the answer this build took

**Who may reissue a spent or unspent invite?** The specs say the invite dies on
claim and that a leaked invite in a group chat is won by the first claimer, but
never say who retires a shareable invite nobody claimed. Default: **only the
sharer** - the seat the invite opens is the *other* seat, so `rotateCode` checks
`row.seat !== callerSeat` (`actors.ts:1437-1448`) and a claimer who already spent
it is refused `not_your_seat`. Revoked and spent rows count for this check,
because "somebody spent my link" and "I want a fresh link" are the two moments
the sharer wants a new one.

**Does reissuing a watch link lock out watchers already through it?** The specs
require a `rotateCode` remedy for a leaked code but not its blast radius.
Default: **no**. Rotating a watch code retires the old *door* - the `/w/<old>`
HTML, its view, its log and its stream all answer `rotated` (protocol section 2) -
but watcher sessions keep running, because the credential at risk was the link
and a token never travels in a URL (`actors.ts:1431` comment, enforced by
`killsSessions` excluding watch). A bookmarked old link stops opening; a watcher
mid-view is not cut off.

**Can a watcher or a watch-link holder keep a table alive, or lock it out?**
table-spec section 4 says the TTL slides on *player* activity only but not
whether that is a fairness rule. Default: it is. Only a player action calls
`markPlayerActive` and re-sets `expiresAt` (`actors.ts:757,989`), so an attacker
who has only the public watch link can neither extend a table's life nor, by
watching forever, hold a seat hostage.

**Is the next game of a series opened automatically or by consent?** Both specs
say "both players press Ready." Default: **consent, no auto-open.** A finished
game sets `intermission: true` and both seats must send a `ready` command
(`actors.ts:1003`) before the next game's stream opens; a seat that never presses
leaves the series parked in intermission indefinitely, which is the safe side of
"no automatic forfeits."

**Is an abandoned game forfeited automatically?** table-spec section 4 asserts
"no automatic forfeits, ever" but leaves the abandonment path open. Default:
**claimed, never automatic.** After `ABANDON_DAYS` of a seat being away, the
*present* seat may `propose {kind:"abandon"}` and win the series; the claim is
refused while the other chair is present, judged against the sessions the
platform recorded (not a client's word), and refused again before `ABANDON_MS`
has elapsed. Nothing on the server closes a series on a timer while a player
could still return. See `scripts/verify.sh` section 8, which asserts both the
refusal-while-present and the claim-after-a-week.

**Can a player who was cut off rejoin with the same seat and name?** The specs
describe takeover but not re-entry after a rotation or a drop. Default: **yes**,
a valid resume re-admits its own seat, and a seat that already has a display name
keeps it (`actors.ts:718`); the takeover case (a resume onto the seat from a
second device) bumps the generation and sends the first device `session.taken`,
while the *same* device resuming keeps its name untouched.

**Is the projection role-scoped?** Yes: `view(state, role, seat)` runs server-side
and credential reveal is gated server-side (a watcher's session is never handed
another principal's sealed code; `actors.ts` reveal scoping, decryption via
`store.revealCode`). Regular chess has a full board and no hidden-information board
or row redaction. Watchers still never receive private player codes.

**May seat 0 publish a table?** Nobody's seat does: the **organizer code** is what
lists a table, and a session admitted by any other credential is refused
`not_your_seat` with `only the organizer code can list a table`. Why the credential
and not the seat: seat 0's `resume` and its `organizer` code admit the same
principal, so a seat-based rule would hand listing authority to every device that
ever got hold of a resume for that chair - including a takeover from a second device
- and would make "who may put this table in front of strangers" a fact about seats
when the platform already keeps "what may this credential do" in exactly one place
(`codesFor` in `src/actors.ts`, which is the credential rule this build's whole
watcher story rests on). M1 minted the organizer code per table with seat 0's powers
and no authority of its own (#1); listing a table is that authority's first exercise,
and the rest of tournament-spec section 2's organizer powers still land in M2.
Anchor: `TableActor.setListed` and `codesFor` in `src/actors.ts`.

**How long is a replayed command's ack kept?** The specs require idempotent
commands so a reconnect retry never double-applies, but not how long the replay
window is. Default: **as long as the table row lives.** `commands` holds the exact
ack forever (`store.ts`), and the expiry sweep deletes it with every other row
(`:546`); there is no separate TTL on a command, so a retry is byte-identical to
its first answer until the table itself is swept, and a table that has been swept
answers `unknown` to a retry as it does to everything.

## Not implemented: the tournament layer

Everything in `tournament-spec.md` beyond the two-seat quick-match preset is
M2-M4 per `NEWCHESS_MILESTONE_PLAN.md` and is absent here by plan, not by
omission: the container/Entrant/Match objects, seeding and brackets, the multi-
entrant capacity a `join` code fills, the bracket paces and the deadlines an
organizer sets for them (a two-seat table has its own per-move deadline now, #14,
which is the same clock with no bracket behind it), the organizer console,
co-organizer delegation, and webhooks. The build pre-provisions the pieces that
would otherwise force a breaking change on arrival - the `join`/`entrant` code
formats, the `outbox` table the organizer loop drains, and the `organizer` code
itself (with admin authority still to come) - so that introducing the bracket
later adds behavior rather than re-cutting the credential or schema model.
