> **Superseded.** This is the five-phase poll-based plan (`op=current` /
> `op=board` / `op=move`, one version row per ply, client-side rules). The
> Table platform replaced it: the server owns the rules, codes are the
> identity, and the board is an append-only event log. Its phase map forward
> is in the new plan (old P1 -> the codes and `tables` table, old P2 ->
> `src/chess/`, old P3 -> the verdicts and clocks, old P4 -> history, replay
> and rewind), and what the app does now is `docs/protocol.md` plus the tier
> list in `public/about.html`. The design source is `docs/table-spec.md` and
> `docs/tournament-spec.md`; `docs/spec-gap.md` records where the shipped
> behaviour differs from either. Kept untracked, as this file was, for the
> record of the decisions it fixed.
>
# newchess: implement the whole feature backlog

## Context

`public/about.html:5-31` (served at `https://chess.example.com/about.php`) lists the backlog:
promotion, castling, check/mate/stalemate, resign+draw, repetition, 50-move, clocks,
outline/labels, history, replay, rewind, save/load, multiple games, tournaments,
accounts. This plan implements all of them in 5 independently-deployable phases.

Ground truth found this session (the about page is wrong about its own state):

- **Promotion is already implemented** — `client/src/promotion.ts:46-128`, detection
  `client/src/pieces/pawn.ts:55-64`, called from `main.ts:67-77`, `main.ts:118-127`,
  `automation.ts:44-52,93-104`.
- **En passant validates but never executes.** `pawn.ts:113-131` computes `epTgt`,
  `pawn.ts:146-150` stores `details.epTgtC`, and the executor `Pawn.pawnMove`
  (`pawn.ts:156-218`) has **zero call sites** (`grep pawnMove` → definition only). The
  apply path is `board.ts:55` → `piece.ts:30` → `piece.ts:47 _move`, which hard-codes
  `from2=""` and `ranks=0` (`piece.ts:50-57`). So the server never records `ranks:2`
  either, and `pawn.ts:116-120`'s `_epTgt.details.id == history[last]` test can never match.
- **Check is implemented and never wired.** `King.isChecked` (`pieces/king.ts:10-27`) has
  zero call sites. Nothing enforces turn order, pins, or king safety: any side moves on
  any turn, a pinned piece moves, the king steps into check.
- **Legality is geometry-only.** Each `canMove` validates shape + own-colour occupancy +
  line-of-sight (`rook.ts:11-73`, `bishop.ts:10-66`, `queen.ts:10-121`, `knight.ts:10-45`,
  `king.ts:28-60`, `pawn.ts:66-155`). `Board.canMove` (`board.ts:83-88`) ignores its
  `coords` argument and reads `this.selection`.
- Castling, mate/stalemate, resign/draw, repetition, 50-move, clock, labels, history UI,
  replay, rewind, save/load, multi-game, tournaments, profiles: **absent** (grep-verified;
  `history`/`replay`/`timer`/`repeat`/`label` hits in `public/index.js` are rxjs/jQuery).
- **The server has no game identity, no metadata, no timestamps** (`src/listener.ts` five
  arms; `prisma/schema.prisma` = `board` + `boarddetail`, 66 cols each). The 1-second poll
  is `op=current` → bare 6-char id (`main.ts:105-141`, `util.ts:8-14`); a `409` is handled
  as a boolean that sets `mainUtil.rf` and forces a re-pull (`main.ts:62-64`).
- **`doNotOverwriteDetail` is a no-op today.** `King.isChecked` passes `true`
  (`king.ts:21`); only `Pawn` declares the 3rd param (`pawn.ts:66`), so the flag is
  silently dropped for the other five pieces. Search/legality **must not** mutate state —
  that is what the flag is for.

Owner decisions (fixed, not re-decidable): names-only identities with **4-character join
codes** for games and tournaments; full UI affordances (legal-move dots, check highlight,
status line, coordinate labels + outline); **hard cutover** (game id required on move, the
existing chain archived, server refuses legacy writes); 5 phases, each deployed and
verified before the next.

## Non-negotiable build contract

Every phase edits the client, so these hold throughout and are what makes each phase's
verification meaningful:

- Rebuild: `npm run build:client` from the repo root (= `cd client && npx tsc -p
  tsconfig.json && npx webpack --config webpack.config.js --mode production`). It writes
  `public/index.js` (`client/webpack.config.js:6-14`, `clean:false` so `index.html`/`css`/`img`
  survive). New `client/src/*.ts` files are picked up automatically (`client/tsconfig.json:33`
  `include: ["src/**/*.ts"]`) **but must be imported from `main.ts` or a transitively
  imported module** or webpack never sees them.
- `client/** -text` (`.gitattributes:13`): client sources keep **CRLF**. New client files
  must be written with CRLF line endings or the reproducibility story breaks; the existing
  18 files all have CR on every line — match them. `public/index.js -text` likewise.
- TypeScript pinned at exactly **5.0.4** in `client/` (`client/package.json` devDeps);
  root tree has 5.7 and cannot be shared (README.md:98-100). `strict`, `noImplicitAny`,
  `strictNullChecks`, `types: ["jquery"]` only — no `@types/node` in `client/`, and
  `process.env` is undefined in the browser (nothing defines it: `webpack.config.js` uses
  only `ProvidePlugin`). Feature switches are DOM buttons, not env vars.
- `scripts/verify.sh:14-19` asserts the shipped webchess2 hashes
  (`index.js` = `11ee3ec751219cdb8cc1c345ed98942911eef0850ee7cfef222cd49048380ab5`,
  `index.js.LICENSE.txt` = `7dce5f52f71da17a0a91eba4a13f19bdc8d1093dfe44cc88db7df140cdf201ea`).
  **Phase 1 replaces both assertions** with a committed `scripts/bundle-sha256.txt`
  (Approach step 6); every later phase re-runs the build and refreshes that file.
- The image bakes `public/` (`Dockerfile:30`) and `dist/` (built from `src/`,
  `Dockerfile:29`); `client/` is never compiled inside the image. So every deploy is:
  `npm run build:client` on the host → commit → `docker compose up -d --build` →
  `bash scripts/verify.sh`.
- `src/db.ts` startup guards (`:77` WAL, `:81` busy_timeout, `:88` exactly 66 columns on
  `board` and `boarddetail`, `:97` `boarddetail_stageId_idx`) must stay true, or the
  container dies at boot and verify §2 fails. Phase 1 edits them deliberately (step 3).
- `entrypoint.sh:8` runs `prisma db push --accept-data-loss` on every start: a lossy
  schema edit silently drops data at boot. The archive-before-push in step 3 is the guard.

## Approach

Phases are strictly ordered: 2 needs 1's server fields, 3 needs 2's `rules.ts`, 4 needs
1's meta + 2's engine, 5 needs 1's `game` table + 2's engine. Within a phase, follow the
numbered steps. Each phase ends with **Deploy + prove** (its own verify run) before the
next phase starts.

`public/about.html` is rewritten **once**, in the Phase 5 commit (see "About page and README"),
so no intermediate phase has to keep its tiers current — an earlier deploy leaving a stale tier
is expected, and only the final shape is asserted.

### Why this order (the reprioritization)

`about.html`'s own tiers are a wish list, not a dependency order, and two of its groupings are
simply wrong about this codebase:

1. **`promotion` was already shipped** (`promotion.ts:46-128` + `pawn.ts:55-64`) and sits in
   `todo:`. It moves to `complete:` in the final tier rewrite; only the *one-version-per-ply*
   shape of a promotion is new (P2 s8).
2. **`multiple simultaneous games per server` was "distant todo" but goes FIRST.** It is not a
   feature, it is a precondition: `history`, `save/load`, `replay`, `rewind`, clocks and
   standings all need a *game* to be about, and today the server has exactly one anonymous chain
   (`board` + `boarddetail`, no id, no timestamp). Doing it last would mean inventing game
   identity twice. Its dependency-free part is one schema + one query-string key, so it is
   cheap to take early (P1 s2-s5).
3. **The rules core comes before every "low priority" item that mentions chess.** Resign,
   repetition, the fifty-move rule and mate/stalemate are all *verdicts*, and a verdict needs a
   legal-move generator; without one "resign" is a button on a board where any piece moves on
   any turn. So P2 (engine) precedes P3 (verdicts + clocks) even though the about page lists
   resign below check/mate only by accident of ordering.
4. **Clocks need `ms` on the version**, which is a schema/transport change, not a UI change, so
   the timestamp lands in P1 (`ms` + `serverTime`) while the clock UI stays in P3 — the only
   part of clocks that is genuinely low priority.
5. **`tournaments`, `player names` and multi-game bookkeeping stay last** because they are pure
   additions on top of a game record: nothing else reads `members`, `whiteName` or `parentId`.
   Accounts/profiles stay out of scope entirely (names + codes are the owner's fixed decision),
   which is why `accounts/player profiles` loses its tier and becomes a `todo:` line about
   passwords.
6. **UI affordances (`board outline / labels`, legal-move dots) ride along with the engine
   phase** rather than waiting for a "polish" phase: the dots *are* the generator's output, and
   shipping the engine without them leaves the player no way to see why a move was refused.
Every line of `about.html`'s rewritten tiers maps to a step, so "everything in the todo list" is
checkable rather than aspirational:

|about.html line|delivered by|
|---|---|
|promotion (was already in the client, wrong tier)|P2 s8 (one version per ply), P2 s9|
|castling|P2 s1 (generation + `applyMove`), s6 (`to2` on the wire), s12 (perft + castle assertions)|
|en passant|P2 s1 (executor), s7 (`from2`/`ranks` on the wire), s12|
|check, mate, and stalemate|P2 s1 (`attackedBy`/`inCheck`/`classifyEnd`), s5 (dots + check highlight), s9-s10 (status line, `op=result`)|
|resign, draw agreement|P3 s2 (resign), P3 s1 (offer/accept `off`)|
|repetition, 50 move draw|P3 s7 (`meta.p` + `op=history`), P3 s6 (`halfmove >= 100`)|
|clocks/time|P1 s7 (`ms` + `serverTime`), P3 s3-s5 (`tc`, `w`/`b`, ticker, flagging)|
|board outline / labels|P2 s5 (`renderLabels` + `#boardwrap` CSS)|
|move history|P1 s7 (`mv`), P3 s7 (`op=history`), P4 s2 (panel + `plyLabel`)|
|replay|P4 s3 (`view.playToggle`)|
|rewind|P4 s3 (`view.enter`/`step`)|
|save/load|P4 s4 (`#btnSave`/`#btnLoad`) + P4 s1 (`op=load`)|
|multiple simultaneous games per server (join codes)|P1 s2-s5 (`game`, join codes, `?g=` on every arm), P5 s5 (proof it is automatic)|
|tournaments (round robin, standings)|P5 s3 (`op=tjoin`/`op=standing`/`op=new&tp=`), s4 (lobby panel)|
|player names (4 char game and tournament codes)|P5 s1-s2 (`whiteName`/`blackName`, `n=` on the claim)|
|todo: password accounts / login, match clocks beyond the chain, chat, rating|deliberately left in `about.html`'s `todo:` tier|
### Phase 1 — server contract: games, join codes, per-version meta

The dumb store stays dumb: it appends, it stamps, it never plays chess. It gains a `game`
table with 4-char join codes, a `meta` JSON column on every version, and an exact
`serverTime` in the board payload.

1. **Archive, then hard-cutover.** New `scripts/archive-chain.sh` (host-run, LF, mode
   755, `set -euo pipefail`) that, before any new container starts:
   - `docker compose stop newchess`
   - `docker run --rm --volume newchess-data:/d alpine sh -c 'cd /d && { [ -f game.db ] ||
     { echo "no game.db to archive"; exit 0; }; cp -a game.db "archive-pre-v2-$(date -u
     +%Y%m%dT%H%M%SZ).db"; rm -f game.db game.db-wal game.db-shm; ls -l; }'` — a named-volume
     copy. Two details are load-bearing: `{ …; exit 0; }` rather than `[ -f game.db ] && cp …`,
     because on a fresh install a false test at the END of the `sh -c` string exits 1, and the
     script's own `set -e` would abort the deploy before `docker compose up` ever ran; and the UTC
     timestamp inside the name, because a fixed `archive-pre-v2.db` is silently overwritten by the
     next run — the first chain is the one copy no v2 client can ever reach.
   - `docker compose up -d --build`
   The old chain (1 446 `board` rows measured in the live container on 2026-11-29; `verify.sh`
   appends rows on every run, so re-read `select count(*) from board` rather than trusting any
   quoted number) is then reachable only from `archive-pre-v2-*.db` on the volume. Nothing in the
   app reads it; that is intended — the owner chose hard cutover.

2. **Schema** (`prisma/schema.prisma`, additive only: the new `game` model plus two new
   nullable columns on `board` (step 7 adds `meta`, this step scopes the rows) — no existing
   column, `@@map` or `@@index` name changes):
   ```prisma
   model Game {
     id         Int      @id @default(autoincrement())
     joinCode   String   @unique
     kind       String
     name       String
     state      String
     whiteCode  String?
     blackCode  String?
     result     String?
     headId     Int      @default(0)
     parentId   Int?
     createdAt  DateTime @default(now())
     updatedAt  DateTime @default(now())

     @@index([headId])
     @@index([parentId])
     @@map("game")
   }
   ```

   and into `model Board`, after `stageId`:

   ```prisma
     gameId   Int?

     @@index([gameId])
   ```

   `gameId` is what keeps two chains apart without a scan: every read of a game's rows is
   `where gameId = …`, and `board`'s existing `id` ordering stays the per-chain order. Rows that
   predate this column (an archived pre-v2 chain, if a deploy ever skips step 1) have `gameId`
   NULL, so they belong to no chain and can never be mistaken for a new game's head.
   `kind` ∈ `game | tournament`; `state` ∈ `open | playing | done`; `result` holds the JSON
   verdict — the exact shapes are defined once, in step 5's `op=result` — or NULL. `parentId` is
   the tournament row a member
   game belongs to (Phase 5 sets it; NULL for a standalone game).
   `joinCode` is the 4-char code the owner asked for: 4 characters from
   `VALID_ID_CHARS` (`src/constants.ts:78`, `[A-Za-z0-9]{62}`), so a code is
   62^4 ≈ 14.7M — collision is a real event, so creation retries (step 4).

3. **`src/db.ts` startup guards, updated in the same commit as the schema.** The existing
   loop asserts 66 columns for both tables; `board` gains `gameId` (step 2) and a nullable
   `meta` column (step 7), so replace that loop with an explicit expectation per table:
   ```ts
   const EXPECT_COLS: Record<string, number> = { board: 68, boarddetail: 66, game: 12 };
   ```
   then the same `PRAGMA table_info` loop over `Object.keys(EXPECT_COLS)` throwing with
   the table name, the actual count and the expected count. Add a
   `PRAGMA index_list(game)` check requiring `game_joinCode_key` (Prisma's name for
   `@unique`), `game_headId_idx` and `game_parentId_idx`, and an `index_list(board)` check
   requiring `board_gameId_idx`. WAL/busy_timeout checks and
   `sqliteUrl()`'s forced `connection_limit=1` are untouched.

4. **New `src/games.ts`** (no equivalent exists; `src/ids.ts` only makes ids). Exports:
   - `export const JOIN_CHARS = VALID_ID_CHARS` and
     `export function makeJoinCode(): string` — 4 chars via `randomInt` from
     `node:crypto` (mirror `src/ids.ts:14`).
   - `export async function createGame(kind: "game" | "tournament", name: string,
     headStageId: string): Promise<GameRow>` — one `prisma.$transaction` that writes the
     `board` start row (`defaultBoard(headStageId)` plus its `meta`, `src/constants.ts:167`),
     its `boarddetail` row (`{ stageId: headStageId }` — all 64 NULL, matching `listener.ts:427`'s
     shape), then the `game` row, then `tx.board.update` stamping the start row's `gameId` and
     `game.headId` = that board row's id (SQLite gives no autoincrement id until the insert
     returns, so the two links are written inside the same transaction, not before it);
     retrying `makeJoinCode()` up to 12 times on a `Prisma.PrismaClientKnownRequestError` with
     `code === "P2002"` before throwing.
   - `export async function defaultGameId(): Promise<number>` — the single row for
     deployments that never created a game (`SELECT id FROM game ORDER BY id ASC LIMIT 1`).
   - `export interface GameRow { id: number; joinCode: string; kind: string; name: string;
     state: string; whiteCode: string | null; blackCode: string | null; result: string |
     null; headId: number }` and `export function gameToJson(g: GameRow): {...}` producing
     `{gameId, joinCode, kind, name, state, result, whiteCode, blackCode}` (`result`
     parsed from JSON text, `null` passthrough).
   - `export async function requireGame(idOrCode: string): Promise<GameRow>` — accepts a
     4-char join code (case-insensitive match, `findFirst({ where: { joinCode:
     code.toUpperCase() } })`) or digits (`Number.isInteger && > 0` → `findUnique`);
     returns null when neither resolves. Shared by every new op (step 5), so `?g=`
     resolution has exactly one implementation.
   - `export async function claimSide(gameId: number, side: "white" | "black",
     playerCode: string): Promise<"claimed" | "taken" | "same">` — one
     `UPDATE game SET whiteCode=? WHERE id=? AND whiteCode IS NULL` style guarded
     statement per side via `prisma.game.update({ where:{id}, data:{ [side==="white" ?
     "whiteCode":"blackCode"]: playerCode }, ... })` inside a `prisma.$transaction`;
     reports `taken` when the row already names a different player, `same` when it names
     this one. (This is the "share a game" mechanic: the code is what a second browser
     types to sit on the other side.)
   - `export function validPlayerCode(v: string): boolean` — 1..32 characters of
     `VALID_ID_CHARS` only (no dash: keeps join codes and player codes in one alphabet and
     both easy to type).
   - `export function sideOfPlayer(g: GameRow, playerCode: string): "white" | "black" | null` —
     which claimed seat a code holds (`null` when it holds neither). The client's `mySide`
     (`GameCtx` + `localStorage.newchess.player`) and the server's accept-offer/resign checks
     both derive from it, so "am I a player of this game" has one implementation.

