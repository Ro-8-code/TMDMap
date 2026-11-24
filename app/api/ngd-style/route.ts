import { NextResponse, type NextRequest } from "next/server";
import { requireUser, withinRateLimit } from "@/lib/apiAuth";
import {
  rewriteUrls,
  toCadLinework,
  type AnyStyle,
  type InkWeight,
  type MapTheme,
} from "@/lib/cadStyle";

/**
 * Serves the OS NGD vector style, rewritten for drawing use.
 *
 * OS publish their own stylesheet; we fetch it, point every URL in it back at
 * our proxy so the key never reaches the browser, and optionally strip it back
 * to linework. Deriving from OS's live style rather than hand-writing one means
 * new layers appear on their own when OS extends the schema.
 */

const NGD_BASE = "https://api.os.uk/maps/vector/ngd/ota/v1/collections/ngd-base";

export async function GET(request: NextRequest) {
  // Every request here spends OS transactions, so it has to be a signed-in
  // user rather than anyone who knows the URL.
  const auth = await requireUser(request);
  if ("error" in auth) return auth.error;
  if (!withinRateLimit(auth.userId)) {
    return new NextResponse("Too many requests", { status: 429 });
  }

  const key = process.env.OS_API_KEY;
  if (!key) {
    return NextResponse.json({ error: "OS_API_KEY not configured" }, { status: 404 });
  }

  // OS key their styles by tile matrix set, not by name: "3857" is the
  // Web Mercator one, "27700" is British National Grid.
  const styleId = request.nextUrl.searchParams.get("style") ?? "3857";
  const mode = request.nextUrl.searchParams.get("mode") ?? "cad";
  const inkParam = request.nextUrl.searchParams.get("ink");
  const ink: InkWeight =
    inkParam === "medium" || inkParam === "dark" ? inkParam : "light";

  const themeParam = request.nextUrl.searchParams.get("theme");
  const theme: MapTheme =
    themeParam === "building-fill" || themeParam === "colour" ? themeParam : "mono";

  const upstream = await fetch(`${NGD_BASE}/styles/${encodeURIComponent(styleId)}?key=${key}`, {
    headers: { Accept: "application/json" },
    next: { revalidate: 60 * 60 * 24 },
  });

  if (!upstream.ok) {
    return NextResponse.json(
      { error: `OS returned ${upstream.status} for style "${styleId}"` },
      { status: upstream.status === 404 ? 404 : 502 }
    );
  }

  const style = (await upstream.json()) as AnyStyle;
  const origin = request.nextUrl.origin;

  const rewritten = rewriteUrls(style, origin);
  const final = mode === "cad" ? toCadLinework(rewritten, ink, theme) : rewritten;

  return NextResponse.json(final, {
    headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400" },
  });
}
