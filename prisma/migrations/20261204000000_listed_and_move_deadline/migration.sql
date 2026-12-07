-- The live-now list and the per-move deadline. Three columns on `tables` and the one
-- index `GET /api/live` answers from.
--
-- Appended by hand rather than copied from a shadow-database diff: the diff for these
-- three nullable/add-default columns is a `RedefineTables` block (CREATE a new table,
-- INSERT ... SELECT every row, DROP, RENAME, re-CREATE both existing indexes) and
-- SQLite's `ADD COLUMN` does exactly the same job without moving a row. Verified
-- equivalent against the diff: with this file applied,
-- `prisma migrate diff --from-url <that db> --to-schema-datamodel prisma/schema.prisma`
-- reports no difference.
--
-- `db push` remains the deploy mechanism (`entrypoint.sh` runs it on every start), so
-- this file is the record of the change rather than the thing that applies it: a
-- deployment that ever wants `migrate deploy` gets the same shape either way, and
-- `IF NOT EXISTS` above the index keeps it safe to replay over a database that
-- already got the columns from a push.

-- AlterTable: the move budget. NULL means no deadline, which is every table created
-- before this feature, and an existing row gets it for free.
ALTER TABLE "tables" ADD COLUMN "clockPMs" BIGINT;

-- AlterTable: the list flag. `DEFAULT false` is what makes the ALTER legal on a table
-- with rows in it (SQLite refuses an unqualified NOT NULL add), and it is also the
-- truth for every existing row: nobody listed a table before there was a list.
ALTER TABLE "tables" ADD COLUMN "listed" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: when it was listed, for the directory's ordering only. NULL and
-- `listed = false` travel together (`setListed` writes the pair, `table.finished` and
-- the sweep clear the pair), so no query has to decide what a listed table with no
-- timestamp means.
ALTER TABLE "tables" ADD COLUMN "listedAt" BIGINT;

-- The directory's index: equality columns first (`listed`, `status`), then the range
-- column (`expiresAt`). `listedAt` is deliberately NOT in the index - the result set
-- this filter leaves is bounded by the row cap, so sorting it is bounded work, while
-- adding the order column would make the index useless for the "any listed table at
-- all" lookup that clearing and sweeping need.
CREATE INDEX IF NOT EXISTS "tables_listed_status_expiresAt_idx" ON "tables"("listed", "status", "expiresAt");
