import { PrismaClient } from "@prisma/client";

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

/**
 * One pooled connection per serverless instance.
 *
 * Prisma's default pool is num_cpus * 2 + 1 connections *per instance*, and on
 * Vercel every concurrent request can be its own instance. A closet grid fires
 * one /api/images request per tile, so a single page load fanned out into
 * dozens of instances × several connections and exhausted Supavisor's
 * 200-client cap — logged as `FATAL: (EMAXCONN) max client connections
 * reached`. That was the "kicked to sign-in every few minutes" bug: the failed
 * session lookups read as signed out. Prisma's own guidance for serverless is
 * connection_limit=1; Supavisor does the pooling.
 *
 * Only applied on Vercel and only when the URL doesn't already say otherwise.
 */
function datasourceUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw || !process.env.VERCEL) return undefined;
  try {
    const url = new URL(raw);
    if (!url.searchParams.has("connection_limit")) url.searchParams.set("connection_limit", "1");
    // Supavisor's transaction mode (6543) can't hold prepared statements.
    if (url.port === "6543" && !url.searchParams.has("pgbouncer")) url.searchParams.set("pgbouncer", "true");
    return url.toString();
  } catch {
    return undefined;
  }
}

export const prisma =
  globalThis.__prisma ??
  new PrismaClient({
    datasourceUrl: datasourceUrl(),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalThis.__prisma = prisma;
}
