# Bug hunt log

One line per iteration: area, bug found (or "clean"), commit hash.
Areas covered so far are listed so a later iteration does not repeat them.

| # | Area | Result | Commit |
|---|------|--------|--------|
| 1 | chess clock validation (`init`, fractional/sub-ms bank) | BUG: `init` accepted any finite positive `wMs`/`bMs` then `Math.trunc`ed them — a 0.5 ms bank seated a table at clocks 0 (first tick flags white, game over); 60000.25 silently became 60000. Reachable from `POST /api/create` (route passes raw `Number()` through). Fix: refuse non-integers with `bad_config`. | f5516c2 |
| 2 | chess `fold` vs heterogeneous payloads (`clock.tick` onto a no-bank state) | BUG: fold's `clock.tick` case checked the row for clocks, not the table, so a clocks-carrying row folded onto `clocks === null` CREATED banks + moved `clockAtMs` — diverging from `paceAssign`'s own rule; `tickOnce` persists the fold result, so a no-clock table could be flipped into a clocked one. Fix: guard assignment on `s.st.clocks !== null`. | c1344dd |
| 3 | rate limiter / `trust proxy` (XFF bucket splitting) | BUG: `trust proxy: true` made `req.ip` the rightmost (client-writable) XFF entry, so a flood could rotate a left-hand entry per request and never hit the 429 wall — defeating the code-guessing rate limit. Fix: `trust proxy: 1` (the repo's nginx appends the real peer). | 60a035a |
| 4 | `POST /api/create` clock bank ceiling (live-server probe) | BUG: `init` accepted any finite positive `wMs`/`bMs`; a body with `wMs: 1e21` reached `store.createTable`, Prisma refused the Int column ("Unable to fit value"), route answered unhandled 500. Fix: `BANK_MS_MAX` = 2^53−1 ceiling, `bad_config` refusal (matches `perMoveMs`'s own ceiling). | 0695e31 |
| 5 | `POST /api/cmd` move field coercion (live-server probe) | BUG: `gameCommand` built the command with `String(body.from)`/`String(body.to)`; `String(["e4"]) === "e4"`, so `to:["e4"]` was ACCEPTED as a real move (200, pawn on e4, turn handed over). Fix: pass `from`/`to` through unstringified; the module's own `illegal_move` (409) refusal now fires. | 7aa349e |
| 6 | `/w/<code>/events` query parsing (live-server probe) | BUG: `from`/`to`/`g` went to the stream/Prisma reads as raw `Number(query)`. `from=abc` → NaN → Prisma "Argument gte is missing" → 500; `g=1e21` is finite so it built stream id `g:<table>-1e+21`, which `parseStream` refuses → 500. Fix: non-numeric / non-safe-integer reads as the route default (from 1, to head, g = game in play), `Number.isSafeInteger`-guarded. | 7a4911e |
| 7 | `/w/<code>/view` + `/stream` query parsing (live-server probe) | BUG: same bare `Number(query)` on `g`/`seq`; `view?g=1e21` → 500 in `parseStream` (and `/stream` had already committed to a 200 by then). Fix: same safe-integer default rule as the events route. | 11609bc |
| 8 | HTTP body-parser error path (raw-socket probe: announce 1000-byte body, send half, hang up) | BUG: raw-body's "request aborted" BadRequestError has no `type`, so the error handler's two named body-parser failures missed it → unhandled 500 + stack-trace log for a client-side abort. Fix: map aborted bodies to 400 before the fall-through. | e5109d6 |
| 9 | command gate on finished tables (`setListed`) | BUG: the finished-table gate refused everything but `rotateCode`, including `setListed on:false` — the one directory act a finished table needs (its finish-commit can die between the two writes, leaving a directory row no one can remove). Fix: unlisting a finished table passes; re-listing stays `game_over`. | 63bc008 |
| 10 | finished-table gate exceptions (regression test for #9 + protocol §"game_over") | clean (test-only commit): `rotateCode` + organizer unlist answered on a finished table, move still `game_over`, driven with real commands. | 9656d9e |
| 11 | dark-variant hiding across the finish line (live probe + fresh-handle test) | clean (test-only commit): a finished dark table's start goes public in the preview AND a fresh hiding handle built from the row answers the same way (`startIsSecret` false, `keysForTable` null) — the evicted-actor / second-process reader class the actor's cache cannot help. Also probed: redaction completeness on every `game.move` key, PGN refusal while running, start withheld from `table.created` while secret. | 247868d |
| 12 | docs/protocol.md vs the #3/#9 fixes | BUG (doc drift): §7 still said "trust proxy set, so X-Forwarded-For decides" (now one hop) and §3 still said game_over answers every verb except rotateCode (setListed off is now the second exception). Fixed both. | e10f550 |
| 13 | clock config surface (fractional `perMoveMs`) | BUG: `init` range-checked `perMoveMs` (1000..86400000) then stored `Math.trunc` — 1500.5 became a 1500 ms budget the table was never given. Same hole the bank had (#1). Fix: whole numbers or `bad_config`. | e7bfde4 |
| 14 | PGN export (user-typed names in headers) | BUG: `exportFile` interpolated table/seat names verbatim into `[Event]`/`[White]`/`[Black]`; a `"` in a name ends the PGN value early (`[Event "Tab"le"]` parses as ENDED) and a raw `{` opens an unclosed comment. Fix: `pgnValue` escapes `\`, `"`, `{`, `}`. | 33d66d1 |
| 15 | `POST /api/hello` tableId coercion | BUG: route did `String(b.tableId ?? "")`; `String(["ABCD1234"]) === "ABCD1234"`, so a JSON array carrying the id opened a full session through an address never typed as a string. Fix: non-string reads as "" → the regex's usual "no such table". | f2e2318 |
| 16 | WS `hello` frame tableId coercion | BUG: the frame handler carried the same `String(msg.tableId ?? "")` coercion as #15; a JSON array opened a full session over the socket. Fix: non-string reads as "" → "no such table". | 0420698 |
| 17 | `hello`/WS `streams` field (1e21 → malformed stream id) | BUG: `requestedStreams` accepted any `Number.isInteger` entry; 1e21 is an integer, so it built `g:<table>-1e+21`, which `parseStream` refuses → unhandled 500 on a caller-controlled field. Fix: `Number.isSafeInteger` guard; out-of-range stream numbers are skipped. | af8ca0b |
| 18 | rematch reachability (finished-table gate) | BUG: the gate refused `propose {kind:"rematch"}` before the actor's complete rematch branch, so the client's *Rematch* button (shown exactly when `seriesResult !== null`) was a dead end — docs recorded it as unreachable. Fix: gate exempts a rematch offer AND its answer on a decided series; re-listing stays refused. | 7118960 |
| 19 | docs/protocol.md vs the #18 rematch fix | BUG (doc drift): §9.1 still said rematch unreachable and §3's game_over sentence listed only two exceptions. Retargeted both. | 968db74 |
| 20 | docs/spec-gap.md vs the #18 rematch fix | BUG (doc drift): header paragraph still measured rematch as unreachable. Retargeted; swapSides stays refused with its reason. | 33d7832 |
| 21 | `POST /api/create` seriesLen ceiling (live-server probe) | BUG: `seriesLen` had no ceiling and lands in an Int column; 1e21 → Prisma "Unable to fit value" → unhandled 500 (same shape as #1's clock bank). Fix: clamp to 2^53−1. | f2a2407 |
| 22 | `/w/<code>` read routes vs table expiry (live-server + DB probe) | BUG: a table past `expiresAt` (before the sweep tombstones it) still answered its LIVE board/log on `/view`, `/events`, `/stream`, while `enter` and the door said "expired". Fix: `watchActor` checks the column once for the whole door → 404 `expired`. | 3a6fab3 |
| 23 | `enter` on an expired table with a resident actor (live-server + DB probe) | BUG: `enter`'s expiry check read the actor's CACHED state; a resident actor predating the expiry slid the TTL forward and admitted a new player on an expired table. Fix: read the column alongside the cached copy. | fe77154 |
| 24 | `sessionFor` on an expired table (live-server + DB probe) | BUG: `sessionFor` checked the cached status but not `expiresAt`; an aged-out table still served its sessions and a player's command slid the TTL forward. Fix: read the column alongside the cached copy. | 08d49da |
| 25 | `sweep` dropping aged-out tombstones (in-process probe) | BUG: the sweep evicted actors for `res.expired` but not `res.dropped`, so a resident actor for a dropped table kept serving a state that no longer existed in the database. Fix: evict dropped tables' actors too. | 0518999 |
| 26 | `TABLE_TTL_DAYS` boot validation (live-server + test probe) | BUG: `TABLE_TTL_DAYS` is parsed with `Number()` and never checked; a malformed value makes `TABLE_TTL_MS` NaN, every `expiresAt` NaN, and the first create a 500. Fix: refuse to start when the knob is not a positive number. | 3cbcaf9 |
| 27 | `SESSION_IDLE_HOURS` boot validation (test probe) | BUG: `SESSION_IDLE_HOURS` is parsed with `Number()` and never checked; a malformed value makes `SESSION_IDLE_MS` NaN and every `idleExpiresAt` NaN — a session that can never go idle. Fix: refuse to start when the knob is not a positive number. | 7bef625 |
| 28 | `TOMBSTONE_DAYS` boot validation (test probe) | BUG: `TOMBSTONE_DAYS` is parsed with `Number()` and never checked; a malformed value makes the tombstone's `expiresAt` wrong — a negative value tombstones a table straight into "dropped". Fix: refuse to start when the knob is not a positive number. | 8eb4c73 |
| 29 | `clampName` truncation at the name limit (in-process probe) | BUG: `clampName` sliced at `NAME_MAX` code units, cutting a surrogate pair in half and storing a lone surrogate (SQLite replaces it on read, so the stored name is not what the client typed). Fix: cut at a character boundary. | 77f4e7f |
| 30 | `join`/`invite` code `maxUses` semantics (in-process probe) | BUG: the enter spendable check and `claimCode`'s budget clause treated `maxUses` 0 as spent, while every other check treats it as "unbounded" — an unbounded join/invite code was dead on arrival. Fix: bound only when `maxUses > 0`. | 6a1c86d |
| 31 | `rotateCode` join-kind gap vs spec-gap claim (in-process probe) | BUG (doc drift): spec-gap claimed the rotate path treats `join` as `invite`, but `rotateCode`'s kind gate rejects `join`. Fixed the doc to name the exception M2 must widen. | 4719923 |
| 32 | `entrant` code reusable-kind gap vs spec-gap claim (in-process probe) | BUG (doc drift): spec-gap claimed the reveal path treats `entrant` as `resume`, but the reusable-kind test omits `entrant` — it is spend-once and reveals nothing. Fixed the doc to name both exceptions. | ab70537 |
| 33 | client watch-delay line (`WatchDelay` / `#delayLine`) | BUG: the held-event line was painted only inside `Page.paintShell` (projection renders), but the delay queue changes on two NON-render schedules — `schedule` holds an event, `releaseAll` empties the queue on `set(0)` — so with a delay set the line read "0 events waiting" while events were held, and a stale count survived after release. Fix: `WatchDelay` grows an `onPaint` hook fired on schedule/release/releaseAll; `main.ts` passes the extracted `paintDelayLine`. New build-free check `client/scripts/check-watch.mjs` (21 checks, registered in verify.sh's loop: four checks → five). Also retargeted two stale `trust proxy: true` comments in verify.sh (pre-#3). | ba1a93a |
| 34 | docs re-check vs current code (user's ask) | BUG (doc drift ×3): `src/api.ts` header still said "Static is mounted last" (code mounts it FIRST, ahead of the router — both docs already said so); `docs/protocol.md` §3 still called rematch "unreachable", contradicting §9.1 and the gate fix (#18/#19); README carried the same stale sentence. All retargeted; `check:watch` registered in `client/package.json` + README's check lists. `feature-specs.md`'s `file:line` anchors are explicitly declared historical (pre-work snapshot) — left alone. | 2b4764a |
| 35 | client `WatchDelay.clear()` — the drop path | BUG: `clear()` existed ("A stream was dropped: nothing queued behind the gap can be trusted") with ZERO callers. With a delay set, a `stream.dropped` re-synced through its snapshot (authoritative head, applied immediately) while pre-gap events stayed queued; their release timer then folded stale rows over the fresh board. Repro (1 s hold): snapshot-head applied, then held-1/held-2 over it. Fix: both `onDropped` handlers call `delay.clear()` before `refreshAuthoritative()`; `clear()` paints the line too. `check-watch.mjs` 21 → 25 checks. | 9b8297f |
| 36 | PGN export: the date header vs the Date range | BUG: `dateHeaders` renders the game's first row instant through `new Date(ts)`; a ts past ±8.64e15 ms is an Invalid Date whose `toISOString()` THROWS — a hand-stamped row made `?format=pgn` an unhandled 500, and the negative half shipped `[Date "NaN.NaN.NaN"]`. Every server-written ts is `Date.now()` (in range), so the refusal (`bad_config`) is the honest answer; the in-range extreme still renders. Failing test first: module suite 70→71 pass, full 213 pass. | 318b417 |
| 37 | boot validation of the remaining knobs (ABANDON_DAYS, NUDGE_COOLDOWN_SECONDS) | BUG: two of the six lifetime/cooldown knobs had no boot check; `Number("abc")` → NaN made every comparison against it false — an abandonment claim passed at ANY absence (forfeit at zero absence), and the nudge cooldown never fired (its refusal said "waits NaN s"). Both now refuse at boot like the other four; boot comment retargeted. Failing test first (2 tests), full 215 pass. | 25712c4 |
| 38 | code-decode plumbing in actors.ts (`requireCode`, `describeDecode`, `asRole`, `revokedOutcome`) | clean: the three decode failure reasons map to distinct wire codes (`typo`/`alphabet`/`length`), `asRole` only ever sees code-kind strings ("watch" → watcher, the five player kinds → player), `revokedOutcome` distinguishes claimed/rotated by `uses` not kind, and the `familyOfLength` import was dead (dropped, tsc clean, 137 pass). | 2704251 |
| 39 | client focus walk (`boardSquareOf`/`boardNeighbour`) | BUG: both answered a square's position from its INDEX in `querySelectorAll(".sq")` (`row * 8 + col`), but `layout()` MOVES the same 64 elements into a different document order on a flip — so after a flip the flat index named the wrong square and the directional walk stepped to the wrong place. Fix: read the `.sq-row` row structure (parent-row index / in-row index), correct in either orientation. New `check-focus.mjs` (14 checks) registered in verify.sh + `package.json`; `Square`'s parameter property became an explicit field (strip-only mode). | 382ae67 |
| 40 | client session-tail labelling (`adoptSession` → `HistoryPanel.noteEvent`) | BUG: session catch-up tails were fed to the move list with `stream: ev.stream ?? (streamId.startsWith("t:") ? "table" : undefined)`; the server's tail rows carry no `stream`, so a GAME tail's rows arrived `undefined` and `noteEvent` read that as "table-level" — a resumed tab's move list never got the games it had already played (dropped from the board timeline the scrub slider is built on). Fix: derive the label from the stream (`t:` → "table", `g:<id>-<n>` → "game:<n>"). Bundle rebuilt (`main.d0125c97.js`), index.html + `bundle-sha256.txt` retargeted; 215 pass. | c9985ff |
| 41 | quick-match pane (`client/src/lobby.ts`): double join, pair-break countdown, settled resume | BUG x3: (1) `join()` had no in-flight guard, so a double press minted two pool entries; (2) the `requeued`/`removed`/`gone` branches left the paired state without stopping the countdown, so a stale interval kept repainting over the news that replaced it; (3) the settled answer's `resume` code was dropped as `null` in `onSeated` even though the server always sends it (`src/lobby.ts:420/428`). Fixes: a `joining` flag released in a finally, a shared `stopCountdown()` every paired-exit branch calls, and the resume passthrough. The new countdown test asserts a HIGH-WATER mark of the timer count, not a tick count — the whole paired→requeued→gone poll sequence is synchronous (fetch resolves at once, `void this.poll()` re-arms in the same microtask burst), so a tick-count assertion cannot observe the arm; the `setInterval` stub records the high-water exactly when the paired branch arms it. Bundle rebuilt (`main.8f2f14e2.js`); 236 pass; verify.sh ALL PASS against the rebuilt container. | 7605946 |

## Areas probed but clean (so far)

- **FEN parser (`src/chess/fen.ts`)** — hand-crafted adversarial FENs: 7 fields,
  nbsp separators, unknown piece letters, overflowing ranks, pawn-on-back-rank,
  castling rights with missing king/rook, ep target on wrong rank / with occupied
  squares / without the advancing pawn, halfmove/fullmove digit-cap and leading-zero
  cases, leading/trailing whitespace, 20-digit numbers. All refused or accepted
  correctly; normalized output re-parses. (Note: the `position` override path in
  `init` skips the FEN refusal list, but it is only reachable from stored
  server-written rows, not the wire — noted, not a bug.)
- **codes.ts** — 200k random-string fuzz over all six kinds: zero throws, zero
  unexpected accepts (the 8 "odd accepts" were valid codes containing foldable
  chars I/L/O, which normalize correctly). Check-symbol math, `familyOfLength`,
  grouping all consistent.
- **chess rules generator** — perft 1–5 against published counts passes in the
  suite; castling path/clear distinction, ep `from2`, promotion filtering,
  `updateCastling` square-keyed ledger all reviewed and exercised.
- **module.ts fold/tick/apply equivalence** — reviewed; takeback checkpoint rows,
  proposal lapse on deadline-only tables, flag-writes-clocks-back all covered by
  existing tests.
- **cmdId idempotency scope (in-process probe)** — clean: a cmdId reused across
  command types (move then resign with the same id) returns the first command's
  stored ack, but that is the documented contract — `cmdId` is client-generated
  and "a repeat of a committed `cmdId` returns the stored ack" (protocol §3,
  schema `Command` comment), and the client mints a fresh `crypto.randomUUID()`
  per command (`client/src/cmd.ts` `newCmdId`). A cross-type collision is client
  misuse, not a server defect. `ping` is answered before the replay check, so it
  never collides. Unicode / null-byte / short cmdIds are refused by the
  `[0-9A-Za-z_-]{8,64}` gate.
- **chess rules + module (in-process probes)** — clean: attackedBy pawn direction,
  litSquares vision, pseudoMoves geometry, castling clear-vs-path sets, applyMove
  rook-before-clear + ep + rights, updateCastling square ledger, inCheck, kingIndex,
  positionString, classifyEnd (mate/stalemate), perft, threefold (knight shuffle →
  draw at count 3), fifty-move (halfmove 99+quiet=100), takeback round-trip,
  draw-by-agreement, resign, castling O-O, en passant, PGN castling notation +
  header escaping, dark-variant fog (lit/unlit, check null to non-mover), fold
  replay equivalence, tick clock accrual (bank + perMove deadline + reset).
- **hiding.ts (in-process probes)** — clean: keysForGame null for finished/dead,
  fields for live-unfinished; gameIsFinal; redactRows copies only touched rows and
  nulls keys; START_KEY collision caught; startIsSecret false for dead tables and
  no-start tables.
- **store.ts (code read + probes)** — clean: parseStream strict regex (g: without
  suffix rejected, 1e21 rejected), readEvents inclusive range, commitCommand
  transaction (cmdId replay, series guard, table guarded updateMany, seq-ordered
  events, P2002→SeqConflict), saveSnapshot/loadSnapshot, session functions, code
  functions (claimCode maxUses=0 unbounded clause = #30 fix, rotateCode generation
  revoke), seat functions (claimSeat guarded UPDATE), series functions (gameEndedAt
  BigInt narrowing, hasEndedGame).
- **codes.ts seal/unseal + encode (in-process probes)** — clean: AES-256-GCM round
  trip, tampered/short/empty → null, hmac deterministic, encodeCode randomBytes +
  rawBase32 + checkChar, keyFromEnv 64-hex validation.
- **actors.ts core flows (code read)** — clean: create (resolveModule, clamps, 4
  codes, createTable+claimSeat+commitCommand+snapshot+openSession), enter (fresh
  expiry read #23, revoked check, name-before-claim, claimCode/claimSeat, resume
  mint, organizer token), sessionFor (idle + generation + fresh expiry #24),
  command (cmdId gate, ping/setListed/seat gates, replay, finished-table gate with
  rotateCode/rematch/unlist-off exemptions, settle), gameCommand (unstringified
  squares #5, structuredClone, commitGame), commitGame (SeqConflict invalidate,
  recordGameEnd, fanout only when not replayed), tickOnce (finished guard, lapseOffers,
  module.tick clone, appendEvents, recordGameEnd), load (cached, defensive envelope
  parse, bad_state for unreadable live), sweep (idle + expired + dropped eviction #25,
  notifyExpired).
- **api.ts routes + error handler (code read)** — clean: rate limiter token bucket
  with >50k cleanup, error handler (body-parser 400s, raw-body aborted 400 #8,
  unexpected 500 + headersSent guard), watchActor (decode, watch-only, fresh expiry
  #22), route wrapper (CommandError → statusFor, else next).
- **client cmd.ts + ws.ts (code read)** — clean: postJson retries only network
  failures, request handles fetch errors + non-JSON, newCmdId randomUUID + fallback,
  ws request waiter with cmdId + timeout.
- **server.ts boot + db.ts (live probes)** — clean: PORT NaN/out-of-range → loud
  ERR_SOCKET_BAD_PORT at boot (exit 1), PORT 0 valid; TABLE_TTL_DAYS/SESSION_IDLE_HOURS/
  TOMBSTONE_DAYS validated (#26-28); db.ts sqliteUrl validates file: URL, initDb
  asserts WAL + busy_timeout + SHAPE + primary keys at boot.
- **games/index.ts + games/chess.ts + constants.ts (code read)** — clean:
  registerModule rejects duplicate ids, resolveModule hasOwnProperty variant check
  (no prototype pollution), hiddenFieldsFor; games/chess.ts is the cycle-free
  registration leaf; constants.ts SQUARES/SQUARE_SET/isSquare/isPieceWire/DEFAULT_BOARD.
- **actors.ts series flow (code read)** — clean: ready (intermission guard, both-ready
  starts game or finishes series), leave (clearSeat + sessionKillSeat + notice),
  propose (game-scope routing, abandon guards, rematch/endSeries/swapSides), respond
  (no minimum age, rematch runs back, endSeries leader/draw), rotateCode (kind gate,
  mayRotate, generation bump, rotated notice), setListed (organizer authority, single
  transaction), maybeStartGame (guards, colorsForGame, start on every game),
  finishSeries (leader/awardedTo, takeOfferEvent no-double-log, unlist same commit),
  colorsForGame/winsOf/shouldFinishSeries/hashId/nudgeOf.
- **actors.ts transport (code read)** — clean: fanout (redact per stream, one
  stringify per event, queued() > WATCH_BUFFER_BYTES → stream.dropped + detach),
  attach/detach (transient skip, presentExcept, presence.joined), enqueue (serialized
  chain, SeqConflict warned, chain never rejects), touch (idle eviction when subs
  empty, unref'd).
- **api.ts transport (code read)** — clean: sseSubscriber (dead-flag + detach on
  close, writableLength queued, id/data framing), wsSubscriber (readyState check,
  bufferedAmount queued), handleFrame (JSON not-an-object refusal keeps transport
  open, tableId non-string #16, requestedStreams safe-integer #17).
- **api.ts routes (code read)** — clean: create (raw clock/hints/start to the actor,
  String() name/tableName), live (limit clamped [1,LIST_MAX], listListed expiry +
  status filter, watch-code-required, hides from the module), health.
- **client/src full read (this round)** — the whole browser tree, file by file:
  main.ts (routing order watch→tables→fragment→stored→door, adoptSession's
  four-token rule, scrub/scrubbing flag, trackStreams reopen on gameNo change,
  expiredFrame forget+close, bot persist/resume-once), cmd.ts (retry only on
  `network`, cmdId reuse, no credential in a URL except the watch path),
  codes.ts (same arithmetic as the server's, check symbol, family lengths),
  board.ts (click = two clicks against the server's target list, promotion
  picker before the command, watcher refusal, scrub refusal, typed-move path
  resolving against the same list), promotion.ts (open/close/choose idempotence,
  overlay push/pop balance), movebar.ts (match tiers, watcher refusal before
  the match, close-on-outside-mousedown), history.ts (three-`seq` discipline,
  boardFromLog/boardFromFen/foldMoveOnto folds, imported-recording precedence,
  scrub clamp, replay timer), view.ts (clockOffset from serverTime, paintTools
  conditions all projection-stated, nudge/fog/score/claim-win), share.ts (mask
  by default, copy-without-reveal, rotate reveal, listPending checkbox guard,
  fragment links for non-watch kinds), door.ts (local verify before any request,
  preview-then-verb, name-checked-before-spend, NO_PLAYER_NAME parity,
  create-body clamps), live.ts (one read per face, fail lines never claim an
  empty directory), watch.ts (THE BUG — fixed above), sse.ts (EventSource
  reconnect + snapshot + dropped), ws.ts (handshake factory, reply matching by
  cmdId, reopen semantics), bot.ts (hello-not-enter resume, watchdog, promotion
  letter from the chosen target's SAN), personality.ts (one PRNG draw whatever
  the style, promotionLetter's K-for-knight), a11y.ts (focus ring, overlay
  stack, board grid walk, rememberSquare/forgetSquare), keys.ts (one listener,
  typing rules, dispatch table), gamepad.ts (edge detection, axis re-arm, same
  dispatch names), display.ts (64 squares, dot/dot-capture tokens, flip layout,
  boardNeighbour), scanner.ts (camera lifecycle, codeFrom link shapes),
  startbuilder.ts (box-is-truth, placement-only edits, flip keeps the selected
  tool), help.ts (tips + overlay), types.ts (accessors, streamIdFromLabel),
  qr.ts (encoder exercised by check-codes). Clean apart from the delay line.
