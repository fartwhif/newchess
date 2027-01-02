# test/e2e — the end-to-end harnesses

These are the proofs `scripts/verify.sh` does not carry: the paths a curl-driven
gate cannot reach (a real browser's keyboard, gamepad, camera and paint) and the
server contracts no unit suite drives end to end (redaction over the wire, a
SIGKILL mid-game, code rotation, the series flow, actor eviction).

Nothing here is machine-specific. `env.mjs` reads every value from the environment:

| variable | meaning | default |
| --- | --- | --- |
| `NEWCHESS_BASE` | the server under test, origin only | `http://127.0.0.1:8123` |
| `CHESS_HOST` | a bare hostname; used as `https://<host>` when `NEWCHESS_BASE` is unset | from `.env`, else the local default |
| `NEWCHESS_CHROME` | a browser `executablePath` | unset → Playwright's bundled Chromium |
| `NEWCHESS_NODE_MODULES` | where `playwright` resolves | repo root, then `client/node_modules` |
| `NEWCHESS_REPO` | the repo root (hiding-contract only) | two levels up from this file |

`playwright` is a root development dependency. Install Chromium with
`npx playwright install chromium` if the bundled browser is not already present,
or point `NEWCHESS_NODE_MODULES` at another `node_modules` that has it. The
QR/restart/hiding harnesses need no server and no browser; the rest need one (see
`run.sh`). The QR harness uses the compiled client output, so run
`npm run build:client:test` before the no-server harnesses.

## The harnesses

| file | what it proves | needs |
| --- | --- | --- |
| `qr-encoder.mjs` | the shipped `encodeQr`/`qrRows`/`qrSvg` re-encode all 58 committed vectors byte-identically | `client/build/qr.js` |
| `hiding-contract.mjs` | `hiding.ts`'s monotone memos, `recordGameEnd`, and `redactRows`' copy-on-write | a SQLite DB |
| `restart-survival.mjs` | a SIGKILL mid-game loses nothing: log, position, codes, turn survive the respawn | spawns its own server |
| `api-rules.mjs` | promotion, en passant, castling, draw/takeback, idempotency, wrong-seat/out-of-turn, clock bounds, code kinds | a server |
| `dark-redaction.mjs` | a dark game's log is redacted while it runs and whole the moment it ends; the start goes public after one game | a server |
| `series-rotation.mjs` | best-of flow, the ready gate, endSeries/abandon, `seriesResult`, and `rotateCode` killing the right sessions | a server |
| `actor-eviction.mjs` | the actor count tracks distinct tables, re-enter never double-counts, an evicted table reloads whole, parallel tables never cross-talk | a server |
| `two-tab.mjs` | create → join → move → realtime push → resume, through the real UI | a server + browser |
| `offer-promotion.mjs` | the offer row (Accept/Decline) and the promotion picker, in a browser | a server + browser |
| `keyboard.mjs` | every `dispatchKey` action fires from a real key event; typing in an input does not dispatch | a server + browser |
| `gamepad.mjs` | a fake standard pad drives every button/stick; a non-standard pad is ignored | a server + browser |
| `ui-elements.mjs` | every UI element driven through its real handler: the door, the tables page, the create card, the start builder, the board, the move bar, the share panel, the history scrubber, the bot controls, the focus ring | a server + browser |
| `dark-paint.mjs` | the dark board dims squares outside the server's `lit` set without painting them empty | a server + browser |
| `scanner.mjs` | the QR scan loop: bare code, `#code=` link, `/w/` link, and both fallbacks | a server + browser |

## Running

```bash
# against a local scratch server you started on :8123
bash test/e2e/run.sh

# against the deployed host (reads CHESS_HOST from .env)
CHESS_HOST=chess.example.com bash test/e2e/run.sh

# one harness, by hand
node test/e2e/two-tab.mjs
NEWCHESS_BASE=http://127.0.0.1:8123 node test/e2e/api-rules.mjs
```

Each harness prints `ok`/`FAIL` lines and a `N pass, M fail` tally, and exits
non-zero on any failure — the same shape `client/scripts/check-*.mjs` use.
