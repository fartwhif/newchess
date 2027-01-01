# newchess

Newchess is a server-authoritative, accountless chess app. Players join two-seat
tables with capability codes; spectators use a separate watch code. The server
validates moves, enforces clocks and results, and stores events. The browser renders
server projections rather than deciding chess rules.

## Implemented features

- Create or join tables by code, watch by link, or use quick match. Quick match
  pairs two players, runs a ready check, and creates a single-game table. Its
  in-memory queue and pairs are lost on restart.
- Play single games, best-of-N, or play-N series with alternate, random, or fixed
  seat colours. Use a time bank, a per-move deadline, both, or neither. Start a
  series from a validated FEN.
- Play `standard` or `dark` chess through API game `chess`; the browser labels these
  `chess:standard` and `chess:dark`. Dark mode filters boards and redacts event reads
  while information is hidden.
- Standard chess supports castling, en passant, promotion, checkmate, stalemate,
  threefold repetition, the fifty-move rule, resignation, agreement draws, and
  server-enforced timeouts.
- Takebacks restore positions without deleting events. Draw, takeback, clock,
  series-end, abandonment, and rematch offers work; `swapSides` is refused.
- Export public game history as PGN, inspect event ranges, and replay projections.
- Browse listed tables, send nudges, rotate codes, and adjust per-seat move hints.
  Enter SAN, FIDE, or UCI moves; scan QR codes; use keyboard or gamepad controls;
  or use an auto player limited to server-supplied legal moves.

A one-off game is a series of length one.

## Run locally

Requirements: Node 22, npm, and Docker with Compose.

```bash
cp .env.example .env
# Fill deployment placeholders, or unset optional WG_* and CODE_* values for
# a local run without WireGuard and with generated code keys.
npm ci --no-audit --no-fund
npm --prefix client ci --no-audit --no-fund
npx prisma generate
npm run build:client
npm test
docker compose up -d --build
```

The container listens on port 80 but publishes no host port. Probe it with
`docker exec newchess curl -s http://127.0.0.1/api/health`. SQLite is stored at
`/data/game.db` on the `newchess-data` volume. For host-browser access, use the
reverse-proxy/WireGuard setup or add a temporary port mapping.

[`.env.example`](.env.example) documents configuration. Quick match also supports
`NEWCHESS_LOBBY_READY_SECONDS` (default `10`), `NEWCHESS_LOBBY_CLOCK_MINUTES` (`0`),
`NEWCHESS_LOBBY_GAME` (`chess`), and `NEWCHESS_LOBBY_VARIANT` (`standard`).
Missing code keys are generated on the data volume and reused; supplied keys are
written there too. Changing a code key can make old codes unavailable. Only player
activity extends table lifetime. Tombstoned tables retain code rows so links report
`expired`, not `unknown`.

## Server and API

Express serves HTTP and static files; WebSocket shares the HTTP server. Prisma and
better-sqlite3 provide persistence. Per-table in-memory actors serialize commands;
SQLite transactions store events and state. Some commands commit multiple batches.
Reusing a committed `cmdId` returns its stored ack without writing again.

Events use table streams `t:<tableId>` and game streams `g:<tableId>-<gameNo>`.
Current state is checkpointed in `series`, with fold snapshots for replay. The
quick-match pool and resident actors are process-local. The entrypoint applies
`prisma/schema.prisma` with `prisma db push --accept-data-loss`, then the server
checks the expected schema.

| Routes | Purpose |
|---|---|
| `POST /api/create`, `/api/resolve`, `/api/enter`, `/api/hello` | Create, preview, enter, and resume |
| `POST /api/cmd/<tableId>` | Send a player command |
| `POST /api/lobby/{join,ready,wait,leave}` and `GET /api/lobby/status` | Quick match |
| `GET /api/health`, `/api/version`, `/api/live` | Health, modules, and listed tables |
| `GET /tables` | Browser table directory |
| `GET /w/<watch>` | Watch door and link preview |
| `GET /w/<watch>/events` | Event range, download, or PGN |
| `GET /w/<watch>/view`, `/w/<watch>/stream` | Replay projection and SSE |
| `WS /api/ws` | WebSocket session, commands, and events |

Failures use `{ok:false, code, message}`; JSON bodies are limited to 256 KB.
Private codes are sent in request bodies. Private share links use the `#code=...`
fragment, which the client removes after reading it; only watch codes are accepted
in `/w/...` paths. Session tokens use the `Authorization` header or a request body
where supported (`/api/cmd` requires the header), not a query string. See
[`docs/protocol.md`](docs/protocol.md) for the complete protocol and deviations.

## Browser client and checks

The TypeScript client is bundled with webpack into one tracked, content-hashed main
file and a lazy, content-hashed Three.js chunk under `public/`, using `fetch`,
WebSocket, and `EventSource` without a framework. The build does not update
`public/index.html` or `scripts/bundle-sha256.txt`; after a client change, rebuild,
update both, and remove the old bundles. Both hashed script families are included
in the bundle manifest and receive the immutable cache header.

```bash
for check in codes names bot watch focus structure; do
  npm --prefix client run "check:$check"
done
node client/scripts/check-session.mjs http://127.0.0.1:8123  # needs a server
```

The main session, auto-player state, watcher delay, and 3D view/environment preferences are kept in `sessionStorage`. The optional 3D client loads background scenes directly from GitHub, selected by table name, with selectable wood/observatory/model color environments and a Classic view for the advanced 2D controls.

## Verification

```bash
npm test
bash scripts/verify.sh
```

`npm test` builds the server and client test output before running the Node suite.
`scripts/verify.sh` expects the `newchess` container and deployment configuration;
environment-dependent checks print `SKIP` with a reason.

Additional API and browser harnesses are in [`test/e2e`](test/e2e/README.md). With
a server on port 8123, run `NEWCHESS_BASE=http://127.0.0.1:8123 bash test/e2e/run.sh`.
Browser tests require Playwright and Chromium.

## Design documents and security

- [`docs/protocol.md`](docs/protocol.md): normative protocol and current deviations.
- [`docs/table-spec.md`](docs/table-spec.md): original two-seat table design.
- [`docs/tournament-spec.md`](docs/tournament-spec.md): planned brackets; not
  implemented beyond the quick-match preset.
- [`docs/feature-specs.md`](docs/feature-specs.md) and
  [`docs/spec-gap.md`](docs/spec-gap.md): shipped-feature specs and implementation decisions.

Report vulnerabilities through the repository's issue tracker; see
[`SECURITY.md`](SECURITY.md). Codes are capabilities, not accounts. Keep private
codes out of request paths and query strings; access depends on claim, rotation,
revocation, and expiry state.
