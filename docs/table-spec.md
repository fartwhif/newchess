Table design spec, pasted by the owner on 2026-11-29 and copied here as the
design source this repo implements. Typographic punctuation was folded to plain
ASCII (arrows, dashes, quotes, ellipses, box drawing, superscripts) to satisfy
the repo's ASCII invariant. The design text is historical; current-build notes
below describe regular chess.

---

# Table Spec: codes are the identity

With no accounts and no client storage, **the code is the identity**. Codes are scoped capabilities (a key to one specific door), and the server is the only memory.

## 1. Model

- **Table** is the only unit. It has two seats, a series format, and an append-only event log. A one-off game is a series of length 1, so "game" and "tournament" share one object, one code path, and one set of codes.
- **Series formats:** Single, Best of N, or Play N (fixed number of games, most wins). Sides alternate by default, with random and fixed as options.
- **Roles:** Player (holds a seat) or Watcher (anonymous, unlimited, read-only).
- **Game module interface** keeps the platform game-agnostic:
  - `init(config)`
  - `apply(state, seat, move) -> events | error`
  - `view(state, role) -> projection`
  - `result(state)`

  `view` supplies the server-side projection for each role. The only shipped
  chess variant is regular (`standard`).

## 2. Codes: three kinds, three verbs

| Code | Verb | Example | Entropy | Lifetime |
|---|---|---|---|---|
| **Watch** | watch | `K7M2-Q9X` | 30 bits | Table lifetime, freely shareable |
| **Invite** | sit down | `H4TP-D7R2-W` | 40 bits | Single-use, dies on claim, expires after 7 days |
| **Resume** | return | `M9XQ-3TKF-72ZD-A` | 60 bits | Until rotated or the table expires |

(Examples are illustrative.)

- **Format:** Crockford base32 (no I, L, O, U), case-insensitive, hyphens and spaces ignored, O->0 and I/L->1 on input. The last character is a check symbol, so typos are caught in the browser and don't look like "no such table."
- **Invite -> Resume handoff:** claiming an invite mints the claimer's own Resume code and kills the invite. The credential that matters never travels through the creator's chat channel, and if an invite is pasted into a group chat, the first claimer wins and everyone else sees "already claimed." The creator gets their own Resume code at creation.
- **Storage:** lookup is by HMAC of the normalized code. Stored codes are sealed (AEAD), so a DB leak doesn't yield seats, but a live session can still re-reveal its own code.
- **Hidden by default:** the UI shows Resume and Invite codes masked, with tap-to-reveal. Copy works without revealing, which makes it streamer-safe.
- **Links:** Watch links are real paths (`/w/K7M2Q9X`), so Discord and Slack previews can show "Matt vs Dana, 2-1." Invite and Resume links use the URL fragment (`/#H4TP...`), so they never reach server logs, Referer headers, or link-unfurl bots. The client reads the fragment, then strips it with `history.replaceState`.

## 3. The front door

```
+--------------------------------------------+
|  [ Paste a code or link...            ] [Go] |
|  --------------- or ---------------        |
|  [ New table ]                             |
+--------------------------------------------+
```

One box, one verb. The server's `resolve` call has no side effects and returns a **preview** that the person confirms before anything happens:

- **Resume:** "Resume as Matt  -  Game 3 of Best of 5  -  1-1  -  your move  -  expires in 26 days" -> *Sit back down*
- **Invite:** "Dana invited you  -  Best of 5" -> name field -> *Sit down*
- **Watch:** "Matt vs Dana  -  Game 3, live" -> *Watch* or *Replay from start*
- **Failures:** typo, already claimed, and expired each get a distinct message.

**New table** asks for game/variant, series format, sides, which seat you take, and optional table name and your name (clocks are off by default). It lands on the table screen with a share panel:
- the Invite (copy link, copy code, QR, share sheet)
- the Watch link
- your Resume code

Since nothing is stored locally, the app tracks in memory whether you've copied your Resume code for the copy reminder. While you are playing, `beforeunload` warns before you close the tab. It does not warn in a lobby, between games, after the game is over, or when watching.

## 4. Lifecycle and play

