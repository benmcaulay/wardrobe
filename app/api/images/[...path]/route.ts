import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUserId } from "@/lib/auth";
import { contentTypeFor, getObject, getSignedReadUrl, safeKey } from "@/lib/storage";

/** Signed links last an hour; the browser reuses the redirect for most of it. */
const SIGNED_URL_TTL_S = 3600;
const REDIRECT_CACHE_S = 3000;

export async function GET(_req: NextRequest, { params }: { params: { path: string[] } }) {
  const userId = await getCurrentUserId();
  if (!userId) return new NextResponse("Unauthorized", { status: 401 });

  const segments = params.path.map((s) => decodeURIComponent(s));
  if (segments.length === 0 || segments[0] !== userId) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const key = safeKey(segments.join("/"));
  if (!key) return new NextResponse("Forbidden", { status: 403 });

  const contentType = contentTypeFor(key);
  if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
    return new NextResponse("Unsupported type", { status: 415 });
  }

  // On object storage, offload bytes: hand back a short-lived signed URL.
  // Authorization already happened above (the key is scoped to this user), so
  // a user can only ever obtain signed URLs for their own files.
  //
  // The redirect used to be uncacheable and the link lasted 300s, so every
  // tile re-asked this route on every render, and the whole grid re-fetched in
  // one burst each time the links lapsed — every five minutes, one function
  // invocation and one database lookup per tile. `private` keeps the redirect
  // out of shared caches; it is cached only shorter than the link it points at.
  const signed = await getSignedReadUrl(key, SIGNED_URL_TTL_S);
  if (signed) {
    const res = NextResponse.redirect(signed, 302);
    res.headers.set("Cache-Control", `private, max-age=${REDIRECT_CACHE_S}`);
    return res;
  }

  const data = await getObject(key);
  if (!data) return new NextResponse("Not found", { status: 404 });

  return new NextResponse(new Uint8Array(data), {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "private, max-age=300",
      "Content-Length": String(data.length),
    },
  });
}
