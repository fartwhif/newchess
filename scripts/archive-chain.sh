#!/usr/bin/env bash
# Archive the poll-era version chain, then empty the volume so the first
# table-platform container starts on a fresh database file.
#
# Host-run: it needs docker plus this repo's archive/ directory, not a shell
# inside the container. Run it BEFORE the first new-schema container starts.
# entrypoint.sh runs `prisma db push --accept-data-loss` on every boot, so
# skipping this does not fail the cutover: it silently drops `board` and
# `boarddetail` at boot and leaves nothing to prove what was dropped.
#
# Roll back with the two lines this script prints at the end: move the archived
# file back onto the volume as game.db and start the previous image.
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE=newchess-app:latest
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
# The volume is LOOKED UP, never spelled. Compose names a named volume
# "<project>_<key>", so this project's /data volume is newchess_newchess-data and the bare key
# "newchess-data" is a different, usually empty volume. Hardcoding the key does not fail
# loudly: the copy comes back "nothing to archive" while the real chain stays on the real
# volume and the new container starts on the empty one - which is how a long game history
# silently stops existing. The container's own mount is the authority while it exists; the
# compose labels are the fallback after it is gone, and a volume created by hand has neither.
VOL=$(docker inspect newchess -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' 2>/dev/null)
[ -n "${VOL}" ] || VOL=$(docker volume ls -q \
    --filter label=com.docker.compose.project=newchess \
    --filter label=com.docker.compose.volume=newchess-data 2>/dev/null | head -1)
[ -n "${VOL}" ] || { echo "archive-chain: found no volume mounted at /data" >&2; exit 1; }
echo "volume: ${VOL}"

command -v docker >/dev/null || { echo "archive-chain: docker is required" >&2; exit 1; }
[ -n "$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null || true)" ] \
  || { echo "archive-chain: $IMAGE is not built; run docker compose build first" >&2; exit 1; }

mkdir -p archive

echo "stopping newchess (the copy must be taken with no writer attached)"
docker compose stop newchess

# The archived file has to be complete on its own, so the WAL is checkpointed
# into game.db before the copy: a plain `cp -a` of an uncheckpointed database
# copies a file whose newest commits live in a side file nobody carries along.
# The image's own node does the work because the container is stopped and the
# slim base image has no sqlite3 binary.
echo "checkpointing, archiving as archive/game-${STAMP}.db, then emptying the volume"
SUMMARY=$(docker run --rm -i \
    --entrypoint node \
    -v "${VOL}:/data" \
    -v "$PWD/archive:/archive" \
    -e STAMP="${STAMP}" \
    "${IMAGE}" - <<'NODE'
const fs = require("node:fs");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const hash = (p) => crypto.createHash("sha256")
  .update(fs.readFileSync(p)).digest("hex");

if (!fs.existsSync("/data/game.db")) {
  // A fresh install has nothing to archive. Exiting nonzero here would abort a
  // deploy that has nothing to do, so the honest answer is "absent", not an error.
  console.log(JSON.stringify({ absent: true }));
  process.exit(0);
}

const db = new DatabaseSync("/data/game.db");
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
const one = (sql) => db.prepare(sql).get();
const stats = {
  boards: Number(one("select count(*) c from board").c),
  details: Number(one("select count(*) c from boarddetail").c),
  firstBoardId: Number(one("select coalesce(min(id),0) v from board").v),
  lastBoardId: Number(one("select coalesce(max(id),0) v from board").v),
  headStageId: String(
    (one("select stageId from board order by id desc limit 1") || { stageId: "" }).stageId),
};
db.close();

const dest = `/archive/game-${process.env.STAMP}.db`;
fs.copyFileSync("/data/game.db", dest);
const digest = hash(dest);
if (digest !== hash("/data/game.db")) {
  console.error("archive-chain: the copy does not match the volume file");
  process.exit(1);
}
fs.unlinkSync("/data/game.db");
for (const side of ["game.db-wal", "game.db-shm"]) {
  if (fs.existsSync(`/data/${side}`)) fs.unlinkSync(`/data/${side}`);
}
console.log(JSON.stringify({
  file: `game-${process.env.STAMP}.db`,
  bytes: fs.statSync(dest).size,
  sha256: digest,
  ...stats,
}));
NODE
)

if [ "${SUMMARY}" = '{"absent":true}' ]; then
  echo "no game.db on ${VOL}: nothing to archive, the volume is already empty"
  echo "archive-chain: done"
  exit 0
fi

# The digest table is the record of what was dropped: row counts, the id range
# and the chain head are what a future reader needs to tell the archived chain
# from any chain the new platform writes.
[ -f archive/README.md ] || cat > archive/README.md <<'MD'
# Archived version chains

Each row is one `scripts/archive-chain.sh` run: the poll-era `board` /
`boarddetail` chain, checkpointed and copied out of the `newchess-data`
volume before the volume was emptied for the table platform. Nothing in the
app reads these files; they exist so the retired chain stays inspectable and
so a rollback has something to put back.

Restore one (the container must be stopped first):

```bash
docker compose stop newchess
docker run --rm -v newchess-data:/d -v "$PWD/archive:/a" --entrypoint node newchess-app:latest \
    --input-type=module -e 'import fs from "node:fs"; fs.copyFileSync(`/a/${process.argv[1]}`, "/data/game.db"); for (const s of ["wal", "shm"]) fs.rmSync(`/data/game.db-${s}`, { force: true });' \
    <the-file>.db
docker compose up -d --build   # with the pre-cutover tree checked out
```

Restore the archived chain's own head id and stage id with:

```bash
docker run --rm -v newchess-data:/d --entrypoint node newchess-app:latest -e DB=game.db -e \
    SQL='select id,stageId from board order by id desc limit 1' \
    --input-type=module -e 'import{DatabaseSync}from"node:sqlite";const d=new DatabaseSync(`/data/${process.env.DB}`);console.log(JSON.stringify(d.prepare(process.env.SQL).get()));'
```

MD
python3 - "$SUMMARY" <<'PY'
import json, sys
row = json.loads(sys.argv[1])
path = "archive/README.md"
table = [
    "| stamp | file | sha256 | bytes | board rows | boarddetail rows | board id range | chain head |",
    "|---|---|---|---|---|---|---|---|",
]
# The table header is written once, on the first archive this repo records; a
# later run appends one row only. Detecting the header in the file itself, not
# in a marker file, is what keeps the table from drifting away from its rows.
text = open(path).read()
if "| sha256 |" not in text:
    text = text.rstrip("\n") + "\n\n" + "\n".join(table) + "\n"
stamp = row["file"].split("-", 1)[1].rsplit(".", 1)[0]
text = text.rstrip("\n") + "\n" + "| {} | {} | {} | {} | {} | {} | {}-{} | `{}` |\n".format(
    stamp, row["file"], row["sha256"], row["bytes"], row["boards"], row["details"],
    row["firstBoardId"], row["lastBoardId"], row["headStageId"])
open(path, "w").write(text)
PY

# 12 plies of the Italian Four Knights capture line (1.e4 e5 2.Nf3 Nc6 3.Bc4 Bc5
# 4.c3 Nf6 5.d4 exd4 6.cxd4 Bb4+), spelled the way the retired contract wants
# them: from, to, wire type. The old store applied whatever it was told, so this
# is a replay of the old protocol, not a rules test.
cat <<'REPLAY'

To exercise the archived chain under the retired contract, restore it (see
archive/README.md), start the pre-cutover image, then run:

    head="$(docker exec newchess curl -s 'http://127.0.0.1/listener.php?op=current')"
    for MV in "e2 e4 pawn-white" "e7 e5 pawn-black" "g1 f3 knight-white" \
              "b8 c6 knight-black" "f1 c4 bishop-white" "f8 c5 bishop-black" \
              "c2 c3 pawn-white" "g8 f6 knight-black" "d2 d4 pawn-white" \
              "e5 d4 pawn-black" "c3 d4 pawn-white" "c5 b4 bishop-black"; do
      set -- ${MV}
      nxt="$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 6)"
      docker exec newchess curl -s -o /dev/null \
        "http://127.0.0.1/listener.php?op=move&fromStageId=${head}&toStageId=${nxt}&to=$2&type=$3&from=$1&from2=&ranks="
      head="${nxt}"
    done
    docker exec newchess curl -s "http://127.0.0.1/listener.php?op=board" \
      | python3 -c 'import json,sys; b=json.load(sys.stdin)["board"]; print(b["d4"], b["b4"], b["c3"], b["e5"])'

Twelve plies later that prints: pawn-white bishop-black blank blank.

Roll back this archive:
REPLAY
echo "    docker run --rm -v ${VOL}:/d -v \"\$PWD/archive:/a\" ${IMAGE} \\"
echo "        --input-type=module -e 'import fs from \"node:fs\";"
echo "        fs.copyFileSync(\"/a/game-${STAMP}.db\", \"/data/game.db\");'"
echo "    docker compose up -d --build   # with the pre-cutover tree checked out"

echo "archived: ${SUMMARY}"
echo "archive-chain: done"
