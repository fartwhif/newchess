# Where this build differs from the specs

`docs/table-spec.md` (the two-seat table, M1) and `docs/tournament-spec.md`
(brackets, M2-M4) are design sources, not contracts. This file records every
place the shipped code does something other than what those two say, and for
each question they left open, the default this build took. The wire format, the
credential model and the code alphabet are normative in `docs/protocol.md`; the
milestone boundaries are in `NEWCHESS_MILESTONE_PLAN.md`. Read this file as the
list of *decisions*, so a future reader does not mistake a deliberate choice for
a bug, or a deliberate choice for a contract.

Two runtime gaps are measured in `docs/protocol.md` section 9 and are not
restated here: `rematch` is unreachable (the finished-table gate fires before
the rematch branch), and `extend`/`shorten`/`swapSides`/`takeback` are refused
rather than played. They belong to that section, which carries the measured
status codes. Everything below is what that section does not cover.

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
It has no admin authority yet; that is tournament-spec section 2 and lands in
M2. `join` and `entrant`, the other two kinds tournament-spec section 2 adds,
are present in the code **format** only (`src/codes.ts` gives each a data
length, and protocol section 1 shows `join:0` canonicalizes into `invite`'s
lookup space) but are never minted, so M2 can introduce them without a format
change. The entry, claim, rotate and reveal paths already treat `join` exactly
as `invite` and `entrant` exactly as `resume` (`actors.ts:635,743,2180`), so
those paths are M2-ready with no M1 caller.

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
fan-out, to protect streamed games with hidden information. In this build the
server pushes every event as it commits and applies no delay (protocol section 6
states this plainly: `watchDelay` is not in the wire contract). The hold is the
client's: `client/src/watch.ts` keeps 0/30/60/120 s in `sessionStorage` and
delays only its own render. It does exactly nothing useful for the only game
shipped, because chess has no hidden information to delay (`src/chess/module.ts`
notes the redaction for chess is vacuous). The default: ship the harmless
client-side affordance now; the server-side hidden-information delay is deferred
with the games that would need it.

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
(`captures`, `ep`, `castle`, `promotes`, its own coordinate spelling, and the piece
names the PUBLIC board states at its two squares). It may not generate a move, filter
an illegal one, or claim to see a check - `legalTargets` has no `check` field (the
verdict exists only on the `game.move` payload) and coordinate SAN carries no mate
symbol, so no option promises one. Two consequences a reader would otherwise assume:
the ranking never reaches the wire (the bot sends the same `move` a click sends, so a
style changes no wire shape and no other client can tell one from another), and
`blind` - the option the box preselects - IS the pre-existing uniform pick, drawing
exactly one number per turn, so a game recorded at a seed replays the same after the
change. `scripts/verify.sh` §1 runs `client/scripts/check-bot.mjs`, which asserts each
ranking, the promotion read against THIS server's spellings (the wire names the
arriving piece by the first letter of its wire name, so a knight promotion is `e7e8K`
and not SAN's `e8=N`), and each dropdown label against the blurb in `personality.ts`
it is generated from.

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

**Is the projection redaction actually proven against a game that hides
information?** The `view(state, role)` contract exists and reveal is gated
server-side (a watcher's session is never handed another principal's sealed
code; `actors.ts` reveal scoping at `:1876`, decryption via `store.revealCode`),
but **no game shipped in this build exercises it**: chess has perfect information
(`src/chess/module.ts` redaction note), so the only watcher in the system already
sees everything the players see. The default is to ship the correct mechanism and
declare it unproven - it is not covered by a test until a hidden-information
module (a card game, fog-of-war chess variant) lands.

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
entrant capacity a `join` code fills, paces and deadlines, the organizer console,
co-organizer delegation, and webhooks. The build pre-provisions the pieces that
would otherwise force a breaking change on arrival - the `join`/`entrant` code
formats, the `outbox` table the organizer loop drains, and the `organizer` code
itself (with admin authority still to come) - so that introducing the bracket
later adds behavior rather than re-cutting the credential or schema model.
