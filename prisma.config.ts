import "dotenv/config";
import { defineConfig } from "prisma/config";

// Prisma 7 reads the datasource URL from here, not from the schema: the schema's
// `url` field is deprecated and `db push`/`migrate` take the URL from this file.
// The app itself passes the URL to the driver adapter in src/db.ts, so this is
// only what the CLI uses.
//
// Prisma resolves this expression EAGERLY when it loads the config - even for
// `generate`, which never opens the datasource - and prisma/config's env() throws
// when the variable is absent. That killed the image's build stage (`npx prisma
// generate` runs with no DATABASE_URL set) and any `db push` against a fresh
// file. So read process.env directly and substitute a build-time placeholder:
// the URL only ever feeds `db push`/`migrate`, and the real one arrives from the
// environment (or .env) at that point.
export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: process.env.DATABASE_URL ?? "file:./prisma/.build-placeholder.db",
  },
});
