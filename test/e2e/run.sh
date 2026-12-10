#!/usr/bin/env bash
# The test/e2e harnesses, in dependency order. Each is standalone; this runs them
# against a server you point NEWCHESS_BASE at (default: a local scratch server on
# :8123 that you start yourself, or the deployed host via CHESS_HOST in .env).
#
#   NEWCHESS_BASE=http://127.0.0.1:8123 bash test/e2e/run.sh
#   CHESS_HOST=chess.example.com bash test/e2e/run.sh   # reads .env, talks https
#
# The browser harnesses need playwright + a Chromium (bundled or NEWCHESS_CHROME).
# The API harnesses need only node. The QR/restart/hiding harnesses build their own
# scratch server or read the committed vectors, so they need no external server.
set -uo pipefail
cd "$(dirname "$0")"

pass=0; fail=0; skip=0
run() {
  local name="$1"; shift
  echo "== $name"
  if "$@"; then pass=$((pass+1)); else fail=$((fail+1)); echo "   ^^ $name FAILED"; fi
}

# --- harnesses that need no external server -------------------------------
run "qr-encoder (committed vectors)"      node qr-encoder.mjs
run "hiding-contract (redaction memos)"   node hiding-contract.mjs
run "restart-survival (SIGKILL mid-game)" node restart-survival.mjs

# --- harnesses that need a server at NEWCHESS_BASE ------------------------
BASE="${NEWCHESS_BASE:-http://127.0.0.1:8123}"
if curl -sf -m 3 "$BASE/api/health" >/dev/null 2>&1; then
  run "api-rules"        node api-rules.mjs "$BASE"
  run "dark-redaction"   node dark-redaction.mjs "$BASE"
  run "series-rotation"  node series-rotation.mjs "$BASE"
  run "actor-eviction"   node actor-eviction.mjs "$BASE"
  # browser harnesses
  if node -e 'import("./env.mjs").then(m=>m.playwrightChromium())' 2>/dev/null; then
    run "two-tab"         node two-tab.mjs
    run "offer-promotion" node offer-promotion.mjs
    run "keyboard"        node keyboard.mjs
    run "gamepad"         node gamepad.mjs
    run "ui-elements"     node ui-elements.mjs
    run "dark-paint"      node dark-paint.mjs
    run "scanner"         node scanner.mjs
  else
    echo "== browser harnesses SKIPPED (playwright not resolvable)"
    skip=$((skip+7))
  fi
else
  echo "== server harnesses SKIPPED (no server at $BASE)"
  skip=$((skip+10))
fi

echo
echo "run.sh: $pass passed, $fail failed, $skip skipped groups"
[ "$fail" = 0 ]