5. **`src/listener.ts` — new arms and the `?g=` cutover.** One resolver per request:
   `const game = await requireGame(param(req, "g"))` (existing `param`, `listener.ts:57`),
   `null` ⇒ `endWith(res, 404)` (new `class UnknownGame extends Error`, thrown from a
   shared `resolveGameParam(req)` helper and caught per arm like `StageConflict` is).
   `current`/`board`/`reset` treat an **absent** `g` as the default game
   (`defaultGameId()`, step 4) and 404 only on an unresolvable non-empty `g`; `move`
   requires `g` (absent ⇒ 404 too — the hard cutover). **`upload` keeps no `g` at all**: it
   reads nothing but the posted board (`listener.ts:431-450` never touches a chain), and its
   only caller is `verify.sh` §6 — the shipped client's `Util.wrUpload` (`util.ts:30`) is dead
   code, called by nothing — so it needs no resolver and its §6 URLs stay byte-identical.
   With that settled, the existing
   verdicts are untouched: `move`'s 400/409/503/204 order, `current`'s bare-text body,
   `board`'s `{stageId, board, detail}` shape, `reset`'s 204, `upload`'s five legs, and
   the unknown-`op` 200 fall-through (`listener.ts:305-308`).
   - `move` also gains **optional `m=`**: compact meta JSON, ≤ 256 bytes, whose keys must all be
     in `ms|t|hm|fm|ck|ep|mv` — the position-state keys of step 7's contract. The whitelist grows
     **in the commit that starts sending a new key**: Phase 2 step 9 adds `res`, Phase 3 step 8
     adds `w|b|tc|bc|off|p`. A sender is therefore never 400'd by its own server, and the server
     never interprets a value. A body whose `m=` is unparsable, over 256 bytes, or carries a foreign
     key ⇒ **400** (checked in `moveIsInvalid`, which gains a `strMeta: string` field like its
     `strRanks`). `reset` and `createGame` write meta themselves (step 7) and never accept `m=`;
     Phase 1's own client sends no meta at all (step 10), so in this phase meta-writing is proven
     at the curl level only.
   - `verify.sh` consequences, both required: §3's move URLs (`:52-62`) and §8's 20 race
     URLs (`:256`) must gain `&g=$CODE` — read once with
     `CODE=$(body 'http://127.0.0.1/listener.php?op=game' | ...)` or, simpler,
     `CODE=$(curl… op=new)` in §3 and reuse it. Without `g=` every §3/§8 move is a 404 and
     the script fails on its first move assertion, which is the intended cutover signal.
   - New arms, each `Cache-Control: no-cache` via `endWith`:
     - `GET ?op=game` → 200 JSON of one game (`gameToJson`) or 404.
     - `GET ?op=games` → 200 JSON `{games: GameRow[]}` for `kind:"tournament"` rows only
       (used by the tournament panel; a plain game list is reachable by code).
     - `POST ?op=new` (`body` may be empty; content-type-agnostic, same middleware) →
       200 JSON for the created game. `g` absent + `t=1` ⇒ a tournament.
     - `POST ?op=join` with `&side=white|black&p=<code>` → 200 JSON
       `{"claimed":true|false,"game":…}`; `p` failing `validPlayerCode` or `side` invalid
       ⇒ 400; unknown game ⇒ 404.
     - `POST ?op=result` with `&r=<compact result JSON>` and **optional, unchecked `p=`** (the
       server never attributes a verdict to a player code — a verdict is a board fact, and the
       mover's own client posts it; `p` here is decoration, so a verify curl that omits it is
       correct, not a bug) ⇒ 200 empty after storing
       `result` and `state="done"`; `r` unparsable, not an object with a recognized `kind`, or over
       256 bytes ⇒ 400. **`r` must be one of exactly these shapes** (the server checks `kind` only,
       never the companion key; this is the single definition every later phase points at, and
       `op=standing`'s scoring reads these fields): `{"kind":"mate","winner":"white"|"black"}`,
       `{"kind":"stalemate"}`, `{"kind":"agreement"}`, `{"kind":"repetition"}`, `{"kind":"fifty"}`,
       `{"kind":"resign","by":"white"|"black"}`, `{"kind":"time","flagged":"white"|"black"}`.
       An extra `winner` key may accompany any kind — the engine's `EndVerdict` carries
       `winner:"draw"` on a stalemate and `wrResult` posts its verdict verbatim instead of
       re-spelling it — so the shape list constrains `kind` and its companion key (`by`,
       `flagged`), never extra keys; only `mate` reads `winner`, and the scoreboard ignores it
       elsewhere.
       `draw` is also accepted as an ALIAS for the three silent draws (the about page's own line is
       `resign,draw`, and a hand-written curl may say `draw`): stored verbatim, and `op=standing`
       scores it exactly as `agreement`. `classifyEnd` never emits it — the engine's two verdicts
       are `mate` and `stalemate` (Phase 2 step 1) — so a client writes only the seven shapes
       above. The accepted `kind` set is therefore `mate|stalemate|resign|draw|agreement|repetition|
       fifty|time`.
     Every arm listed above is `g`-scoped, so "no such game" is the shared **404** — never a
     200-empty or a 500. `op=claim` is deliberately NOT an arm: a tournament is created by
     `op=new` with `t=1` and joined by `op=tjoin` (Phase 5 step 3), so tournaments have exactly
     one creator verb and no second `kind=` spelling.
   - Unknown `op` stays a 200 with an empty body (`listener.ts:305-308` untouched) —
     `verify.sh:63` asserts it.

6. **Verify harness upgrade (Phase 1, load-bearing for every later phase).**
   - New `scripts/check-bundle.sh` (LF, 755) replacing `verify.sh:12-19`: it reads expected
     digests from a committed `scripts/bundle-sha256.txt` — exactly two lines,
     `<sha256>  public/index.js` and `<sha256>  public/index.js.LICENSE.txt` — runs
     `sha256sum` on the host tree, and fails if `find client/src
     client/package-lock.json client/tsconfig.json client/webpack.config.js -newer
     public/index.js` is non-empty (a forgotten rebuild must fail loudly, not serve a
     stale bundle). With `REBUILD=1` it runs `npm run build:client` first and refreshes
     `bundle-sha256.txt` in place, printing the new digests. `verify.sh` §1 becomes
     `bash scripts/check-bundle.sh || bad "bundle"`.
   - Keep the fidelity note as a comment naming the original digest and how to re-derive
     it (`git show 5a621ce:public/index.js | sha256sum`), so "byte-identical to the webchess2
     dist build" stays checkable after the client diverges. (`5a621ce` is where the poll-era
     commit landed in the 2026-12-03 mesh-address scrub; the pre-scrub SHA `000ecf6` no longer
     resolves, and `git show 5a621ce:public/index.js | sha256sum` answers
     `11ee3ec7…` today.)
   - Extend §2's `node:sqlite` probe (`verify.sh:23-30` is the pattern to copy) to assert
   `select count(*) from game` ≥ 1, `PRAGMA table_info(game)` = **12** columns (step 2's model:
   id, joinCode, kind, name, state, whiteCode, blackCode, result, headId, parentId, createdAt,
   updatedAt) and `PRAGMA table_info(board)` = **68** — the live table measures **66** today (read
   `PRAGMA table_info(board)` from the running container to confirm), and step 2 adds `gameId`
   while step 7 adds `meta`. `joinCode` must match `^[A-Za-z0-9]{4}$` for every game row.
   - New §3 assertions, all inside the container: unknown `g` on `move` ⇒ 404; `m=` of 257
     bytes ⇒ 400; `m=` carrying a foreign key (`{"zz":1}`) ⇒ 400 — `zz` stays foreign at every
     phase, so this assertion is never re-edited; a valid `m=` with
     `{"t":"b","hm":3,"fm":2,"ck":"KQk","ep":"e3","mv":"e2e4"}` ⇒ 204 and `op=board`'s `meta`
     echoes those values plus a `ms` stamp.

