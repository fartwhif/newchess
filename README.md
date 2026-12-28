# newchess

A server-authoritative chess app with no accounts. Codes are capabilities:
a watch code is shareable, while private codes are sent only in request bodies.
Every move is validated by the server and recorded in an append-only event log;
the browser renders projections of that log rather than owning chess rules.

## Features

- Two-seat tables with series formats, side-selection rules, optional clocks,
  pasted FEN start positions, and a live-table directory.
- Chess variants include standard and `chess:dark`, which hides information
  from opponents and spectators until the game ends.
- Promotion, castling, en passant, check/mate/stalemate, draws, repetition,
  the fifty-move rule, resignation, and server-enforced timeouts.
- Takebacks, offers, rematches, PGN export, replay/rewind, nudges, keyboard
  navigation, gamepad input, and typed moves or QR-scanned codes.
- An auto player with four personalities, ranked only from legal moves
  supplied by the server.

A one-off game is a series of length one. `docs/protocol.md` is the normative
wire and code-format reference; `docs/spec-gap.md` records deliberate
deviations from the design specs.

## Run it

```bash
cp .env.example .env
npm run build:client       # after client changes
npm run build:client:test && npm test
docker compose up -d --build
bash scripts/verify.sh
```

The container listens on port 80 and exposes no published host ports. It uses
SQLite at `/data/game.db` on the `newchess-data` volume. WireGuard is optional:
without its configuration, the app runs directly on port 80.

### Configuration

| Key | Purpose / default |
|---|---|
| `WG_PRIVATE_KEY` | This peer's WireGuard private key |
| `WG_ADDRESS` | Address assigned by the WireGuard hub |
| `WG_PEER_PUBLIC_KEY` | Hub's public key |
| `WG_PEER_ALLOWEDIPS` | Hub address only, as a `/32` |
| `WG_PEER_ENDPOINT` | Hub tunnel endpoint, `host:port` |
| `WG_PEER_PERSISTENT_KEEPALIVE` | Keepalive seconds; default `25` |
| `DATABASE_URL` | `file:/data/game.db` |
| `PORT` | Container HTTP port; default `80` |
| `CHESS_HOST` | Public hostname used by gateway checks |
| `GATEWAY_SSH` | SSH alias used to inspect gateway logs |
| `CODE_LOOKUPS_KEY` | HMAC key for the code lookup index |
| `CODE_SEAL_KEY` | AES-256-GCM key sealing stored codes |
| `SESSION_IDLE_HOURS` | Session idle lifetime; default `24` |
| `TABLE_TTL_DAYS` | Sliding table lifetime; default `30` |
| `ABANDON_DAYS` | Silence before abandonment; default `7` |
| `TOMBSTONE_DAYS` | Expired-table tombstone lifetime; default `90` |
| `WATCH_BUFFER_BYTES` | Watcher backlog limit; default `131072` |
| `NUDGE_COOLDOWN_SECONDS` | Delay between nudges; default `120` |

`entrypoint.sh` generates missing code keys onto the data volume and reuses
them; externally supplied keys are also persisted. Changing either key can make
previously issued codes unavailable. Table expiry slides only when a player acts;
watchers cannot keep a table alive. Expired tables retain their codes during the
tombstone period so old links report `expired` rather than `unknown`.

## Architecture

The server uses Express, WebSockets, Prisma, and SQLite. `src/actors.ts`
serializes commands per table; `src/store.ts` commits each accepted command in
one transaction. Events use streams `t:<tableId>` and `g:<tableId>-<gameNo>`.
A replayed `cmdId` returns its original acknowledgement without writing again.

| Table | Purpose |
|---|---|
| `tables` | Table configuration, status, sequence, and expiry |
| `seats` | The two seats and their claim state |
| `series` | Per-game module state and result |
| `events` | Append-only event log, keyed by `(streamId, seq)` |
| `snapshots` | Fold checkpoints every 50 events |
| `commands` | Accepted `cmdId` values and their exact acknowledgements |
| `codes` | HMAC-indexed, encrypted credentials |
| `sessions` | Token hashes, roles, seats, and idle windows |

Prisma schema changes are applied with `prisma db push`. Files under
`prisma/migrations/` are historical records, not the deploy mechanism. Startup
checks verify the expected schema, indexes, primary keys, WAL mode, and SQLite
busy timeout before serving requests.

### API summary

| Route | Purpose |
|---|---|
| `POST /api/create` | Create a table and session |
| `POST /api/resolve` | Preview a code without claiming it |
| `POST /api/enter` | Enter using a code |
| `POST /api/cmd/<tableId>` | Send a command with a session token |
| `POST /api/hello` | Resume or create a session |
| `GET /api/health`, `/api/version`, `/api/live` | Health, modules, live tables |
| `GET /tables` | Table directory |
| `GET /w/<watch>` | Public table door |
| `GET /w/<watch>/events` | Event range or PGN rendering |
| `GET /w/<watch>/view` | Projection at an optional sequence |
| `GET /w/<watch>/stream` | Server-sent event stream |
| `WS /api/ws` | WebSocket commands and events |

Failures use `{ok:false, code, message}`. Credentials other than watch codes
must appear in request bodies, not URLs or query strings. Bodies over 256 KB
are rejected. See `docs/protocol.md` for commands, status codes, caching,
rate limits, and the complete route contract.

## Client

The client is TypeScript compiled with webpack into a tracked, content-hashed
bundle. It contains no chess rules and uses `fetch`, WebSocket, and EventSource.
After changing `client/`, rebuild the bundle, update its script reference in
`public/index.html` and its digest in `scripts/bundle-sha256.txt`, then rebuild
the container image.

Framework-free client checks are available through `npm run check:codes`,
`check:names`, `check:bot`, `check:watch`, `check:focus`, `check:structure`, and
`check:session`.

## Deployment and verification

Deploy with:

```bash
npm run build:client
npm ci --no-audit --no-fund
npm --prefix client ci --no-audit --no-fund
npx prisma generate
npm run build:client:test && npm test
docker compose up -d --build
bash scripts/verify.sh
```

`scripts/verify.sh` checks artifacts, schema, tunnels, codes, transports,
rules, public routes, races, and nginx configuration. It prints `SKIP` with a
reason when an environment-dependent check cannot run.

Roll back with `git revert` followed by the same rebuild and deployment. The
append-only event log lets the previous image read data written by later
versions, ignoring event types it does not know. The poll-era database was
moved out of the active volume by `scripts/archive-chain.sh`.

## Design documents

- `docs/protocol.md` — normative protocol, credentials, commands, and events.
- `docs/table-spec.md` — two-seat table model.
- `docs/tournament-spec.md` — planned tournament and bracket layer.
- `docs/feature-specs.md` — specifications for shipped features.
- `docs/spec-gap.md` — implementation decisions and deviations from specs.

## Security

Report vulnerabilities through the repository's issue tracker. Codes are
capabilities, not accounts: anyone holding a code can use its permitted access.
Only watch codes appear in URLs; private codes are stripped from browser
history and never sent to gateways or link-unfurl services.
