Tournament design spec, pasted by the owner on 2026-11-29 and copied here as
the design source for M2. Typographic punctuation was folded to plain ASCII
(arrows, dashes, quotes, ellipses, box drawing, superscripts) to satisfy the
repo's ASCII invariant. The design text is historical; current-build notes
below describe regular chess.

---

# Codes-as-Identity Multiplayer Tournaments: Design Specification

*Design spec, draft v1  -  November 29, 2026*

## 0. Premise and promises

With no accounts and nothing stored on the client, **the code is the identity**. Each code is a scoped capability: it opens one kind of door and nothing else. The server is the only memory, and **transparency replaces trust**: everything that can affect a result lands in a public log that anyone with a watch code can read.

Promises to players:

1. **Leaving is saving.** There is no Save button. A move you saw land is durable.
2. **Nothing lives on your machine.** No account, cookie, localStorage, or IndexedDB. The only client state is one session token in `sessionStorage`, which dies with the tab.
3. **Paste a code, land where you belong.** Any device, any time before expiry. Your code takes you to your current match, or to the bracket if you are waiting.
4. **No surprise forfeits.** Deadlines exist only if the organizer chose them. They are shown before you join, counted down on screen, and overridable by the organizer. Quick matches have none.
5. **Watchers are free and harmless.** Unlimited, anonymous, read-only, and see the regular-chess projection; they never receive private player credentials.
6. **No secret decisions.** Seeding, walkovers, overrides, and code reissues all appear in the public feed.

## 1. Model

**Entities**

- **Tournament**: the container. It has a format, capacity, match rules, a pace, and its own event log.
- **Entrant**: one participant (display name, seed, status).
- **Match**: two entrants playing a series (a single game or best of N), with its own event log. All matches are generated at start as placeholders and fill in as feeder matches finish: `pending -> ready -> live -> complete`.
- **Game**: one game inside a match, driven by the game module.

**Quick match** is a tournament preset: capacity 2, format single match, creator pre-seated as organizer and entrant. A casual two-player game and a 64-person bracket share one object model, one set of codes, and one code path.

**Roles:** Entrant (plays), Organizer (administers), Watcher (anonymous, unlimited, read-only). One person can hold both Organizer and Entrant powers.

**Pluggable modules**

- **Game module:** `init(config)`, `apply(state, seat, move) -> events | error`, `view(state, role) -> projection`, `result(state)`. `view` supplies the server-side, role-scoped projection. The only shipped chess variant is regular (`standard`). Assumes the game is turn-based or can pause as a whole when a seat is absent.
- **Format module:** `seed(entrants) -> bracket`, `onMatchComplete(bracket, match, result) -> changes`, `standings(bracket)`. v1 ships single elimination (optional third-place match), double elimination, and round robin. Swiss and group-stage-into-knockout fit the same interface later.
- **Match rules** (per tournament): series length per round (for example Bo3 with a Bo5 final), side assignment (alternate each game; first side to the higher seed or random), and tiebreaks.

Capacity is 2 to 64 by default; the operator can raise the ceiling.

## 2. Codes

Codes carry a **capability set**; roles are just common bundles.

| Code | Verb | Capabilities | Example | Entropy | Life |
| --- | --- | --- | --- | --- | --- |
| **Watch** | watch | observe | `K7M2-Q9X` | 30 bits | Tournament lifetime; share freely |
| **Join** | enter | claim an entrant slot | `H4TP-D7R2-W` | 40 bits | Multi-use up to capacity; closes at start, when full, or when the organizer closes it |
| **Entrant** | return | play | `M9XQ-3TKF-72ZD-A` | 60 bits | Until rotated or the tournament expires |
| **Organizer** | run | organize (plus play if the creator is entering) | `R5WD-8NHC-X2VG-4` | 60 bits | Until rotated or expired |

(Examples are illustrative.)