7. **Per-version meta: the whole game state travels with the version.** `board` gains one nullable
   text column (`meta String?` in `prisma/schema.prisma`'s `model Board`, after `stageId`) holding
   compact JSON: the position, plus everything the 64 squares cannot express. Keys are written by
   the client except `ms`, which the server always overwrites; the server stores the document
   verbatim and interprets no value, so a later phase adding a key is a client change plus step 5's
   whitelist edit and nothing else:
   |key|meaning|
   |---|---|
   |`ms`|ISO-8601 UTC stamp of this version, `new Date(Math.trunc(Date.now())).toISOString()` — ms precision, so it round-trips byte-identically through SQLite TEXT (which stores `%Y-%m-%d %H:%M:%S.%f`; Prisma hands back a `Date`). Server-written only.|
   |`t`|side to move **after** this version, `"w"` or `"b"`. Nothing else in the chain records turn order: this key alone tells a client that joins mid-game, or restarts, whose move it is. Client-written from Phase 2 step 9 on; server-written on every append that creates a chain head (`createGame`, `reset`, Phase 4's `op=load`).|
   |`w`,`b`|milliseconds left on each side's clock after this version (int ≥ 0); absent ⇒ **no-clock mode** (Phase 3 step 4).|
   |`hm`|halfmove clock (int ≥ 0): plies since the last capture or pawn move — the fifty-move rule's input (Phase 3 step 6).|
   |`fm`|fullmove number (int ≥ 1), which labels the history panel (Phase 4 step 2).|
   |`ck`|castling availability: any subset of `KQkq` in that order (`""` when neither side may castle).|
   |`ep`|en-passant target square (`"e3"`) or `null`.|
   |`mv`|this version's move in coordinate notation, for the history/replay UI: `"e2e4"`, a promotion `"e7e8Q"`, a castle `"e1g1"`, an en-passant capture `"e5d6"` (the captured pawn's own square is already `from2` in the wire contract).|
   |`res`|the verdict object (Phase 2 step 9's shapes), present only on the final version of a finished game; `op=result` writes the same object to `game.result`.|
   Phase 2 adds `res` to the contract, Phase 3 adds `off` (a pending draw offer), `tc`/`bc` (time
   control) and `p` (position key).
   **Fallback ladder**, for a head whose meta lacks keys (a hand-seeded chain, `verify.sh`'s
   synthetic rows, a save file from another build): `hm=0, fm=1`; `ck` from placement plus
   `unMoved` (already restored from `detail` by `mainutil.ts:103-117`) — `K` iff `board.h1 ===
   "rook-white" && board.e1 === "king-white" && unMoved("h1")`, likewise `Q` (a1), `k` (h8), `q`
   (a8); `ep` from `Pawn.details.epTgtC` (already restored); absent `w`/`b` means no clocks. A head
   with **neither `t` nor `fm`** has unrecoverable turn order and is offered `"archived game - read
   only"` (Phase 2 step 9's text) rather than a guessed turn: turn order is the one thing placement
   does not determine, and guessing it hands the move to the wrong player. That is why the server
   writes `t` itself on its own appends. The ladder is what keeps `verify.sh`'s synthetic bare-meta
   rows (`{"ms":…}` only, which §3 inserts) valid **at the server level**; whether a browser calls
   such a head playable is Phase 2's decision, not the server's.
   `src/board.ts`: `buildBoardPayload(game: GameRow)` (a `meta` argument is unnecessary — it is
   read from the head row) returns `BoardPayload` with two added fields. This interface is the
   **server's**; `client/` compiles from its own tree with `types: ["jquery"]` only and cannot
   import across the boundary, so Phase 2 step 3 creates the client's structurally identical
   copy in `client/src/state.ts` (Phase 1 needs none — `mainutil.ts` reads `resp.data.board` off
   an untyped axios response today):
   ```ts
   export interface BoardPayload {
     stageId: string;
     board: Record<string, string>;
     detail: { coords: string; detail: unknown }[];
     meta: Record<string, unknown>;   // parsed board.meta, or {} when NULL
     serverTime: string;              // game.updatedAt ISO, stamped from the same ms as meta.ms
   }
   ```
   `latestBoardRow` (`src/board.ts:16`) becomes `latestBoardRow(game: GameRow)` and resolves the
   head as `prisma.board.findUnique({ where: { id: game.headId } })`. `game.headId` is authoritative
   because `appendVersion` sets it on every move and `createGame`/`reset`/`op=load` set it when they
   create a chain. The replacement must NOT be a whole-table maximum (`… WHERE id = (SELECT
   MAX(b.id) FROM board …)`, or `ORDER BY id DESC LIMIT 1`): once two games share the table that is
   simply the wrong row. Keep one fallback — `findFirst({ where: { gameId }, orderBy: { id: "desc" }
   })` — for a 0 or dangling `headId`, so an out-of-band edit degrades instead of 500-ing.
   `appendVersion` (`listener.ts:331`) gains `gameId: number` and `meta: Record<string, unknown> |
   null`; inside the existing transaction the order is (a) read the head stage id **scoped to the
   game** (`SELECT stageId FROM board WHERE id = (SELECT headId FROM game WHERE id = ${gameId})` via
   `$queryRaw`, replacing the whole-table `ORDER BY id DESC LIMIT 1` at `:346-348`, which is wrong
   once two chains coexist), (b) `tx.board.findUnique({ where: { id: game.headId } })` for the
   squares to validate against, (c) the square writes + `validatePieceWires`, (d)
   `tx.board.create({ data: { ...board, stageId, meta: metaJson, gameId } })`, which returns the
   new row and its `id`, (e) the detail work (unchanged), (f) `tx.game.update({ where: { id:
   gameId }, data: { headId: Number(created.id), updatedAt: new Date(stamp) } })`.
   `stamp = Math.trunc(Date.now())` is captured **before** the transaction and `metaJson` is built
   inside `appendVersion` as `{ ...clientMeta, ms: new Date(stamp).toISOString() }` — so
   `game.updatedAt`, the stored `meta.ms` and the `serverTime` a later `op=board` answers all name
   the same instant, and no client can forge its own stamp (`ms` is overwritten even if the client
   sent one). `gameId` on every row plus `headId` on the game means Phase 5's tournament and
   multi-game reads never scan `board`.
   `createGame` (step 4) and `reset` write `{"ms": new Date(stamp).toISOString(), "t": "w"}` as the
   start row's meta — the start position is the standard one with white to move, so the server can
   state `t` without knowing chess. `reset` (`listener.ts:210-219`) stops being a bare insert and
   runs **one** `prisma.$transaction`: insert the start row (`defaultBoard(makeId(6))` plus that
   meta), insert its bare `boarddetail` row, stamp the new row's `gameId`, then update the `game`
   row with `headId` = the new id, `state = "playing"`, `result = null` and `updatedAt = stamp`, so
   resetting a finished game makes it playable again (`op=result` marked it `done`, and the client
   refuses moves on a `done` record). A reset therefore also *clears* the end state a browser
   renders: the new head's meta has no `res`, no `off` and no `tc`, so the verdict line, a pending
   draw offer and the clocks all disappear with it (Phase 3 step 3's rule that `tc` arrives on the
   client's first move after a reset is what re-starts a clock).

8. **Seeding.** `src/server.ts:23-27` seeds a bare board row when `board` is empty.
   Replace with `await ensureDefaultGame()` exported from `src/games.ts`: if no `game` row
   exists, `createGame("game", "Game", makeId(6))` (step 4 owns that transaction);
   idempotent, runs after `initDb()` and before `app.listen`. Move the old comment about
   the 503/empty-200 branches staying reachable-but-unused into `games.ts` beside it.

9. **New routes + the asset-path fix.** `src/server.ts`: add
   `app.get("/g/:code", …)` serving `public/index.html` (so a shared link
   `https://host/g/AB12` works — `express.static` stays mounted **last**, `server.ts:44`; a
   4-char code that matches nothing still serves the page, and the client shows "no such game"
   from `op=game`'s 404 — decided so a link never dead-ends), and `app.get("/join/:code")` →
   302 to `/g/<code>`.
   **Serving that page needs one `index.html` edit in the SAME commit, or the shared link is a
   blank page.** The shipped page addresses its assets **relative to itself** — `<link
   rel="stylesheet" href="./css/style.css">` (`index.html:9`) and `<script
   src="./index.js">`(`:10`) — so from `/g/AB12` the browser asks for `/g/css/style.css` and
   `/g/index.js`, neither of which exists under `public/`, and `express.static` answers 404:
   unstyled markup, no bundle, no game. So both refs become **root-absolute** (`/css/style.css`,
   `/index.js`), which resolve identically from `/` and from `/g/AB12`. The stylesheet's own
   `url(…)` image refs are relative to the CSS file's URL, which is `/css/style.css` either way,
   so the sprite sheet path is unaffected (verified: those are the only two relative refs in
   `index.html` — `grep -n 'href=\|src=' public/index.html` finds those two plus one absolute
   `https://` link). **One** `verify.sh` assertion names `./index.js` — §2's
   `grep -c '<script src="./index.js">'` at `:37` — and it becomes
   `grep -c '<script src="/index.js">'` in this commit. §7's `:240` checks the `<title>` and
   needs no change; `:36` and `:235` fetch `/index.js` as a root-absolute URL and keep passing
   untouched.
   `verify.sh`'s public allowlist (`:235`) gains `/g/AAAA` is-200 (any code) and `/nope` must
   stay non-200. **Do not** add a `client_max_body_size` or any nginx change in this phase: the
   existing 2 MiB upload path stays container-only (Phase 4's `op=load` is what needs the nginx
   edit, and it is in `Assumptions & contingencies`).

10. **Phase 1 client slice** (kept small so the phase ships):
    - `client/src/store.ts` (NEW, CRLF): `export const store = { get(k: string): string | null,
      set(k: string, v: string): void }` — the ONLY place this app touches `localStorage`, every
      read/write wrapped in `try/catch` with an in-memory `Map` fallback (private mode / embedded
      webview throw on first access, which would break boot before any board appears; see
      Assumptions). Created here because this is the first step that stores anything; later
      phases' `newchess.name` and any further key go through the same two functions.
    - `client/src/game.ts` (NEW, CRLF): `export class GameCtx { gameId = 0; joinCode = "";
      name = ""; whiteCode: string | null = null; blackCode: string | null = null;
      result: any = null; }` plus `resolveGame(): Observable<GameCtx>` that reads
      `location.pathname` (`/g/AB12` via a `/^\/g\/([A-Za-z0-9]{4})$/` match) or
      `store.get("newchess.game")` (step 10's helper; every other mention of `localStorage.newchess.*`
      in this plan means `store.get`/`store.set`), calls `Util.wrGame(...)`, and falls back to
      the default game; and `myPlayerCode(): string` which reads/creates
      `newchess.player` = `Util.makeId(6)` (names are 6 chars from the same
      alphabet the server accepts, `validPlayerCode`).
    - `util.ts`: every existing call gains the game param —
      `wrCurrent(game: GameCtx)`, `wrReset(game)`, `wrMove(game, fromStageId, …)`,
      `wrBoard(game)`, and new `wrGame(game)`, `wrNewGame(tournament: boolean)`,
      `wrJoin(game, side, playerCode)`, `wrResult(game, verdict)` (`wrClaim` is not added: there is
      no `op=claim`). Query construction: **every** arm's query the client calls starts
      `?op=<op>&g=<joinCode>` (step 5 makes the server read `g` on all of them — `current`,
      `board`, `reset`, `move`, `game`, `join`, `result`), then that op's own params in their
      existing order — for `move`, `op, g, fromStageId, toStageId, to, type, from, from2, ranks,
      m`. `verify.sh`'s §3 and §8 URLs gain `&g=` for the same reason (step 5); §6's `upload`
      URLs stay as they are (step 5 leaves `upload` `g`-free).
      Keep `ranks: (ranks < 1 ? "" : ranks)`.
    - `main.ts`: `#btnNewGame` and `#btnJoinGame` handlers (buttons added in step 11),
      and `#btnAuto` now claims a side with `wrJoin` before running the bot, so `auto` on
      two browsers plays both sides of the same game. Seat selection is decided once, so no
      later phase has to invent it: **creating** a game claims white for the creator
      (`wrNewGame` then `wrJoin(game,"white",myPlayerCode())`), and **join** claims the first
      free seat — white if free, else black — and paints which seat it took (`"you are white"` /
      `"you are black"` / `"this game is full - spectator"`). Both are deterministic from
      `op=game`'s `whiteCode`/`blackCode`, so tab A-then-tab B always lands A on white; a
      browser that wants the other seat gets it by letting the other browser join first.
    - `index.html`: add `<button type="button" class="toolBtn" id="btnNewGame">new game</button>`,
      `<button type="button" class="toolBtn" id="btnJoinGame">join</button>` to the
      `.tools` div (existing five buttons, same markup shape, `index.html:113-117`), and a
      `<div id="help_status" class="status"></div>` **immediately after** `#help_selected`
      (`index.html:123`). `<script src="./index.js">` must stay byte-identical
      (`verify.sh:37` counts exactly 1); the page's `<title>` stays `Play Chess`
      (`verify.sh:240`).

11. **Deploy + prove (Phase 1).**
    - `bash scripts/archive-chain.sh` then `npm run build:client`, record both digests into
      `scripts/bundle-sha256.txt`, `git add` (+ commit), `docker compose up -d --build`.
    - `bash scripts/verify.sh` → `ALL PASS`. Expect: §1 now prints the new digests, §2 adds
      `game`-table checks; §3's `current`/`reset` lines are untouched (no `?g` = the default
      game), every §3 `move` URL now carries `&g=$CODE` (step 5's cutover: absent `g` on `move`
      is a 404), plus the new 404-for-unknown-`g` check.
    - Two-tab proof (the join-code mechanic, end to end, with the `browser` tool or
      headless chromium): tab A `GET /` → click **new game** → the URL/panel shows a
      4-char code and its status line reads `"you are white"` (step 10's rule: creating claims
      white); tab B opens `https://<CHESS_HOST>/g/<CODE>`, clicks **join** and reads
      `"you are black"` (the free seat it was given), its board is the start position, not the
      default game's; a move made in tab A appears in tab B within ~1.1 s (the 1 s poll,
      `main.ts:131,137,141`); `curl -s "https://$HOST/listener.php?op=game&g=<CODE>"` shows
      `whiteCode`/`blackCode` both non-null and `state:"playing"`. A third tab that presses
      nothing reads `"spectator"` on its own poll.
    - Contract proof inside the container:
      `curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1/listener.php?op=move&g=ZZZZ&fromStageId=aaaaaa&toStageId=bbbbbb&to=e4&type=pawn-white&from=e2&from2=&ranks='`
      → `404`; same URL with a real code and a stale `fromStageId` → `409`;
      `curl -s 'http://127.0.0.1/listener.php?op=board'` body parses with a `serverTime`
      string equal to the DB's `game.updatedAt` for that head.
    - Fresh-database proof (the seeding path): `docker compose down && docker volume rm
      newchess-data && docker compose up -d --build` → container up, `select count(*) from
      game` = 1, `op=board` 200 with 64 squares.

### Phase 2 — the rules core: castling, check, mate, stalemate, real en passant

This phase replaces "geometry is legality" with a real generator. It is also where the
about page's top `todo:` tier becomes true.

1. **New `client/src/rules.ts` (NEW file, CRLF, no DOM/jQuery/axios — it must stay
   requirable from Node, which is what makes step 12's perft harness possible; verified
   this session that `client/build/board.js` and `client/build/pieces/king.js` already
   `require()` cleanly under node v24, so a CommonJS module with no DOM dependency works).**
   Board representation, decided once and used everywhere in this file:

   ```ts
   export type Side = "white" | "black";
   export interface GameState {
     board: string[];          // 64 wire names ('pawn-white' … 'blank')
     turn: Side;
     castling: string;         // subset of "KQkq", always in that order, "" when none
     epTarget: string | null;  // "e3" | null
     halfmove: number;         // plies since last capture or pawn move
     fullmove: number;         // 1-based
   }
   export interface MoveRec {
     from: string; to: string; type: string;
     from2: string;            // "" | ep-captured pawn's square | kingside/queenside rook home
     to2: string;              // "" | castling rook destination
     san: string;              // coordinate form used in meta.mv: "e2e4"|"e7e8Q"|"e1g1"|"e5d6"
     castle: boolean; ep: boolean; promotes: boolean; captures: boolean;
     double: boolean;          // pawn two-square advance. Distinct from `ep`, which an ep CAPTURE
                               // also sets while still sending ranks=2 (step 7); step 1's epTarget
                               // rule reads `double`, and step 7 reads it for ranks=2.
   }
   ```
   `board` index mapping: **`idx = fileIndex * 8 + (rank - 1)`**, file-major —
   `a1=0, a2=1 … a8=7, b1=8 … h8=63`. That is exactly `src/constants.ts`'s `SQUARES` order
   and `op=board`'s key order, so the wire map parses straight into the array with no
   transpose. Wire names are used directly (no alias translation): a piece's colour is the
   suffix, `blank` marks an empty square, `white` plays from ranks 1–2 toward rank 8
   (matching `DEFAULT_BOARD`, `src/constants.ts:99`).
   Exported functions (implementer writes these signatures verbatim):
   ```ts
   export function boardToArray(map: Record<string, string>): string[];
   export function arrayToBoardMap(board: string[]): Record<string, string>;
   export function initialGameState(): GameState;              // mirrors DEFAULT_BOARD: turn "white", castling "KQkq", epTarget null, halfmove 0, fullmove 1
   export function stateFromMeta(board: string[], turn: Side, meta: Record<string, unknown>): GameState;
   export function legalMoves(g: GameState, side: Side): MoveRec[];   // FULLY legal: filters every pseudo-legal move that leaves own king attacked
   export function isLegal(g: GameState, m: MoveRec): boolean;
   export function applyMove(g: GameState, m: MoveRec): GameState;    // pure; the ONE place castling/ep/halfmove/fullmove/turn update
   export function attackedBy(g: string[], square: string, by: Side): boolean;
   export function inCheck(g: GameState, side: Side): boolean;
   export function positionString(g: GameState): string;      // 8 rank-strings '/'-joined (rank 8 first, a-file left) + turn + castling + ep or "-"
   export function positionKey(g: GameState): string;         // 8 chars [A-Za-z0-9_-], FNV-1a over positionString
   export function classifyEnd(g: GameState): EndVerdict | null;
   export interface EndVerdict { kind: "mate" | "stalemate"; winner: "white" | "black" | "draw" }
   ```
   Rules to encode exactly:
   - `legalMoves` = pseudo-legal generation → `applyMove` on a copy → drop the move if
     `inCheck(copy, mover)`. That single filter delivers pins, double-check (only king
     moves survive), discovered check from an en-passant capture, and "castling through
     check".
   - Pawn generation: single push if the square ahead is `blank`; double push only from
     rank 2 (white) / rank 7 (black) when **both** squares ahead are `blank`; diagonal
     capture onto an enemy; en-passant capture when `g.epTarget` equals the diagonal square
     (then `from2` = the captured pawn's square, `to2` = `""`, `captures` true); promotion
     generates 4 moves (`type` = `queen|rook|bishop|knight` + `"-white"/"-black"`) with
     `san` `"<from><to>Q"` etc. — the picker decides **before** the send (step 8).
   - Castling (`castle:true`): requires the matching `K/Q/k/q` in `g.castling`, king on
     `e1`/`e8` and the rook on `h1`/`a1`/`h8`/`a8` with the right wire names, every square
     between them `blank`, `!inCheck(mover)`, and `!attackedBy(both the transit square and
     the destination)` for the king. Rook squares being attacked is irrelevant. Both forms
     set `from` = king home, `to` = king destination (`g1`/`c1`/`g8`/`c8`), `from2` = rook
     home, `to2` = rook destination (`f1`/`d1`/`f8`/`d8`), `san` = `"e1g1"` / `"e1c1"`.
     `applyMove` moves the king then the rook (clears both homes, writes both
     destinations). A queenside castle's transit-scan covers `d1` (between king and rook);
     `b1` may be occupied (it is not traversed by the king) — that is FIDE-correct.
   - `attackedBy` is an explicit scanner (knight offsets, pawn attack diagonals in the
     attacker's direction, king steps, and ray scans for rook/queen/bishop that stop at the
     first blocker) — it must NOT be implemented by calling the piece-class `canMove`s.
   - `applyMove` updates `castling` by clearing rights whenever the king moves, a rook
     moves from its home square, or an enemy occupies a rook home square (capture there);
     sets `epTarget` to the skipped square after a double push, else `null`; sets
     `halfmove = 0` on any capture or pawn move, else `+1`; `fullmove + 1` only after
     black's move; flips `turn`.
   - `classifyEnd` returns `null` when `legalMoves(g, g.turn).length > 0`; otherwise
     `{kind:"mate", winner: other(turn)}` if `inCheck(g, g.turn)`, else
     `{kind:"stalemate", winner:"draw"}`.
   - `positionKey` is FNV-1a 32-bit over `positionString`, rendered with a fixed
     64-alphabet `A-Za-z0-9_-` padded to 8 chars. It is only a wire identifier: the client's
     repetition decision compares `positionString` values exactly (Phase 3 step 7), so a hash
     collision can never by itself award a draw.
   - **Deletion in this same step:** `King.isChecked` (`client/src/pieces/king.ts:10-27`) is
     removed — its only call site anywhere is inside itself (`grep '\.isChecked('
     client/src` and `public/index.js` → 0 hits), and `rules.inCheck` replaces it. Nothing
     else in `king.ts` changes.

2. **`client/src/board.ts` becomes a thin shell over rules.ts.** Add
   `game: GameState = initialGameState();` next to `state: Matrix` (`board.ts:39`), and:
   - `canMove = (coords, stageId)` (`board.ts:83-88`) becomes
     `canMove(coords: string): boolean` — builds a `MoveRec` from
     `{from: this.selection ?? "", to: coords, ...}` (copying `type` from
     `this.state.get(this.selection ?? "").type`), sets `san`/`castle`/`ep`/`promotes`
     from `rules.legalMoves(this.game, this.game.turn)` matched on `from`+`to`(+promotion
     `type` when the piece is a pawn reaching rank 8), and returns whether such a move
     exists. `stageId` disappears from the signature — callers: `mainutil.ts:47`
     (`MainUtil.move`'s `verify` branch) and `mainutil.ts:36` (`MainUtil.canMove`, which
     also drops its own unused `newStageId` comment lines `:33-35`). Both are edited in
     this step; `Blank`/`Piece.canMove` are no longer consulted for legality.
   - New `legalTargets(coords: string): {to: string; captures: boolean}[]` — the same
     `legalMoves` filtered to `from === coords` (drives the dots; returns `[]` when it is
     not the mover's turn or the square holds the wrong colour).
   - `move = (coords, newStageId)` (`board.ts:50-75`) keeps its name and the optimistic
     `history.push` but applies **all four** squares: push `DisplayUpdate`s for
     `to` (piece `type`), `from` (`"blank"`), `from2` (`"blank"`, when non-empty) and
     `to2` (`"blank"-then-piece`: one `setPiece` update with the moved rook's `type`),
     mutate `this.state` the same way via `this.set`, and set
     `this.game = rules.applyMove(this.game, rec)`. It must pass the chosen
     promotion `type` in (`move(coords, newStageId, rec)` — signature gains the
     `MoveRec` the caller already verified, so legality is decided once per move, not
     twice; `mainutil.ts:50-53` is updated to pass it).
   - New `syncTo(map: Record<string, string>, display: Display): void` — the 64-square diff
     loop extracted verbatim from `mainutil.ts:87-96` (`board.set` + `display.setPiece`
     per changed square); `GetBoard` and Phase 4's replay both call it, so a position
     renders one way.
   - `set` (`board.ts:138-173`) keeps the piece factory (it builds `Pawn`/`Rook`/… objects
     for the DOM-side model) but the `direction` local (`board.ts:146`) is unused today —
     leave it alone unless the compiler complains.

3. **`client/src/state.ts` (NEW, CRLF, DOM-free).** The bridge between the server's `meta`
   and `rules.GameState`: `stateFromPayload(p: BoardPayload): GameState` (parses
   `meta.mv|hm|fm|ck|ep` with the ladder defined in Phase 1 step 7 — missing keys ⇒ derive
   from placement + `unMoved` + `hm=0, fm=1`), `metaFromState(g, mv): Record<string,
   unknown>` (drops `ms`), `applyVerdict(state, res)` (marks the game over so clicks stop
   being offered moves), and `deriveCastling(board: string[], unMoved: (sq: string) =>
   boolean): string` — the fallback ladder's implementation, kept here so Phase 1's ladder
   and Phase 2's engine share one code path. `rules.stateFromMeta` (step 1) calls
   `state.ts`'s ladder rather than duplicating it: put the ladder in `rules.ts` and have
   `state.ts` import it, to avoid a cycle (decided: ladder lives in `rules.ts` as
   `stateFromMeta`, and `state.ts` only wraps payload parsing).

4. **Click flow (`client/src/main.ts:38-84`).** `HIT_RESULT.SELECT` (`main.ts:41-46`) keeps
   `board.select` + `display.select` and additionally calls
   `display.markLegal(board.legalTargets(coords))` and paints the turn/check line
   (`display.setStatus(...)`). `DESELECT` (`main.ts:47-51`) calls `display.clearLegal()`
   and clears the text. `MOVE` (`main.ts:54-82`) becomes: if the game is over
   (`board.game` carries a verdict) or `!board.legalTargets(...)` contains `coords`, paint the
   reason with `display.setStatus(...)` — `"not a legal target"` for the second case, the verdict's
   own line for the first — and do nothing else (this replaces today's silent `canMove:false`
   path); otherwise run the promotion pick first when the matched
   `MoveRec.promotes` is true, then `mainUtil.move(coords, true, rec)`. Remove the
   post-move promotion block (`main.ts:66-78`, the `piece.promotionTest(board)` +
   `promotion.promote(...)` call) — promotions are decided before the send now.
   `input.wire` (`client/src/input.ts:6-14`) is untouched (every square already emits
   clicks).
   A spectator (`GameCtx` says the game has two claimed sides and neither is my player
   code) still sees legal dots but `main.ts` refuses the send and shows
   `"you are not a player of this game"`; when a side is unclaimed anyone may move.

5. **`client/src/display.ts` + `public/css/style.css` — the affordances the owner asked
   for.** New methods on `Display`, all jQuery-on-`#id` like `setPiece`/`select`
   (`display.ts:109-136` is the pattern to copy):
   - `markLegal(targets: {to: string; captures: boolean}[]): void` — `clearLegal()` then
     `$('#'+to).addClass('legal')` or `'legalCap'` when `captures`.
   - `clearLegal(): void` — removes `legal`/`legalCap` from all 64 squares.
   - `markCheck(side: Side | null): void` — adds/removes `.incheck` on the king's square
     (found with `board.state.findMany(p => p.type === 'king-'+side)`, `matrix.ts:63`).
   - `setStatus(text: string): void` — mirrors `setSelectedText` (`display.ts:60-62`) but
     writes `#help_status` (added in Phase 1 step 10).
   - `renderLabels(): void` — `$('.board').not('#pickboard').wrap('<div id="boardwrap"
     class="boardwrap"></div>')`, then prepends `<div class="ranks">` with 8 spans (rank 8
     first, `Display.columns`, `display.ts:11`) and appends `<div class="files">` with 8 spans
     `'a'..'h'`. **The `.not('#pickboard')` is load-bearing:** the promotion picker's 4-cell
     strip is a second `class="board"` (`index.html:101`; the real board at `:17` has no id),
     so a bare `$('.board')` matches two elements and wraps both — jQuery wraps each match in
     its own wrapper, hiding the ranks column inside the modal. Labels assume rank-8-first
     because `main.ts:19` pins `ORIENTATION.TOP`. Called once from `main.ts` right after
     `defaults.blank()` (`main.ts:103`) — labels live only in the DOM, `index.html` is untouched,
     which is how `verify.sh:37` (exactly one `<script src="./index.js">`) and `:240` (the title)
     stay green.
   CSS appended to `public/css/style.css` (no existing rule touched; `.board`/`.sprite` carry no
   outline today — verified: `grep -n '\.board' public/css/style.css` matches nothing):
   ```css
   #boardwrap { display: inline-block; vertical-align: top; }
   .board { outline: 3px solid rgba(255,255,255,.55); }
   .ranks { display: inline-block; vertical-align: top; }
   .ranks span { display: block; width: 20px; height: 70px; line-height: 70px; text-align: center; }
   .files span { display: inline-block; width: 70px; text-align: center; }
   .legal { box-shadow: inset 0 0 0 5px rgba(255,255,255,.45); cursor: pointer; }
   .legalCap { box-shadow: inset 0 0 0 5px rgba(255,60,60,.75); cursor: pointer; }
   .incheck { background-color: rgba(220,30,30,.8) !important; }
   .status { margin: 10px 0; font-family: sans-serif; }
   ```
   `.legal`/`.legalCap` sit alongside the sprite background (box-shadow is additive, the piece
   image stays visible); `.incheck` uses `!important` because it must beat `.bg1` / `.bg2`
   (`style.css:72-77`), which have equal specificity and would otherwise win by appearing
   earlier in the file. The new `.board { outline }` does **not** fight the picker's dashed box:
   `#promotionPicker > div` (`style.css:44-49`) IS `#pickboard`, and an ID selector (1,0,1)
   outranks a class (0,1,0), so the dashed outline stays on the picker and the solid one lands
   only on the wrapped real board.

6. **Server: `to2` for castling's second destination.** `src/listener.ts` `move` arm:
   `q.to2 = param(req, "to2")`, `q.type2 = param(req, "type2")`, and `moveIsInvalid`
   (`listener.ts:137-158`) gains two legs immediately after its `to`/`type` legs (`if
   (q.to2.length > 0 && !isSquare(q.to2)) return true;` and `if (q.to2.length > 0 &&
   !isPieceWire(q.type2)) return true;`). `appendVersion`'s square
   writes (`listener.ts:370-379`) gain, after `q.from2`:
   ```ts
   if (q.to2) {
     board[q.to2 as Square] = q.type2;
   }
   ```
   The existing `validatePieceWires(Object.values(board))` (`listener.ts:379`) then guards
   the 13-name vocabulary for the new write too, and a castling move that asked for
   `to2=e4` (already occupied by `to`) simply overwrites — the client is the rules owner, so
   the server does not second-guess it (this matches how `to`/`from` are already trusted).
   `detail` bookkeeping: `listener.ts:402-405` writes `{"moved":true…}` for `q.to`; it must
   now do the same for `q.to2` (`details.set(q.to2, '{"moved":true}')` — no `ranks` on the
   rook, since `ranks` is a pawn concept and `ranks > 1` can only come from the pawn's own
   move), and the existing prune (`listener.ts:408-413`) already drops detail for every
   square the new board left blank, so the captured-ep pawn and the vacated rook home need
   no extra handling. `detailPayloadIsValid` (`listener.ts:161-184`) is unchanged — the new
   value is a value it already accepts.
   En passant gets no server change: `from2` already blanks the captured pawn
   (`listener.ts:376-378`), and Phase 2 step 7 finally uses it.

7. **En passant executes.** `client/src/pieces/pawn.ts`: `pawnMove` (`:156-218`) is
   deleted (its only reference was its own definition — scout-confirmed 0 call sites), and
   the generic `Piece.move`/`_move` path now carries the ep square, because
   `Board.move` (`board.ts:50-75`) derives the `wrMove` args from the `MoveRec`:
   `from2 = rec.from2` (was hard-coded `""` in `piece.ts:50-57`) and
   `ranks = rec.double ? 2 : (rec.ep ? 2 : 0)` — `MoveRec` gains `double: boolean` in step
   1's interface for exactly this. `ranks=2` on an ep capture is deliberate: it is what
   `mainutil.ts:103-125`'s restore loop reads as "this pawn double-pushed", which for an ep capture
   hands that pawn a phantom ep target **on a meta-less head only** — accepted, because a meta-less
   head is exactly the archived/read-only case where the ladder is best effort, and the meta path
   (step 3) is authoritative for every game this phase can move in.
   `Pawn.canMove` (`pawn.ts:66-155`), `isGuarded` (`:24-53`) and `promotionTest`
   (`:55-64`) are deleted too once `rules.ts` answers those questions: `isGuarded`'s only
   caller is `automation.ts:56` (rewritten in step 11) and `promotionTest`'s live callers are
   `main.ts:67` (deleted in step 4), `mainutil.ts:124` (rewritten in step 9), `automation.ts:91`
   (step 11) and `pawn.ts:207`, which dies with `pawnMove`; `main.ts:117`'s call is already
   commented out. `Pawn.details`
   and `Pawn.promotion` survive only as what the *restore ladder* reads, so
   `PawnDetail` (`pawn.ts:7-16`) stays; `Pawn` becomes `{ details, promotion }` with no
   move logic. `King/Rook/Bishop/Knight/Queen.canMove` become dead in the same way — delete
   all five method bodies and leave the classes (they are still constructed by
   `board.ts:138-173`'s factory and identified by `constructor.name` in `automation.ts`'s
   rewrite), and delete `Piece.canMove`'s 3-parameter stub (`piece.ts:26-28`) with them.
   `Piece.move`/`_move` (`piece.ts:30-72`) also go: `Board.move` calls `Util.wrMove`
   directly now. `piece.ts` keeps the fields (`type/coords/selected/targeted/color/id/
   unMoved`) that `matrix.ts`, `display.ts` and the restore loop read.

8. **Promotion becomes one version per ply.** `MainUtil.move` (`mainutil.ts:40-71`) gains a
   third parameter (`rec: MoveRec`) and, when `rec.promotes`, subscribes to
   `promotion.pick(color, auto)` **before** minting anything else: `code == 2` (cancelled,
   or `pickCancel`ed by a poll) aborts the move entirely and emits
   `{canMove:true, didMove:false}` (which already means "re-poll" via
   `main.ts:62-64`'s `rf` path); `code == 0` overrides `rec.type` with the pick and
   proceeds. `Promotion.promote` (`promotion.ts:91-128`) is therefore reduced to
   `pick` + a `PickResult`, and the `Util.wrMove(...)` + `board.set` + `history.push` block
   (`promotion.ts:100-121`) is deleted — its caller now performs the send. `pick`/`pickCancel`
   and the `#promotionPicker` DOM class dance (`promotion.ts:32-44,59-60,81-82`) are
   unchanged, so the picker looks and behaves exactly as before.
   `Promotion.pick`'s fixed board cells (`promotion.ts:58,63` select `#pickboard>div>#a1..#a4`,
   `index.html:103-106`) duplicate four real board square ids inside the modal; that
   collision is pre-existing and stays — `#promotionPickerActive` covers the page
   (`style.css:32-43`), and `Input.wire`'s handlers on the *board's* `#a1..#a4` are bound to
   different elements (`display.ts`/`input.ts` use `$('#'+coords)` on the board's copies,
   and jQuery's `$('#a1')` returns both elements, so **`Display.setPiece('a1', …)` also
   restyles the picker cell** — a known pre-existing quirk. Do not "fix" it in this phase;
   note it in the commit message. (Fixing it means renaming the picker cells
   `#pick-a1..#pick-a4` in `index.html:103-106` + `promotion.ts:58,63,74` and is
   out of scope.)

9. **Sync + status (`mainutil.ts:72-136`, `main.ts:105-141`).** `GetBoard` keeps its shape
   but: calls `board.syncTo(resp.data.board, this.display)` (step 2) instead of its inline
   loop; then replaces the meta restore block with `board.game =
   stateFromPayload(resp.data)` (Phase 2 step 3) and keeps the existing
   `unMoved`/`Pawn.details` restore below it (still needed for the fallback ladder); then
   `board.markCheckAndStatus()`. The post-sync promotion prompt (`main.ts:116-128`) becomes:
   after a pull, if `board.game.turn` is **my** side and `legalMoves` for that side contains
   a move whose `from` is a rank-8-occupied-by-pawn square (i.e. a legacy/archived row whose
   pawn never promoted), offer the picker for that square exactly as today; otherwise never
   prompt. Concretely: keep the loop body but gate it on
   `wPiece.piece instanceof Pawn && wPiece.piece.promotion && board.game.turn === mySide`
   (`mySide` from `GameCtx`: my player code matched against `whiteCode`/`blackCode`). A spectator
   never prompts (it sends nothing); when the game has **no seats claimed yet** anyone may move, so
   the prompt fires for whichever rank-8 pawn belongs to `board.game.turn`.
   Status line text, decided verbatim (ASCII only — no en dashes, so no charset or
   line-ending surprises in the hashed bundle): `"white to move"`, `"black to move"`,
   `"white to move - in check"`, `"black to move - in check"`, `"checkmate - white wins"`,
   `"checkmate - black wins"`, `"stalemate - draw"`, `"draw by agreement"`,
   `"draw by threefold repetition"`, `"draw by the fifty-move rule"`, `"white resigns"`,
   `"black resigns"`, `"white flags on time"`, `"black flags on time"`, `"spectator"`,
   `"archived game - read only"`, `"no such game"`, `"you are not a player of this game"`.
   Phase 2 adds exactly one string of its own, `"not a legal target"` (step 4). Phase 3 and Phase 4
   add theirs in their own steps (`"viewing a past move"`, `"save file not understood"`, `"history
   truncated"`); `"archived game - read only"` and `"no such game"` are already earned here.
   A `classifyEnd` verdict on the head is written to the status line by `GetBoard` and also
   stored on the board (`board.game` carries the verdict object) so step 4 can refuse moves.
   **The server contract this step depends on, edited in this same commit:** the `m=` whitelist
   (Phase 1 step 5) grows to `ms|t|hm|fm|ck|ep|mv|res`, and `MainUtil.move` starts sending `m=` on
   every move, carrying `t` (side to move after this ply), `hm`, `fm`, `ck`, `ep` and `mv` from
   `metaFromState` (step 3), plus `res` on the final version (step 10). A head whose meta has no `t`
   is offered `"archived game - read only"` instead of a guessed turn, which is why every
   server-side append of a chain head writes `t` (Phase 1 step 7: `createGame` and `reset` write
   `"w"`; Phase 4's `op=load` requires it in the file's last entry). Games that were mid-play when
   this phase deploys read-only until **reset** — say so in the commit message.

10. **Mate/stalemate land in the game record.** When `classifyEnd` returns a verdict on the
    head after my own move, `main.ts` posts `Util.wrResult(game, verdict)` (Phase 1's `op=result`,
    whose shape list tolerates the extra `winner` a stalemate carries — see step 5), which the
    server accepts idempotently; a second browser posting the same
    verdict gets 200 too (Phase 1 step 5 already stores `result` + `state="done"`;
    re-posting a matching `kind` must remain 200 — the arm overwrites, it does not reject a
    duplicate, because two browsers race legitimately here).

11. **`client/src/automation.ts` (the `auto` bot) is rewritten on the engine.** `automate`
    (`:29-119`) becomes: `const side = this.auto_c` flips as today; `const moves =
    rules.legalMoves(this.board.game, side)`; if `moves.length === 0` →
    `const end = rules.classifyEnd(this.board.game)` → log
    `Util.otherColor(side) + (end?.kind === "mate" ? " mates: " + side + " lost" : " - stalemate")`
    via `display.setStatus`, post the verdict (`wrResult`), then `Util.wrReset(game)` and
    re-arm as today (`:113-117`'s 4 s pacing). Otherwise pick one move with
    `Util.getRandomInt2(0, moves.length - 1)` (the unbiased CSPRNG picker, `util.ts:117-129`)
    and hand it to `mainUtil.move(moves[i].to, true, moves[i])` — which now enforces turn
    order, legality and promotion-in-one-version. Delete the random-square retry loop
    (`:63-78`: `while (!foundMove)` + `Util.getRandomInt2` twice per candidate, whose
    cost was unbounded because 26 of the 64 candidates were usually illegal) and the
    `isGuarded` pawn filter (`:56`, method deleted in step 7). The bot keeps its role: it
    plays the side named by `auto_c`, so `auto` on two browsers (or `auto` plus a human) is
    a real game.
    `main.ts:142-145`'s `#btnAuto` handler additionally claims a seat first via
    `Util.wrJoin(game, sideOfMe, myPlayerCode())` when the game has a free seat, so the
    bot's moves are attributed.

12. **Offline rules tests (new, and the only cheap correctness proof for a move
    generator).** `scripts/test-rules.mjs` (host-run, LF, `set`-free plain ESM) — no
    equivalent exists today (repo has no `test` script; `verify.sh` is the only gate):
    - `child_process.execSync("npx tsc -p tsconfig.json", {cwd: "client"})` when
      `client/build/rules.js` is missing or older than `client/src/rules.ts`, then
      `await import("../client/build/rules.js")` — CommonJS interop verified this session
      against the real compiled tree.
    - Perft over `legalMoves` from `initialGameState()`, asserting the standard counts: depth 1 =
      20, depth 2 = 400, depth 3 = 8 902, depth 4 = 197 281. Those four numbers are the generator's
      proof: depth 4 exercises pins, en passant, castling availability, promotions and double-check
      filtering. Runtime is expected well under a second at depth 4 in Node 24 (`[INFERENCE]` — the
      cost is ~197k generated moves plus the legality filter, the expensive part); if the run needs
      more than ~30 s, drop to depth 3 and print the depth, never skip the assertion.
    - Kings only: a state with `king-white e1`, `king-black e8`, nothing else (`castling ""`,
      `epTarget null`) yields exactly **5** `legalMoves`. Stated so the number is derived, not
      remembered: e1's neighbours are d1, d2, e2, f2, f1, and a king on e8 attacks none of them.
    - Castling as a move: from the state built from `r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1` (rank 8
      `r3k2r`, rank 1 `R3K2R`, ranks 2-7 empty), `legalMoves` contains exactly **2** moves with
      `castle: true` — `e1g1` with `from2:"h1"`, `to2:"f1"`, and `e1c1` with `from2:"a1"`,
      `to2:"d1"`. Assert those two objects and the count of `castle:true` moves, **never a total
      move count**, derived exactly so the number is not a guess: white's own rooks contribute 19
      further legal moves (`a1` → `b1`,`c1`,`d1`,`a2`-`a8` = 10; `h1` → `g1`,`f1`,`h2`-`h8` = 9) and
      the king 5 (`d1`,`d2`,`e2`,`f2`,`f1`, none attacked by the black rook), so white's real total
      here is 26 — which is exactly why an earlier draft of this plan guessed "6 legal moves" for
      this position and was wrong. Also assert both
      castles vanish when `castling` is `""`, that `e1g1` is refused when `f1` is occupied, that it
      is refused when `f1` is attacked by an enemy rook on `f8` (the transit square) with the
      destination case exercised separately by moving that rook to `g8`, and that black's own
      queenside castle from the same array (black to move, `castling "q"`) is `e8c8` with
      `from2:"a8"`, `to2:"d8"` — the rook and both squares of the transit are on black's own
      rank 8, which is why the draft's `e8c1` is a typo worth stating: an implementer who
      literally encoded `e8c1` would have written a move to white's back rank.
    - En passant: build the state by hand (`board` array, `castling ""`, `epTarget:"d6"`, turn black,
      white pawn `d5`, black pawns `d7`/`e7`, kings `e1`/`e8`) and assert `legalMoves` contains
      `{from:"e7", to:"d6", from2:"d5", ep:true, captures:true}` and that applying it leaves `d5` =
      `"blank"`, `d6` = `"pawn-black"` and `epTarget` = `null`. Separately assert `applyMove` sets
      `epTarget:"d3"` after white's `d2d4`, `null` after `d2d3`, and that an en-passant capture
      resets `halfmove` (it is a capture).
    - Check, mate, stalemate. `inCheck(g,"white")` is true for white king `a8`, black rook `a1`,
      black king `h8`, and `legalMoves(g,"white")` is non-empty (b7 and b8 are attacked by neither
      the rook nor the black king, so the king steps off the a-file). The two verdicts are given as
      FENs so the 64-array literal is unambiguous, with the reasoning in the failure message:
      `rnb1kbnr/pppp1p1p/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 0 1` (1.f3 e5 2.g4 Qh4#) ⇒
      `classifyEnd` is `{kind:"mate", winner:"black"}` — the queen checks along h4-g3-f2-e1, `f2`
      and `g3` are the only blocking squares and nothing white reaches either, and the king's five
      neighbours are d1/e2/f1 (own pieces), d2 (own pawn) or f2 (empty, attacked).
      `7k/5K2/6Q1/8/8/8/8/8 b - - 0 1` (black king h8, white king f7, white queen **g6**, black to
      move) ⇒ `{kind:"stalemate", winner:"draw"}`: the queen covers g7/g8 along the g-file and h7
      along the 6th rank's diagonal reach, the king covers e6-e8, f6, f8, g7, g8, and h8 itself is
      attacked by neither (g6→h8 is a knight-step, f7→h8 is not adjacent). Both verdict positions
      were re-derived this session with an independent hand-written attack model (no chess engine
      on this box — `import chess` fails), which printed **0** legal moves for white in the mate
      FEN and, for this stalemate FEN, `inCheck` false with **0** king moves. The draft's
      `7k/5K2/8/6Q1/8/8/8/8 b - - 0 1` (queen **g5**) is NOT a stalemate: the same model gives
      `legalMoves = [h8h7]`, because g5 attacks h6 and h5 but not h7, and f7 covers g7/g8 but not
      h7. On failure print `legalMoves`, `inCheck` and
      the array used.
    - `positionKey` determinism: same position from two move orders ⇒ same key; a different
      castling availability or `epTarget` ⇒ different key.
    - Exit non-zero on any mismatch, printing one line per case; on success print
      `rules ok (perft 1-4: 20 400 8902 197281)`.
    Wire it as `verify.sh` **section 0**, before the container checks, so a broken
    generator never reaches a deploy: `[ "$(node scripts/test-rules.mjs)" ] || bad "rules
    tests"`.

13. **Deploy + prove (Phase 2).**
    - `npm run build:client && node scripts/test-rules.mjs` → perft line printed; refresh
      `scripts/bundle-sha256.txt` via `REBUILD=1 bash scripts/check-bundle.sh`; commit;
      `docker compose up -d --build`.
    - `bash scripts/verify.sh` → `ALL PASS`, including the new §0 and the new castling/ep
      server assertions:
      - castling end to end: after `op=reset&g=$CODE`, four chained moves (`e2e4`, `e7e5`, `g1f3`,
        `b8c6`), each with `&g=$CODE` and each quoting the previous head, then
        `op=move&g=$CODE&fromStageId=<head>&toStageId=<new>&to=g1&type=king-white&from=e1&from2=h1&to2=f1&type2=rook-white&m={"mv":"e1g1","t":"b","hm":7,"fm":4,"ck":"Qq","ep":null}`
        ⇒ **204**, and `op=board` must then show `board.g1 === "king-white"`, `board.f1 ===
        "rook-white"`, `board.e1 === "blank"`, `board.h1 === "blank"`, with `detail` entries for
        `g1`/`f1` and none for `e1`/`h1`, and `meta.mv === "e1g1"`, `meta.t === "b"`, `meta.ck ===
        "Qq"` (white's rights gone from its own king move, black's intact);
      - the same castle with a wrong `type2` (`&type2=nope-white`) ⇒ **400**, and with a non-square
        `to2` (`&to2=e44`) ⇒ **400**;
      - en passant: `op=reset&g=$CODE`, then `to=d4&type=pawn-white&from=e2&ranks=2`, then
        `to=d5&type=pawn-black&from=e7&ranks=2` — each URL carries the **mover's** colour in `type`,
        and `ranks=2` on both, which is the shape `mainutil.ts`'s double-push restore already reads —
        then `to=d3&type=pawn-white&from=e2&from2=d5&ranks=2&m={"mv":"e2d3","t":"b"}` ⇒ **204** with
        `board.d3 === "pawn-white"`, `board.e2 === "blank"`, `board.d5 === "blank"`. The `from2` leg
        is what blanks the captured pawn (`listener.ts:376-378` already did this; what changes is
        that a client finally sends it).
      No turn-order assertion belongs on the server: `move` has no `side=` param and `listener.ts`
      reads no meta **value** (Phase 3 step 8), so alternation is proven in the browser below, and
      two same-coloured moves posted through curl are both **204** by contract.
    - Two-tab browser proof. Tab A opens `https://<CHESS_HOST>/g/<CODE>` (a code created by **new
      game**, as in Phase 1 step 11) and joins as white; tab B opens the same `<CODE>` and joins as
      black. Select `b1` in tab A ⇒ **exactly two** `.legal` squares (`a3`, `c3`) — legal-move dots
      proven. Press `e2` then `e4` ⇒ tab B's board shows the pawn on `e4` within ~1.1 s with no
      reload. Press a black pawn `e7→e5` in tab B; then in tab A select `e4` and press `e5` ⇒
      refused with status line `"not a legal target"` — after `e7e5` it IS white's turn, so this is
      not a turn-refusal but a pawn asked to step onto a square a black pawn occupies, absent from
      `legalTargets("e4")` — and tab B's board is unchanged. Fool's mate in the same two tabs, with
      white's knight developed first so the sequence is legal and the queen's path is clear: white
      `g1f3`, black `d7d6`, white `f2f3`, black `d6d5`, white `g2g4`, black `d8h4#` ⇒ both status
      lines read `"checkmate - black wins"`, `curl …/listener.php?op=game&g=<CODE>` reports
      `state:"done"`, `result.kind:"mate"`, `result.winner:"black"`, tab A's `op=board` shows `h4 ===
      "queen-black"`, tab A's head `meta` carries `res`, and selecting any white piece in tab A
      yields a legal-target list of **zero** squares.

### Phase 3 — resign, draw agreement, threefold repetition, fifty-move rule, clocks

Everything here is a client decision recorded on the version chain or the game record; the
server still knows no chess.

1. **Draw offers ride on the version.** `meta` gains key `off` (`"draw"` only): my move's
   meta carries `{"off":"draw"}` when the offer button was pressed for this ply. A pending
   offer is therefore exactly "the head's meta has `off`", so it needs no column, survives a
   browser restart, and is visible to every client from the payload it already polls. The
   offer is withdrawn by my next move (whose meta omits `off`) or by accepting: accepting is
   **not** a move — it is `Util.wrResult(game, {kind:"agreement"})` (`op=result`, Phase 1
   step 5), which sets `state:"done"` and `result`. Only a player whose turn it is may
   accept; the offerer may not accept its own offer (checked client-side from
   `game.turn` + `mySide`). A client that is not a player never sees the buttons.
   UI: `<button type="button" class="toolBtn" id="btnOfferDraw">offer draw</button>` in the
   `.tools` div; while an offer is pending, the same button's label becomes
   `accept draw` for the offeree (and stays `offer draw` for the offerer), driven from
   `board.pendingOffer()`.

2. **Resign is a two-press button, no dialog.** `<button type="button" class="toolBtn"
   id="btnResign">resign</button>`: first press sets its label to `resign?` and starts a
   4 s `setTimeout` that restores it; the second press within the window sends
   `Util.wrResult(game, {kind:"resign", by: mySide})` and immediately paints
   `"white resigns"` / `"black resigns"` (`display.setStatus`, Phase 2 step 9's table) plus
   `wrGame` refresh so the other tab converges on its next poll. Two-press rather than
   `window.confirm` because a modal confirm blocks the 1 s poll loop (`main.ts:105-141`)
   for as long as the user deliberates, and the app has no dialog convention to copy
    (its only modal is the promotion picker's CSS class swap, `promotion.ts:32-44`).

3. **Time control lives on the start version.** `meta` gains key `tc` (start rows only):
   `{"tc":600,"bc":0}` = base seconds per side + increment seconds. UI: `<select
   id="selClock" class="toolSel">` in `.tools` with exactly these options (label →
   `{tc,bc}`): `no clock` → `{}` (key absent ⇒ no-clock mode, Phase 1 step 7's rule),
   `1 + 0` → `{tc:60,bc:0}`, `3 + 2` → `{tc:180,bc:2}`, `5 + 0` → `{tc:300,bc:0}`,
   `10 + 0` → `{tc:600,bc:0}`, `30 + 0` → `{tc:1800,bc:0}`. The selection is read when a
   game is created (`#btnNewGame`, Phase 1 step 10) and when **reset** runs, and is written
   into the start row's meta by the client's own first move path: `reset` is a server append
   (`src/listener.ts:210-219`) that cannot see the selection, so after `wrReset` the client
   immediately sends one meta-only update? No — decided, no new verb: after `wrReset`
   resolves, the client sends its first move with `tc` included in that move's `m=`, and
   every clock calculation ignores `tc` until it is present, so the pre-first-move window
   simply shows no clocks. `tc` is therefore "the first move's meta carries it".

4. **Clocks are computed from the head's `w`/`b` plus `serverTime`; nobody trusts a
   browser clock for the opponent.** `main.ts` adds a 250 ms ticker (a `setInterval`
   alongside `refresh`'s 1 s `setTimeout`, started once after the first `GetBoard`) that,
   when `board.game` has a `tc`, writes `<span id="clockWhite">` / `<span id="clockBlack">`
   inside `#help_status`'s sibling `<div id="help_clock" class="clock"></div>` (new markup,
   added next to `#help_selected` in the same edit that added `#help_status`) with
   `m:ss` remaining, computed as:
   ```
   remaining(side) = meta.w_or_b - max(0, Date.now() - Date.parse(payload.serverTime))
   ```
   for the side to move, and `meta.w_or_b` verbatim for the idle side (its clock only ticks
   after its own move is stamped). `Date.now()` drift is acceptable for display; the mover
   is the authority for what it sends (step 5). Markup/CSS: `.clock { font-family:
   monospace; }` and `.clock .low { color: #ff6b6b; }` appended to `style.css`, `.low`
   applied when remaining < 30 000 ms. No clock UI is rendered for a no-clock game, and the
   ticker is cleared when the game record says `state:"done"`.

5. **Flagging.** When the side to move's computed remaining reaches 0, its client stops
   offering moves and shows `"white flags on time"` / `"black flags on time"`; the mover may
   still press a move, and the mover's client decides: if `remaining > 0` it sends the move
   with `w`/`b` recomputed (`remaining - elapsed + bc` for itself, untouched for the
   opponent); if `remaining <= 0` it sends nothing and posts
   `Util.wrResult(game, {kind:"time", flagged: mySide})`. Because the verdict goes to
   `op=result` (game record) and not into the chain, a late accepted move is not undone;
   the client's own "no more moves" gate is what keeps the board frozen. `meta.w`/`b` are
   therefore advisory bookkeeping — the display recomputes from `ms` every tick.

6. **Fifty-move rule: automatic, on the hundredth quiet ply.** `rules.ts`
   (`classifyEnd`, Phase 2 step 1) gains the rule that `halfmove >= 100` ⇒
   `{kind:"fifty", winner:"draw"}`, and **`EndVerdict.kind` widens to `"mate" | "stalemate" |
   "fifty"` in this same commit** (step 1's interface is the Phase-2 shape, and leaving the union
   as written would make step 1's own file fail `tsc` the moment `classifyEnd` can return
   `fifty`). It must be checked **before** the no-legal-moves test,
   because FIDE's fifty-move claim holds even in a position that is mate-in-one; if the
   position is also mate, mate wins — so the exact order is: `inCheck && legalMoves == 0 ⇒
   mate`, then `halfmove >= 100 ⇒ fifty`, then `legalMoves == 0 ⇒ stalemate`). Every browser
   derives the same verdict from the same head meta, so all of them post the same
   `{kind:"fifty"}`; `op=result` overwrites idempotently, so no claim button and no race.
   Status line: `"draw by the fifty-move rule"`.

7. **Threefold repetition: automatic, using a per-version position key.** `meta` gains key
   `p` = `rules.positionKey(g)` of the position **after** this version (8 chars,
   `[A-Za-z0-9_-]`; `rules.positionString` already folds in side-to-move, castling rights
   and the ep square, which is what FIDE requires). Detection needs the history, so the
   server gains one read arm: `GET ?op=history&g=<code>` → 200 JSON
   `{"chain":[{"stageId":"…","meta":{…}}, …]}` **newest first**, one entry per `board` row
   of that game (`where gameId = game.id ORDER BY id DESC`), `meta` parsed (unparsable or
   NULL meta ⇒ `{}`), and 404 for an unknown game. It reads no more than 2 000 rows:
   `take: 2000`, and a chain longer than that is truncated oldest-end (the client then
   shows `"history truncated"` in the status line — see Phase 4 step 2 for the same
   message). No new write path, no schema change.
   Client: `MainUtil.GetBoard` already pulls the head; the repetition check runs in
   `main.ts` after a move I made, on demand: `Util.wrHistory(game)` (once per
   settled head, cached in `board.chainMeta` and reused by Phase 4's history panel), then
   count occurrences of the current `p` among `chain[0].p … chain[n].p` **plus** the
   position about to occur (which is `chain[0]` itself for a settled move) ⇒ 3 occurrences
   ⇒ post `{kind:"repetition"}`. Status line `"draw by threefold repetition"`.
   `positionKey` collisions are cosmetic because the claim also compares… — decided: to
   keep this simple and correct, the client collects the set of `p` values it saw and, on a
   3-way `p` match, confirms by comparing the full `positionString` of those versions
   (recomputable from each row's `board` + meta) before posting the verdict. `op=history`
   must therefore also carry the board: entries become `{"stageId", "meta", "board":{64}}`
   (~120 B of meta + ~1 KB of board per ply; a 200-ply game is ~230 KB, well under the
   2 MiB body ceiling this deployment already handles, and this is a GET response so no
   body limit applies at all).

8. **Turn order is client-enforced only; the server stays dumb.** No `side=` param on `move`:
   alternation comes from `meta.t` (Phase 1 step 7) and `src/listener.ts` never looks at a meta
   **value**. That is the deliberate consequence of the README's contract ("the browser owns every
   rule", `README.md:3-8`): the server guarantees a linear, conflict-checked chain (`StageConflict`
   → 409, `src/listener.ts:352-354`) and nothing about chess, and a browser that disobeys
   alternation can only harm its own game. The `m=` key whitelist (Phase 1 step 5) is the one place
   the server polices meta and it stays a shape check, not a rule: **this step grows it to
   `ms|t|w|b|hm|fm|ck|ep|mv|res|tc|bc|off|p`**, in the same commit that starts sending `w`, `b`,
   `tc`, `bc`, `off` and `p`. `verify.sh`'s foreign-key case keeps using `{"zz":1}`, which is foreign
   at every phase, so no earlier assertion needs re-editing.

9. **Deploy + prove (Phase 3).**
   - `npm run build:client && node scripts/test-rules.mjs && REBUILD=1 bash
     scripts/check-bundle.sh`; commit; `docker compose up -d --build`; `bash
     scripts/verify.sh` → `ALL PASS`.
   - New verify assertions (container-local, all through the existing `body`/`code`
     helpers):
     - `m=` with `{"off":"draw"}` ⇒ 204, and `op=board`'s `meta.off === "draw"`;
     - `m=` with `{"p":"abcd1234"}` ⇒ 204 and echoed; `m=` with `{"pp":1}` ⇒ **400** (a foreign
       key: a wrong-length `p` is the client's business, the server judges shapes only);
     - `m=` with `{"tc":600,"bc":2}` ⇒ 204 and echoed back;
     - `GET op=history&g=<CODE>` after three moves returns `chain.length === 4` (start row
       included), newest first (`chain[0].stageId` equals `op=current`), each entry has a
       64-key `board` and a `meta` object; `op=history&g=ZZZZ` ⇒ 404;
     - `POST 'op=result&g=<CODE>&r={"kind":"agreement"}'` ⇒ 200 empty, then
       `op=game&g=<CODE>` shows `state:"done"` and `result.kind === "agreement"`, and
       re-posting the same verdict is 200 again (idempotent), while `r={"kind":"nope"}`
       ⇒ 400 and `r=` of 257 bytes ⇒ 400.
   - Browser proof, two tabs on one fresh game with `1 + 0` chosen in `#selClock`:
     - clocks: both tabs show `0:59`-ish within 2 s of the first move and the side to move's
       number decreases between two screenshots taken 3 s apart while the idle side's number
       is unchanged;
     - draw offer: tab A presses **offer draw** and moves a knight; tab B's button label
       reads `accept draw` within ~1.1 s; tab B presses it ⇒ `op=game` reports
       `state:"done"`, `result.kind:"agreement"`, and BOTH tabs' status lines read
       `"draw by agreement"` with zero legal dots when any piece is selected;
     - resign: a third game (`new game` in tab A); tab A presses **resign** once (label
       becomes `resign?`, game NOT yet done — assert `state` is still `playing`) and again
       within 4 s ⇒ both tabs read `"white resigns"` (tab B's read may wait one poll) and
       `result.kind === "resign"`;
     - fifty-move: container-side, reset then 100 quiet plies (knight shuffles `b1c3b1c3…`
       style, alternating colours, each quoting the previous head, `m` carrying
       `hm`/`fm`/`t`/`p` for both sides, `hm` incremented every ply) ⇒ after the 100th ply
       `op=result` has been posted by the client-side check (assert by replaying the client's
       own rule server-side: `op=history&g=…`'s `chain[0].meta.hm === 100`) and
       `op=game`'s `result.kind` is `fifty` when the tab is open; the container-only variant
       asserts `hm === 100` on the head, which is the number the client acts on;
     - repetition: reset, then white `Nb1-c3`, `Nc3-b1`, `Nb1-c3`, `Nc3-b1` and black `Ng8-f6`,
       `Nf6-g8`, `Ng8-f6`, `Nf6-g8` — 8 plies alternating, which returns the start position (white
       to move) after plies 4 and 8 — three occurrences counting the start row, which is what the
       client counts ⇒
       `op=history` shows three chain entries with an identical `meta.p` **and** identical
       `board` maps, and the open tab's status line reads `"draw by threefold repetition"`
       with `result.kind === "repetition"`.

### Phase 4 — move history, rewind, replay, save/load

Reading the chain is a GET; rewind and replay need no server state at all, because every
version's meta carries its `mv` and the position is recomputable from the start row.

1. **Server: the two chain verbs.** Extend `op=history` (Phase 3 step 7) with `&n=`
   (default 200, hard max 2000, `phpInt`-free: `parseInt`, invalid ⇒ 400) and `&before=`
   (a 6-char stageId; when present, the window ends at that row's `id - 1` — this is what a
   > 2 000-ply game uses to page older plies). Add `POST ?op=load&g=<new-code?>` whose body
   is the save file (see step 4): validates 1..2000 entries, each `{stageId, board, meta}`
   with `stageId` 6 chars of `VALID_ID_CHARS` and unique within the file, `board` a 64-key
   map passing `validatePieceWires` on all values plus the key set `SQUARES`, and `meta`
   keys inside the Phase 3 step 8 whitelist **and whose last entry's meta carries a valid `t`**
   (turn order is the one value not recoverable from the squares, and a file without it would load
   straight into a read-only game); **any** violation ⇒ 400, nothing written. On success it creates a
   new game (fresh join code, step 4 of Phase 1) and, in
   **one** `prisma.$transaction`, inserts the rows in file order with `gameId` set, the
   given `meta` verbatim (server does not re-stamp `ms` on load — the saved stamps are the
   record) and one bare `boarddetail` row per board row (`{stageId}`), then sets
   `game.state = "playing"`. Answers 200 JSON of the new game (`gameToJson`). 413 cannot
   happen (`express.text`'s 2 MiB limit is already mapped to 400 by the router's error
   middleware, `src/listener.ts:441-449`).

2. **History panel.** New `client/src/history.ts` (CRLF) exporting
   `export class History { rows: HistoryRow[]; viewIndex: number; … }` with
   `HistoryRow = {stageId: string; meta: Record<string, unknown>; board: Record<string,
   string>}`, `load(game): Observable<void>` (wraps `Util.wrHistory`), and
   `plyLabel(i): string` — the one-line label for **row `i`** of the chain: the row's `fm` plus
   its own `mv` in coordinate form. `i === 0` (the start row, no `mv`) ⇒ `"start"`; a white ply ⇒
   `"1. e2e4"`; a black ply ⇒ `"1.… c7c5"` (the move number repeats on black's ply as printed
   score sheets do, so one full move occupies two rows, never a combined `"1. e4 e5"`); `""` for a
   row with no `mv` at `i > 0` (a meta-less hand-seeded row — the panel shows the position, not a
   fake move). Whose ply a row is comes from `meta.t` (the side to move **after** the row): a row
   with `t === "b"` was played by white. Coordinate form, not SAN, on purpose: SAN would need the
   full legal-move set of every ancestor position to disambiguate (`Nf3` vs `Ngf3`), the chain
   stores `mv` only, and coordinate strings are already unambiguous for ep, castling and
   promotions. A `"…"` tail row is appended when the server truncated at 2 000 plies
   (`chain.length === 2000` ⇒ `display.setStatus("history truncated")`).
   `snapshots(): GameState[]` starts from `rules.initialGameState()` when the oldest row is the
   standard start (compare `board` to `DEFAULT_BOARD`-equivalent array) or from that row's own
   board + meta otherwise (a loaded/_mid-game_ save), then folds each `mv` forward with
   `rules.applyMove` — the same function that made legal moves, so a replayed position is
   identical to the live one by construction. `snapshots.length === chain.length` always, index
   for index (the truncation tail row repeats the last readable position so indexes stay aligned
   even there), which is what makes row clicks trivially correct (step 3). `mv` values are applied
   by translating back into a `MoveRec`: `rules.moveFromString(state, mv): MoveRec | null` is a
   new `rules.ts` export that parses `"e2e4"|"e7e8Q"|"e1g1"|"e1c1"|"e5d6"` against the state it is
   applied to (it finds the unique legal move whose `from`/`to`/promotion letter match, using the
   castle branch for a 2-file king move) and returns `null` for anything unparseable — which
   `History.snapshots` treats as "stop here, mark the tail unreadable" rather than a crash.
   Panel markup: append to `public/index.html` inside `.side`, after the `.help` div:
   ```html
   <div class="moves">
     <div class="movehead">
       <button type="button" class="toolBtn" id="btnMoves">moves</button>
       <button type="button" class="toolBtn" id="btnRewind">&lt;&lt;</button>
       <button type="button" class="toolBtn" id="btnStepBack">&lt;</button>
       <button type="button" class="toolBtn" id="btnPlayPause">play</button>
       <button type="button" class="toolBtn" id="btnStepFwd">&gt;</button>
       <button type="button" class="toolBtn" id="btnLive">live</button>
     </div>
     <ol id="moveList" class="moveList"></ol>
   </div>
   ```
   and CSS `.moves { max-width: 320px; }`, `.moveList { margin: 0; padding-left: 2.5em;
   font-family: monospace; }`, `.moveList li.cur { color: #ffd76b; }` appended to
   `style.css`. `#btnMoves` toggles `#moveList`'s visibility only (no `.promotionPicker`
   reuse), so `verify.sh`'s `index.html` assertions (script tag count `:37`, title `:240`)
   are untouched.
   Each row is rendered as `<li data-ply="3">1.… c7c5</li>` — one `<li>` per chain row,
   including the start row, so the `li` index, `plyLabel` index, `snapshots` index and `chain`
   index are the same number. The click handler reads `data-ply`, never DOM order, because the
   truncation tail row would otherwise shift every later index by one.

3. **Rewind / replay are view-only.** `client/src/view.ts` (CRLF) owns a single flag
   `export const view = { index: -1, playing: false, timer: 0 }` (−1 = live) and
   `enter(index)`, `step(delta)`, `playToggle()`, `backToLive()`, each of which renders by
   `board.syncTo(arrayToBoardMap(snapshots[index].board), display)` (Phase 2 step 2's single
   render path) and calls `display.setStatus(index === 0 ? "viewing the start position - press live"
   : "viewing move " + index + " of " + (snapshots.length - 1) + " - press live")` — `index` is a
   ply number here, and ply 0 is the start row, so a 2-ply game reads `"viewing move 1 of 2"` on
   `e2e4` and `"viewing move 2 of 2"` on `c7c5`.
   While `view.index >= 0`, `main.ts`'s click handler refuses sends (`HIT_RESULT.MOVE`
   shows `"viewing a past move"` and returns) and `refresh`'s poll keeps updating
   `board.chainMeta`/the game record but does **not** repaint the board (guard the
   `GetBoard` repaint on `view.index < 0` in `main.ts:111-131`, leaving the version-id
   bookkeeping inside `GetBoard` intact so a rewind never looks stale). `#btnPlayPause`
   advances every 800 ms via `setTimeout(step(1), 800)` and stops at the newest snapshot
   (`view.index = snapshots.length - 1` = live ⇒ clears the banner). Clicking a `li` calls
   `view.enter(Number(li.dataset.ply))` — `data-ply` is that `li`'s chain index, which step 2
   guarantees equals its `snapshots` index.
   `#btnRewind`/`#btnStepBack`/`#btnStepFwd`/`#btnLive` map to `view.enter(0)`,
   `view.step(-1)`, `view.step(1)`, `view.backToLive()`; while live, the step buttons still
   work (they just move backwards from the last ply).

4. **Save / load.** `<button type="button" class="toolBtn" id="btnSave">save</button>` and
   `<button type="button" class="toolBtn" id="btnLoad">load</button>` plus
   `<input type="file" id="fileLoad" class="fileLoad">` (hidden by
   `.fileLoad { display: none; }`, opened by `#btnLoad`'s click). Save: build
   `{version:1, saved:"<ISO from op=board's serverTime>", joinCode, chain:[{stageId, board,
   meta}]}` from `board.chainMeta` (server order, oldest first — reverse the newest-first
   payload), then `URL.createObjectURL(new Blob([text], {type:"application/json"}))` onto a
   temporary `<a download="newchess-<joinCode>.json">` and click it. Load: read the picked
   file with `FileReader`, `POST ./listener.php?op=load` with its text verbatim
   (no `Content-Type` header at all — the router's matcher accepts everything, Phase 1),
   parse the returned game JSON, adopt it as the current `GameCtx`, write it to
   `store.set("newchess.game", …)`, and reload the board through the normal
   `resolveGame` → `GetBoard` path. A 400 answer shows `"save file not understood"`.
   `localStorage.newchess.game` stores the join code only (Phase 1 step 10), so a shared
   link and a loaded game take the same path.

5. **Deploy + prove (Phase 4).**
   - Build/commit/deploy/`bash scripts/verify.sh` → `ALL PASS` (including a new container
     assertion pair: `op=history&g=<CODE>&n=2` returns exactly 2 entries with
     `chain.length === 2` and the oldest of those two is one id lower than the newest; and
     `op=history&g=<CODE>&n=0` ⇒ 400).
   - Load round-trip proof, container-only and fully deterministic (no browser): write
     `/tmp/save.json` inside the container with `node -e` holding 4 entries built exactly
     like the client's (the start row from `op=board`, plus three moves' rows read from
     `op=history` after a scripted opening `e2e4 c7c5 g1f3`), `POST
     op=load&g=<a fresh 4-char code>` with `--data-binary @/tmp/save.json` ⇒ 200 whose
     body's `joinCode` is 4 chars; then `GET op=history&g=<that code>` must return
     `chain.length === 4`, `chain[3].stageId` equal to the original game's head, and
     `board`/`meta` of every entry byte-equal to the source game's `op=history` entries.
     A corrupt file (one entry's `board` missing `a1`) ⇒ 400 with
     `select count(*) from game` unchanged.
  - Browser proof (two tabs, one game, the 6-ply opening `e2e4 c7c5 g1f3 d7d6 d2d4 c5d4` made in tab
    A). The panel is **coordinate notation from `meta.mv`**, one `li` per full move, so `#moveList`
    holds exactly 3 lines and the third's text is `3. d2d4 c5d4` — not `3. d4 exd5`, which is SAN and
    this app never generates SAN. `view.enter` takes a **row** index (one row per full move, as
    step 3's mapping says) and shows that row's position, so the banner unit is rows:
    `"viewing move " + (row+1) + " of " + rows + " - press live"`, i.e. `viewing move 1 of 3` on the
    first row and `viewing move 3 of 3` on the last. Assert deterministically: after clicking **line
    1**, `#e4`'s class contains `pawn-white`, `#c5` contains `pawn-black`, `#e2` and `#c7` contain
    `blank`, and the status line reads `viewing move 1 of 3 - press live`; after clicking **line 3**,
    `#d4` holds `pawn-white`, `#c5` holds `blank` (that pawn was captured en passant by ply 6) and
    the status line reads `viewing move 3 of 3 - press live`. Then **live** restores the head: `#d4`
    pawn-white, `#c5` blank, and the banner is gone. Then `play`: two screenshots 2 s apart differ by
    2 plies' worth of pieces (800 ms/ply, step 3), and `<<` jumps to the start row (`#e2` holds
    `pawn-white` again). Meanwhile tab B, left live the whole time, still shows the head: its status
    line names the side to move and a black move pressed there is accepted — a rewind in one tab must
    not move the other tab's board or freeze its poll.
   - Save/load proof in the browser: `#btnSave` downloads `newchess-<CODE>.json` (assert the
     `a[download]` attribute value and that the Blob text parses with `chain.length === 7`
     including the start row); `#btnLoad` on that same file in tab B creates a NEW join code
     (assert `op=game` of the new code has `state:"playing"` and its `op=history` head
     `stageId` equals the source head) and tab B's board is identical to tab A's ply 6.

### Phase 5 — multiple simultaneous games, tournaments, names-only profiles

The identity model is fixed: a **player code** (6 chars, `localStorage.newchess.player`,
Phase 1 step 10) plus an optional **display name** the user types; games and tournaments are
shared and joined by their **4-character join codes**. No passwords, no sessions, no new
auth surface — anyone who knows a code can act in that game, which is what a public
unauthenticated board store already implies.

1. **`game` gains three nullable columns** (`prisma/schema.prisma`'s `model Game`, after
   `result`): `whiteName String?`, `blackName String?`, `members String?`. `members` is a
   JSON array `[{"p":"<player code>","n":"<name or empty>"}]`, tournament rows only.
   `src/db.ts`'s per-table expectation (Phase 1 step 3) becomes
   `{ board: 68, boarddetail: 66, game: 15 }`, and `verify.sh` §2's `table_info(game)`
   count assertion becomes 15 in the same commit (12 after Phase 1 step 2, plus these three).
   `gameToJson` gains
   `whiteName`/`blackName`, and a `members` array when non-NULL.

2. **Names arrive with the seat claim.** `POST ?op=join&g=<code>&side=&p=&n=` gains optional
   `n`: 0..32 characters, no control characters, any printable — validated by a new
   `validPlayerName(v: string): boolean` in `src/games.ts` (`v.length <= 32` and
   `!/[\x00-\x1f\x7f]/.test(v)`; an empty/absent name is allowed and stores `""`). A name
   sent by the second claimant of the same side replaces the stored name (one person
   renaming their own seat is the only way a name can change). The client gets its name from
   a new `<input type="text" id="txtName" class="toolText" maxlength="32">` in `.tools`
   (persisted with `store.set("newchess.name", …)` on `change`, read on load with `store.get`), so
   `"you"`/`"they"` become the players' own words. The status line and the seat labels in
   the panel render `name || ("player " + code)`.

3. **Tournament membership and the two lists.** Four new arms/variants on the existing router:
   - `POST ?op=tjoin&g=<tournament code>&p=&n=` — the tournament row must exist
     (else 404) and have `kind === "tournament"` (else 400 `{"error":"not a tournament"}`);
     appends `{"p":<code>,"n":<name>}` to `members` inside a transaction that re-reads the
     row first (so two simultaneous joins cannot both write blind — the same
     `BEGIN IMMEDIATE` + `connection_limit=1` serialization the move path already relies
     on); an existing code updates its name instead of duplicating; a 17th distinct code ⇒
     **409**. Answers 200 with the full `gameToJson` (so the caller sees the roster).
   - `GET ?op=standing&g=<tournament code>` — 200 JSON
     `{"players":[{"p":…,"n":…,"games":n,"wins":n,"losses":n,"draws":n,"points":n}],"games":[{"joinCode":…,"white":…,"black":…,"state":…,"result":…}]}`
     over `game` rows with `parentId` = that tournament. Scoring, decided once: a
     `result.kind` of `mate`/`resign`/`time` awards 1 point to the winner side and 0 to the
     other (`resign` names the resigning side in `result.by`, so the winner is the other;
     `time` names the flagged side in `result.flagged`); `stalemate`/`agreement`/
     `repetition`/`fifty`/`draw` award 0.5 to each (`draw` is the accepted alias — Phase 1 step
     5's shape list). A game still `playing` or `done` with no parseable `result` counts as
     unplayed and contributes 0 to every column except `games`. Order: `points` desc, then `p`
     asc (deterministic without an id leak).
     **"Round robin" here means: the client pairs the roster, the server just books each
     game it is told to create.** The server has no scheduler — it stays a dumb store — so
     `lobby.ts` derives the pairings from the roster with the standard circle method (fix the
     first member, rotate the rest; odd roster gets a bye each round), colours alternating per
     pairing, and for a double-round-robin event plays each pairing twice with colours swapped.
     A pairing is created by `POST op=new&tp=…&w=&b=` when someone presses **play** on that row,
     so an event whose pairings nobody started simply shows `games: 0` for everyone — an honest
     standings table, not a broken one. The pairing list is recomputed from the roster on every
     panel render (`op=standing`'s `players` array, `p` asc), so it is identical in every
     browser and a member who joins after some games started sees the whole schedule with the
     played rows marked done. A duplicate pairing (a re-pressed **play**) is not the server's
     problem: the panel disables the button for any pairing a `games` row already covers, so
     two browsers pairing the same pair create at most one extra game row, which the standings
     count as a legitimate second game.
   - `POST ?op=new&tp=<tournament code>&w=<code>&b=<code>` — creates a member game: 404 if
     the tournament code is unknown, 400 if either code is not in `members`, else the usual
     `createGame` three inserts plus `parentId` = tournament id and
     `whiteCode`/`blackCode`/`whiteName`/`blackName` pre-filled from `members`, `state`
     `"playing"`. Answers 200 with `gameToJson`.
   - `GET ?op=mine&g=<ignored>&p=<code>` — 200 JSON `{"games":[gameToJson…]}`, newest 50,
     rows where `whiteCode` or `blackCode` equals `p`, or (for tournaments) the row's
     `members` contains `p`. `p` failing `validPlayerCode` ⇒ 400.
   - The `m=` whitelist is **referenced, never copied**: `op=load`'s meta check (Phase 4 step 1) and
    these arms validate against "the current whitelist", so a key added in a later phase does not
    silently 400 a save file written by a newer client. `op=games` (Phase 1 step 5) stays
    tournament-only, and `verify.sh`'s §2/§3 assertions from earlier phases keep passing because
    none of these arms touch `move`/`current`/`board`/`reset`/`upload` or the unknown-`op`
    fall-through.

4. **Client panels.** `client/src/lobby.ts` (NEW, CRLF) exports
   `export class Lobby { tournaments(...); mine(...); standing(...); }` wrapping
   `Util.wrGames()`, `Util.wrMine(playerCode)`, `Util.wrStanding(tournamentCode)`,
   `Util.wrTjoin(code, playerCode, name)`, `Util.wrNewTournament()` (Phase 1's `op=new&t=1`)
   and `Util.wrTournamentGame(tournamentCode, whiteCode, blackCode)` (`op=new&tp=&w=&b=`).
   Markup appended inside `.side` after the `.moves` div (Phase 4 step 2):
   ```html
   <div class="lobby">
     <div class="movehead">
       <button type="button" class="toolBtn" id="btnMyGames">my games</button>
       <button type="button" class="toolBtn" id="btnTournaments">tournaments</button>
     </div>
     <ul id="gameList" class="moveList"></ul>
     <div class="joinrow">
       <input type="text" id="txtCode" class="toolText code" maxlength="4" autocapitalize="characters" spellcheck="false">
       <button type="button" class="toolBtn" id="btnGo">open</button>
       <button type="button" class="toolBtn" id="btnNewTour">new tournament</button>
     </div>
     <div id="standing" class="standing"></div>
   </div>
   ```
   with CSS appended to `style.css`: `.lobby { max-width: 340px; }`,
   `.toolText { background: #0d1420; color: #fff; border: 1px solid #444; padding: 4px; }`,
   `.code { width: 5ch; text-transform: uppercase; font-family: monospace; }`,
   `.standing table { border-collapse: collapse; font-family: monospace; }`,
   `.standing td, .standing th { border: 1px solid #444; padding: 2px 6px; }`.
   `#gameList` rows are `<li><a href="./g/<CODE>">…</a></li>` (a real link, so opening
   another game is a navigation, not an in-page state switch — one `GameCtx` per document,
   which is why `localStorage.newchess.game` is the only cross-page memory).
   `#btnTournaments` renders the standing table for the tournament in the current
   `GameCtx` (when it IS a tournament) or for the newest `op=games` row, plus
   `join tournament` (`wrTjoin`) and, when two members exist and I am one of them, one
   `play <name>` button per opponent. Clicking it calls `wrTournamentGame`, then
   `window.location.href = "./g/" + newGame.joinCode`.

5. **Simultaneous games are automatic, not a feature to build.** Every read/write arm is
   `g`-scoped (Phase 1 step 5) and the version chain is per-game via `game.headId`, so two
   browsers playing two different games touch two different chains; the single SQLite writer
   already serializes interleaved moves from different games (measured pre-plan: an
   `INSERT` rival to an open transaction waited 4 136 ms and was released on commit/rollback,
   and `BEGIN IMMEDIATE` is what serializes — `src/db.ts:8-16`'s comment). What has to be
   proven, not assumed, is that a poll for game A never repaints game B: `main.ts`'s poll
   always addresses `GameCtx.joinCode` of this document, so it cannot.
   `reset` must stay per-game (Phase 1 step 5) or a reset of one game would move every
   browser's head.

6. **Deploy + prove (Phase 5).**
   - Build/commit/deploy; `bash scripts/verify.sh` → `ALL PASS` with the new §2 column counts
     (`game` = 15, step 1) and these new container assertions, all deterministic curl/node:
     - `POST op=tjoin&g=<T>&p=<P1>&n=Alice` then `…&p=<P2>&n=Bob` ⇒ both 200, and
       `op=standing&g=<T>` lists exactly 2 players with `games: 0`, `points: 0`;
     - `POST op=new&tp=<T>&w=<P1>&b=<P2>` ⇒ 200, `op=game` of that code shows
       `whiteName:"Alice"`, `blackName:"Bob"`, `state:"playing"`, and the container's
       `node:sqlite` read of `select parentId from game where joinCode = ?` returns the
       tournament's id (not NULL);
     - `POST op=new&tp=<T>&w=<P1>&b=ZZZZZZ` ⇒ 400; `POST op=tjoin&g=<plain game code>` ⇒
       400 `not a tournament`; `POST op=tjoin&g=ZZZZ` ⇒ 404;
     - play the member game to a result: scripted moves through `op=move` then
       `POST op=result&g=<member>&r={"kind":"mate","winner":"white"}` ⇒ `op=standing&g=<T>`
       shows P1 `points: 1, wins: 1`, P2 `points: 0, losses: 1`; play a second member game
       and end it `{"kind":"agreement"}` ⇒ both players `points: 1.5, games: 2, draws: 1`
       (exact expected values, computed by the rule in step 3 — write the assertion with
       those literals);
     - `GET op=mine&g=x&p=<P1>` ⇒ 200 whose `games` array contains both member games plus
       any game P1 claimed a seat in during the run, and does NOT contain a game P1 never
       touched (create one with a different player code first to make the negative real);
     - `op=mine&g=x&p=%%%` ⇒ 400.
  - Browser proof (two tabs, both at `https://<CHESS_HOST>`): tab A types a name into `#txtName`,
    clicks **new tournament**, and its panel shows the new 4-char tournament code; tab B types those
    4 chars into `#txtCode`, clicks **open** and then **join tournament** with its own name; tab A's
    panel then lists tab B's typed name, tab A clicks `play <that name>` ⇒ tab A navigates to
    `/g/<new member code>`; tab B opens the same member code and claims black. The two tabs play
    fool's mate with the knight developed first, so every ply is legal: white `g1f3`, black `d7d6`,
    white `f2f3`, black `d6d5`, white `g2g4`, black `d8h4#` ⇒ both status lines read `"checkmate -
    black wins"`, and tab B's tournament panel (its `#txtCode` + **tournaments**) shows tab B's name
    on 1 point and tab A's on 0. Finally
    `curl -s "https://$HOST/listener.php?op=standing&g=<tournament code>"` prints exactly the two
    numbers the panel shows — the server, not the browser, is the scoreboard's source.

## About page and README (after the working change)

`public/about.html` is the backlog the request points at, so its tiers get rewritten in the
Phase 5 commit. The single literal `Matt Miller` on line 2 must survive verbatim exactly
once (`verify.sh:64` counts it) and `/about.php` must stay 200 (`:235`). Replace the `<pre>`
block (`public/about.html:5-31`) with exactly:

```
<pre>
complete:
board
piece movement
3 tier, server based board synchronization
promotion
castling
en passant
check, mate, and stalemate
resign, draw agreement
repetition, 50 move draw
clocks/time (time odds, increment, flagging)
board outline / labels
move history
replay
rewind
save/load
multiple simultaneous games per server (join codes)
tournaments (round robin, standings)
player names (4 char game and tournament codes)

todo:
password accounts / login
match clocks with per-move persistence beyond the chain
chat
rating (elo) across games
</pre>
```

`README.md` gains, in the same commit: the `?g=`/`m=` contract (the key table from Phase 1 step 7
verbatim, plus the rule that the whitelist grows in the commit that starts sending a key), the new
ops added to its table (`game games new join result history load mine standing tjoin` — `op=claim`
is absent because tournaments are created with `op=new&t=1`, the one creator verb), the join-code /
player-code model and its "no authentication, a code is a capability" caveat, the `game` table
description with the `headId`/`parentId`/`members` columns, and one line stating that the client is
no longer byte-identical to webchess2's shipped build (with where the original digest lives:
`scripts/check-bundle.sh`'s comment). No hostname, IP or secret value in any tracked file
(repo-wide convention, `README.md:107-109`).

## Critical files & anchors

|File|Why|
|---|---|
|`src/listener.ts`|`param` (`:57`), `moveIsInvalid` (`:137-158`), `detailPayloadIsValid` (`:161-184`), the switch (`:188-310`), `appendVersion` (`:331-434`), the `entity.too.large`→400 mapper (`:441-449`). Every server-side change lands here or in `src/board.ts`/`src/games.ts`.|
|`prisma/schema.prisma` + `src/db.ts`|`model Board` (add `meta`), new `model Game`, and the column-count/index guards that must be edited in the SAME commit as the schema, or the container dies at boot.|
|`client/src/board.ts`|`history` (`:43`), `move` (`:50-75`), `canMove` (`:83-88`), `set` factory (`:138-173`) — the shell that becomes rules-backed, and where `game: GameState`, `legalTargets` and `syncTo` go.|
|`client/src/main.ts`|click switch (`:38-84`), buttons (`:88-158`), 1 s poll (`:105-141`) — every UI affordance and the view-mode guard attach here.|
|`scripts/verify.sh`|§1 bundle hashes (`:12-19`), §2 container/DB (`:21-41`), §3 ops (`:43-64`), §6 upload + 2 MiB (`:98-230`), §7 public allowlist (`:232-241`), §8 race (`:243-274`); §3/§8 move URLs must gain `g=`.|

## Assumptions & contingencies

- **Prisma's SQLite index names.** The plan asserts `game_joinCode_key`, `game_headId_idx`,
  `game_parentId_idx` (`db.ts` + `verify.sh`). If a scratch `prisma db push` produces
  different names, read them from `PRAGMA index_list(game)` on a throwaway DB
  (`docker run --rm -e DATABASE_URL=file:/tmp/x.db … node -e` after `db push`) and use the
  observed spellings — do not loosen the assertion to "some index exists".
- **Perft depth.** Depth 4 (197 281 nodes) is the target. If `scripts/test-rules.mjs` needs
  more than ~30 s, drop to depth 3 (8 902) and print the depth in the summary line; never
  drop the perft assertion itself.
- **The castle-position perft count** asserted by step 12's second case is derived, not
  remembered: `legalMoves` must be printed and its length asserted against the count the
  implementer derives by hand from that printed list.
- **No new npm dependencies in any phase**, host or client (`client/package.json` and the
  root's stay byte-unchanged, otherwise the reproducibility and peer-dep arguments in
  `README.md:91-100` stop holding). `index.js.LICENSE.txt`'s digest is expected to stay
  unchanged because terser's extraction only sees jQuery/Sizzle; if it changes anyway,
  refresh `bundle-sha256.txt` and say why in the commit message.
- **`localStorage` unavailable** (private mode / embedded webview): wrap every
  `localStorage` read/write in one `client/src/store.ts` helper with a `try/catch` and an
  in-memory fallback, so the app still plays the default game instead of throwing on boot.
  A lost player code means "a new anonymous seat", which is acceptable for names-only
  identities.
- **`op=load` over the public path hits nginx's 1 MiB default body limit before the app's 2 MiB one**
  (a 2 000-ply save is ~2 MB, and this deployment's VPS conf sets no `client_max_body_size`). Inside
  the container an oversize body answers **400, never 413**: `express.text({limit:"2mb"})` throws
  `entity.too.large`, which the router's error middleware maps to 400 (`src/listener.ts:441-449`, and
  `verify.sh` §6 pins exactly that for 2 MiB+1 and 2 MiB+64k upload bodies). So only the public path
  is affected: `deploy/nginx-game.conf.template` gains `client_max_body_size 4m;` inside its `:443`
  `location /`, the container's own limit and §6 stay untouched, and the deploy step is re-fill +
  `nginx -t && systemctl reload nginx` on the VPS. `[INFERENCE]` — nginx's default limit was not
  measured from this box; if a large public save still fails, cap the client's save at 1 000 entries
  (the server caps the file at 2 000 anyway, Phase 4 step 1) and say so in the commit rather than
  touching the app's limit.
- **`created.id` type from `tx.board.create`** (Phase 1 step 7): Prisma returns `Int` columns
  as `BigInt` through raw queries but as `number` through `create`; `Number(created.id)`
  covers both, and if it ever comes back as a non-numeric value, fall back to re-reading
  `game.headId` after the commit rather than guessing.
- **Two browsers legitimately race to post the same end-of-game verdict** (Phase 2 step 10):
  `op=result` overwrites and answers 200 for a duplicate. Do not make it reject a second
  matching verdict; the client's own "game over" gate is what stops further moves.
- Existing-branching assumption: `git remote -v` names `nas` (the private local mirror) and `github`
  (`git@github.com:fartwhif/newchess.git`, public since 2026-12-06). Push `nas` and `github` on every
  landing, in that order; GitHub's `main` carries ruleset `28748290` (deletion + non_fast_forward on
  `~ALL`, no bypass), so a force-push needs its enforcement toggled first, and a web-UI edit on that
  repo re-adds the owner's real email to public history (see the identity fix of 2026-12-06).
