# newchess: the Table platform (codes are the identity)

Design sources, copied into or written in this repo: `docs/table-spec.md` (the
two-seat table, M1), `docs/tournament-spec.md` (brackets, entrants, paces, M2-M4)
and `docs/feature-specs.md` (the seven features that landed between them). Where the
shipped behaviour differs from any of them, and for every question one left open
with the answer this deployment picked, see `docs/spec-gap.md`. The wire and
code format are normative in `docs/protocol.md`.

`NEWCHESS_FEATURE_BACKLOG_PLAN.md` is the poll-era plan this replaces.

## Milestones

| Milestone | Scope | State |
|---|---|---|
| M1 | quick match end to end: codes, resolve/enter, event log, takeover, watchers, replay, the full chess backlog | done, deployed 2026-11-30 |
| F1-F7 | the seven-feature slice `docs/feature-specs.md`: dark chess, `listed` plus a "live now" list, a pasted start position, a pgn export, takeback, a per-move deadline with real `extend`/`shorten`, the nudge | done, deployed 2026-12-04 |
| M2 | tournament shell: Join/Entrant/Organizer codes, single elimination, live pace, organizer console, public feed | not started |
| M3 | depth: the manual pace, `increments`, double elimination, round robin, webhooks | not started |
| M4 | polish: `watchDelay`, "run it back", co-organizers, and a load-number section (`verify.sh` 10-16 are taken by the features above, so the next one is 17) | not started |

## What M1 shipped

One container, no accounts or cookies. Browser state is limited to per-tab
`sessionStorage` records; there is no `localStorage` or IndexedDB. The server owns
the rules, and the code is the identity.

- **Codes are the credential.** Four kinds per table (watch 7 chars, invite 9,
  resume 13, organizer 13), each with a weighted mod-32 check symbol whose
  detection properties are proven by exhaustive enumeration (`test/codes.test.js`,
  `client/scripts/check-codes.mjs`). Stored as an HMAC lookup index plus an
  AES-256-GCM seal, so a database leak yields neither codes nor seats. Only a
  watch code may appear in a URL path. Private codes travel in POST bodies or
  `#code=` fragments; fragments are stripped after the client reads them and are
  not sent in HTTP requests or access logs.
- **Append-only event log, one writer per table.** `src/actors.ts` serializes a
  table's commands through a promise queue and commits each write as one
  `BEGIN IMMEDIATE` transaction. 20 identical moves off one head answer one 200
  and nineteen 409, and the log keeps exactly one of the 20 - the fork the old
  poll server lost is now a gate (`scripts/verify.sh` §8).
- **Transports.** `POST /api/create|resolve|enter|hello`, `POST /api/cmd/<id>`
  under a bearer header, a WebSocket at `/api/ws`, an SSE stream at
  `/w/<code>/stream` with `Last-Event-ID` resume, and a JSON event range at
  `/w/<code>/events` that is immutable below the head. The retired
  `GET /listener.php?op=...` contract 404s.
- **The chess module implements the whole backlog** that `about.html` used to
  list as missing: promotion, castling, en passant (it executed nothing before),
  check/mate/stalemate, resign, draw by agreement, threefold repetition, the
  fifty-move rule, clocks with a server-owned flag. Perft proves the move
  generator: `20 400 8902 197281` at depths 1-4, run on the container's Node.
- **The client is rebuilt from `client/src`** (TypeScript + webpack, no
  framework). It no longer contains any rules: it renders the projection, sends
  commands through one idempotent path, and keeps the newest session token it
  has ever been told about. `public/index.js` (the shipped 2023 webchess2
  bundle) is gone; `public/main.<hash>.js` is built here and its digest is
  committed in `scripts/bundle-sha256.txt`.

## What the seven-feature slice added

`docs/feature-specs.md` is that slice's design source; its decisions and their
reasons are recorded as #12-#21 of `docs/spec-gap.md`, and each feature is proven
by its own `scripts/verify.sh` section (README's prove list, 10-16). Two pieces of
M3 arrived out of order and are gone from that row above: the `listed` flag with
its "live now" list, and the async pace in its two-seat form (a per-move deadline).
What did not arrive is what the slice named rather than papered over: the manual
pace, `increments` (a per-move deadline deliberately does not roll over), and
`swapSides`, which stays refused because a table's colours are derived from the log
and a mid-series swap would change the derivation. `rematch` is reachable: the
finished-table gate exempts its offer and answer on a decided series. Rollback is
unchanged: an earlier image reads the
same log, ignores the `game.undone` and `table.listed` rows it never knew about, and
the append-only rows a takeback added are still in the file it replays.

## Rollback

`git revert` + `docker compose up -d --build` restores the prior image. The log
is append-only, so an M-n rollback reads the M-(n-1) shape and ignores tables
it never knew about. M1's rollback is `scripts/archive-chain.sh` in reverse: the
poll-era chain is archived as `archive/game-<stamp>.db` (recorded in
`archive/README.md`) and `archive/README.md`'s two lines put it back.

## Standing checks

- `bash scripts/verify.sh` is the deploy gate: unit suite on the container's
  Node, artifact digests, schema shape, the tunnel, the code verdicts, the
  transport contract, every end reason reached over HTTP, the public path, the
  races, and the gateway conf. Sections that need something this box does not
  have print `SKIP` with the reason.
- The two code keys live on the data volume (`/data/code-lookups.env`,
  `/data/code-seal.env`, mode 600), generated on first boot by `entrypoint.sh`.
  Rotating either retires every code minted before it: that is a link-destroying
  event, not a config tweak.
- `deploy/nginx-game.conf.template` must keep the ACME webroot location in front
  of the `:80 -> :443` 301 (this host's certbot renewal is webroot, not the
  nginx plugin) and keep the `Upgrade`/`Connection` map plus 3600 s timeouts on
  the WebSocket and SSE locations.
