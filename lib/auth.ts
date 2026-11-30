import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { User } from "@prisma/client";
import { prisma } from "./db";

export { DEMO_USER_COOKIE, DEMO_USER_EMAIL, demoModeEnabled } from "./auth-shared";
import { DEMO_USER_COOKIE, DEMO_USER_EMAIL, demoModeEnabled } from "./auth-shared";

/**
 * Returns the demo user (creating it on first run). Only meaningful in demo
 * mode; the /api/demo/enter route guards on demoModeEnabled().
 */
export async function getOrCreateDemoUser(): Promise<User> {
  const existing = await prisma.user.findUnique({ where: { email: DEMO_USER_EMAIL } });
  if (existing) return existing;
  return prisma.user.create({
    // Local demo account: effectively unmetered so the demo never stalls.
    data: { email: DEMO_USER_EMAIL, name: "Demo", credits: 1_000_000 },
  });
}

/**
 * Reads the current user: a real NextAuth session first, then (in demo mode
 * only) the demo cookie. Returns null when neither is present — callers that
 * need a user should use requireUser() instead.
 */
export async function getCurrentUser(): Promise<User | null> {
  const sessionUser = await userFromSessionCookie();
  if (sessionUser) return sessionUser;
  if (demoModeEnabled()) {
    const uid = cookies().get(DEMO_USER_COOKIE)?.value;
    if (uid) return prisma.user.findUnique({ where: { id: uid } });
  }
  return null;
}

const SESSION_COOKIES = ["__Secure-next-auth.session-token", "next-auth.session-token"];
/** NextAuth's defaults, which authOptions keeps: 30-day sessions, slid daily. */
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_UPDATE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The signed-in user, read straight from the Session row the cookie names.
 *
 * This replaces getServerSession(), which signed people out at random. When its
 * database lookup throws — a pooled connection gone stale after a few idle
 * minutes, a Supavisor hiccup, a cold start — NextAuth logs SESSION_ERROR and
 * returns *no session*, which requireUser() can't tell from "signed out", so
 * a perfectly valid login got bounced to the landing page every few minutes.
 *
 * Here only a genuinely missing or expired row means signed out. A failing
 * lookup is retried once, and if it still fails it throws: an error page you
 * can refresh, not a trip back through the magic-link email.
 */
async function userFromSessionCookie(): Promise<User | null> {
  const jar = cookies();
  const token = SESSION_COOKIES.map((n) => jar.get(n)?.value).find(Boolean);
  if (!token) return null;

  const row = await withOneRetry(() =>
    prisma.session.findUnique({ where: { sessionToken: token }, include: { user: true } }),
  );
  if (!row) return null;

  const now = Date.now();
  if (row.expires.getTime() < now) {
    await prisma.session.deleteMany({ where: { sessionToken: token } }).catch(() => {});
    return null;
  }

  // Slide the expiry the way NextAuth would, at most once a day. Best effort:
  // failing to extend a valid session is no reason to refuse this request.
  if (row.expires.getTime() - SESSION_MAX_AGE_MS + SESSION_UPDATE_AGE_MS <= now) {
    await prisma.session
      .update({ where: { sessionToken: token }, data: { expires: new Date(now + SESSION_MAX_AGE_MS) } })
      .catch(() => {});
  }
  return row.user;
}

const SESSION_ID_CACHE_MS = 60_000;
const sessionIdCache = new Map<string, { userId: string; expiresMs: number; cachedAt: number }>();

/**
 * Just the signed-in user's id, for hot paths like /api/images that need to
 * know *who* but nothing else about them.
 *
 * Every closet tile is its own image request, so these used to cost one full
 * session+user query each — a page load's worth of them at once was what
 * exhausted the database's connection cap. This selects two columns and keeps
 * the answer for a minute per warm instance. A minute of staleness is safe:
 * sign-out clears the cookie, so the token stops arriving anyway.
 */
export async function getCurrentUserId(): Promise<string | null> {
  const jar = cookies();
  const token = SESSION_COOKIES.map((n) => jar.get(n)?.value).find(Boolean);
  if (token) {
    const now = Date.now();
    const hit = sessionIdCache.get(token);
    if (hit && now - hit.cachedAt < SESSION_ID_CACHE_MS && hit.expiresMs > now) return hit.userId;

    const row = await withOneRetry(() =>
      prisma.session.findUnique({
        where: { sessionToken: token },
        select: { userId: true, expires: true },
      }),
    );
    if (row && row.expires.getTime() > now) {
      if (sessionIdCache.size > 500) sessionIdCache.clear();
      sessionIdCache.set(token, { userId: row.userId, expiresMs: row.expires.getTime(), cachedAt: now });
      return row.userId;
    }
    sessionIdCache.delete(token);
  }
  if (demoModeEnabled()) {
    const uid = cookies().get(DEMO_USER_COOKIE)?.value;
    if (uid) return (await getCurrentUser())?.id ?? null;
  }
  return null;
}

async function withOneRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (first) {
    console.error(JSON.stringify({ level: "warn", event: "auth.session-lookup.retry", error: String(first) }));
    await new Promise((r) => setTimeout(r, 250));
    return fn();
  }
}

/**
 * Route guard for server components and server actions. Redirects to the
 * landing page when there's no active session.
 */
export async function requireUser(): Promise<User> {
  const user = await getCurrentUser();
  if (!user) redirect("/");
  return user;
}