- **Claiming a Join code mints that person's own Entrant code.** The code that matters never travels through the organizer's chat channel or a group chat where the Join code was pasted. Capacity is enforced at claim time, so a leaked Join code can only fill the remaining slots. In **approval mode**, claims land as pending and the organizer admits them.
- **One Entrant code per person per tournament, not per match.** It resolves to wherever that entrant needs to be right now. There are no per-match codes.
- **Organizer delegation:** an Organizer can mint additional organize-only codes (co-organizers) and revoke them. Nudge at creation: stash a spare.
- **Format:** Crockford base32 (no I, L, O, U), case-insensitive, hyphens and spaces ignored, O->0 and I/L->1 on input. The last character is a check symbol, so typos are caught in the browser and never look like "no such tournament."
- **Storage:** lookup by HMAC of the normalized code; stored codes sealed with AEAD so a DB leak yields no credentials, while a live session can still re-reveal its own code.
- **Hidden by default:** Join, Entrant, and Organizer codes display masked, tap to reveal. Copy works without revealing, which makes the UI streamer-safe.
- **Links:** Watch links are real paths (`/w/K7M2Q9X`, with deep links like `/w/K7M2Q9X/m/R2-M3`), so chat apps can unfurl a preview such as "Spring Open: Round 2, 3 matches live." Join, Entrant, and Organizer links use the URL fragment (`/#H4TPD7R2W`), which is never sent to servers, logs, Referer headers, or link-unfurl bots. The client reads the fragment, then strips it with `history.replaceState`.

## 3. The front door

```
+----------------------------------------------+
|  [ Paste a code or link...              ] [Go] |
|  ----------------- or -----------------      |
|  [ New match ]          [ New tournament ]   |
+----------------------------------------------+
```

One box accepts any code or a pasted link. The server's `resolve` call has no side effects and returns a **preview**; nothing happens until the person confirms.

- **Watch:** "Spring Open  -  Round 2 of 4  -  3 matches live" -> *Watch* or *Replay*
- **Join:** "Spring Open  -  11/16 entered  -  single elimination  -  Bo3  -  live pace  -  starts when full" -> name field -> *Enter*. The preview states the pace and its deadlines up front.
- **Entrant:** "Resume as Matt  -  Spring Open  -  Round 2  -  your match vs Dana is ready (9:41 left)" -> *Go to my match*
- **Organizer:** "Run Spring Open  -  11/16 entered" -> *Open console*
- **Failures** are distinct: typo, already full or closed, expired, unknown.

**New match** (quick): game and variant, series length, which seat you take, optional names. Three clicks.

**New tournament:** name, game and variant, format, series length per round, capacity (min and max), seeding (random, join order, or organizer-set), pace (live, async, manual), join mode (open or approval), start trigger (when full, organizer starts, or at a set time), optional "I'm also playing," and an optional webhook. Defaults make it quick.

After creation, a **share panel** shows the Join link, code, and QR (plus the system share sheet), the Watch link, and the creator's own code. Because nothing is stored locally, the app tracks in memory whether the creator has copied their code for the copy reminder. While a game is in play, `beforeunload` warns before the tab closes.

## 4. Tournament lifecycle

States: `registration -> running -> complete`, plus `paused`, `cancelled`, and `expired`.

- **Registration:** entrants claim Join codes (or are admitted by the organizer). The organizer can rename, remove, or reorder entrants, close registration, and start. Start triggers: when full, organizer starts, or a scheduled time.
- **Seeding:** random by default using the server CSPRNG, with the draw recorded in the public feed; or join order; or organizer-set (visibly labeled as such). Byes go to top seeds when the count is not a power of two. Round robin with an odd count rotates byes.
- **Bracket:** generated once at start. A match turns `ready` when both entrants are known, so fast matches never wait on slow ones.
- **Withdrawal:** an entrant can withdraw (with confirmation). Their current and future matches become walkovers.
- **Pause:** the organizer can pause the tournament, which freezes every timer.
- **Completion:** champion and final standings are posted. Every match remains replayable. A *Run it back* button clones the configuration into a new tournament with fresh codes.

### Pace and deadlines

The organizer picks one pace at creation. Every timer is shown in the join preview and as a live countdown, and is adjustable per match.

| Pace | For | Timers | On expiry |
| --- | --- | --- | --- |
| **Live** | One sitting, everyone online | Check-in window 10 min (plus 2 min grace) from `ready`; return window 10 min after a mid-match drop | Whoever showed up advances; if neither did, the higher seed |
| **Async** | Days-long | Per-match deadline of 48 h from `ready`; every completed game resets it | Series leader advances; if tied, whoever checked in; then the higher seed |
| **Manual** | Organizer-run | None | Nothing automatic; the organizer resolves stalls |

Outcomes caused by timers are recorded as **walkovers** with the reason, in the public feed. Quick matches have no timers at all.

### Organizer powers

Start, close or reopen registration (before round 1), approve or remove entrants, edit seeds before the draw, pause, extend a timer, **override a result** (with a public note), **reissue an entrant's code**, mint or revoke co-organizer codes, rotate the Join code, set the webhook, cancel.

