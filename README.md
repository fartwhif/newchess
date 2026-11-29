# newchess

A browser chess game where **the browser owns every rule** and the server is a dumb,
append-only versioned board store. Clients poll once a second for the board's current
version id; a move that quotes a stale id is refused with `409`, so two tabs resolve the
same way optimistic concurrency resolves it. This repository is `webchess2`'s client,
unchanged, on a Node + Express + **Prisma/SQLite** server instead of the original PHP +
MySQL, packaged as one container with its own WireGuard tunnel.

## API

Everything is one endpoint: `GET|POST ./listener.php?op=…`. `Cache-Control: no-cache` is on
every response. Empty bodies are truly empty.

|op|method|success|failure|
|---|---|---|---|
|`current`|GET|`200`, body = the newest stage id as **bare text** (no quotes)|empty board table ⇒ `200` empty; DB error ⇒ `500` empty|
|`reset`|GET|`204` empty; appends the start position under a fresh id|DB error ⇒ `500` empty|
|`upload`|POST|`200` empty after validating the posted board. **Writes nothing.**|unparsable / invalid / oversized ⇒ `400` empty|
|`move`|GET|`204` empty after appending a board row and a detail row|bad params ⇒ `400`; stale `fromStageId` ⇒ `409`; empty board table ⇒ `503`|
|`board`|GET|`200`, body = `{stageId, board, detail}` JSON|empty board table ⇒ `503`|
|anything else (or no `op`)|—|`200` with an empty body (the PHP switch fell through too)|—|

`move`'s query: `to`, `type`, `from`, `from2`, `fromStageId`, `toStageId`, `ranks`.
`GET /about.php` serves the credits page, `GET /health` answers `ok`, and `/`, `/index.js`,
`/css/style.css`, `/img/*.png`, `/favicon.ico` and `/index.js.LICENSE.txt` are static.
Static files are mounted **last**, which is why an unknown path is a `404` while an unknown
`op` is a `200`.

One verdict is deliberately **stricter** than the PHP ever was: `util.php`'s
`validateStageId` tested `strpos($VALID_ID_CHARS, $char) < 0`, and `strpos` returns `false`
for an absent character, which PHP compares as `false < 0` = false — so id *content* was
never checked (measured under 7.4.33 and 8.3.37 with the shipped `constants.php` +
`util.php` and the shipped leg conditions: `history: ["AA-AA-"]` was accepted, and
`validateStageId("AA-AA-")` returned `true`). The port enforces the alphabet the client
actually produces, so that body is a `400` here. Nothing the game itself can send is
affected: the client's `makeId` alphabet is byte-identical to PHP's, and every stored
stage id is `[A-Za-z0-9]{6}`.

## Run it

```bash
cp .env.example .env      # fill in the WG keys, the endpoint and CHESS_HOST
docker compose up -d --build
```

There are **no published host ports**: the container's HTTP server is reached only over its
WireGuard tunnel, by the VPS reverse proxy. Debug with
`docker exec newchess curl -s http://127.0.0.1/health`.

`.env` keys: `WG_PRIVATE_KEY`, `WG_ADDRESS`, `WG_PEER_PUBLIC_KEY`, `WG_PEER_ALLOWEDIPS`,
`WG_PEER_ENDPOINT`, `WG_PEER_PERSISTENT_KEEPALIVE`, `DATABASE_URL`, `PORT`, `CHESS_HOST`.
`WG_PEER_ALLOWEDIPS` must name only the hub (`…/32`): a wider mesh route would black-hole
the LAN, and a full tunnel in the pinned routing table would black-hole the compose bridge.

`bash scripts/verify.sh` runs the end-to-end proof (bundle hashes, tunnel, the five ops,
the exact 2 MB upload boundary, the board payload shape, 20 concurrent moves off one head,
the public HTTPS path).

## The database

SQLite, one file at `/data/game.db` on the `newchess-data` volume — no DB service, no
credentials, no dependency to wait for. The entrypoint runs `prisma db push` on every
start, so there is no migration directory.

`prisma/schema.prisma` mirrors the old tables' names (`board`, `boarddetail`), their 64
square columns in `a1..h8` file-major order, `board`'s NOT-NULL and `boarddetail`'s nullable
columns, and autoincrement `id`. It adds one thing: an index on `boarddetail.stageId`
(`boarddetail` gains a row per move forever and is read by `stageId` on every move). It
cannot carry the old `enum('rook-white', …)` or `varchar(254)` column types — Prisma 6 on
SQLite rejects `@@map` on an enum value and native varchar — so the squares are plain
`String` and the 13-name piece vocabulary is enforced in code (`src/validate.ts`).

Concurrency: `move` reads the chain head and writes both rows inside one interactive Prisma
transaction (SQLite: `BEGIN IMMEDIATE`, which is what does the serializing — SQLite has no
`SELECT … FOR UPDATE`). `src/db.ts` builds the connection string itself and always appends
`connection_limit=1`, so the process holds one connection and no request can open a second
session mid-transaction. PHP ran those three statements with no transaction at all, which is
how two racing moves could both append and fork the version chain. `journal_mode=WAL` and
`busy_timeout` are applied by `src/db.ts` at startup, because `db push` alone leaves a new
file in the `delete` rollback journal.

## Rebuilding the client bundle

`public/index.js` is the shipped artifact and is tracked. It is also reproducible:

```bash
cd client && npm ci && npm run build    # or: npm run build:client from the root
```

Byte-for-byte reproducibility depends on three things, all of which are pinned here: the
2023 `client/package-lock.json` (plus the one added `typescript` devDependency), `typescript`
**exactly 5.0.4** (5.1+ lowers class fields differently and 5.4+ refuses the source), and
the sources keeping their CRLF endings (`.gitattributes`'s `client/** -text`). Use `npm ci`,
never `npm install`, which drifts webpack and changes the bundle. A faithful rebuild hashes
the same — `scripts/verify.sh` asserts both hashes.

The server needs its own dependency tree: `@prisma/client` 6.19.3 declares
`peerOptional typescript >= 5.1` and the client build needs exactly 5.0.4, so a single tree
cannot satisfy both.

## Deployment shape

One container (`newchess-app:latest`: Express + the built client + Prisma + wg tools,
listening on `:80`), its SQLite file on a named volume, a WireGuard peer the hub accepts at
the address in `.env`'s `WG_ADDRESS`, and `deploy/nginx-game.conf.template` — the reverse
proxy for the host named in `.env`, with `__CHESS_HOST__` and `__WG_APP_ADDRESS__` filled in
at deploy time. Tracked files carry no hostname, IP or secret value; those live only in
`.env`.
