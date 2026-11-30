import { PrismaPg } from "@prisma/adapter-pg";
import { env } from "../config/env.js";
import { PrismaClient } from "../generated/prisma/client.js";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
    // shortcut: 5 s default is too short when the DB is far away (~0.27 s/round trip); co-locate server + DB (U1) to really fix.
    transactionOptions: { maxWait: 10_000, timeout: 20_000 },
  });

if (env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

export type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
