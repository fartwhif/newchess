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

| stamp | file | sha256 | bytes | board rows | boarddetail rows | board id range | chain head |
|---|---|---|---|---|---|---|---|
| 20261130T204018Z | game-20261130T204018Z.db | f2a3c6268f56dbbb0a9ebcb1dfe3507ca31e798cf4e18ad78ba9e367a13c5308 | 1171456 | 1446 | 1419 | 1-1446 | `ya3Asi` |