**One safeguard covers all of it: an organizer cannot use powers over a match they are playing in.** That blocks overrides and reissues against their own opponent. A co-organizer must act instead. In a quick match this makes organizer powers over the opponent inert, with no special case.

## 5. Playing a match

- **Routing:** an Entrant code resolves to the entrant dashboard. When a match is ready, *Go to my match* seats them. The session's authority over a seat is derived from entrant -> current match on each action, so nothing is minted per match.
- **Presence:** a seat is present while it has a live connection. A mid-match drop pauses the match and the opponent sees "Dana stepped away; the match is saved." In quick matches nothing forfeits automatically. In tournaments, the pace rules above apply.
- **Takeover:** entering your Entrant code on a second device takes your active play seat, with no "seat occupied" lockout. The old tab shows "moved to another device" with a *Take back* button.
- **Rotate:** invalidates the old code and all its sessions. It is the remedy for a leaked code, and the way to hand your place to someone else.
- **Intermission:** between games, both players press Ready. Scores and the series state stay on screen.
- **Proposals** are one mechanism for consensual changes: draw (only where the game module and format allow it) and takeback (if the module supports it). The opponent accepts or declines, and a proposal lapses after 60 seconds or on the next move. Series length is set by the tournament, so it is not proposable. Resign is unilateral.
- **Quick match abandonment:** after 7 days of one seat's absence, the present player may close the match as a claimed win. The absent player sees what happened on return.
- **Results come only from the match's own log** (the game module's `result`), never from a client. The only other source is an organizer override, which is logged publicly.

## 6. Screens

- **Entrant dashboard:** status banner ("Your match is ready," with countdown), your path highlighted in the bracket, next opponent, standings, *Withdraw*.
- **Waiting room** (live pace): on-deck list. In-tab alerts only: title flash, optional sound, banner. There is no push, because push subscriptions persist beyond the tab.
- **Match screen:** names and series score, presence dots, watcher count, game board, proposals menu, *Rotate code*, *Leave*.
- **Organizer console:** registration list, seed editor, bracket with override and extend controls, code tools, webhook, pause and cancel.
- **Watcher view:** zoomable bracket, **Live now** list with viewer counts, standings, results feed, and replay for any finished match. Watch pages never show Join, Entrant, or Organizer codes.

## 7. Server and persistence

- **Event-sourced, two stream types.** The tournament stream is the public feed: registrations, the seeding draw, matches ready, results, walkovers, overrides, reissues, completion. Each match has its own game stream. State is a fold over events.
- **Per-stream single-writer actors.** Match actors are high-rate and idle until live. The tournament actor is a low-rate coordinator. A command is validated by the module, committed with its `seq` in one DB transaction, **then** acked and broadcast.
- **Advancement is transactional.** When a match's final event commits, the same transaction writes an outbox row. The tournament actor consumes it idempotently (keyed by match id and result seq), so a crash can never lose or double an advancement.
- **Idempotent commands:** each carries a client-generated id, so retries after a reconnect never double-apply.
- **Snapshots** every \~50 events for fast hydration; idle actors are evicted.
- **Timers are absolute timestamps in the DB**, scanned by a scheduler, and the server clock is authoritative. A restart loses nothing.
- **Expiry:** a sliding TTL from the last entrant or organizer activity (watchers do not extend it): 7 days idle during registration, 30 days idle while running, 30 days retained after completion. The preview always shows time remaining. At expiry, events are deleted and a tombstone is kept for 90 days, so the message says "expired" rather than "never existed."
- **Webhooks (optional):** the organizer can point events at a channel the entrants already share (Discord, Slack, ntfy-style endpoints). This replaces per-user notifications, which would need accounts. Payloads carry names, pairings, and the Watch link, never a Join, Entrant, or Organizer code. URLs are stored sealed and requests are SSRF-guarded, with an operator allow-list for internal hosts.

Schema sketch (SQLite in WAL mode is plenty on one node; Postgres if you scale out):

```
tournaments(id, name, game_id, format, format_config, match_rules, pace, pace_config,
            status, capacity_min, capacity_max, approval, start_trigger, seq,
            created_at, last_activity_at, expires_at)
entrants(tournament_id, entrant_id, display_name, seed, status, generation, claimed_at)
matches(tournament_id, match_id, round_label, entrant_a, entrant_b, status,
        deadline_at, winner, result_reason)
codes(lookup_hmac PK, tournament_id, kind, entrant_id, capabilities, max_uses, uses,
      sealed_code, expires_at, revoked_at)
events(stream_id, seq, ts, actor, type, payload, PK(stream_id, seq))
snapshots(stream_id, seq, state)
sessions(token_hash PK, tournament_id, entrant_id, capabilities, generation, idle_expires_at)
webhooks(tournament_id, sealed_url, events)
outbox(id, tournament_id, match_id, result_seq, processed_at)
```