- **States:** `lobby` -> `live` -> `intermission` -> ... -> `finished`, then `expired` (a tombstone).
- **Intermission** shows the result and score. Both players press Ready to start the next game.
- **Proposals** are one mechanism for everything consensual: draw, takeback (if the module supports it), extend or shorten the series, swap sides, end series, rematch. The other seat accepts or declines, and the proposal lapses after 60 seconds or on the next move. Resign is unilateral.
- **Presence and disconnects:** a seat is present while it has a live connection. If someone drops mid-game, the table waits and the other player sees "Dana stepped away. The table is saved." **No automatic forfeits, ever**, so a crashed browser never costs a game.
- **Abandonment:** after an absence window (default 7 days), the present player may close the series as a claimed win. The absent player sees what happened when they return.
- **Takeover:** entering a Resume code on a second device takes the seat, with no "seat occupied" lockouts. The old tab shows "moved to another device" with a *Take back* button.
- **Rotate code:** this invalidates the old code and all its sessions. It's the remedy for a leaked code, and also how you hand your seat to someone else.
- **Lost code:** it can't be recovered, because there's no identity to prove. The table stays watchable, and the opponent can spin up a fresh table with the same settings.
- **Expiry:** a sliding TTL of 30 days from the last *player* activity (watchers don't extend it). The preview always shows time remaining. At expiry the events are deleted and a tombstone is kept for 90 days, so the message says "expired" rather than "never existed."

## 5. Server and persistence

- **Event-sourced:** state is a fold over the event log. There is no Save button because leaving *is* saving.
- **Per-table single-writer actor:** it validates each command through the game module, commits the events and `seq` in one DB transaction, **then** acks and broadcasts. If you saw your move land, it's durable.
- **Idempotent commands:** each carries a client-generated id, so retries after a reconnect never double-apply.
- **Snapshots** every ~50 events for fast hydration. Idle actors are evicted from memory.
- **Schema sketch** (SQLite in WAL mode is plenty; use Postgres if you go multi-node):

```
tables(id, name, game_id, config, status, seq, created_at, last_player_activity_at, expires_at)
seats(table_id, seat, display_name, claimed_at, generation)
codes(lookup_hmac PK, table_id, kind, seat, sealed_code, used_at, revoked_at)
events(table_id, seq, ts, actor, type, payload, PK(table_id, seq))
snapshots(table_id, seq, state)
sessions(token_hash PK, table_id, role, seat, generation, idle_expires_at)
```

## 6. Wire protocol and watchers

- **Players** use a WebSocket. The first frame is `enter{code}` or `hello{token, lastSeq}`; the server replies with `session{token, seat}`, then `snapshot` plus the tail of events.
- **Watchers** use SSE at `/w/{code}/stream`, with `Last-Event-ID` set to the seq. Resume-after-drop is built in.
- **Replay:** event ranges below the head are immutable, so `GET /w/{code}/events?from&to` is cacheable. Scrubbing and replay come nearly free.
- **Fan-out:** serialize each public event once and write the same bytes to every watcher. A slow watcher is dropped to a resync instead of being buffered. The optional `watchDelay` is a client-side render hold, not a server-side fan-out delay; it can keep a spectator from seeing a move before the players in the room react.
- **Client storage:** exactly one item, the session token in `sessionStorage`, which dies with the tab. No cookies, no localStorage or IndexedDB, no analytics ID, and `Cache-Control: no-store` on the API.
- **Session tokens:** random 128-bit, stored hashed, revoked on takeover, rotate, or leave, with a 24h idle expiry.

## 7. Security and privacy

- **Rate limits:** resolve and enter attempts are limited per IP with a token bucket, **never locked per table**, since a per-table lockout would let an attacker lock out the real player. Misses return uniform responses and timing.
- **Guess odds:** even with a million live tables, a random guess at a Resume code hits roughly 1 in 1012.
- **Redaction:** watchers never receive private player codes, and role-scoped projections are enforced server-side.
- **Data minimization:** the DB holds game state, display names, and timestamps. IPs exist only inside the rate-limit window.
- **Display names:** free text, per table, non-unique, and escaped on output. They are labels, not identity.

## 8. Deliberately not in v1

- A public "live now" directory (it fits later as a `listed` flag)
- Watcher chat, because moderation without identity is hard
- Lost-code recovery
- A bracket layer for more than two entrants

**Assumptions:** the game is turn-based, or can pause as a whole when a seat is absent, and "tournament" means a series between the same two players. If you meant a bracket with more entrants, tell me and I'll add that layer on top of tables. I can also put this in a doc if you'd like to keep it.
