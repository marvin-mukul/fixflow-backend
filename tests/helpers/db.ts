import { env } from "../../src/config/env.js";
import { prisma } from "../../src/lib/prisma.js";
import { assertLocalDb } from "../../scripts/assert-local-db.js";

/** Truncates every app table (keeps migrations). Call in beforeAll/beforeEach of integration files. */
export async function resetDb(): Promise<void> {
  assertLocalDb(env.DATABASE_URL);
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  const list = rows.map((r) => `"public"."${r.tablename}"`).join(", ");
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`,
  );
}

export { prisma };
