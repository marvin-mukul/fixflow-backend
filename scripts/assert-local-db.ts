// Refuses to continue unless the database is on this machine: wipes must never reach the shared client DB.
import "dotenv/config";
import { pathToFileURL } from "node:url";

export function assertLocalDb(url = process.env.DATABASE_URL ?? "") {
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    console.error(`Refusing to wipe a non-local database (host "${host}").`);
    process.exit(1);
  }
}

// `tsx scripts/assert-local-db.ts` (used by npm run db:reset)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  assertLocalDb();