`stream_id` is the tournament id or a match id.

## 8. Wire protocol and watchers

- **Players** use a WebSocket. The first frame is `enter{code}` or `hello{token, lastSeq}`; the reply is `session{token, caps}`, then a role-projected `snapshot` plus the tail of events. A session carries the entrant's tournament dashboard stream and, when seated, the match stream.
- **Watchers** use SSE, with `Last-Event-ID` set to the stream `seq`, so a dropped connection resumes for free. The **tournament stream** carries only match-level changes (ready, started, game ended, ended), so a 64-match bracket stays cheap. **Per-move detail is on the match stream only**, opened when a watcher clicks into a match.
- **Replay:** event ranges below the head are immutable, so `GET /w/{code}/m/{id}/events?from&to` is cacheable. Scrubbing and replay are nearly free.
- **Fan-out:** serialize each public event once and write the same bytes to every watcher. A slow watcher is dropped to a resync instead of being buffered. The optional `watchDelay` is a client-side render hold, not a server-side fan-out delay; it can keep a spectator from seeing a move before the players in the room react.
- **Client storage:** exactly one item, the session token in `sessionStorage`. No cookies, no localStorage or IndexedDB, no service worker, no analytics ID. `Cache-Control: no-store` on the API.
- **Session tokens:** random 128-bit, stored hashed, revoked on takeover, rotate, reissue, or leave, with a 24-hour idle expiry.

## 9. Security and privacy

- **Rate limits** on resolve, enter, and join are per IP with a token bucket and are **never locked per tournament**, since that would let an attacker lock out real players. Misses return uniform responses and timing.
- **Guess odds:** a random guess at a 60-bit code hits roughly 1 in 1012 even with a million live codes. A 40-bit Join code, with 100,000 open ones, is about 1 in 107 per guess behind the rate limit.
- **Join flooding:** capacity caps, approval mode, per-IP join rate limits, and rotating the Join code.
- **Reissue transparency:** every reissue, override, and walkover is in the public feed. The affected entrant's live session is told immediately.
- **Redaction:** `view()` runs server-side per role. Watchers never receive private player credentials.
- **Data minimization:** the DB holds game state, display names, and timestamps. IPs live only inside the rate-limit window. No cookies, no tracking.
- **Display names:** free text, non-unique, per tournament, escaped on output. The UI disambiguates duplicates with the seed number.

## 10. Edge cases

| Situation | Behavior |
| --- | --- |
| Entrant loses code | Organizer reissues it. This is announced publicly and old sessions are revoked. Blocked for the organizer's own current opponent. |
| Organizer loses code | A co-organizer reissues it. Otherwise the tournament keeps running on its pace rules but cannot be administered. |
| Organizer vanishes | Live and async paces keep the bracket moving; manual pace stalls (documented). |
| Quick-match code lost | Not recoverable by design. The match stays watchable; the opponent can start a fresh one. |
| Entrant code stolen | The owner rotates it. After rotation the thief's session is dead. |
| Join code leaked | Cap, approval mode, close registration, or rotate the Join code. |
| Odd entrant count | Byes to top seeds (round robin rotates byes). |
| Late arrival | Watch-only once registration closes; the organizer may reopen before round 1 starts. |
| Two tabs, one entrant | One active play session; the newest takes over. Extra tabs may observe. |
| Server restart | Actors rehydrate from snapshot plus tail. Clients reconnect with `lastSeq`. Timers are absolute and persisted. |

## 11. Deliberately not in v1

- Public "live now" directory (add a `listed` flag later)
- Watcher chat (moderation without identity is hard)
- Cross-tournament identity, rankings, or history (all need identity)
- Push notifications (need client storage that outlives the tab)
- Multi-stage formats (groups into knockout); the format module is built for them

## 12. Suggested build order

1. **Quick match end to end:** codes, resolve and enter, event log, takeover, watchers, replay.
2. **Tournament shell:** Join, Entrant, and Organizer codes, single elimination, live pace, the organizer console, the public feed.
3. **Depth:** async and manual paces, double elimination, round robin, webhooks.
4. **Polish:** watchDelay, Run it back, co-organizers.
