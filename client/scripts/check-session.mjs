// A Node-level check of the two session rules the client depends on, plus the
// three-meanings-of-`seq` fact, run against a live server rather than assumed:
//
//   node client/scripts/check-session.mjs [http://127.0.0.1:8123]
//
// The rules are the ones a browser tab can only discover by failing: an entry
// mints a fresh token and kills the seat's older session rows (so a tab must keep
// the newest proof and use it for the next `hello`), and only a claim reveals a
// code (so a resumed tab must re-read its resume code out of
// `projection.codes` or its share panel loses the row). `main.ts` does both; this
// proves the server really behaves the way the client now assumes.
//
// Nothing here creates a table the operator cares about: every table it makes is
// a scratch table on a scratch server, and it prints what it saw.

const base = (process.argv[2] ?? "http://127.0.0.1:8123").replace(/\/+$/, "");

let failures = 0;
let checks = 0;

function ok(name, detail) {
  checks += 1;
  console.log(`ok   ${name}${detail ? `  (${detail})` : ""}`);
}

function fail(name, detail) {
  checks += 1;
  failures += 1;
  console.log(`FAIL ${name}${detail ? `  (${detail})` : ""}`);
}

async function post(path, body, token) {
  const headers = { "content-type": "application/json", accept: "application/json" };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function codesOf(json) {
  const codes = json && json.projection && json.projection.codes;
  return Array.isArray(codes) ? codes : [];
}

function resumeFor(json, seat) {
  return codesOf(json).find((c) => c.kind === "resume" && c.seat === seat) ?? null;
}

async function main() {
  const health = await fetch(`${base}/api/health`).then((r) => r.json()).catch(() => null);
  if (!health || health.ok !== true) {
    console.log(`no server to check at ${base}; start one first`);
    process.exit(2);
  }

  const created = await post("/api/create", {
    game: "chess",
    variant: "standard",
    format: "single",
    seriesLen: 1,
    sides: "alternate",
    clock: null,
    name: "Check",
    tableName: "Session Check",
  });
  if (created.json?.ok !== true) {
    console.log(`create failed: ${JSON.stringify(created.json)}`);
    process.exit(2);
  }
  const tableId = created.json.tableId;
  const createToken = created.json.token;
  const seat = created.json.seat;
  const captured = resumeFor(created.json, seat);
  ok("create answered a session", `table ${tableId}, seat ${seat}`);
  if (!captured) {
    fail("create revealed the creator's resume code", JSON.stringify(codesOf(created.json).map((c) => c.kind)));
  } else {
    ok("create revealed the creator's resume code", captured.grouped);
  }

  // `seq` meaning (3): a session ack's seq is where its tail starts.
  const tails = created.json.tails ?? {};
  const tableStream = `t:${tableId}`;
  const tail = tails[tableStream];
  if (tail && created.json.seq === tail.seq + 1) {
    ok("a session ack's seq is head + 1", `seq ${created.json.seq}, tail seq ${tail.seq}`);
  } else {
    fail("a session ack's seq is head + 1", `seq ${created.json.seq}, tail ${JSON.stringify(tail)}`);
  }

  // `seq` meaning (2): the immutable-events endpoint's head is a real event seq.
  const events = await fetch(`${base}/w/${codesOf(created.json).find((c) => c.kind === "watch").code}/events?from=1`).then((r) => r.json());
  if (events && events.ok === true && tail && events.head === tail.seq) {
    ok("`/events` head is the stream's last event seq", `head ${events.head}`);
  } else {
    fail("`/events` head is the stream's last event seq", JSON.stringify(events).slice(0, 120));
  }

  // Rule 1: `hello` with the newest token answers, and hands back a NEW proof.
  const first = await post("/api/hello", { tableId, lastSeen: {} }, createToken);
  if (first.json?.ok !== true) {
    fail("`hello` with the create token", `${first.status} ${JSON.stringify(first.json).slice(0, 120)}`);
    process.exit(1);
  }
  ok("`hello` with the create token", `${first.status}`);
  if (first.json.token !== createToken) {
    ok("hello answered a different token", "the client must store the newest one");
  } else {
    fail("hello answered a different token", "the token did not rotate; the client's rule would be untested");
  }

  // Rule 2: the resumed projection carries this principal's resume code, equal to
  // the one the claim revealed - even though the session frame's own `code` is
  // null, which is what the client used to rely on.
  if (first.json.code === null || first.json.code === undefined) {
    ok("a resume's session frame carries no code", "which is why the client reads the projection");
  } else {
    fail("a resume's session frame carries no code", `it revealed ${String(first.json.code).slice(0, 6)}...`);
  }
  const again = resumeFor(first.json, first.json.seat);
  if (again && captured && again.code === captured.code) {
    ok("the resumed projection carries the same resume code", again.grouped);
  } else {
    fail(
      "the resumed projection carries the same resume code",
      `captured ${captured ? captured.code : "none"}, projection ${again ? again.code : "none"}`,
    );
  }

  // The reload path's whole risk: a tab that stored the create token and then lived
  // on the socket's newer one comes back with the stale proof. The server kills a
  // seat's prior session rows on every player entry, so the stale proof had better
  // be the one that fails - that refusal is what `adoptSession` storing the newest
  // token buys.
  const second = await post("/api/hello", { tableId, lastSeen: {} }, first.json.token);
  if (second.json?.ok === true) {
    ok("`hello` with the newest token", `${second.status}`);
  } else {
    fail("`hello` with the newest token", `${second.status} ${JSON.stringify(second.json).slice(0, 120)}`);
  }
  const stale = await post("/api/cmd/" + tableId, { type: "ping", cmdId: "checkstalecmd01" }, createToken);
  if (stale.status === 401 && (stale.json?.code === "unknown_token" || stale.json?.code === "expired_token")) {
    ok("a superseded token is refused", `${stale.status} ${stale.json.code}`);
  } else {
    fail(
      "a superseded token is refused",
      `${stale.status} ${JSON.stringify(stale.json).slice(0, 120)}: if an old proof still works, the client's rule is untested`,
    );
  }

  // Redaction: a watcher may see the watch code it arrived with and nothing else -
  // no invite, no resume, no organizer code. That is what makes "render whatever is
  // in `projection.codes`" safe for the share panel: the server has already filtered
  // the list down to what this principal is entitled to hold.
  const watchCode = codesOf(created.json).find((c) => c.kind === "watch").code;
  const asWatcher = await post("/api/enter", { code: watchCode });
  const seen = codesOf(asWatcher.json).map((c) => c.kind);
  const leak = seen.filter((k) => k !== "watch");
  if (asWatcher.json?.ok === true && leak.length === 0 && seen.includes("watch")) {
    ok("a watcher's projection holds only the watch code", `role ${asWatcher.json.role}`);
  } else {
    fail("a watcher's projection holds only the watch code", JSON.stringify(seen));
  }

  console.log(`\n${checks - failures}/${checks} checks pass against ${base}`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.log(`check crashed: ${e && e.stack ? e.stack : String(e)}`);
  process.exit(2);
});
